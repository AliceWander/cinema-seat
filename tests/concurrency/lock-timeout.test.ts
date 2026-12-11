import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SeatStatus } from '../../src/generated/prisma/enums';
import {
  getLockSweeperStats,
  startLockSweeper,
  stopLockSweeper,
  sweepExpiredLocks,
} from '../../src/seat/lock-sweeper';
import { config } from '../../src/shared/config';
import { prisma } from '../../src/shared/db';

/**
 * FR-3 / NFR-2：锁到期后的回收。
 *
 * 全部打真库（AGENTS.md 禁止 mock DB / SQLite 顶替）。时效断言**不靠真实等待 120s**：
 * - `sweepExpiredLocks({ now })` 的 `now` 可注入 —— 造「已到期 / 未到期」只需给不同的 Date；
 * - 需要验证「扫描周期」本身的两条用例才真跑定时器，等待量级是 1–4s（一个扫描周期），
 *   并且用轮询 + 上下界断言，而不是 `sleep(120000)`。
 */

const SWEEP_INTERVAL_MS = config.lockSweepIntervalMs;

let showId: number;
let seatSeq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 */
async function waitForBlockedLedgerUpdate(timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS "waiting"
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query LIKE '%UPDATE%"lock" SET%"released_at"%'
    `;
    if ((rows[0]?.waiting ?? 0) > 0) return;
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

    expect(summary).toEqual({ scanned: 1, released: 1, ledgerOnly: 0, skipped: 0, failed: 0 });
    expect(await seatStatus(seatId)).toBe('available');
    // released_at 必须等于扫描用的 now（应用时钟），而不是库时间。
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
  });

  it('未到期：连扫 10 轮座位仍 locked、账本 released_at 仍为空', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('locked');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() + 60_000) });

    for (let round = 0; round < 10; round += 1) {
      const summary = await sweepExpiredLocks({ now });
      expect(summary.scanned).toBe(0);
      expect(summary.released).toBe(0);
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

    const summary = await sweepExpiredLocks({ now });

    expect(summary.scanned).toBe(0);
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(cancelledAt.toISOString());
    expect(await seatStatus(seatId)).toBe('available');
  });

  it('孤儿锁（座位 available 却挂着到期锁）：只清账本，不调状态机，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('available');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now });

    expect(summary).toMatchObject({ scanned: 1, released: 0, ledgerOnly: 1, failed: 0 });
    expect(await seatStatus(seatId)).toBe('available');
    expect((await lockRow(lock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes(String(lock.id))),
    ).toBe(true);
  });

  it('已售座位挂到期锁：只清账本，seat.status 保持 sold，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const now = new Date('2026-12-11T10:00:00.000Z');
    const seatId = await createSeat('sold');
    const lock = await createLock(seatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now });

    expect(summary).toMatchObject({ scanned: 1, released: 0, ledgerOnly: 1 });
    expect(await seatStatus(seatId)).toBe('sold');
    expect((await lockRow(lock.id))?.releasedAt).not.toBeNull();
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes(String(lock.id))),
    ).toBe(true);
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

    const sweep = sweepExpiredLocks({ now });
    await waitForBlockedLedgerUpdate();

    // 「取消」抢先：把 B 的账本置位并提交（座位状态由取消方决定，这里保持 locked）。
    await prisma.lock.update({
      where: { id: secondLock.id },
      data: { releasedAt: cancelledAt },
    });
    releaseBlocker();
    await blocker;

    const summary = await sweep;

    expect(summary).toMatchObject({ scanned: 2, released: 1, skipped: 1, failed: 0 });
    expect(await seatStatus(firstSeatId)).toBe('available');
    // B 一行都没被碰：账本是取消方写的，座位仍是 locked。
    expect((await lockRow(secondLock.id))?.releasedAt?.toISOString()).toBe(
      cancelledAt.toISOString(),
    );
    expect(await seatStatus(secondSeatId)).toBe('locked');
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

    const summary = await sweepExpiredLocks({ now });
    await blocker;

    expect(summary).toMatchObject({ scanned: 2, released: 1, failed: 1 });
    expect(await seatStatus(healthySeatId)).toBe('available');
    expect((await lockRow(healthyLock.id))?.releasedAt?.toISOString()).toBe(now.toISOString());
    // 失败那条整条回滚：账本与座位都保持原样，等下一拍重试。
    expect(await seatStatus(stuckSeatId)).toBe('locked');
    expect((await lockRow(stuckLock.id))?.releasedAt).toBeNull();
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes(String(stuckLock.id))),
    ).toBe(true);

    // 下一拍（行锁已释放）把它补上 —— 失败不会把这条锁永久漏掉。
    const retry = await sweepExpiredLocks({ now });
    expect(retry.released).toBe(1);
    expect(await seatStatus(stuckSeatId)).toBe('available');
  });

  it('limit 截断本轮：只处理最先到期的那几条', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const firstSeatId = await createSeat('locked');
    await createLock(firstSeatId, { expiresAt: new Date(now.getTime() - 3_000) });
    const secondSeatId = await createSeat('locked');
    await createLock(secondSeatId, { expiresAt: new Date(now.getTime() - 1_000) });

    const summary = await sweepExpiredLocks({ now, limit: 1 });

    expect(summary).toMatchObject({ scanned: 1, released: 1 });
    expect(await seatStatus(firstSeatId)).toBe('available');
    expect(await seatStatus(secondSeatId)).toBe('locked');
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

    expect(summary).toMatchObject({ scanned: 1, released: 1 });
    expect(await seatStatus(targetSeatId)).toBe('available');
    expect(await seatStatus(otherLockedSeatId)).toBe('locked');
    expect(await seatStatus(freeSeatId)).toBe('available');
    expect(await seatStatus(soldSeatId)).toBe('sold');
    expect((await lockRow(otherLock.id))?.releasedAt).toBeNull();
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
  });

  it('整轮扫描失败：warn 后进程不退出，下一拍用恢复的时钟继续回收', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seatId = await createSeat('locked');
    await createLock(seatId, { expiresAt: new Date(Date.now() - 60_000) });

    // 坏时钟 → Prisma 绑定参数直接抛错，等价于「这一轮查不到可信的到期集合」。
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
});
