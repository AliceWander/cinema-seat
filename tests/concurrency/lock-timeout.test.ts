import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SeatStatus } from '../../src/generated/prisma/enums';
import { lockSeat } from '../../src/seat/lock.service';
import {
  getLockSweeperStats,
  startLockSweeper,
  stopLockSweeper,
  sweepExpiredLocks,
} from '../../src/seat/lock-sweeper';
import { transitionSeat } from '../../src/seat/seat-state';
import { config } from '../../src/shared/config';
import { prisma } from '../../src/shared/db';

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
 * 等扫描器真的卡在「更新 lock 账本」这条语句上。
 * PostgreSQL 里等待行锁的后端会出现在 pg_stat_activity（wait_event_type='Lock'）里，
 * 比固定 sleep 猜时序可靠：用它把「本轮已读完到期集合、还没处理到这一条」的窗口钉死。
 *
 * 返回 `false` 表示**观测不了**（缺 `pg_read_all_stats` 权限、或 Prisma 生成的语句文本变了），
 * 此时调用方应当跳过该用例，而不是把「观测不到」报成「扫描器坏了」。
 * 超时（观测得到、但扫描器确实没卡住）仍然抛错。
 */
async function waitForBlockedLedgerUpdate(timeoutMs = 3_000): Promise<boolean> {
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
          AND query LIKE '%UPDATE%"lock" SET%"released_at"%'
      `;
      waiting = rows[0]?.waiting ?? 0;
    } catch {
      return false;
    }
    if (waiting > 0) return true;
    await sleep(20);
  }
  throw new Error('扫描器未在预期时间内卡在账本更新上');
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
    expect(summary.failed).toBe(0);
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
    expect(summary.failed).toBe(0);
    expect(await seatStatus(seatId)).toBe('available');
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    expect(warn.mock.calls.some((call) => String(call[0]).includes(String(lock.id)))).toBe(true);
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
    expect(warn.mock.calls.some((call) => String(call[0]).includes(String(lock.id)))).toBe(true);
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
    expect(summary.failed).toBe(0);
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    expect(warn.mock.calls.some((call) => String(call[0]).includes('已删除'))).toBe(true);
    expect(await seatStatus(healthySeatId)).toBe('available');
    expect((await lockRow(healthyLock.id))?.releasedAt).not.toBeNull();

    // 下一轮它已不在待回收集合里：孤儿行只清一次账本，不会长期占据批次队首。
    const next = await sweepExpiredLocks({ now });
    expect(next.ledgerOnly).toBe(0);
  });

  it('扫描与取消并发：账本条件更新影响 0 行 → 本轮跳过，不改座位状态', async (ctx) => {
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

    if (!(await waitForBlockedLedgerUpdate())) {
      // 观测不了阻塞（权限 / 语句文本形态）：夹具收拾干净后跳过，不报成失败。
      releaseBlocker();
      await blocker;
      await sweep;
      ctx.skip();
    }

    // 时序前提：检测到阻塞时，扫描器那条事务还没超出 2s 预算 —— 否则下面的断言测的就不是
    // 「取消抢先」而是「事务超时」了。慢机上这条会先红，给出的是准确的原因。
    expect(Date.now() - sweepStartedAt, '阻塞检测超出回收事务 2s 预算，本用例时序不成立').toBeLessThan(
      1_500,
    );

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
    expect(summary.failed).toBe(0);
    expect(await seatStatus(firstSeatId)).toBe('available');
    // B 一行都没被碰：账本是取消方写的，座位仍是 locked。
    expect((await lockRow(secondLock.id))?.releasedAt?.toISOString()).toBe(
      cancelledAt.toISOString(),
    );
    expect(await seatStatus(secondSeatId)).toBe('locked');
  });

  it('扫描与「他人重锁」并发：座位被别人重新锁走后，扫描器不得再动它', async (ctx) => {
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

    if (!(await waitForBlockedLedgerUpdate())) {
      releaseBlocker();
      await blocker;
      await sweep;
      ctx.skip();
    }

    expect(Date.now() - sweepStartedAt, '阻塞检测超出回收事务 2s 预算，本用例时序不成立').toBeLessThan(
      1_500,
    );

    releaseBlocker();
    await blocker;

    // 座位刚回到可选，另一位观众立刻真锁座（走 1.2 的服务，不手工写库）。
    const relocked = await lockSeat(showId, seatId, 'relock-client-0001');
    expect(relocked.seatId).toBe(seatId);

    const summary = await sweep;

    // 扫描器看到的是「账本已被置位」：跳过，座位保持新主人锁着的状态。
    expect(summary.released).toBe(0);
    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBe(0);
    expect(await seatStatus(seatId)).toBe('locked');

    const active = await prisma.lock.findMany({
      where: { seatId, releasedAt: null },
      select: { id: true },
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(relocked.id);
  });

  it('单条回收失败不影响同轮其他锁：卡住的那条超时回滚，其余照常回收', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');

    const stuckSeatId = await createSeat('locked');
    const stuckLock = await createLock(stuckSeatId, { expiresAt: new Date(now.getTime() - 2_000) });
    const healthySeatId = await createSeat('locked');
    const healthyLock = await createLock(healthySeatId, {
      expiresAt: new Date(now.getTime() - 1_000),
    });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });

    // 占住「先到期」那条锁的行，长于回收事务的 2s 预算 → 该条以事务超时失败。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${stuckLock.id} FOR UPDATE`;
      markRowHeld();
      await sleep(2_500);
    });
    await rowHeld;

    // 总预算给足（6s）：卡住的那条要吃掉 ~2.5s，默认 1s 预算会让本轮直接收手，
    // 就测不到「同轮其他锁照常回收」这件事了。
    const summary = await sweepExpiredLocks({ now, budgetMs: 6_000 });
    await blocker;

    expect(summary.failed).toBeGreaterThanOrEqual(1);
    expect(summary.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(healthySeatId)).toBe('available');
    expect((await lockRow(healthyLock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    // 失败那条整条回滚：账本与座位都保持原样，等下一拍重试。
    expect(await seatStatus(stuckSeatId)).toBe('locked');
    expect((await lockRow(stuckLock.id))?.releasedAt).toBeNull();
    expect(warn.mock.calls.some((call) => String(call[0]).includes(String(stuckLock.id)))).toBe(
      true,
    );

    // 下一拍（行锁已释放）把它补上 —— 失败不会把这条锁永久漏掉。
    const retry = await sweepExpiredLocks({ now });
    expect(retry.released).toBeGreaterThanOrEqual(1);
    expect(await seatStatus(stuckSeatId)).toBe('available');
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

  it('总预算用尽即收手：剩余留给下一拍（hasMore 置位）', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const firstSeatId = await createSeat('locked');
    const firstLock = await createLock(firstSeatId, { expiresAt: new Date(now.getTime() - 2_000) });
    const secondSeatId = await createSeat('locked');
    const secondLock = await createLock(secondSeatId, {
      expiresAt: new Date(now.getTime() - 1_000),
    });

    // 预算 0：取到批次后不再启动任何一条，整轮立刻收手。
    const starved = await sweepExpiredLocks({ now, budgetMs: 0 });

    expect(starved.hasMore).toBe(true);
    expect(starved.released).toBe(0);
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
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(Date.now() - 1_000) });

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });

    // 让第一轮卡在行锁上直到事务超时（2s > 1s 周期），必然与下一拍相撞。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "lock" WHERE "id" = ${lock.id} FOR UPDATE`;
      markRowHeld();
      await sleep(2_500);
    });
    await rowHeld;

    const before = getLockSweeperStats();
    startLockSweeper();
    await sleep(4_000);
    const after = getLockSweeperStats();
    await blocker;

    // 确实撞上了（否则「不重叠」是空话），且撞上时选择跳过而不是并发跑。
    expect(after.skippedTicks - before.skippedTicks).toBeGreaterThanOrEqual(1);
    // 慢轮结束后扫描继续推进（不是卡死）。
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
        async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok,
        20_000,
        `server 未在 20s 内就绪：\n${output}`,
      );
      // 删掉 startLockSweeper() 调用时这一行会红。
      expect(output).toContain('[sweeper] 已启动');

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
    if (process.platform !== 'win32') {
      // Windows 没有真 SIGTERM（kill 即强杀），优雅退出码只能在 POSIX 上断言。
      expect(exit?.code).toBe(0);
    }
  });
});
