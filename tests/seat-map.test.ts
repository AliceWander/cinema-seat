import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { prisma } from '../src/shared/db';
import type { SeatStatus } from '../src/generated/prisma/enums';

const app = createApp();

const ROW_LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const COL_LABELS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
const STATUS_PATTERN = /^(available|locked|sold)$/;

function statusOf(rowLabel: string, colLabel: string): SeatStatus {
  const key = `${rowLabel}:${colLabel}`;
  if (key === 'C:5' || key === 'C:6') return 'sold';
  if (key === 'A:12' || key === 'B:3') return 'locked';
  return 'available';
}

let showId: number | null = null;
let emptyShowId: number | null = null;
let earliestShowId: number | null = null;
/** mine 用例专用场次：锁座会改座位状态，不复用「三态座位图」夹具，免得互相污染。 */
let mineShowId: number | null = null;
/** 同一 holder 的另一场次：用来证明 mine 只看本场次。 */
let mineOtherShowId: number | null = null;
/** `pending` 用例专用场次（2.2b）：`mine` 那组用例会把 A1–A4 锁住不放，不能共用座位。 */
let pendingShowId: number | null = null;

const MINE_SEATS = ['1', '2', '3', '4'];

beforeAll(async () => {
  // 比种子场次更早开场、但 id 更大：用于区分「按开场时间」与「按 id」排序。
  const earliestShow = await prisma.show.create({
    data: {
      title: '测试场次 · 最早开场',
      screen: '测试厅',
      startsAt: new Date('2026-12-10T01:00:00.000Z'),
    },
  });
  earliestShowId = earliestShow.id;

  const show = await prisma.show.create({
    data: {
      title: '测试场次 · 三态座位图',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T02:00:00.000Z'),
      seats: {
        create: ROW_LABELS.flatMap((rowLabel) =>
          COL_LABELS.map((colLabel) => ({
            rowLabel,
            colLabel,
            status: statusOf(rowLabel, colLabel),
          })),
        ),
      },
    },
  });
  showId = show.id;

  const emptyShow = await prisma.show.create({
    data: {
      title: '测试场次 · 无座位',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T06:00:00.000Z'),
    },
  });
  emptyShowId = emptyShow.id;

  // mine 夹具：4 个可选座位，测试里经真实锁座接口建立有效锁。
  const mineShow = await prisma.show.create({
    data: {
      title: '测试场次 · mine',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T09:00:00.000Z'),
      seats: {
        create: MINE_SEATS.map((colLabel) => ({ rowLabel: 'A', colLabel })),
      },
    },
  });
  mineShowId = mineShow.id;

  const mineOtherShow = await prisma.show.create({
    data: {
      title: '测试场次 · mine 的另一场',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T11:00:00.000Z'),
      seats: {
        create: [{ rowLabel: 'A', colLabel: '1' }],
      },
    },
  });
  mineOtherShowId = mineOtherShow.id;

  // pending 夹具：另一组可选座位，测试里经真实「锁座 → 下单」链路建立待支付订单。
  const pendingShow = await prisma.show.create({
    data: {
      title: '测试场次 · pending',
      screen: '测试厅',
      startsAt: new Date('2026-12-12T13:00:00.000Z'),
      seats: {
        create: MINE_SEATS.map((colLabel) => ({ rowLabel: 'A', colLabel })),
      },
    },
  });
  pendingShowId = pendingShow.id;
});

afterAll(async () => {
  // beforeAll 中途失败时 id 可能仍未赋值：不要用 undefined 拼清理条件，避免掩盖真实失败。
  const ids = [
    showId,
    emptyShowId,
    earliestShowId,
    mineShowId,
    mineOtherShowId,
    pendingShowId,
  ].filter(
    (id): id is number => id !== null,
  );
  if (ids.length > 0) {
    // 票 / 订单 / 锁 对 seat 都没有外键（账本是历史账本）：按「后写的先清」顺序删干净。
    await prisma.ticket.deleteMany({ where: { showId: { in: ids } } });
    await prisma.order.deleteMany({ where: { showId: { in: ids } } });
    await prisma.lock.deleteMany({ where: { showId: { in: ids } } });
    await prisma.seat.deleteMany({ where: { showId: { in: ids } } });
    await prisma.show.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.$disconnect();
});

describe('GET /api/shows/:showId/seats', () => {
  it('返回整场座位，状态严格属于三枚举且与库一致', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const response = await request(app).get(`/api/shows/${id}/seats`);

    expect(response.status).toBe(200);
    const body = response.body as {
      show: { id: number; title: string; startsAt: string };
      seats: { id: number; rowLabel: string; colLabel: string; status: string }[];
    };

    expect(body.show.id).toBe(id);
    expect(body.seats).toHaveLength(96);

    for (const seat of body.seats) {
      expect(seat.status).toMatch(STATUS_PATTERN);
    }

    // 与数据库实际状态逐座比对（座位状态唯一真相源是 seat.status）。
    const stored = await prisma.seat.findMany({
      where: { showId: id },
      select: { id: true, status: true },
    });
    const storedStatus = new Map(stored.map((seat) => [seat.id, seat.status]));
    for (const seat of body.seats) {
      expect(seat.status).toBe(storedStatus.get(seat.id));
    }

    // 排序：先排号后座号数值（A1..A12,B1..）。
    expect(body.seats[0]).toMatchObject({ rowLabel: 'A', colLabel: '1' });
    expect(body.seats[11]).toMatchObject({ rowLabel: 'A', colLabel: '12' });
    expect(body.seats[12]).toMatchObject({ rowLabel: 'B', colLabel: '1' });
  });

  it('场次不存在返回 404 SHOW_NOT_FOUND', async () => {
    const response = await request(app).get('/api/shows/2147483647/seats');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
  });

  it('showId 非整数返回 400 INVALID_ARGUMENT 且不触达 DB', async () => {
    const spy = vi
      .spyOn(prisma.show, 'findUnique')
      .mockRejectedValue(new Error('DB 不应被触达'));

    try {
      const response = await request(app).get('/api/shows/abc/seats');

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('场次无座位返回 200 与空数组', async () => {
    const response = await request(app).get(`/api/shows/${emptyShowId}/seats`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ seats: [] });
  });

  it('单次聚合查询：一次请求不逐座位查询（N+1）', async () => {
    let seatQueries = 0;
    const forbid = (): never => {
      seatQueries += 1;
      throw new Error('禁止逐座位查询');
    };

    const spies = [
      vi.spyOn(prisma.seat, 'findMany').mockImplementation(forbid),
      vi.spyOn(prisma.seat, 'findUnique').mockImplementation(forbid),
      vi.spyOn(prisma.seat, 'findFirst').mockImplementation(forbid),
    ];

    try {
      const response = await request(app).get(`/api/shows/${showId}/seats`);

      expect(response.status).toBe(200);
      expect(response.body.seats).toHaveLength(96);
      expect(seatQueries).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('查询异常返回 500 INTERNAL_ERROR，且不泄漏原始错误文本', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = vi
      .spyOn(prisma.show, 'findUnique')
      .mockRejectedValue(new Error('secret: relation "seat" does not exist'));

    try {
      const response = await request(app).get(`/api/shows/${showId}/seats`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' },
      });
      expect(JSON.stringify(response.body)).not.toContain('secret');
    } finally {
      spy.mockRestore();
      consoleSpy.mockRestore();
    }
  });

  it('请求体 JSON 解析失败返回 400 INVALID_ARGUMENT，且回固定文案', async () => {
    const response = await request(app)
      .post('/api/shows')
      .set('Content-Type', 'application/json')
      .send('{"title":');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: { code: 'INVALID_ARGUMENT', message: '请求格式错误' },
    });
  });

  it('座位图接口 50 次请求 P95 ≤ 200ms（NFR-3）', async () => {
    for (let i = 0; i < 5; i += 1) {
      await request(app).get(`/api/shows/${showId}/seats`);
    }

    const durations: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const startedAt = performance.now();
      const response = await request(app).get(`/api/shows/${showId}/seats`);
      durations.push(performance.now() - startedAt);
      expect(response.status).toBe(200);
    }

    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    expect(p95).toBeLessThanOrEqual(200);
  });
});

describe('GET /api/shows', () => {
  it('列出场次且 startsAt 为 ISO(UTC) 字符串', async () => {
    const response = await request(app).get('/api/shows');

    expect(response.status).toBe(200);
    const body = response.body as { shows: { id: number; startsAt: string }[] };
    expect(Array.isArray(body.shows)).toBe(true);

    const fixture = body.shows.find((show) => show.id === showId);
    expect(fixture).toBeDefined();
    expect(fixture?.startsAt).toBe('2026-12-12T02:00:00.000Z');
  });

  it('首项是最早开场的场次（页面默认场次由开场时间决定）', async () => {
    const response = await request(app).get('/api/shows');

    expect(response.status).toBe(200);
    const shows = response.body.shows as { id: number; startsAt: string }[];
    const times = shows.map((show) => Date.parse(show.startsAt));

    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(shows[0]?.id).toBe(earliestShowId);
  });
});

describe('GET /health', () => {
  it('返回聚合健康体：本进程未启动扫描器 → degraded/503，body 带两组统计且无持锁明细', async () => {
    // Story 3.1 把 `/health` 从静态 `{ status: 'ok' }` 改成聚合健康：supertest 装配的 app 从没调
    // `startLockSweeper` / `startOrderSweeper`，两 sweeper 恒为 `running=false`，所以这里必然是
    // degraded + 503 —— 这正好证明「失效可见」在探针层成立（判据与形状的细节见 tests/health.test.ts）。
    const response = await request(app).get('/health');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'degraded',
      lockSweeper: { running: false },
      orderSweeper: { running: false },
    });
    expect(typeof response.body.staleExpiredLocks).toBe('number');
    // 探针匿名可读，且不下发任何持锁明细（明细只在 `/api/ops/locks`）。
    expect(JSON.stringify(response.body)).not.toMatch(/holderId|holder_id|seatId|seat_id/);
  });
});

describe('未知路由', () => {
  it('返回 404 且错误体统一为 { error: { code, message } }', async () => {
    const response = await request(app).get('/api/unknown');

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(typeof response.body.error.message).toBe('string');
  });
});

interface MineSeat {
  id: number;
  rowLabel: string;
  colLabel: string;
  status: string;
  mine: boolean;
  /** 2.2b：本人是否有待支付订单覆盖这格（与 `mine` 各答一个问题，见 spec 决策 3）。 */
  pending: boolean;
}

describe('GET /api/shows/:showId/seats · mine（可选 X-Client-Id）', () => {
  // 限购是「同一 holder 全局 4 把」，每个用例换一个 holder，避免名额跨用例泄漏。
  let holderSeq = 0;
  function nextHolder(): string {
    holderSeq += 1;
    return `mine-holder-${String(holderSeq).padStart(3, '0')}`;
  }

  async function seatIdOf(colLabel: string): Promise<number> {
    const id = mineShowId;
    if (id === null) throw new Error('测试夹具未就绪');
    const seat = await prisma.seat.findFirst({
      where: { showId: id, rowLabel: 'A', colLabel },
      select: { id: true },
    });
    if (seat === null) throw new Error(`座位 A${colLabel} 未就绪`);
    return seat.id;
  }

  /** 经真实锁座接口建有效锁：mine 必须由真实锁表行推出，不靠测试造假的 DTO。 */
  async function lockSeatViaHttp(holder: string, colLabel: string): Promise<number> {
    const id = mineShowId;
    if (id === null) throw new Error('测试夹具未就绪');
    const seatId = await seatIdOf(colLabel);
    const response = await request(app)
      .post(`/api/shows/${id}/seats/${seatId}/lock`)
      .set('X-Client-Id', holder);
    expect(response.status).toBe(201);
    return seatId;
  }

  function getSeats(clientId?: string) {
    const request_ = request(app).get(`/api/shows/${mineShowId}/seats`);
    return clientId === undefined ? request_ : request_.set('X-Client-Id', clientId);
  }

  /** 在「另一场次」给同一 holder 建一把锁：mine 只能统计本场次。 */
  async function lockOtherShowSeat(holder: string): Promise<number> {
    const id = mineOtherShowId;
    if (id === null) throw new Error('测试夹具未就绪');
    const seat = await prisma.seat.findFirst({ where: { showId: id }, select: { id: true } });
    if (seat === null) throw new Error('另一场次座位未就绪');

    const response = await request(app)
      .post(`/api/shows/${id}/seats/${seat.id}/lock`)
      .set('X-Client-Id', holder);
    expect(response.status).toBe(201);
    return seat.id;
  }

  it('带本人头：本人 2 把有效锁 mine=true，其余 false，且只发一条按 holder 的查询', async () => {
    const holder = nextHolder();
    await lockSeatViaHttp(holder, '1');
    await lockSeatViaHttp(holder, '2');

    const lockQuery = vi.spyOn(prisma.lock, 'findMany');
    try {
      const response = await getSeats(holder);

      expect(response.status).toBe(200);
      const seats = response.body.seats as MineSeat[];
      expect(seats.every((seat) => typeof seat.mine === 'boolean')).toBe(true);

      const mineLabels = seats
        .filter((seat) => seat.mine)
        .map((seat) => `${seat.rowLabel}${seat.colLabel}`)
        .sort();
      expect(mineLabels).toEqual(['A1', 'A2']);

      // 一条按 holder 的查询（含 select seatId）即可，不做逐座位查询。
      expect(lockQuery).toHaveBeenCalledTimes(1);
    } finally {
      lockQuery.mockRestore();
    }
  });

  it('无头：mine 全 false 且返回 200，也不额外查锁表（1.1 公开读契约不变）', async () => {
    const lockQuery = vi.spyOn(prisma.lock, 'findMany');
    try {
      const response = await getSeats();

      expect(response.status).toBe(200);
      const seats = response.body.seats as MineSeat[];
      expect(seats.length).toBeGreaterThan(0);
      expect(seats.every((seat) => seat.mine === false)).toBe(true);
      expect(lockQuery).not.toHaveBeenCalled();
    } finally {
      lockQuery.mockRestore();
    }
  });

  it('头格式非法：降级匿名，mine 全 false 且仍是 200（不是 400）', async () => {
    const holder = nextHolder();
    await lockSeatViaHttp(holder, '3');

    // 含空格 / 过短 / 超过 64 位：三种形状非法都应降级匿名，而不是 400。
    for (const badHeader of ['bad value', 'short', 'x'.repeat(65)]) {
      const response = await getSeats(badHeader);

      expect(response.status).toBe(200);
      const seats = response.body.seats as MineSeat[];
      expect(seats.every((seat) => seat.mine === false)).toBe(true);
    }
  });

  it('已到期但尚未回收的锁不算 mine（与 1.5 的有效锁同口径）', async () => {
    const id = mineShowId;
    if (id === null) throw new Error('测试夹具未就绪');

    const holder = nextHolder();
    const seat = await prisma.seat.create({
      data: { showId: id, rowLabel: 'Z', colLabel: '1', status: 'locked' },
    });
    await prisma.lock.create({
      data: {
        seatId: seat.id,
        showId: id,
        holderId: holder,
        expiresAt: new Date(Date.now() - 1_000),
      },
    });

    const response = await getSeats(holder);

    expect(response.status).toBe(200);
    const seats = response.body.seats as MineSeat[];
    const viewed = seats.find((item) => item.id === seat.id);
    // 座位仍是 locked（扫描器尚未回收），但「有效锁」已过期，界面不应给取消入口。
    expect(viewed?.status).toBe('locked');
    expect(viewed?.mine).toBe(false);
    expect(seats.every((item) => item.mine === false)).toBe(true);
  });

  it('已释放（releasedAt 置位）的锁不算 mine', async () => {
    const holder = nextHolder();
    const seatId = await lockSeatViaHttp(holder, '4');

    const cancelled = await request(app)
      .delete(`/api/shows/${mineShowId}/seats/${seatId}/lock`)
      .set('X-Client-Id', holder);
    expect(cancelled.status).toBe(200);

    const response = await getSeats(holder);

    expect(response.status).toBe(200);
    const seats = response.body.seats as MineSeat[];
    expect(seats.find((item) => item.id === seatId)?.status).toBe('available');
    expect(seats.every((item) => item.mine === false)).toBe(true);

    // 账本行仍在（只置了 released_at）：判定看的是「未释放且未到期」，不是「有没有行」。
    const rows = await prisma.lock.findMany({ where: { seatId }, select: { releasedAt: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.releasedAt).not.toBeNull();
  });

  it('同一 holder 在另一场次的锁，不会让本场次座位 mine=true', async () => {
    const holder = nextHolder();
    await lockOtherShowSeat(holder);

    const response = await getSeats(holder);

    expect(response.status).toBe(200);
    const seats = response.body.seats as MineSeat[];
    expect(seats.every((item) => item.mine === false)).toBe(true);
  });

  it('座位图响应带 Cache-Control: no-store（mine 随头变化，不能被共享缓存复用）', async () => {
    const response = await getSeats();

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    // 场次列表与身份无关，不加这条（避免把「禁缓存」无谓地扩散到只读公共数据）。
    const shows = await request(app).get('/api/shows');
    expect(shows.headers['cache-control']).not.toBe('no-store');
  });
});

/**
 * Story 2.2b：座位图的 `pending` 标记（本人有待支付订单覆盖这格）。
 *
 * `mine` 与 `pending` 各答一个问题：`mine=true` 才能「取消」，`pending=true` 才能「去支付」。
 * 订单接管时会置位 `lock.released_at`，所以一笔待支付订单的座位必然 `mine=false` ——
 * 这两个字段若能合成一个布尔，这里的第一条断言就没有存在意义了。
 */
describe('GET /api/shows/:showId/seats · pending（2.2b）', () => {
  let holderSeq = 0;
  function nextHolder(): string {
    holderSeq += 1;
    return `pending-holder-${String(holderSeq).padStart(3, '0')}`;
  }

  async function seatIdOf(colLabel: string): Promise<number> {
    const id = pendingShowId;
    if (id === null) throw new Error('测试夹具未就绪');
    const seat = await prisma.seat.findFirst({
      where: { showId: id, rowLabel: 'A', colLabel },
      select: { id: true },
    });
    if (seat === null) throw new Error(`座位 A${colLabel} 未就绪`);
    return seat.id;
  }

  /** 真实链路：锁座 → 下单。`pending` 必须由真实订单行推出，不靠测试造假的 DTO。 */
  async function orderViaHttp(holder: string, colLabel: string): Promise<{ seatId: number; orderId: number }> {
    const id = pendingShowId;
    if (id === null) throw new Error('测试夹具未就绪');
    const seatId = await seatIdOf(colLabel);

    const locked = await request(app)
      .post(`/api/shows/${id}/seats/${seatId}/lock`)
      .set('X-Client-Id', holder);
    expect(locked.status).toBe(201);

    const ordered = await request(app)
      .post(`/api/shows/${id}/seats/${seatId}/orders`)
      .set('X-Client-Id', holder);
    expect(ordered.status).toBe(201);

    return { seatId, orderId: (ordered.body as { order: { id: number } }).order.id };
  }

  function getSeats(clientId?: string) {
    const base = request(app).get(`/api/shows/${pendingShowId}/seats`);
    return clientId === undefined ? base : base.set('X-Client-Id', clientId);
  }

  it('下单后：该座位 pending=true 且 mine=false，座位仍是 locked（接管只换计时人）', async () => {
    const holder = nextHolder();
    const { seatId } = await orderViaHttp(holder, '1');

    const response = await getSeats(holder);

    expect(response.status).toBe(200);
    const seat = (response.body.seats as MineSeat[]).find((item) => item.id === seatId);
    expect(seat).toBeDefined();
    expect(seat?.pending).toBe(true);
    // 关键：锁已由订单接管（released_at 置位），所以「可取消」必须为 false。
    expect(seat?.mine).toBe(false);
    expect(seat?.status).toBe('locked');
  });

  it('同一座位对另一个 holder：pending 全 false（待支付不跨人泄漏）', async () => {
    const owner = nextHolder();
    const stranger = nextHolder();
    await orderViaHttp(owner, '2');

    const response = await getSeats(stranger);

    expect(response.status).toBe(200);
    expect((response.body.seats as MineSeat[]).every((item) => item.pending === false)).toBe(true);
  });

  it('fail 回调关单后：pending 变回 false，座位回到 available', async () => {
    const holder = nextHolder();
    const { seatId, orderId } = await orderViaHttp(holder, '3');

    const settled = await request(app)
      .post('/api/payments/callback')
      .send({ orderId, result: 'fail' });
    expect(settled.status).toBe(200);

    const response = await getSeats(holder);
    const seat = (response.body.seats as MineSeat[]).find((item) => item.id === seatId);
    expect(seat?.pending).toBe(false);
    expect(seat?.status).toBe('available');
  });

  it('窗口已过但订单仍 pending：pending 保持 true（状态是唯一真相，不看时间）', async () => {
    const holder = nextHolder();
    const { seatId, orderId } = await orderViaHttp(holder, '4');

    // 只把窗口推到过去，不动状态：等价于「扫描器还没轮到它」。`settlePayment` 只判状态，
    // 所以这笔订单此刻**仍然付得成** —— 界面若按时间把它抹掉，就会显示成「他人锁定」。
    await prisma.order.update({
      where: { id: orderId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const response = await getSeats(holder);
    const seat = (response.body.seats as MineSeat[]).find((item) => item.id === seatId);
    expect(seat?.pending).toBe(true);
  });

  it('匿名请求：pending 全 false，且不查订单表（省一次固定查询）', async () => {
    const orderQuery = vi.spyOn(prisma.order, 'findMany');
    try {
      const response = await getSeats();

      expect(response.status).toBe(200);
      const seats = response.body.seats as MineSeat[];
      expect(seats.length).toBeGreaterThan(0);
      expect(seats.every((seat) => seat.pending === false)).toBe(true);
      expect(orderQuery).not.toHaveBeenCalled();
    } finally {
      orderQuery.mockRestore();
    }
  });
});
