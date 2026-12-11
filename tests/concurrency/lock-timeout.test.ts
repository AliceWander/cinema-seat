import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SeatStatus } from '../../src/generated/prisma/enums';
import { createApp } from '../../src/app';
import { lockSeat } from '../../src/seat/lock.service';
import {
  getLockSweeperStats,
  startLockSweeper,
  stopLockSweeper,
  sweepExpiredLocks,
} from '../../src/seat/lock-sweeper';
import { transitionSeat } from '../../src/seat/seat-state';
import { closeServerWithTimeout, shutdown } from '../../src/server';
import { config } from '../../src/shared/config';
import { prisma } from '../../src/shared/db';

// 只有一条用例（「停扫描器超过 3s 仍未返回」）会把 stopLockSweeper 换成永不结束的 Promise；
// 其余用例通过同一个包装调用真实实现，扫描器的模块级状态不会被复制成两份。
vi.mock('../../src/seat/lock-sweeper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/seat/lock-sweeper')>();
  return { ...actual, stopLockSweeper: vi.fn(actual.stopLockSweeper) };
});

/**
 * FR-3 / NFR-2：锁到期后的回收。
 *
 * 全部打真库（AGENTS.md 禁止 mock DB / SQLite 顶替）。时效断言**不靠真实等待 120s**：
 * - `sweepExpiredLocks({ now })` 的 `now` 可注入 —— 造「已到期 / 未到期」只需给不同的 Date；
 * - 需要验证「扫描周期」本身的用例才真跑定时器，等待量级是 1–4s（一个扫描周期），
 *   并且用轮询 + 上下界断言，而不是 `sleep(120000)`。
 *
 * 计数断言一律用「≥ / 前后差值」而不是精确相等：这套用例与其它文件共用同一个库，
 * 库里若残留他人的到期锁，精确计数会整组变红而与被测行为无关。
 */

const SWEEP_INTERVAL_MS = config.lockSweepIntervalMs;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let showId: number;
let seatSeq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // 还没起来 / 还没好：继续等
    }
    await sleep(50);
  }
  throw new Error(message);
}

async function createSeat(status: SeatStatus = 'available'): Promise<number> {
  seatSeq += 1;
  const seat = await prisma.seat.create({
    data: { showId, rowLabel: 'A', colLabel: String(seatSeq), status },
  });
  return seat.id;
}

async function createLock(
  seatId: number,
  options: { expiresAt: Date; releasedAt?: Date | null },
): Promise<{ id: number }> {
  return prisma.lock.create({
    data: {
      seatId,
      showId,
      holderId: 'sweeper-test-holder',
      expiresAt: options.expiresAt,
      releasedAt: options.releasedAt ?? null,
    },
    select: { id: true },
  });
}

async function seatStatus(seatId: number): Promise<SeatStatus | undefined> {
  const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
  return seat?.status;
}

async function lockRow(lockId: number): Promise<{ releasedAt: Date | null } | null> {
  return prisma.lock.findUnique({ where: { id: lockId }, select: { releasedAt: true } });
}

/** 轮询到座位变成目标状态，返回「发现变化」的时刻（毫秒时间戳）。 */
async function waitForSeatStatus(
  seatId: number,
  status: SeatStatus,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await seatStatus(seatId)) === status) return Date.now();
    await sleep(20);
  }
  throw new Error(`座位 ${seatId} 未在 ${timeoutMs}ms 内变为 ${status}`);
}

/**
 * 等到数据库里出现「正被行锁阻塞、且语句形态匹配 `pattern`」的后端。
 * PostgreSQL 里等待行锁的后端会出现在 pg_stat_activity（wait_event_type='Lock'）里，
 * 比固定 sleep 猜时序可靠：用它把「本轮已读完到期集合、还没处理到这一条」这类窗口钉死。
 *
 * **前置条件（跑不起来先看这里）**：读 `pg_stat_activity.query` 需要 `pg_read_all_stats`
 * 或 `pg_monitor` 角色（超级用户天然满足 —— 本仓的 `DATABASE_URL` 默认是 postgres）。
 * 用普通账号跑测试时先赋权：`GRANT pg_read_all_stats TO <测试用户>;`（psql 以超级用户执行）。
 * 没有权限就无法观测阻塞时序，此时本 helper 会带着上面这句提示直接失败，而不是静默跳过 ——
 * 并发用例是 NFR-2 的关键证据，跳过等于没有证据。替代做法：用超级用户跑测试。
 *
 * 匹配前先把空白压成单空格（Prisma 会换行排版），并用 `.*` 容忍 `"public".` 这类 schema 前缀。
 */
async function waitForBlockedStatement(pattern: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let waiting: number;
    try {
      const rows = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS "waiting"
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state = 'active'
          AND wait_event_type = 'Lock'
          AND regexp_replace(query, '[[:space:]]+', ' ', 'g') ~* ${pattern}
      `;
      waiting = rows[0]?.waiting ?? 0;
    } catch (error) {
      throw new Error(
        '无法观测行锁阻塞：需要 pg_read_all_stats / pg_monitor 权限，且探测正则需与 Prisma 生成的 ' +
          `语句形态匹配（正则：${pattern}）。原始错误：${String(error)}`,
      );
    }
    if (waiting > 0) return;
    await sleep(20);
  }
  throw new Error(`扫描器未在预期时间内卡在被阻塞的语句上（探测正则：${pattern}）`);
}

/** 等扫描器真的卡在「更新 lock 账本」这条语句上。 */
function waitForBlockedLedgerUpdate(timeoutMs = 3_000): Promise<void> {
  return waitForBlockedStatement('update .*"lock" set "released_at"', timeoutMs);
}

beforeAll(async () => {
  const show = await prisma.show.create({
    data: {
      title: '测试场次 · 到期回收',
      screen: '测试厅',
      startsAt: new Date('2027-09-01T02:00:00.000Z'),
    },
  });
  showId = show.id;
});

afterEach(async () => {
  // 先停扫描器（并等它在途那一轮收尾），再清账本：否则下一拍会把下一个用例的夹具也回收掉。
  await stopLockSweeper();
  vi.restoreAllMocks();
  await prisma.lock.deleteMany({ where: { showId } });
});

afterAll(async () => {
  await stopLockSweeper();
  await prisma.lock.deleteMany({ where: { showId } });
  await prisma.seat.deleteMany({ where: { showId } });
  await prisma.show.deleteMany({ where: { id: showId } });
  await prisma.$disconnect();
});

describe('sweepExpiredLocks：I/O 矩阵', () => {
  it('到期且座位 locked：座位回 available，账本置 released_at，且用的是注入的 now', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now });

    expect(summary.released).toBeGreaterThanOrEqual(1);
    // failed 是整轮计数（共用库里可能混入别人的到期锁），所以这里用上界口径而不是 `toBe(0)`；
    // 本轮失败与否，真正的判据在下面的座位/账本终态断言上。
    expect(summary.failed).toBeLessThan(1);
    expect(await seatStatus(seatId)).toBe('available');
    // released_at 必须等于扫描用的 now（应用时钟），而不是库时间。
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
  });

  it('未到期：连扫 10 轮座位仍 locked、账本 released_at 仍为空', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() + 60_000) });

    for (let round = 0; round < 10; round += 1) {
      await sweepExpiredLocks({ now });
    }

    expect(await seatStatus(seatId)).toBe('locked');
    expect((await lockRow(lock.id))?.releasedAt).toBeNull();
  });

  it('已释放：跳过，不重复置位、不动座位', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const cancelledAt = new Date(now.getTime() - 30_000);
    const seatId = await createSeat('available');
    const lock = await createLock(seatId, {
      expiresAt: new Date(now.getTime() - 5_000),
      releasedAt: cancelledAt,
    });

    await sweepExpiredLocks({ now });

    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(cancelledAt.toISOString());
    expect(await seatStatus(seatId)).toBe('available');
  });

  it('孤儿锁（座位 available 却挂着到期锁）：只清账本，不调状态机，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('available');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now });

    expect(summary.ledgerOnly).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect(await seatStatus(seatId)).toBe('available');
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    // 文案按情况分开：孤儿锁 ≠ 已售 ≠ 已删除，否则分不清该修数据还是修代码。
    expect(warn.mock.calls.some((call) => String(call[0]).includes('孤儿锁'))).toBe(true);
  });

  it('已售座位挂到期锁：只清账本，seat.status 保持 sold，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('sold');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now });

    expect(summary.ledgerOnly).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(seatId)).toBe('sold');
    expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
    // 已售座位挂到期锁是数据不一致，文案要与「孤儿锁」区分开。
    expect(warn.mock.calls.some((call) => String(call[0]).includes('已售'))).toBe(true);
  });

  it('座位已删除、账本仍挂到期锁：只清账本，不抛错、不占着批次队首', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');

    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 2_000) });
    // lock 没有外键（1.2 的设计），删座不会级联删锁 —— 这正是要容忍的孤儿行。
    await prisma.seat.delete({ where: { id: seatId } });

    // 同轮再放一条正常锁：证明孤儿行不会中断整轮，也不会被反复取到（否则会拖住队列）。
    const healthySeatId = await createSeat('locked');
    const healthyLock = await createLock(healthySeatId, {
      expiresAt: new Date(now.getTime() - 1_000),
    });

    const summary = await sweepExpiredLocks({ now });

    expect(summary.ledgerOnly).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    expect(warn.mock.calls.some((call) => String(call[0]).includes('已删除'))).toBe(true);
    expect(await seatStatus(healthySeatId)).toBe('available');
    expect((await lockRow(healthyLock.id))?.releasedAt).not.toBeNull();

    // 下一轮它已不在待回收集合里：孤儿行只清一次账本，不会长期占据批次队首。
    // 用 warn 是否再次提到这条锁来判断（比 `ledgerOnly === 0` 稳：库里可能有别人的到期锁）。
    warn.mockClear();
    await sweepExpiredLocks({ now });
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`锁 ${lock.id}（`))).toBe(false);
  });

  it('阻塞探测本身有效（正向对照）：自己造一条被卡的账本更新，探测必须看见', async () => {
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(Date.now() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${lock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    // 与扫描器同形态的 UPDATE（同样是 Prisma 生成的 SQL），只是由本用例直接发出。
    // 它若探测不到，说明探测正则/权限有问题 —— 那两条并发用例的证据也就不成立了。
    // 注意：Prisma 的 PrismaPromise 是惰性的，必须立刻 `.catch` 一次才会真正发出查询。
    const blocked = prisma.lock
      .updateMany({ where: { id: lock.id }, data: { releasedAt: new Date() } })
      .catch(() => undefined);

    try {
      await expect(waitForBlockedLedgerUpdate(3_000)).resolves.toBeUndefined();
    } finally {
      releaseBlocker();
      await blocker;
      await blocked;
    }
  });

  it('扫描与取消并发：账本条件更新影响 0 行 → 本轮跳过，不改座位状态', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const cancelledAt = new Date(now.getTime() + 500);

    // 本轮先处理 A、再处理 B（按 expires_at 升序）。占住 A 的行，扫描器就会停在 A 上，
    // 此时 B 已进入本轮快照、但还没被处理 —— 正好是「读完再写之间被取消抢先」的窗口。
    const firstSeatId = await createSeat('locked');
    const firstLock = await createLock(firstSeatId, { expiresAt: new Date(now.getTime() - 3_000) });
    const secondSeatId = await createSeat('locked');
    const secondLock = await createLock(secondSeatId, {
      expiresAt: new Date(now.getTime() - 1_000),
    });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${firstLock.id} FOR UPDATE`;
      markRowHeld();
      await blockerGate;
    });
    await rowHeld;

    const sweepStartedAt = Date.now();
    const sweep = sweepExpiredLocks({ now });
    await waitForBlockedLedgerUpdate();

    // 时序前提：检测到阻塞时，扫描器那条事务还没超出 500ms 预算 —— 否则下面测的就不是
    // 「取消抢先」而是「事务超时」了。慢机上这条会先红，给出的是准确的原因。
    expect(
      Date.now() - sweepStartedAt,
      '阻塞检测超出回收事务 500ms 预算，本用例时序不成立',
    ).toBeLessThan(400);

    // 「取消」抢先：把 B 的账本置位并提交（座位状态由取消方决定，这里保持 locked）。
    await prisma.lock.update({
      where: { id: secondLock.id },
      data: { releasedAt: cancelledAt },
    });
    releaseBlocker();
    await blocker;

    const summary = await sweep;

    expect(summary.released).toBeGreaterThanOrEqual(1); // A 照常回收
    expect(summary.skipped).toBeGreaterThanOrEqual(1); // B 账本已变 → 影响 0 行
    expect(summary.failed).toBeLessThan(1);
    expect(await seatStatus(firstSeatId)).toBe('available');
    // B 一行都没被碰：账本是取消方写的，座位仍是 locked。
    expect((await lockRow(secondLock.id))?.releasedAt?.toISOString()).toBe(
      cancelledAt.toISOString(),
    );
    expect(await seatStatus(secondSeatId)).toBe('locked');
  });

  it('状态机没赢下跃迁时整条回滚：座位被别人改走后 released_at 必须保持为空', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 扫描器读完批次（座位快照是 locked）后卡在账本更新上；此刻另一条路径把座位放回可选，
    // 但**不**碰账本 —— 于是扫描器的账本更新仍会命中 1 行，状态机却必然 0 行。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${lock.id} FOR UPDATE`;
      markRowHeld();
      await blockerGate;
      await transitionSeat(tx, { seatId, showId, from: 'locked', to: 'available' });
    });
    await rowHeld;

    const before = getLockSweeperStats();
    const sweepStartedAt = Date.now();
    const sweep = sweepExpiredLocks({ now });
    await waitForBlockedLedgerUpdate();
    expect(
      Date.now() - sweepStartedAt,
      '阻塞检测超出回收事务 500ms 预算，本用例时序不成立',
    ).toBeLessThan(400);

    releaseBlocker();
    await blocker;

    const summary = await sweep;

    // 回滚分支：账本已置位但状态机返回 false → 抛错回滚整条，记 skipped。
    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect((await lockRow(lock.id))?.releasedAt).toBeNull(); // 半态没有提交
    expect(await seatStatus(seatId)).toBe('available');
    expect(getLockSweeperStats().rounds).toBe(before.rounds); // 没跑定时器，只是确认没被顺带改动
  });

  it('扫描与「他人重锁」并发：座位被别人重新锁走后，扫描器不得再动它', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const staleLock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });
    const cancelAt = new Date(now.getTime() + 500);

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 占住旧锁的行让扫描器停在账本更新上；随后在同一事务里「取消」这把锁（账本 + 座位）。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${staleLock.id} FOR UPDATE`;
      markRowHeld();
      await blockerGate;
      await tx.lock.update({ where: { id: staleLock.id }, data: { releasedAt: cancelAt } });
      await transitionSeat(tx, { seatId, showId, from: 'locked', to: 'available' });
    });
    await rowHeld;

    const sweepStartedAt = Date.now();
    const sweep = sweepExpiredLocks({ now });
    await waitForBlockedLedgerUpdate();
    expect(
      Date.now() - sweepStartedAt,
      '阻塞检测超出回收事务 500ms 预算，本用例时序不成立',
    ).toBeLessThan(400);

    releaseBlocker();
    await blocker;

    // 座位刚回到可选，另一位观众立刻真锁座（走 1.2 的服务，不手工写库）。
    const relocked = await lockSeat(showId, seatId, 'relock-client-0001');
    expect(relocked.seatId).toBe(seatId);

    const summary = await sweep;

    // 扫描器看到的是「账本已被置位」：跳过，座位保持新主人锁着的状态。
    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect(await seatStatus(seatId)).toBe('locked');

    const active = await prisma.lock.findMany({
      where: { seatId, releasedAt: null },
      select: { id: true },
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(relocked.id);
  });

  it('单条回收失败不影响同轮其他锁：卡住的那条在预算内被取消，其余照常回收', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const stuckSeatId = await createSeat('locked');
    const stuckLock = await createLock(stuckSeatId, { expiresAt: new Date(Date.now() - 2_000) });
    const healthySeatId = await createSeat('locked');
    const healthyLock = await createLock(healthySeatId, { expiresAt: new Date(Date.now() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 占住「先到期」那条锁的行，并且一直占着，直到本用例放行。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${stuckLock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    // 不注入时钟、不放宽预算：用默认的 1s 预算和真实时间跑，证明卡住的那条只占掉约 500ms
    // （语句级超时把它取消了），同一轮里排在它后面的锁照常回收。注入固定时钟时预算永远不会耗尽，
    // 那样测不到「默认预算下」的这条性质。
    const sweptAt = Date.now();
    const summary = await sweepExpiredLocks();
    const elapsedMs = Date.now() - sweptAt;

    // 被阻塞的语句在 statement_timeout（500ms）处被数据库取消，而不是等行锁释放。
    expect(elapsedMs).toBeLessThan(1_500);
    expect(summary.failed).toBeGreaterThanOrEqual(1);
    expect(summary.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(healthySeatId)).toBe('available');
    expect((await lockRow(healthyLock.id))?.releasedAt).not.toBeNull();
    // 失败那条整条回滚：账本与座位都保持原样。
    expect(await seatStatus(stuckSeatId)).toBe('locked');
    expect((await lockRow(stuckLock.id))?.releasedAt).toBeNull();
    const failureWarn = warn.mock.calls.find((call) => String(call[0]).includes(`回收锁 ${stuckLock.id}（`));
    expect(failureWarn).toBeDefined();
    // 是数据库取消的语句（PostgreSQL 57014），不是 Prisma 的事务超时（P2028）。
    expect(JSON.stringify((failureWarn?.[1] as { meta?: unknown })?.meta)).toContain('57014');

    // 首次失败只退避一个扫描周期：半秒内不会再碰它。
    await sweepExpiredLocks({ now: new Date(sweptAt + 500) });
    expect(await seatStatus(stuckSeatId)).toBe('locked');
    expect((await lockRow(stuckLock.id))?.releasedAt).toBeNull();

    releaseBlocker();
    await blocker;

    // 退避到期（一个扫描周期之后）就补上 —— 失败不会把这条锁永久漏掉。
    const retryAt = new Date(sweptAt + 2_000);
    const retry = await sweepExpiredLocks({ now: retryAt });
    expect(retry.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(stuckSeatId)).toBe('available');
    expect((await lockRow(stuckLock.id))?.releasedAt?.toISOString()).toBe(retryAt.toISOString());
  });

  it('抛错的锁按连续失败次数递增退避：1s → 2s → 4s …，封顶 30s', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seatId = await createSeat('locked');
    const base = new Date('2026-12-11T10:00:00.000Z');
    const stuckLock = await createLock(seatId, { expiresAt: new Date(base.getTime() - 1_000) });

    /** 这条锁被尝试过几次：每次失败打一条带锁 id 的 warn。 */
    const attempts = (): number =>
      warn.mock.calls.filter((call) => String(call[0]).includes(`回收锁 ${stuckLock.id}（`)).length;
    /** 最近一次失败 warn 里写的退避时长（秒）。 */
    const lastDelaySeconds = (): string => {
      const last = [...warn.mock.calls]
      .reverse()
      .find((call) => String(call[0]).includes(`回收锁 ${stuckLock.id}（`));
      const match = /本拍跳过，(\d+)s 后再试/.exec(String(last?.[0]));
      if (match?.[1] === undefined) throw new Error(`失败日志里没有退避时长：${String(last?.[0])}`);
      return match[1];
    };
    const sweepAt = async (offsetMs: number): Promise<void> => {
      await sweepExpiredLocks({ now: new Date(base.getTime() + offsetMs), budgetMs: 60_000 });
    };

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    // 整个用例期间一直占着这条锁的行：每次重试都会在语句级超时处失败。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${stuckLock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    try {
      await sweepAt(0);
      expect(attempts()).toBe(1);
      expect(lastDelaySeconds()).toBe('1'); // 第一次失败：只等一个扫描周期

      await sweepAt(500); // 退避期内：不重试
      expect(attempts()).toBe(1);

      await sweepAt(1_000);
      expect(attempts()).toBe(2);
      expect(lastDelaySeconds()).toBe('2'); // 连续第二次失败：翻倍

      await sweepAt(2_000);
      expect(attempts()).toBe(2);

      await sweepAt(3_000);
      expect(attempts()).toBe(3);
      expect(lastDelaySeconds()).toBe('4');

      // 之后依次是 8s、16s；第 6 次失败本应等 32s，被封顶在 30s。
      await sweepAt(7_000);
      await sweepAt(15_000);
      await sweepAt(31_000);
      expect(attempts()).toBe(6);
      expect(lastDelaySeconds()).toBe('30');

      await sweepAt(60_000); // 61s 才到期（31s + 30s）
      expect(attempts()).toBe(6);
      await sweepAt(61_000);
      expect(attempts()).toBe(7);

      // 临时故障一消失，下一拍就恢复：放行行锁后在下一个可重试时刻回收成功。
      releaseBlocker();
      await blocker;
      await sweepAt(91_000);
      expect(attempts()).toBe(7);
      expect(await seatStatus(seatId)).toBe('available');
    } finally {
      releaseBlocker();
      await blocker.catch(() => undefined);
    }
  });

  it('本轮去重：skipped 的锁不会被同轮反复取到（否则回滚掉的半态会被再清一次）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');

    // 批大小 1：每批只取一条，下一批必然又轮到这条 skipped 的锁 —— 除非它记进了退避（本轮内同样排除）。
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 扫描器读完批次（座位快照 locked）后卡在账本更新上；此时座位被改回可选但不碰账本，
    // 于是账本更新命中 1 行、状态机 0 行 → 抛错回滚 → skipped，账本 released_at 仍为空。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${lock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
      await transitionSeat(tx, { seatId, showId, from: 'locked', to: 'available' });
    });
    await rowHeld;

    const sweepStartedAt = Date.now();
    const sweep = sweepExpiredLocks({ now, limit: 1, budgetMs: 6_000 });
    await waitForBlockedLedgerUpdate();
    expect(
      Date.now() - sweepStartedAt,
      '阻塞检测超出回收事务 500ms 预算，本用例时序不成立',
    ).toBeLessThan(400);

    releaseBlocker();
    await blocker;

    const summary = await sweep;

    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    // 「最多尝试一次」：skipped 的行进了退避，本轮不会再取到它（去掉退避/去重后会变成 2）。
    expect(summary.scanned).toBeLessThan(2);
    // 跳过要留痕（每轮一条汇总），否则坏行完全不可观测。
    expect(warn.mock.calls.some((call) => String(call[0]).includes('跳过'))).toBe(true);
    // 去掉 notIn 时，同一轮会再取到它；此时座位已是 available → 走 ledger-only 把 released_at 置位，
    // 这里就会变红（回滚掉的半态被同一轮又写了一次）。
    expect((await lockRow(lock.id))?.releasedAt).toBeNull();
    expect(await seatStatus(seatId)).toBe('available');
  });

  it('limit 是批大小而不是轮大小：一轮内继续取批直到排空', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatIds: number[] = [];
    const lockIds: number[] = [];
    for (const offset of [3_000, 2_000, 1_000]) {
      const seatId = await createSeat('locked');
      const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - offset) });
      seatIds.push(seatId);
      lockIds.push(lock.id);
    }

    // 批大小 1 → 三轮批次 + 一次空取，必须全部排空（旧实现只处理第一批就结束）。
    const summary = await sweepExpiredLocks({ now, limit: 1 });

    expect(summary.scanned).toBeGreaterThanOrEqual(3);
    expect(summary.released).toBeGreaterThanOrEqual(3);
    expect(summary.hasMore).toBe(false);
    for (const seatId of seatIds) expect(await seatStatus(seatId)).toBe('available');
    for (const lockId of lockIds) {
      expect((await lockRow(lockId))?.releasedAt?.toISOString()).toBe(now.toISOString());
    }
  });

  it('limit 传 0 / 负数被钳到 1：最早到期的锁不会被饿死', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');

    for (const bad of [0, -5]) {
      const seatId = await createSeat('locked');
      const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

      const summary = await sweepExpiredLocks({ now, limit: bad });

      // take: 0 会一条都不取、take: 负数是从尾部取 —— 两种都会让最早的锁永远轮不到。
      expect(summary.scanned, `limit=${bad}`).toBeGreaterThanOrEqual(1);
      expect(await seatStatus(seatId)).toBe('available');
      expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
    }
  });

  it('limit / budgetMs 传 NaN / Infinity 时回落到默认值，不整轮抛错也不让预算失效', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    // NaN 会让 Prisma 的 take 直接抛错；Infinity 会让 deadline 变成 NaN、预算静默失效。
    // 两者都必须回落到默认值，本轮照常回收。
    const summary = await sweepExpiredLocks({
      now,
      limit: Number.NaN,
      budgetMs: Number.POSITIVE_INFINITY,
    });

    expect(summary.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(seatId)).toBe('available');
    expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
  });

  it('总预算用尽即收手：剩余留给下一拍（hasMore 置位）', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const firstSeatId = await createSeat('locked');
    const firstLock = await createLock(firstSeatId, { expiresAt: new Date(now.getTime() - 2_000) });
    const secondSeatId = await createSeat('locked');
    const secondLock = await createLock(secondSeatId, {
      expiresAt: new Date(now.getTime() - 1_000),
    });

    // 预算 0：连取批都不做，整轮立刻收手（改前是「先取批再判断」，每拍白发两次查询）。
    const starved = await sweepExpiredLocks({ now, budgetMs: 0 });

    expect(starved.hasMore).toBe(true);
    // scanned 只算「真正尝试过」的条数：一条都没启动就必须小于 1（不是取到的批大小）。
    expect(starved.scanned).toBeLessThan(1);
    expect(starved.released).toBeLessThan(1);
    expect(await seatStatus(firstSeatId)).toBe('locked');
    expect((await lockRow(firstLock.id))?.releasedAt).toBeNull();

    // 下一拍（正常预算）把它们补上。
    const next = await sweepExpiredLocks({ now });
    expect(next.released).toBeGreaterThanOrEqual(2);
    expect(next.hasMore).toBe(false);
    expect(await seatStatus(firstSeatId)).toBe('available');
    expect(await seatStatus(secondSeatId)).toBe('available');
    expect((await lockRow(secondLock.id))?.releasedAt).not.toBeNull();
  });

  /**
   * 让「预算在轮中耗尽」可复现：注入一个每读一次就前进 400ms 的时钟（默认预算 1000ms）。
   * 时钟第 1 次读是轮起点；之后每取一批读一次、每处理一条之前读一次。返回值同时暴露读的次数，
   * 用来钉住「预算到点后不再多做一次取批」。
   */
  function steppingClock(): { now: () => Date; reads: () => number } {
    const base = Date.now();
    let count = 0;
    return {
      now: () => new Date(base + count++ * 400),
      reads: () => count,
    };
  }

  it('轮中预算耗尽即收手（逐条处理前）：没轮到的锁原样留给下一拍', async () => {
    const clock = steppingClock();
    const seatIds: number[] = [];
    for (const offset of [3_000, 2_000, 1_000]) {
      const seatId = await createSeat('locked');
      seatIds.push(seatId);
      await createLock(seatId, { expiresAt: new Date(Date.now() - offset) });
    }

    // 读到 400ms 时取批；第 1 条之前读到 800ms（未超预算）→ 处理；第 2 条之前读到 1200ms → 收手。
    // 所以本轮恰好尝试 1 条。`scanned` 是整轮计数，与库里有没有别的到期锁无关。
    const summary = await sweepExpiredLocks({ now: clock.now });

    expect(summary.scanned).toBe(1);
    expect(summary.hasMore).toBe(true);
    // 至少有一条没轮到：座位与账本都没被动过。
    const untouched = await Promise.all(
      seatIds.map(async (seatId) => (await seatStatus(seatId)) === 'locked'),
    );
    expect(untouched.filter(Boolean).length).toBeGreaterThanOrEqual(2);

    // 下一拍把它们补上。
    const next = await sweepExpiredLocks({ now: new Date() });
    expect(next.hasMore).toBe(false);
    for (const seatId of seatIds) expect(await seatStatus(seatId)).toBe('available');
  });

  it('一批处理完、预算正好耗尽：不再取下一批，留给下一拍', async () => {
    const clock = steppingClock();
    const seatIds: number[] = [];
    for (const offset of [3_000, 2_000, 1_000]) {
      const seatId = await createSeat('locked');
      seatIds.push(seatId);
      await createLock(seatId, { expiresAt: new Date(Date.now() - offset) });
    }

    // 批大小 1：第 1 条在 800ms 时处理完，这一批已空；回到循环顶部再读一次是 1200ms → 超出预算，
    // 不取第二批（不足一批的「已排空」判断也轮不到）。
    const summary = await sweepExpiredLocks({ now: clock.now, limit: 1 });

    expect(summary.scanned).toBe(1);
    expect(summary.hasMore).toBe(true);
    // 时钟一共被读 4 次：轮起点 1 次、取批 1 次、第 1 条之前 1 次、回到循环顶部的预算检查 1 次。
    // 预算检查若被挪到取批之后，这里会变成先多发一次取批查询再收手，读的次数随之增加。
    expect(clock.reads()).toBe(4);

    const next = await sweepExpiredLocks({ now: new Date() });
    expect(next.hasMore).toBe(false);
    for (const seatId of seatIds) expect(await seatStatus(seatId)).toBe('available');
  });

  it('查询层钉住「只扫 released_at IS NULL」：已释放的行不计入 scanned', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const releasedAt = new Date(now.getTime() - 30_000);
    const seatId = await createSeat('available');
    const lock = await createLock(seatId, {
      expiresAt: new Date(now.getTime() - 5_000),
      releasedAt,
    });

    // 与库内容无关的对照：本轮 scanned 只能等于「此刻库里未释放且已到期」的条数。
    // 去掉查询里的 `releasedAt: null` 时，这条已释放的行会被取到 → scanned 比 due 多 1。
    const due = await prisma.lock.count({ where: { releasedAt: null, expiresAt: { lte: now } } });
    const summary = await sweepExpiredLocks({ now });

    expect(summary.scanned).toBe(due);
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(releasedAt.toISOString());
  });

  it('接缝：真锁座（TTL=120s）→ 时钟推到 expiresAt + 1ms 扫一轮 → 座位回 available、有效锁为 0', async () => {
    const seatId = await createSeat('available');
    // 走 1.2 的真实锁座路径，TTL 由 lock.service 写成 now + 120s。
    const lock = await lockSeat(showId, seatId, 'e2e-fr3-client-01');
    const expiresAt = new Date(lock.expiresAt);
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);

    // 到期前 1ms：一轮扫描不得动它（TTL 不是摆设）。
    await sweepExpiredLocks({ now: new Date(expiresAt.getTime() - 1) });
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);

    // 到期后 1ms：一轮内回收，账本上不再有有效锁。
    const summary = await sweepExpiredLocks({ now: new Date(expiresAt.getTime() + 1) });
    expect(summary.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(seatId)).toBe('available');
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(0);
  });

  it('回收不误伤其他座位与其他有效锁', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');

    const targetSeatId = await createSeat('locked');
    await createLock(targetSeatId, { expiresAt: new Date(now.getTime() - 1_000) });

    // 邻座：另一把仍然有效的锁、一个空闲座、一个已售座。
    const otherLockedSeatId = await createSeat('locked');
    const otherLock = await createLock(otherLockedSeatId, {
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const freeSeatId = await createSeat('available');
    const soldSeatId = await createSeat('sold');

    const summary = await sweepExpiredLocks({ now });

    expect(summary.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(targetSeatId)).toBe('available');
    expect(await seatStatus(otherLockedSeatId)).toBe('locked');
    expect(await seatStatus(freeSeatId)).toBe('available');
    expect(await seatStatus(soldSeatId)).toBe('sold');
    expect((await lockRow(otherLock.id))?.releasedAt).toBeNull();
  });

  it('到期扫描的偏索引存在且形状正确（改 DDL 成普通索引会红）', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'lock' AND indexname = 'lock_expires_at_active_idx'
    `;

    expect(rows).toHaveLength(1);
    const indexdef = rows[0]?.indexdef ?? '';
    // 列必须是 expires_at（不是 released_at），且必须带 WHERE（偏索引，不是全量索引）。
    // 断言写成 `(expires_at)` 而不是 `expires_at`：indexdef 里也含索引名
    // （lock_expires_at_active_idx），松一点的断言在 DDL 改成 `(released_at)` 后仍然通过。
    expect(indexdef).toContain('(expires_at)');
    expect(indexdef).toContain('WHERE (released_at IS NULL)');
  });
});

describe('周期调度（startLockSweeper / stopLockSweeper）', () => {
  it('定时器按 1s 周期回收：到期点后一个扫描周期内回到 available，端到端 ≤5s', async () => {
    const seatId = await createSeat('locked');
    // 不用 120s：把夹具的 expires_at 摆到 ~1.2s 后即可，TTL 本身由 lock.service 的用例守。
    const expiresAt = new Date(Date.now() + 1_200);
    const lock = await createLock(seatId, { expiresAt });

    const startedAt = Date.now();
    startLockSweeper();

    // 未到期前不得被动（否则「一个扫描周期」的口径无从谈起）。
    await sleep(900);
    expect(await seatStatus(seatId)).toBe('locked');

    const observedAt = await waitForSeatStatus(seatId, 'available', 5_000);
    const endToEndMs = observedAt - startedAt;
    const delayMs = observedAt - expiresAt.getTime();

    // 到期点 + 一个扫描周期（1s）内；上限留 500ms 给轮询粒度与调度抖动。
    expect(delayMs).toBeGreaterThanOrEqual(0);
    expect(delayMs).toBeLessThanOrEqual(SWEEP_INTERVAL_MS + 500);
    expect(endToEndMs).toBeLessThanOrEqual(5_000);
    expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
    expect(getLockSweeperStats().rounds).toBeGreaterThanOrEqual(1);
    // 健康信号：最近一轮的时刻与耗时都要有。
    expect(getLockSweeperStats().lastRunAt).toBeInstanceOf(Date);
    expect(getLockSweeperStats().lastRunDurationMs).toBeGreaterThanOrEqual(0);
  });

  it('重入保护：一轮超过扫描周期时，下一拍被跳过，任何时刻只有一轮在跑', async () => {
    // 两条锁的行都被占住：每条回收都会在 statement_timeout（500ms）处被取消，第一轮要处理完这两条
    // 才结束（约 1s 多），必然与 1s 后的下一拍相撞。只占一条不够 —— 有了语句级超时，单条最多拖 500ms。
    const firstSeatId = await createSeat('locked');
    const firstLock = await createLock(firstSeatId, { expiresAt: new Date(Date.now() - 2_000) });
    const secondSeatId = await createSeat('locked');
    const secondLock = await createLock(secondSeatId, { expiresAt: new Date(Date.now() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${firstLock.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${secondLock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    const before = getLockSweeperStats();
    startLockSweeper();
    let skipped = false;
    try {
      skipped = await waitFor(
        async () => getLockSweeperStats().skippedTicks - before.skippedTicks >= 1,
        5_000,
        '两条锁都卡住时第一轮仍未超过一个扫描周期（重入保护没有被触发）',
      ).then(
        () => true,
        () => false,
      );
    } finally {
      releaseBlocker();
      await blocker;
    }
    expect(skipped).toBe(true);

    // 慢轮结束后扫描继续推进（不是卡死），两把锁最终都被回收。
    await waitForSeatStatus(firstSeatId, 'available', 9_000);
    await waitForSeatStatus(secondSeatId, 'available', 9_000);
    const after = getLockSweeperStats();

    expect(after.rounds - before.rounds).toBeGreaterThanOrEqual(2);
    // 历史最大并发轮数恒为 1：重入标志失效时这里会变成 2。
    expect(after.maxConcurrentRounds).toBe(1);
    expect(after.lastRunDurationMs).toBeGreaterThan(0);
  });

  it('整轮查询失败（坏时钟触发 Prisma 参数校验）：warn 后进程不退出，下一拍恢复', async () => {
    // 覆盖范围说明：这里模拟的是「本轮取到期集合这一步整体抛错」，
    // 用坏时钟让 Prisma 绑定参数失败来触发 —— 真连接中断（ECONNREFUSED / 连接被 kill）
    // 没有在自动化里模拟（要停库或杀连接，代价与副作用都不值得）。
    // 两条路径在代码里走的是同一个 `catch`：整轮放弃 → warn → 下一拍重试。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seatId = await createSeat('locked');
    await createLock(seatId, { expiresAt: new Date(Date.now() - 60_000) });

    let nowImpl: () => Date = () => new Date(Number.NaN);
    startLockSweeper({ now: () => nowImpl() });

    await sleep(1_500);

    expect(getLockSweeperStats().rounds).toBeGreaterThanOrEqual(1);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('本轮扫描整体失败'))).toBe(true);
    // 整轮放弃：座位与账本都没被半途改掉。
    expect(await seatStatus(seatId)).toBe('locked');

    // 时钟恢复后，下一拍把积压的到期锁补上 —— 进程仍在跑。
    nowImpl = () => new Date();
    await waitForSeatStatus(seatId, 'available', 5_000);
  });

  it('shutdown 等在途轮收尾后才返回（先停扫描器，再断连接）', async () => {
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(Date.now() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${lock.id} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    startLockSweeper();
    await waitForBlockedLedgerUpdate(); // 在途轮已卡在账本更新上

    let settled = false;
    const stopping = shutdown('TEST-SIGNAL').then(() => {
      settled = true;
    });

    // 只等 150ms：被阻塞的语句最晚在 500ms（语句级超时）被取消，在途轮随后就结束；
    // 等久了 shutdown 本来就该返回，这条断言就不再说明「它在等在途轮」。
    await sleep(150);
    // 把「先停扫描器」换到 $disconnect 之后，这里就会立刻为 true。
    expect(settled, 'shutdown 在在途轮收尾前就返回了（关停顺序被破坏）').toBe(false);

    releaseBlocker();
    await blocker;
    await stopping;

    expect(getLockSweeperStats().running).toBe(false);
  });

  it('停扫描器超过 3s 仍未返回（如连接池被占满）：打印「放弃等待」并仍然返回', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // 用一条永远不结束的 stopLockSweeper() 代表「在途轮迟迟不收尾」。有了语句级超时之后，
    // 行锁已经拖不住一轮（被阻塞的语句 500ms 就被取消），现实中剩下能让一轮拖过 3s 的是
    // 连接池被占满时扫描查询迟迟拿不到连接；那种场景需要占满整个连接池，这里不做真实注入，
    // 只钉住 shutdown 自己的上限行为。
    vi.mocked(stopLockSweeper).mockImplementationOnce(() => new Promise<void>(() => undefined));

    const startedAt = Date.now();
    await shutdown('TEST-SIGNAL'); // 3s 上限到点后放弃等待，继续关停
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(2_500);
    expect(elapsedMs).toBeLessThan(6_000);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('放弃等待'))).toBe(true);
  });

  it('prisma.$disconnect() 拒绝时 shutdown 仍然正常返回，不留下未处理的拒绝', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.spyOn(prisma, '$disconnect').mockRejectedValueOnce(new Error('模拟：断连失败'));

    try {
      await expect(shutdown('TEST-SIGNAL')).resolves.toBeUndefined();
      // 未处理的拒绝要等当前宏任务结束才会触发，等一拍再断言。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(warn.mock.calls.some((call) => String(call[0]).includes('断开数据库连接时出错'))).toBe(
        true,
      );
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('HTTP 连接 3s 内没关完（有在途请求）：强制断开并返回', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seatId = await createSeat('available');

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    // 另一事务占住座位行：锁座请求的条件更新会卡在这一行上，形成一条真正的在途请求
    // （空闲的 keep-alive 连接会被 server.close() 直接关掉，走不到超时分支）。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "seat" WHERE "id" = ${seatId} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    const server = createApp().listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => {
      server.once('listening', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);

    const inFlight = fetch(`http://127.0.0.1:${port}/api/shows/${showId}/seats/${seatId}/lock`, {
      method: 'POST',
      headers: { 'X-Client-Id': 'close-timeout-client-01' },
    }).then(
      () => 'settled',
      () => 'aborted',
    );

    try {
      await waitForBlockedStatement('update .*"seat" set "status"');

      const startedAt = Date.now();
      await closeServerWithTimeout(server);
      const elapsedMs = Date.now() - startedAt;

      // 等满 3s 上限才放弃；上界留足给事件循环与断开连接的开销。
      expect(elapsedMs).toBeGreaterThanOrEqual(2_500);
      expect(elapsedMs).toBeLessThan(6_000);
      expect(warn.mock.calls.some((call) => String(call[0]).includes('强制断开'))).toBe(true);
      // 在途请求的连接被强制断开：客户端一侧是失败，而不是一直挂着。
      // 不强制断开时这条请求会一直等到行锁放行（下面的 race 兜住，避免用例自己挂死）。
      const outcome = await Promise.race([inFlight, sleep(1_000).then(() => 'still pending')]);
      expect(outcome).toBe('aborted');
    } finally {
      releaseBlocker();
      await blocker;
      await inFlight;
    }
  });

  it('server 接线：启动即拉起扫描器，SIGTERM 后进程退出', async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        const picked = typeof address === 'object' && address !== null ? address.port : 0;
        probe.close(() => resolve(picked));
      });
    });

    const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/server.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;

    try {
      await waitFor(
        // Story 3.1：`/health` 不再是静态 200 —— 库里若有「过期未回收」的锁（本文件前面几组用例
        // 正是造这种行）它会回 503。就绪判据因此改成「拿到任意 HTTP 响应」：200 / 503 都算进程已起，
        // 只有连不上才继续等。仍用 `.ok` 会让这条在 20s 后超时，且报错指向「server 没起」——
        // 方向完全错了。
        async () => {
          try {
            await fetch(`http://127.0.0.1:${port}/health`);
            return true;
          } catch {
            return false;
          }
        },
        20_000,
        `server 未在 20s 内就绪：\n${output}`,
      );
      // 删掉 startLockSweeper() 调用时这一行会红。
      expect(output).toContain('[sweeper] 已启动');

      // 就绪闸只判「收到任意响应」，于是「真接线下的 /health 200」此前从未被观察：把 `src/app.ts`
      // 两个 stats getter 对调，假 stats 用例照绿、生产探针却盯错扫描器，全套不红。这里补一条：
      // 状态码允许 503（库里可能有过期未回收的锁），但两组 `running` 必须都来自真扫描器。
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      const healthBody = (await health.json()) as {
        lockSweeper?: { running?: boolean };
        orderSweeper?: { running?: boolean };
      };
      expect(healthBody.lockSweeper?.running, JSON.stringify(healthBody)).toBe(true);
      expect(healthBody.orderSweeper?.running, JSON.stringify(healthBody)).toBe(true);

      const seatId = await createSeat('locked');
      const lock = await createLock(seatId, { expiresAt: new Date(Date.now() - 1_000) });

      // 服务端自己的扫描器把这座放回来（本进程的扫描器没起）。
      await waitForSeatStatus(seatId, 'available', 6_000);
      expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
    } finally {
      child.kill('SIGTERM');
      exit = await Promise.race([exited, sleep(5_000).then(() => null)]);
    }

    // 收到 SIGTERM 后必须在 5s 内退出（shutdown 里对扫描器的等待有 3s 上限）。
    expect(exit, `收到 SIGTERM 后进程未在 5s 内退出：\n${output}`).not.toBeNull();

    // 平台中立的三条：进程已终止、端口不再监听、进程确实没了。
    // POSIX 优雅退出是 code=0；Windows 没有真 SIGTERM（kill 即强杀，code=null + signal=SIGTERM），
    // 所以这里断言「终止方式可达」而不是写死 0。
    expect(
      exit?.code === 0 || exit?.signal !== null,
      `退出状态异常：code=${String(exit?.code)} signal=${String(exit?.signal)}`,
    ).toBe(true);
    await waitFor(
      async () => {
        try {
          // 这里只关心「端口还在不在听」：`/health` 在关停中途会因扫描器已停而回 503，
          // 503 也说明进程还在监听，所以判据是「fetch 抛没抛」而不是状态码（Story 3.1）。
          await fetch(`http://127.0.0.1:${port}/health`);
          return false;
        } catch {
          return true;
        }
      },
      2_000,
      'SIGTERM 后端口仍在监听（server.close 没跑到）',
    );

    if (process.platform !== 'win32') {
      // 只有在真有信号投递的平台上，才谈得上「优雅关闭日志 + 0 退出码」。
      expect(output).toContain('正在关闭');
      expect(exit?.code).toBe(0);
    }
  });
});
