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
});

afterAll(async () => {
  // beforeAll 中途失败时 id 可能仍未赋值：不要用 undefined 拼清理条件，避免掩盖真实失败。
  const ids = [showId, emptyShowId, earliestShowId].filter((id): id is number => id !== null);
  if (ids.length > 0) {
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
  it('返回 200', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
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
