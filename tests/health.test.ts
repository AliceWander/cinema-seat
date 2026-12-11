import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrderSweeperStats } from '../src/order/order-sweeper';
import {
  createHealthRouter,
  DEFAULT_STALE_TOLERANCE_MS,
  evaluateHealth,
  type HealthRouterDeps,
} from '../src/ops/health.routes';
import type { LockSweeperStats } from '../src/seat/lock-sweeper';
import { countStaleExpiredLocks } from '../src/seat/lock.queries';
import { createApp } from '../src/app';
import { config } from '../src/shared/config';
import { prisma } from '../src/shared/db';

/**
 * `/health` 聚合健康（Story 3.1：AC4 / AC5）。
 *
 * 判据用例**不启停真定时器、不依赖真库**：假 stats 直连 `createHealthRouter`（决策 3 的「测试注入」，
 * 不为演示加开关）。只有「stale 容差」那组用真库 + 真 `countStaleExpiredLocks`，因为容差的谓词
 * 就住在座位域的查询里，假掉它等于不测。
 */

/** 与两个 sweeper 的 `get*Stats()` 同构；`running=true`、`lastRunAt` 新鲜（相对**调用时刻**）。 */
function sweeperStats(overrides: Partial<LockSweeperStats> = {}): LockSweeperStats {
  return {
    rounds: 12,
    skippedTicks: 0,
    maxConcurrentRounds: 1,
    running: true,
    lastRunAt: new Date(Date.now() - 500),
    lastRunDurationMs: 8,
    ...overrides,
  };
}

/** 假 stats 的最小装配（不经 `createApp`，`/health` 挂在根上便于直连断言）。 */
function healthApp(overrides: Partial<HealthRouterDeps> = {}): express.Express {
  const app = express();
  app.use(
    '/health',
    createHealthRouter({
      getLockSweeperStats: (): LockSweeperStats => sweeperStats(),
      getOrderSweeperStats: (): OrderSweeperStats => sweeperStats(),
      countStaleExpiredLocks: async () => 0,
      ...overrides,
    }),
  );
  return app;
}

/** body 里**不允许**出现的一切明细（`/health` 是匿名探针，明细只在 `/api/ops/locks`）。 */
const DETAIL_PATTERN = /holderId|holder_id|seatId|seat_id|rowLabel|colLabel/;

describe('/health：健康（AC4）', () => {
  it('两扫描器在跑、lastRunAt 新鲜、无 stale 锁：200 + status=ok + 两组统计', async () => {
    const response = await request(healthApp()).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      staleExpiredLocks: 0,
      lockSweeper: {
        running: true,
        rounds: 12,
        skippedTicks: 0,
        lastRunDurationMs: 8,
        maxConcurrentRounds: 1,
      },
      orderSweeper: {
        running: true,
        rounds: 12,
        skippedTicks: 0,
        lastRunDurationMs: 8,
        maxConcurrentRounds: 1,
      },
    });

    // 时间下发 ISO 串（不是 Date 的默认序列化，也不是毫秒数）。
    for (const key of ['lockSweeper', 'orderSweeper'] as const) {
      const lastRunAt = response.body[key].lastRunAt as string;
      expect(lastRunAt).toBe(new Date(lastRunAt).toISOString());
    }

    // 顶层键只有冻结的四个：body 形状是规格的一部分（`reasons` 只进日志）。
    expect(Object.keys(response.body).sort()).toEqual(
      ['lockSweeper', 'orderSweeper', 'staleExpiredLocks', 'status'].sort(),
    );
    // 代理不得复用「降级前」的那份 200。
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('匿名可读，且 body 不含 holderId / 座位号任何明细', async () => {
    const response = await request(healthApp()).get('/health');

    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toMatch(DETAIL_PATTERN);
  });

  it('首轮未完成（running=true 且 lastRunAt=null）判 ok —— 不额外立第四个信号', async () => {
    const response = await request(
      healthApp({ getLockSweeperStats: () => sweeperStats({ lastRunAt: null }) }),
    ).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.lockSweeper).toMatchObject({ running: true, lastRunAt: null });
  });

  it('恰好等于 4 个周期的新鲜度仍判 ok，超过 1ms 即判 degraded（边界的机械证明）', () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    const staleToleranceMs = DEFAULT_STALE_TOLERANCE_MS;

    // 阈值钉在 4 个扫描周期（建议 3：3s 偏紧，一轮慢库跑完 + 下一拍的间隔最坏 ≈3.5s）。
    expect(staleToleranceMs).toBe(4 * config.lockSweepIntervalMs);

    const statsAt = (offsetMs: number): LockSweeperStats =>
      sweeperStats({ lastRunAt: new Date(now.getTime() - offsetMs) });

    const atBoundary = evaluateHealth({
      lockSweeper: statsAt(staleToleranceMs),
      orderSweeper: statsAt(staleToleranceMs),
      staleExpiredLocks: 0,
      now,
      staleToleranceMs,
    });
    expect(atBoundary).toEqual({ status: 'ok', reasons: [] });

    const overBoundary = evaluateHealth({
      lockSweeper: statsAt(staleToleranceMs + 1),
      orderSweeper: statsAt(0),
      staleExpiredLocks: 0,
      now,
      staleToleranceMs,
    });
    expect(overBoundary.status).toBe('degraded');
    expect(overBoundary.reasons).toHaveLength(1);
    expect(overBoundary.reasons[0]).toContain('lockSweeper');
  });
});

describe('/health：degraded（AC5 的三条判据，逐条可分辨）', () => {
  it('① 扫描器停摆（running=false）：503 degraded，对应 sweeper 的 running=false 可见', async () => {
    const response = await request(
      healthApp({ getLockSweeperStats: () => sweeperStats({ running: false }) }),
    ).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    expect(response.body.lockSweeper.running).toBe(false);
    // 另一组仍好：body 能分辨「哪一组坏了」，不是一句整体不健康。
    expect(response.body.orderSweeper.running).toBe(true);
  });

  it('② 卡住不跑（lastRunAt 超过 4 个周期）：503 degraded，body 仍带全部统计', async () => {
    const staleOffset = 4 * config.lockSweepIntervalMs + 1_000;
    const response = await request(
      healthApp({
        getLockSweeperStats: () =>
          sweeperStats({ lastRunAt: new Date(Date.now() - staleOffset) }),
      }),
    ).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    // 「探针要能看到差在哪」：坏的那组 lastRunAt 很旧、rounds 仍在。
    const lastRunAt = Date.parse(response.body.lockSweeper.lastRunAt as string);
    expect(Date.now() - lastRunAt).toBeGreaterThan(4 * config.lockSweepIntervalMs);
    expect(response.body.lockSweeper.rounds).toBe(12);
    expect(response.body.staleExpiredLocks).toBe(0);
  });

  it('③ 到期不回收（stale 锁 > 0）：503 degraded —— 行为坏了但进程活着', async () => {
    const response = await request(
      healthApp({ countStaleExpiredLocks: async () => 2 }),
    ).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    expect(response.body.staleExpiredLocks).toBe(2);
    // 两个扫描器都「正常」却仍 degraded：这一条正是本故事的核心价值。
    expect(response.body.lockSweeper.running).toBe(true);
    expect(response.body.orderSweeper.running).toBe(true);
  });

  it('一好一坏不聚合掩盖：orderSweeper 坏、lockSweeper 好，body 两边分得清', async () => {
    const response = await request(
      healthApp({ getOrderSweeperStats: () => sweeperStats({ running: false }) }),
    ).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    expect(response.body.lockSweeper.running).toBe(true);
    expect(response.body.orderSweeper.running).toBe(false);
  });
});

describe('/health 经 createApp 装配（组合根注入缝）', () => {
  it('createApp(overrides) 取假 stats：HTTP 层可达 200 ok（不启停真定时器）', async () => {
    const app = createApp({
      getLockSweeperStats: () => sweeperStats(),
      getOrderSweeperStats: () => sweeperStats(),
      countStaleExpiredLocks: async () => 0,
    });

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.staleExpiredLocks).toBe(0);
  });
});

/**
 * Design Note 9：「stale 计数失败」不伪装成 degraded，也不吞成 ok —— 探针只判「非 200 即坏」，
 * 500 同样能报警。这两条是判据被冻结为「三个信号」的直接后果，必须有用例钉住，否则
 * 下一次「顺手把异常转成 503」的改动不会被任何断言拦住。
 */
describe('/health：stale 计数失败（不伪装成 degraded，也不吞成 ok）', () => {
  it('查询抛错 → 500（错误响应），body 不是 ok', async () => {
    const app = createApp({
      getLockSweeperStats: () => sweeperStats(),
      getOrderSweeperStats: () => sweeperStats(),
      countStaleExpiredLocks: async () => {
        throw new Error('db down');
      },
    });

    const response = await request(app).get('/health');

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body?.status).not.toBe('ok');
    // 落的是统一错误体（不是 health body）：这才是「没伪装成 degraded」的证据。
    expect(response.body.error?.code).toBe('INTERNAL_ERROR');
  });

  it('查询不返回（连接池被占满）→ 固定预算到点落 500，探针不挂死', async () => {
    const app = createApp({
      getLockSweeperStats: () => sweeperStats(),
      getOrderSweeperStats: () => sweeperStats(),
      // 永不 settle：模拟排在别人的长事务后面拿不到连接。
      countStaleExpiredLocks: () => new Promise<number>(() => undefined),
    });

    const startedAt = Date.now();
    const response = await request(app).get('/health');
    const elapsedMs = Date.now() - startedAt;

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body?.status).not.toBe('ok');
    // 预算 1000ms：留足回包余量，但不该拖到测试自身的 30s 超时。
    expect(elapsedMs).toBeLessThan(5_000);
  });
});

describe('/health 的 stale 容差（真库 + 真 countStaleExpiredLocks）', () => {
  let showId: number | null = null;
  let seatIds: number[] = [];

  beforeAll(async () => {
    const show = await prisma.show.create({
      data: {
        title: '测试场次 · health stale 容差',
        screen: '测试厅',
        startsAt: new Date('2026-12-12T17:00:00.000Z'),
        seats: {
          create: [{ rowLabel: 'A', colLabel: '1' }, { rowLabel: 'A', colLabel: '2' }],
        },
      },
      include: { seats: true },
    });
    showId = show.id;
    seatIds = show.seats.map((seat) => seat.id);
  });

  afterAll(async () => {
    if (showId !== null) {
      await prisma.lock.deleteMany({ where: { showId } });
      await prisma.seat.deleteMany({ where: { showId } });
      await prisma.show.deleteMany({ where: { id: showId } });
    }
    await prisma.$disconnect();
  });

  it('刚到期、未超过 2 个周期：不计入 stale（容差生效，不把每把锁的正常到期打成 503）', async () => {
    if (showId === null) throw new Error('测试夹具未就绪');
    const now = new Date();
    const baseline = await countStaleExpiredLocks(now);

    // 100ms 前到期：距「2 个周期」的判据还有 1.9s 余量，固定时刻断言因此是确定的。
    await prisma.lock.create({
      data: {
        showId,
        seatId: seatIds[0]!,
        holderId: 'health-holder',
        expiresAt: new Date(now.getTime() - 100),
      },
    });
    expect(await countStaleExpiredLocks(now)).toBe(baseline);

    // HTTP 层把基线蒸发掉（库里可能残留别的文件的行）：剩下的 0 就证明「刚到期这把」没被打成 503。
    // 判据用**冻结的 `now`**（创建时的时刻）：这把锁距那个时刻只有 100ms，永远落在 2 个周期的容差内，
    // 断言因此与「请求到底过了多久」无关，不会因为机器慢一点就变红。
    const app = createApp({
      getLockSweeperStats: () => sweeperStats(),
      getOrderSweeperStats: () => sweeperStats(),
      countStaleExpiredLocks: async () =>
        Math.max(0, (await countStaleExpiredLocks(now)) - baseline),
    });
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
    expect(response.body.staleExpiredLocks).toBe(0);
  });

  it('过期超过 2 个周期仍未回收：>0 计入 stale，503 degraded', async () => {
    if (showId === null) throw new Error('测试夹具未就绪');
    const now = new Date();
    const baseline = await countStaleExpiredLocks(now);

    // 5s 前到期：远超 2 个周期（2s），回收扫描器本该在 1s 内把它清掉。
    await prisma.lock.create({
      data: {
        showId,
        seatId: seatIds[1]!,
        holderId: 'health-holder',
        expiresAt: new Date(now.getTime() - 5_000),
      },
    });

    const app = createApp({
      getLockSweeperStats: () => sweeperStats(),
      getOrderSweeperStats: () => sweeperStats(),
      countStaleExpiredLocks: async () =>
        Math.max(0, (await countStaleExpiredLocks(now)) - baseline),
    });
    const response = await request(app).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    expect(response.body.staleExpiredLocks).toBeGreaterThanOrEqual(1);
  });
});
