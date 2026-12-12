import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { Prisma } from '../src/generated/prisma/client';
import { transitionSeat, type SeatTransition } from '../src/seat/seat-state';
import { config } from '../src/shared/config';
import { prisma } from '../src/shared/db';

/**
 * 1.2 锁座的 I/O 矩阵（spec-1-2-seat-lock-mutex 的六行 + 状态机不变量）。
 * 所有断言都打真库：互斥只由 DB 判定，mock 掉 DB 就什么也没验证。
 */
const app = createApp();

/**
 * 每个用例换一对全新的 holder（1.5 起「同一 holder 最多 4 把有效锁」是全局口径，FR-5）。
 *
 * 本文件大量用例都会把锁留着不取消（锁座矩阵里成功的那些、P95 预热等）。既然名额是**跨用例累积**的，
 * 复用同一对常量会让前面的用例先把名额占满，后面任何新增的锁座用例都会莫名 409
 * `LOCK_LIMIT_EXCEEDED`（那是限购在生效，不是锁座逻辑回归）。
 * 同一用例内多次调用仍共用同一个 holder —— 「同一 holder 重复锁同座」那条正依赖这点。
 */
let CLIENT_A = 'lock-test-a01';
let CLIENT_B = 'lock-test-b01';
let holderSeq = 1;

beforeEach(() => {
  holderSeq += 1;
  const suffix = String(holderSeq).padStart(2, '0');
  CLIENT_A = `lock-test-a${suffix}`;
  CLIENT_B = `lock-test-b${suffix}`;
});

let showId: number | null = null;
let otherShowId: number | null = null;

const seatIds: Record<string, number> = {};

async function makeSeat(
  targetShowId: number,
  rowLabel: string,
  colLabel: string,
  status: 'available' | 'locked' | 'sold',
): Promise<number> {
  const seat = await prisma.seat.create({ data: { showId: targetShowId, rowLabel, colLabel, status } });
  return seat.id;
}

function postLock(targetShowId: number, seatId: number, clientId: string | null = CLIENT_A) {
  const request_ = request(app).post(`/api/shows/${targetShowId}/seats/${seatId}/lock`);
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

beforeAll(async () => {
  const show = await prisma.show.create({
    data: { title: '测试场次 · 锁座矩阵', screen: '测试厅', startsAt: new Date('2027-07-01T02:00:00.000Z') },
  });
  showId = show.id;

  const other = await prisma.show.create({
    data: { title: '测试场次 · 另一场', screen: '测试厅', startsAt: new Date('2027-07-01T05:00:00.000Z') },
  });
  otherShowId = other.id;

  seatIds.available = await makeSeat(show.id, 'A', '1', 'available');
  seatIds.availableRepeat = await makeSeat(show.id, 'A', '2', 'available');
  seatIds.lockedWithoutRecord = await makeSeat(show.id, 'A', '3', 'locked');
  seatIds.sold = await makeSeat(show.id, 'A', '4', 'sold');
  seatIds.foreignShow = await makeSeat(other.id, 'B', '1', 'available');
});

afterAll(async () => {
  const showIds = [showId, otherShowId].filter((id): id is number => id !== null);
  if (showIds.length > 0) {
    // lock 没有指向 seat 的外键（账本对座位无级联语义），所以先清锁再清座。
    await prisma.lock.deleteMany({ where: { showId: { in: showIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: showIds } } });
    await prisma.show.deleteMany({ where: { id: { in: showIds } } });
  }
  await prisma.$disconnect();
});

describe('POST /api/shows/:showId/seats/:seatId/lock', () => {
  it('锁可选座位返回 201，座位转 locked 且新增 1 条有效锁', async () => {
    const id = showId;
    const seatId = seatIds.available;
    if (id === null || seatId === null) throw new Error('测试夹具未就绪');

    const response = await postLock(id, seatId);

    expect(response.status).toBe(201);
    const body = response.body as { lock: { id: number; seatId: number; expiresAt: string } };

    // 响应体只有 lock.id / seatId / expiresAt —— 座位图 DTO 不加字段（无 lockedUntil）。
    expect(Object.keys(body)).toEqual(['lock']);
    expect(Object.keys(body.lock).sort()).toEqual(['expiresAt', 'id', 'seatId']);
    expect(body.lock.seatId).toBe(seatId);

    // expiresAt = now + TTL（ADR-2 的 120s 只在 config 里定义）。
    const ttlMs = Date.parse(body.lock.expiresAt) - Date.now();
    expect(ttlMs).toBeGreaterThan((config.lockTtlSeconds - 5) * 1000);
    expect(ttlMs).toBeLessThanOrEqual(config.lockTtlSeconds * 1000);

    const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    expect(seat?.status).toBe('locked');

    const activeLocks = await prisma.lock.findMany({
      where: { seatId, releasedAt: null },
      select: { id: true, holderId: true, expiresAt: true },
    });
    expect(activeLocks).toHaveLength(1);
    expect(activeLocks[0]?.id).toBe(body.lock.id);
    expect(activeLocks[0]?.holderId).toBe(CLIENT_A);

    // 座位图接口（前端轮询读的就是它）必须立刻看到该座变灰。
    const seatMap = await request(app).get(`/api/shows/${id}/seats`);
    expect(seatMap.status).toBe(200);
    const lockedSeat = (seatMap.body.seats as { id: number; status: string }[]).find(
      (item) => item.id === seatId,
    );
    expect(lockedSeat?.status).toBe('locked');
  });

  it('同一 holder 重复锁同座返回 409，且不新增锁记录、不改状态', async () => {
    const id = showId;
    const seatId = seatIds.availableRepeat;
    if (id === null || seatId === null) throw new Error('测试夹具未就绪');

    const first = await postLock(id, seatId);
    expect(first.status).toBe(201);

    const second = await postLock(id, seatId, CLIENT_A);
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });

    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
    const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    expect(seat?.status).toBe('locked');
  });

  it('座位已锁（含种子态「locked 但无锁记录」）返回 409 且不写锁', async () => {
    const id = showId;
    const seatId = seatIds.lockedWithoutRecord;
    if (id === null || seatId === null) throw new Error('测试夹具未就绪');

    // 1.1 的种子数据就是这种态：座位 locked，但账本里没有锁记录。照旧不可选，也不修数据。
    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);

    const response = await postLock(id, seatId, CLIENT_B);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    // 文案要能区分「已被他人锁」与「已售」，前端不必猜。
    expect(response.body.error.message).toMatch(/已被他人锁定/);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
    const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    expect(seat?.status).toBe('locked');
  });

  it('座位已售返回 409，文案与「已锁」不同，且不写锁', async () => {
    const id = showId;
    const seatId = seatIds.sold;
    if (id === null || seatId === null) throw new Error('测试夹具未就绪');

    const response = await postLock(id, seatId);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/已售出/);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
    const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    expect(seat?.status).toBe('sold');
  });

  it('座位属于另一场次时返回 404 SEAT_NOT_FOUND，且不写任何行', async () => {
    const id = showId;
    const foreignSeatId = seatIds.foreignShow;
    if (id === null || foreignSeatId === null) throw new Error('测试夹具未就绪');

    const response = await postLock(id, foreignSeatId);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });

    expect(await prisma.lock.count({ where: { seatId: foreignSeatId } })).toBe(0);
    const seat = await prisma.seat.findUnique({
      where: { id: foreignSeatId },
      select: { status: true },
    });
    expect(seat?.status).toBe('available');
  });

  it('座位不存在返回 404 SEAT_NOT_FOUND', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const response = await postLock(id, 2_147_483_647);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });
  });

  it('缺 X-Client-Id 返回 400 且完全不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    // 现场建一个可选座位：复用已被前面用例锁掉的座位，会让「可选座位 + 400」这层语义失效。
    const seat = await prisma.seat.create({
      data: { showId: id, rowLabel: 'H', colLabel: '1', status: 'available' },
    });

    // 锁座的 DB 入口只有 prisma.$transaction（service 在事务内做条件更新 + 插锁）；
    // 监视它才是「不触达 DB」的真断言 —— 监视 tx.seat 是监视不到事务客户端的。
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await postLock(id, seat.id, null);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    const stored = await prisma.seat.findUnique({ where: { id: seat.id }, select: { status: true } });
    expect(stored?.status).toBe('available');
  });

  it('X-Client-Id 形状非法（太短 / 含空格 / 超长）返回 400', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seat = await prisma.seat.create({
      data: { showId: id, rowLabel: 'H', colLabel: '2', status: 'available' },
    });

    for (const clientId of ['short', 'bad client id', 'x'.repeat(65)]) {
      const response = await postLock(id, seat.id, clientId);
      expect(response.status, clientId).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }

    // 400 不该有任何副作用：座位仍可选、锁表没有新行。
    const stored = await prisma.seat.findUnique({ where: { id: seat.id }, select: { status: true } });
    expect(stored?.status).toBe('available');
    expect(await prisma.lock.count({ where: { seatId: seat.id } })).toBe(0);
  });

  it('seatId 非整数返回 400 且不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await request(app)
        .post(`/api/shows/${id}/seats/abc/lock`)
        .set('X-Client-Id', CLIENT_A);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('showId 非整数返回 400 且不触达 DB', async () => {
    const seatId = seatIds.available;
    if (seatId === null) throw new Error('测试夹具未就绪');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await request(app)
        .post(`/api/shows/abc/seats/${seatId}/lock`)
        .set('X-Client-Id', CLIENT_A);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('数据不一致（座位 available 却已有有效锁）返回 409，且座位仍可售、锁数仍为 1', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    // 造一个只有 1.1 那种「账本与状态分叉」才会出现的态：状态是 available，账本已有有效锁。
    const seat = await prisma.seat.create({
      data: { showId: id, rowLabel: 'V', colLabel: '1', status: 'available' },
    });
    await prisma.lock.create({
      data: {
        seatId: seat.id,
        showId: id,
        holderId: CLIENT_B,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const response = await postLock(id, seat.id, CLIENT_A);

    // 条件更新赢下了（1 行），但插锁撞偏唯一索引（P2002）→ 整事务回滚 → 409。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });

    const stored = await prisma.seat.findUnique({ where: { id: seat.id }, select: { status: true } });
    expect(stored?.status).toBe('available'); // 不能留「座位锁死、赢家却不是自己」
    expect(await prisma.lock.count({ where: { seatId: seat.id, releasedAt: null } })).toBe(1);
  });

  it('偏唯一索引物理拒绝同座第二条有效锁（NFR-1 兜底）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    // 自己造一个干净座位：先有一条有效锁，再插第二条必须被偏唯一索引拒绝。
    const seat = await prisma.seat.create({
      data: { showId: id, rowLabel: 'U', colLabel: '1', status: 'locked' },
    });
    await prisma.lock.create({
      data: { seatId: seat.id, showId: id, holderId: CLIENT_A, expiresAt: new Date(Date.now() + 60_000) },
    });

    // 必须精确到 P2002（唯一约束冲突）：任何别的异常（连接错、SQL 语法错）都不该冒充「索引兜底生效」。
    const rejection = await prisma.lock
      .create({
        data: {
          seatId: seat.id,
          showId: id,
          holderId: CLIENT_B,
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(rejection).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((rejection as Prisma.PrismaClientKnownRequestError).code).toBe('P2002');

    expect(await prisma.lock.count({ where: { seatId: seat.id, releasedAt: null } })).toBe(1);

    // 释放旧锁之后同一座位可以再持锁（索引是偏的，不是全量唯一）。
    await prisma.lock.updateMany({ where: { seatId: seat.id }, data: { releasedAt: new Date() } });
    await expect(
      prisma.lock.create({
        data: { seatId: seat.id, showId: id, holderId: CLIENT_B, expiresAt: new Date(Date.now() + 60_000) },
      }),
    ).resolves.toBeDefined();
  });

  it('50 个不同可选座位顺序锁座，P95 ≤ 300ms（NFR-3）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seats = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        prisma.seat.create({
          data: {
            showId: id,
            rowLabel: `P${index}`,
            colLabel: '1',
            status: 'available',
          },
        }),
      ),
    );

    // 预热一次（连接池 + 查询计划），预热座不复用，免得把它锁掉影响下面的计时循环。
    const warmup = await prisma.seat.create({
      data: { showId: id, rowLabel: 'PW', colLabel: '1', status: 'available' },
    });
    await postLock(id, warmup.id, CLIENT_A);

    const durations: number[] = [];
    for (const [index, seat] of seats.entries()) {
      const startedAt = performance.now();
      const response = await postLock(id, seat.id, `perf-client-${index}`);
      durations.push(performance.now() - startedAt);
      expect(response.status).toBe(201);
    }

    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    expect(p95).toBeLessThanOrEqual(300);
  });
});

describe('transitionSeat：座位状态机唯一入口', () => {
  it('白名单外的跃迁在触达 DB 之前被拒，座位状态不变', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id, 'T', '1', 'available');

    // 假的事务客户端：只认 updateMany，且一旦被调用就谎报「影响了 1 行」。
    // 白名单若失效，跃迁会被判成功 —— 用例即红。
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = { seat: { updateMany } } as unknown as Prisma.TransactionClient;

    const rejected: ReadonlyArray<Pick<SeatTransition, 'from' | 'to'>> = [
      { from: 'available', to: 'sold' }, // 不经持锁直接售卖（FR-5 明文举例）
      { from: 'available', to: 'available' }, // from === to
      // 3.2 之后 `sold → available` 是白名单内的跃迁（作废未开场的票），改用另一条仍非法的边。
      { from: 'sold', to: 'locked' },
      { from: 'locked', to: 'locked' },
    ];

    for (const { from, to } of rejected) {
      await expect(transitionSeat(tx, { seatId, showId: id, from, to })).resolves.toBe(false);
    }
    expect(updateMany).not.toHaveBeenCalled();

    const stored = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    expect(stored?.status).toBe('available');
  });

  it('白名单内的跃迁由 DB 判定：影响行数 == 1 才算成功', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const toSold = await makeSeat(id, 'T', '2', 'locked');
    const toAvailable = await makeSeat(id, 'T', '3', 'locked');
    const move = (seatId: number, from: SeatTransition['from'], to: SeatTransition['to']): Promise<boolean> =>
      prisma.$transaction((client) => transitionSeat(client, { seatId, showId: id, from, to }));

    await expect(move(toSold, 'locked', 'sold')).resolves.toBe(true);
    await expect(move(toAvailable, 'locked', 'available')).resolves.toBe(true);

    const seats = await prisma.seat.findMany({
      where: { id: { in: [toSold, toAvailable] } },
      select: { id: true, status: true },
    });
    expect(seats.find((seat) => seat.id === toSold)?.status).toBe('sold');
    expect(seats.find((seat) => seat.id === toAvailable)?.status).toBe('available');

    // 过了白名单、但库里状态已不符（并发败者 / 状态已变）：条件更新影响 0 行 → false。
    await expect(move(toSold, 'locked', 'sold')).resolves.toBe(false);
  });

  it('Story 3.2：`sold → available` 是白名单内的跃迁（只有作废未开场的票会用它）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const voided = await makeSeat(id, 'T', '4', 'sold');
    const moved = await prisma.$transaction((client) =>
      transitionSeat(client, { seatId: voided, showId: id, from: 'sold', to: 'available' }),
    );
    expect(moved).toBe(true);

    const stored = await prisma.seat.findUnique({ where: { id: voided }, select: { status: true } });
    expect(stored?.status).toBe('available');

    // 反向：座位已不在 sold 时照旧判 false（条件更新影响 0 行），不会把 available 再「释放」一次。
    const again = await prisma.$transaction((client) =>
      transitionSeat(client, { seatId: voided, showId: id, from: 'sold', to: 'available' }),
    );
    expect(again).toBe(false);
  });
});
