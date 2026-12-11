import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { toActiveLockList } from '../src/ops/locks.service';
import type { ActiveLockRow } from '../src/seat/lock.queries';
import { prisma } from '../src/shared/db';

/**
 * 持锁监控列表（Story 3.1 / FR-12）—— I/O 矩阵行 1–6。
 *
 * 与其它 HTTP 用例同惯例：`supertest` + `createApp()`，不 `app.listen`。取数走真库、真查询函数，
 * 只把「令牌」当成 external input（`vitest.config.ts` 顶层注入的测试值）。
 */
const app = createApp();

/** 与 `vitest.config.ts` 的默认值一致：**写死字面量**，配置漂移时当场变红（不是拿 config 自比）。 */
const OPERATOR_TOKEN = 'test-operator-token';

/** 矩阵行 1 的字段集（冻结）：没有 `createdAt`（`lock` 表没有该列）、没有 `releasedAt`。 */
const FIELD_SET = [
  'id',
  'showId',
  'seatId',
  'holderId',
  'expiresAt',
  'remainingSeconds',
  'expired',
];

let showId: number | null = null;
let expiredLockId: number | null = null;
let nearLockId: number | null = null;
let farLockId: number | null = null;

const HOLDER = 'demo-holder-ops';
const SECOND = 1000;

beforeAll(async () => {
  const show = await prisma.show.create({
    data: {
      title: '测试场次 · 运营持锁监控',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T15:00:00.000Z'),
      seats: {
        create: [
          { rowLabel: 'A', colLabel: '1' },
          { rowLabel: 'A', colLabel: '2' },
          { rowLabel: 'A', colLabel: '3' },
          { rowLabel: 'A', colLabel: '4' },
        ],
      },
    },
    include: { seats: true },
  });
  showId = show.id;

  // 位次不可依赖（`include` 不保证顺序）：按座号取，避免沿用「数组第几个」这种与库实现耦合的假设。
  const seatIdByCol = new Map(show.seats.map((seat) => [seat.colLabel, seat.id]));
  const seatId = (col: string): number => {
    const id = seatIdByCol.get(col);
    if (id === undefined) throw new Error(`夹具座位缺失：${col}`);
    return id;
  };
  const now = Date.now();

  // 三把未释放的锁：一把已过期（卡死可见形态）、两把仍有效（120s / 180s）。
  // 余量取分钟级而不是「几十秒」：`testTimeout` 也是 30s，满负载串行跑时 30s 的锁可能在断言前到期，
  // 把「未过期」用例变成偶发红（语义没变，只是把墙钟风险从断言窗口里移走）。
  const expired = await prisma.lock.create({
    data: {
      showId: show.id,
      seatId: seatId('1'),
      holderId: HOLDER,
      expiresAt: new Date(now - SECOND),
    },
  });
  expiredLockId = expired.id;

  const near = await prisma.lock.create({
    data: {
      showId: show.id,
      seatId: seatId('2'),
      holderId: HOLDER,
      expiresAt: new Date(now + 120 * SECOND),
    },
  });
  nearLockId = near.id;

  const far = await prisma.lock.create({
    data: {
      showId: show.id,
      seatId: seatId('3'),
      holderId: HOLDER,
      expiresAt: new Date(now + 180 * SECOND),
    },
  });
  farLockId = far.id;

  // 已释放的锁：出现在表里、**不**出现在列表里（`released_at IS NULL` 是唯一入选条件）。
  await prisma.lock.create({
    data: {
      showId: show.id,
      seatId: seatId('4'),
      holderId: HOLDER,
      expiresAt: new Date(now + 240 * SECOND),
      releasedAt: new Date(now),
    },
  });
});

afterAll(async () => {
  if (showId !== null) {
    // 票 / 订单 / 锁对 seat 都没有外键：按「后写的先清」顺序删干净。
    await prisma.ticket.deleteMany({ where: { showId } });
    await prisma.order.deleteMany({ where: { showId } });
    await prisma.lock.deleteMany({ where: { showId } });
    await prisma.seat.deleteMany({ where: { showId } });
    await prisma.show.deleteMany({ where: { id: showId } });
  }
  await prisma.$disconnect();
});

describe('GET /api/ops/locks（矩阵行 1–3）', () => {
  it('带正确令牌：200、按 expiresAt 升序、字段集冻结、过期标 expired、no-store', async () => {
    const response = await request(app)
      .get('/api/ops/locks')
      .set('X-Operator-Token', OPERATOR_TOKEN);

    expect(response.status).toBe(200);

    const body = response.body as {
      total: number;
      locks: {
        id: number;
        showId: number;
        seatId: number;
        holderId: string;
        expiresAt: string;
        remainingSeconds: number;
        expired: boolean;
      }[];
    };

    // 三把未释放的锁；已释放那把不在列表里（本文件自带夹具，只断言本场次的行）。
    const mine = body.locks.filter((lock) => lock.showId === showId);
    expect(mine).toHaveLength(3);
    expect(body.total).toBeGreaterThanOrEqual(3);

    // 升序：最先过期（最可能卡死）排最前。
    expect(mine.map((lock) => lock.id)).toEqual([expiredLockId, nearLockId, farLockId]);
    const times = mine.map((lock) => Date.parse(lock.expiresAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));

    for (const lock of mine) {
      expect(Object.keys(lock).sort()).toEqual([...FIELD_SET].sort());
      expect(lock).not.toHaveProperty('createdAt');
      expect(lock).not.toHaveProperty('releasedAt');
      expect(lock.holderId).toBe(HOLDER);
      // 服务端下发的 ISO 串（不是 Date 的默认格式）。
      expect(lock.expiresAt).toBe(new Date(lock.expiresAt).toISOString());
    }

    // 过期那把：expired=true 且 remainingSeconds ≤ 0（照实给，不钳到 0）。
    const expired = mine.find((lock) => lock.id === expiredLockId);
    expect(expired?.expired).toBe(true);
    expect(expired?.remainingSeconds).toBeLessThanOrEqual(0);

    // 未过期两把：expired=false 且 remainingSeconds > 0（矩阵行 4）。
    for (const lock of mine.filter((row) => row.id !== expiredLockId)) {
      expect(lock.expired).toBe(false);
      expect(lock.remainingSeconds).toBeGreaterThan(0);
    }

    // 明细含全量 holderId：被共享代理缓存住就是发给下一个请求者。
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('缺令牌：403 OPERATOR_UNAUTHORIZED', async () => {
    const response = await request(app).get('/api/ops/locks');

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('OPERATOR_UNAUTHORIZED');
    expect(typeof response.body.error.message).toBe('string');
  });

  it('令牌错误：与「缺令牌」逐字节相同（不泄漏令牌存在性）', async () => {
    const missing = await request(app).get('/api/ops/locks');
    const wrong = await request(app).get('/api/ops/locks').set('X-Operator-Token', 'not-the-token');

    expect(wrong.status).toBe(403);
    expect(wrong.body).toEqual(missing.body);
    expect(wrong.text).toBe(missing.text);

    // 头名大小写由 HTTP 层归一（`X-Operator-Token` 与 `x-operator-token` 等价），但值必须全等：
    // 前缀 / 多加一个字符都不行。
    const prefix = await request(app)
      .get('/api/ops/locks')
      .set('X-Operator-Token', OPERATOR_TOKEN.slice(0, -1));
    expect(prefix.status).toBe(403);
  });

  it('库里没有任何未释放的锁：200 { total: 0, locks: [] }（不是 404）', async () => {
    // 断言是**全库**（`total` 不分场次），所以清理也必须覆盖全库：只删本场次的话，单文件跑或上次
    // 崩溃留下的行会让这条误红。套件是串行（`fileParallelism: false`）且其它文件都会在 afterAll
    // 清自己的行，故这里删「所有未释放的锁」不会踩到谁 —— 依赖的正是「串行」这一条。
    await prisma.lock.deleteMany({ where: { releasedAt: null } });

    const response = await request(app)
      .get('/api/ops/locks')
      .set('X-Operator-Token', OPERATOR_TOKEN);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ total: 0, locks: [] });
  });

  it('未授权时一次 DB 都不碰：缺令牌 / 错令牌 0 次，正确令牌恰 1 次', async () => {
    // 注释里的承诺（「先过令牌闸再取数」）用 spy 钉住：403 路径若能顺带把取数跑掉，
    // 未授权者就多了一个「用响应时间探测库里有没有锁」的通道。
    const listActiveLocks = vi.fn(async () => []);
    const spied = createApp({ listActiveLocks });

    const missing = await request(spied).get('/api/ops/locks');
    expect(missing.status).toBe(403);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(listActiveLocks).not.toHaveBeenCalled();

    const wrong = await request(spied)
      .get('/api/ops/locks')
      .set('X-Operator-Token', 'not-the-token');
    expect(wrong.status).toBe(403);
    expect(listActiveLocks).not.toHaveBeenCalled();

    const ok = await request(spied)
      .get('/api/ops/locks')
      .set('X-Operator-Token', OPERATOR_TOKEN);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ total: 0, locks: [] });
    expect(listActiveLocks).toHaveBeenCalledTimes(1);
  });
});

describe('remainingSeconds / expired 的边界（Design Note 7）', () => {
  const NOW = new Date('2026-12-12T12:00:00.000Z');

  function row(id: number, offsetMs: number): ActiveLockRow {
    return {
      id,
      seatId: id,
      showId: 1,
      holderId: 'h',
      expiresAt: new Date(NOW.getTime() + offsetMs),
    };
  }

  it('剩 500ms 仍算未过期，且 remainingSeconds 至少为 1（裸 floor 会给出 0 + expired=false）', () => {
    const view = toActiveLockList([row(1, 499), row(2, 500), row(3, 1)], NOW);

    for (const lock of view.locks) {
      expect(lock.expired).toBe(false);
      expect(lock.remainingSeconds).toBeGreaterThanOrEqual(1);
      expect(lock.remainingSeconds).toBe(1);
    }
  });

  it('恰好到期（差 0ms）标为过期，remainingSeconds ≤ 0', () => {
    const view = toActiveLockList([row(1, 0)], NOW);

    expect(view.locks[0]?.expired).toBe(true);
    expect(view.locks[0]?.remainingSeconds).toBeLessThanOrEqual(0);
  });

  it('已过期 1.4s 时 remainingSeconds 为 -1（ceil，照实不给假精度）', () => {
    const view = toActiveLockList([row(1, -1400)], NOW);

    expect(view.locks[0]?.expired).toBe(true);
    expect(view.locks[0]?.remainingSeconds).toBe(-1);
  });

  it('total 与 locks 同源（同一个数组的长度，不另发一次 count）', () => {
    const view = toActiveLockList([row(1, 1000), row(2, 2000)], NOW);

    expect(view.total).toBe(2);
    expect(view.total).toBe(view.locks.length);
  });
});
