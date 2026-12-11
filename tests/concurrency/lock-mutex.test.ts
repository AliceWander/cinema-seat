import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/shared/db';

/**
 * NFR-1 / SM-1 / FR-2：对同一座位并发 N=100 个锁座请求，恰 1 个 201、其余 409，
 * 且数据库中该座位的有效持锁记录数 == 1、seat.status='locked'。
 *
 * 这里刻意不用进程内任何互斥：互斥只发生在数据库（条件更新 + 行锁 + 偏唯一索引）。
 */
const app = createApp();
const CONCURRENCY = 100;

let showId: number | null = null;
let seatId: number | null = null;

beforeAll(async () => {
  const show = await prisma.show.create({
    data: { title: '测试场次 · 并发抢座', screen: '测试厅', startsAt: new Date('2027-08-01T02:00:00.000Z') },
  });
  showId = show.id;

  const seat = await prisma.seat.create({
    data: { showId: show.id, rowLabel: 'A', colLabel: '1', status: 'available' },
  });
  seatId = seat.id;

  // 旁证座位：整场只有目标座位时，「其余座位仍 available」这类断言近乎恒真。
  // 让并发请求有可能误伤邻座，断言才有信息量。
  await prisma.seat.createMany({
    data: [
      { showId: show.id, rowLabel: 'A', colLabel: '2', status: 'available' },
      { showId: show.id, rowLabel: 'A', colLabel: '3', status: 'available' },
      { showId: show.id, rowLabel: 'B', colLabel: '1', status: 'available' },
      { showId: show.id, rowLabel: 'B', colLabel: '2', status: 'sold' },
    ],
  });
});

afterAll(async () => {
  const ids = [showId].filter((id): id is number => id !== null);
  if (ids.length > 0) {
    await prisma.lock.deleteMany({ where: { showId: { in: ids } } });
    await prisma.seat.deleteMany({ where: { showId: { in: ids } } });
    await prisma.show.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.$disconnect();
});

describe('并发锁座互斥', () => {
  it('100 个并发请求恰 1 个成功，其余 409，有效锁记录数 == 1', async () => {
    const targetShowId = showId;
    const targetSeatId = seatId;
    if (targetShowId === null || targetSeatId === null) throw new Error('测试夹具未就绪');

    // 每个请求一个独立 holder（模拟 100 个不同浏览器），避免把「同一 holder 重复锁」混进来。
    const responses = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, index) =>
        request(app)
          .post(`/api/shows/${targetShowId}/seats/${targetSeatId}/lock`)
          .set('X-Client-Id', `concurrent-client-${String(index).padStart(4, '0')}`),
      ),
    );

    const succeeded = responses.filter((response) => response.status === 201);
    const conflicted = responses.filter((response) => response.status === 409);
    const unexpected = responses.filter(
      (response) => response.status !== 201 && response.status !== 409,
    );

    expect(
      unexpected.map((response) => `${response.status} ${JSON.stringify(response.body)}`),
    ).toEqual([]);
    expect(succeeded).toHaveLength(1);
    expect(conflicted).toHaveLength(CONCURRENCY - 1);

    // 赢家的持锁窗口必须是「赢了之后」满额的 120s，不能把排队等行锁的时间算进去。
    // 100 并发下排队可达数百毫秒，若 expiresAt 在事务外计算，这里会明显掉到 115s 以下。
    const winnerExpiresAt = Date.parse(
      (succeeded[0]?.body as { lock: { expiresAt: string } }).lock.expiresAt,
    );
    const winnerWindowMs = winnerExpiresAt - Date.now();
    expect(winnerWindowMs).toBeGreaterThanOrEqual(115_000);
    expect(winnerWindowMs).toBeLessThanOrEqual(120_000);

    // 409 必须是稳定契约，不能是 500 冒充冲突。
    for (const response of conflicted) {
      expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    }

    // 有效持锁记录数 == 1（偏唯一索引的物理保证），且属于唯一的赢家。
    const activeLocks = await prisma.lock.findMany({
      where: { seatId: targetSeatId, releasedAt: null },
      select: { id: true, holderId: true },
    });
    expect(activeLocks).toHaveLength(1);
    expect(activeLocks[0]?.id).toBe((succeeded[0]?.body as { lock: { id: number } }).lock.id);

    const seat = await prisma.seat.findUnique({
      where: { id: targetSeatId },
      select: { status: true },
    });
    expect(seat?.status).toBe('locked');

    // 历史锁记录也不该出现第二条：loser 一个都没写进去。
    expect(await prisma.lock.count({ where: { seatId: targetSeatId } })).toBe(1);
  });

  it('并发结束后只有目标座变为 locked，邻座按夹具原状（未被误伤）', async () => {
    const targetShowId = showId;
    const targetSeatId = seatId;
    if (targetShowId === null || targetSeatId === null) throw new Error('测试夹具未就绪');

    const response = await request(app).get(`/api/shows/${targetShowId}/seats`);

    expect(response.status).toBe(200);
    const seats = response.body.seats as { id: number; rowLabel: string; status: string }[];

    // 只应有 1 座 locked，且就是目标座；A2/A3/B1 仍 available，B2 仍 sold。
    expect(seats.filter((seat) => seat.status === 'locked')).toHaveLength(1);
    expect(seats.find((seat) => seat.status === 'locked')?.id).toBe(targetSeatId);

    const stored = await prisma.seat.findMany({
      where: { showId: targetShowId },
      select: { rowLabel: true, colLabel: true, status: true },
    });
    const statusOf = (row: string, col: string): string | undefined =>
      stored.find((seat) => seat.rowLabel === row && seat.colLabel === col)?.status;

    expect(statusOf('A', '1')).toBe('locked');
    expect(statusOf('A', '2')).toBe('available');
    expect(statusOf('A', '3')).toBe('available');
    expect(statusOf('B', '1')).toBe('available');
    expect(statusOf('B', '2')).toBe('sold');
    expect(stored.filter((seat) => seat.status === 'locked')).toHaveLength(1);
  });
});
