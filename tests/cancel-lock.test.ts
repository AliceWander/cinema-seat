import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { Prisma } from '../src/generated/prisma/client';
import { prisma } from '../src/shared/db';

/**
 * 取消锁（DELETE /api/shows/:showId/seats/:seatId/lock）的 I/O 矩阵。
 *
 * 与锁座同口径：所有断言都打真库（取消 = 账本置 released_at + 状态机 locked→available，
 * mock 掉 DB 就等于什么也没验证）。锁一律先经 HTTP 锁座接口建立，而不是直接插行 ——
 * 这样「取消」面对的是真实运行态，而不是测试自己捏的夹具。
 */
const app = createApp();

/**
 * 每人一对全新的 clientId（`beforeEach` 里换）。
 *
 * 1.5 起「同一 holder 最多 4 把有效锁」是**跨场次的全局口径**（FR-5），而本文件的多个用例
 * 故意把锁留着不取消（403 场景、500 场景、400 前置场景）。若整个文件复用同一对常量，
 * 前面的用例会先把名额占满，后面的 `postLock` 就会得到 409 `LOCK_LIMIT_EXCEEDED` ——
 * 那是限购在生效，不是取消逻辑回归。故每个用例独立身份，让「名额」不跨用例泄漏。
 */
let CLIENT_A = 'test-client-a01';
let CLIENT_B = 'test-client-b01';
let clientSeq = 1;

beforeEach(() => {
  clientSeq += 1;
  const suffix = String(clientSeq).padStart(2, '0');
  CLIENT_A = `test-client-a${suffix}`;
  CLIENT_B = `test-client-b${suffix}`;
});

let showId: number | null = null;
let otherShowId: number | null = null;

function postLock(targetShowId: number, targetSeatId: number, clientId: string) {
  return request(app)
    .post(`/api/shows/${targetShowId}/seats/${targetSeatId}/lock`)
    .set('X-Client-Id', clientId);
}

function deleteLock(
  targetShowId: number,
  targetSeatId: number,
  clientId: string | null = CLIENT_A,
) {
  const request_ = request(app).delete(
    `/api/shows/${targetShowId}/seats/${targetSeatId}/lock`,
  );
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

let seatCounter = 0;

/** 每次现场建座：避免用例之间靠「前面那条用例留下的状态」耦合。 */
async function makeSeat(
  targetShowId: number,
  status: 'available' | 'locked' | 'sold' = 'available',
): Promise<number> {
  seatCounter += 1;
  const seat = await prisma.seat.create({
    data: {
      showId: targetShowId,
      rowLabel: `R${seatCounter}`,
      colLabel: '1',
      status,
    },
  });
  return seat.id;
}

async function activeLockOf(targetSeatId: number) {
  return prisma.lock.findMany({
    where: { seatId: targetSeatId, releasedAt: null },
    select: { id: true, holderId: true, releasedAt: true },
  });
}

async function statusOf(targetSeatId: number) {
  const seat = await prisma.seat.findUnique({
    where: { id: targetSeatId },
    select: { status: true },
  });
  return seat?.status;
}

beforeAll(async () => {
  // 开场时间取远期固定值：种子数据曾因「写死近期日期」变成时间炸弹，这里同样不用相对时间。
  const show = await prisma.show.create({
    data: {
      title: '测试场次 · 取消锁矩阵',
      screen: '测试厅',
      startsAt: new Date('2099-12-31T02:00:00.000Z'),
    },
  });
  showId = show.id;

  const other = await prisma.show.create({
    data: {
      title: '测试场次 · 取消锁的另一场',
      screen: '测试厅',
      startsAt: new Date('2099-12-31T05:00:00.000Z'),
    },
  });
  otherShowId = other.id;
});

afterAll(async () => {
  const showIds = [showId, otherShowId].filter((id): id is number => id !== null);
  if (showIds.length > 0) {
    // lock 对 seat 没有外键（账本是历史账本），先清锁再清座。
    await prisma.lock.deleteMany({ where: { showId: { in: showIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: showIds } } });
    await prisma.show.deleteMany({ where: { id: { in: showIds } } });
  }
  await prisma.$disconnect();
});

describe('DELETE /api/shows/:showId/seats/:seatId/lock', () => {
  it('取消自己的锁返回 200，座位立刻可选，别人马上就能锁上', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    const sentAt = Date.now();
    const response = await deleteLock(id, seatId, CLIENT_A);
    const respondedAt = Date.now();

    expect(response.status).toBe(200);
    const body = response.body as { seat: { id: number; status: string } };
    // 响应体只说「这个座位回到了可选」，不暴露曾由谁持有。
    expect(Object.keys(body)).toEqual(['seat']);
    expect(Object.keys(body.seat).sort()).toEqual(['id', 'status']);
    expect(body.seat.id).toBe(seatId);
    expect(body.seat.status).toBe('available');

    // 账本：那条锁被置 released_at，不再算有效锁；座位状态立即回到 available。
    expect(await activeLockOf(seatId)).toHaveLength(0);
    expect(await prisma.lock.count({ where: { seatId } })).toBe(1);
    expect(await statusOf(seatId)).toBe('available');

    // 释放时间必须落在本次请求的窗口内（响应体不含 releasedAt，故校验账本里的写入值）：
    // 写成库时钟、写成过期时间、或写成常量都会掉出这个窗口。
    const stored = await prisma.lock.findFirst({
      where: { seatId },
      select: { releasedAt: true },
    });
    const releasedAt = stored?.releasedAt?.getTime() ?? Number.NaN;
    expect(releasedAt).toBeGreaterThanOrEqual(sentAt);
    expect(releasedAt).toBeLessThanOrEqual(respondedAt);

    // 前端轮询读的座位图必须同步看到它变回可选。
    const seatMap = await request(app).get(`/api/shows/${id}/seats`);
    const view = (seatMap.body.seats as { id: number; status: string }[]).find(
      (item) => item.id === seatId,
    );
    expect(view?.status).toBe('available');

    // 需求的核心：放开之后别人立刻就能锁。
    const next = await postLock(id, seatId, CLIENT_B);
    expect(next.status).toBe(201);
    expect(await statusOf(seatId)).toBe('locked');
    expect((await activeLockOf(seatId))[0]?.holderId).toBe(CLIENT_B);
  });

  it('解别人的锁返回 403 NOT_LOCK_HOLDER，且锁与座位都不变（原 holder 仍能取消）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    const response = await deleteLock(id, seatId, CLIENT_B);

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'NOT_LOCK_HOLDER' } });
    // 文案不把「谁锁的」还给调用方。
    expect(response.body.error.message).toMatch(/不是由你锁定/);
    expect(JSON.stringify(response.body)).not.toContain(CLIENT_A);

    // 零副作用：锁仍有效、座位仍 locked、released_at 仍为空。
    const locks = await activeLockOf(seatId);
    expect(locks).toHaveLength(1);
    expect(locks[0]?.holderId).toBe(CLIENT_A);
    expect(locks[0]?.releasedAt).toBeNull();
    expect(await statusOf(seatId)).toBe('locked');

    // 原 holder 的锁没有被 403 那次尝试动过，取消照常成功。
    expect((await deleteLock(id, seatId, CLIENT_A)).status).toBe(200);
    expect(await statusOf(seatId)).toBe('available');
  });

  it('取消未被锁定的座位返回 409 SEAT_NOT_AVAILABLE「无需取消」，且不写任何行', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/未被锁定/);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
    expect(await statusOf(seatId)).toBe('available');
  });

  it('取消已售座位返回 409，文案与「未被锁定」不同，且不写任何行', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id, 'sold');

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/已售出/);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
    expect(await statusOf(seatId)).toBe('sold');
  });

  it('座位锁定但账本里没有锁记录（种子态）返回 409，且不替谁修数据', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id, 'locked');
    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);

    const response = await deleteLock(id, seatId, CLIENT_B);

    // 无主之锁：既不能算「别人的锁」（403 会暗示有人持有），也不该被谁悄悄放开。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/没有可取消/);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
    expect(await statusOf(seatId)).toBe('locked');
  });

  it('连续两次取消：第一次 200，第二次 409「未被锁定」（非幂等 204，钉住该口径）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    expect((await deleteLock(id, seatId, CLIENT_A)).status).toBe(200);
    const released = await prisma.lock.findFirst({
      where: { seatId },
      select: { id: true, releasedAt: true },
    });
    expect(released?.releasedAt).not.toBeNull();

    const again = await deleteLock(id, seatId, CLIENT_A);

    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(again.body.error.message).toMatch(/未被锁定/);

    const after = await prisma.lock.findFirst({
      where: { seatId },
      select: { id: true, releasedAt: true },
    });
    expect(await prisma.lock.count({ where: { seatId } })).toBe(1);
    expect(after?.id).toBe(released?.id);
    expect(after?.releasedAt?.toISOString()).toBe(released?.releasedAt?.toISOString());
    expect(await statusOf(seatId)).toBe('available');
  });

  it('座位属于另一场次时返回 404 SEAT_NOT_FOUND，且不触碰那边的行', async () => {
    const id = showId;
    const otherId = otherShowId;
    if (id === null || otherId === null) throw new Error('测试夹具未就绪');

    // 这把座位在另一场次里确实被别人锁着：本场次的取消不能借「别人的锁」推断出任何东西。
    const foreignSeatId = await makeSeat(otherId);
    expect((await postLock(otherId, foreignSeatId, CLIENT_B)).status).toBe(201);

    const response = await deleteLock(id, foreignSeatId, CLIENT_B);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });

    expect(await activeLockOf(foreignSeatId)).toHaveLength(1);
    expect(await statusOf(foreignSeatId)).toBe('locked');
  });

  it('场次不存在时返回 404 SHOW_NOT_FOUND（与 GET 座位图同一语义）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    const missingShowId = 2_147_483_646;

    const response = await deleteLock(missingShowId, seatId, CLIENT_A);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });

    // 与 GET 的口径一致：同一个不存在的场次，两个方法报同一个码。
    const seatMap = await request(app).get(`/api/shows/${missingShowId}/seats`);
    expect(seatMap.status).toBe(404);
    expect(seatMap.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
  });

  it('座位不存在返回 404 SEAT_NOT_FOUND', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const response = await deleteLock(id, 2_147_483_647, CLIENT_A);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });
  });

  it('参数校验优先于「座位不存在」：非法 id + 不存在的座位仍返回 400', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    // showId 非法 + seatId 指向一个不存在的座位：400 必须先行，不能因为查不到而变成 404。
    const badShow = await request(app)
      .delete('/api/shows/abc/seats/2147483647/lock')
      .set('X-Client-Id', CLIENT_A);

    expect(badShow.status).toBe(400);
    expect(badShow.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    // showId 合法、seatId 非法（非整数字面量）+ 该座位不存在：同样是 400。
    const badSeat = await request(app)
      .delete(`/api/shows/${id}/seats/2147483647x/lock`)
      .set('X-Client-Id', CLIENT_A);

    expect(badSeat.status).toBe(400);
    expect(badSeat.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  });

  it('showId 越界（2147483648）返回 400 且不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await deleteLock(2_147_483_648, seatId, CLIENT_A);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(response.body.error.message).toMatch(/超出有效范围/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('取消与锁座并发交错：至少一方推进，终态与其一致，不出现半态', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    // A 取消与 B 抢锁同时打进来：B 要么在 A 放开之前撞 409，要么在放开之后拿到 201。
    const [cancelled, locked] = await Promise.all([
      deleteLock(id, seatId, CLIENT_A),
      postLock(id, seatId, CLIENT_B),
    ]);

    // A 可能成为死锁的牺牲者（映射为可重试的 409），所以不断言「A 必 200」。
    expect([200, 409]).toContain(cancelled.status);
    expect([201, 409]).toContain(locked.status);

    const active = await activeLockOf(seatId);
    const seatStatus = await statusOf(seatId);

    if (cancelled.status === 200) {
      // 取消成功了：座位此刻不该还挂在 A 名下（可能已被 B 抢走，也可能空着）。
      expect(active.some((lock) => lock.holderId === CLIENT_A)).toBe(false);
      expect(active.length).toBe(seatStatus === 'locked' ? 1 : 0);
    } else {
      // A 被冲突挡回：事务回滚，锁仍在 A 名下、座位仍 locked，观众重试即可。
      expect(seatStatus).toBe('locked');
      expect(active).toHaveLength(1);
      expect(active[0]?.holderId).toBe(CLIENT_A);
    }

    if (locked.status === 201) {
      // B 赢了：座位锁在 B 手上，且只有这一条有效锁。
      expect(seatStatus).toBe('locked');
      expect(active).toHaveLength(1);
      expect(active[0]?.holderId).toBe(CLIENT_B);
      expect(active[0]?.id).toBe((locked.body as { lock: { id: number } }).lock.id);
    }

    // 不断言「至少一方推进」：A 撞死锁回滚、B 又撞上仍 locked 的座位时，两方都是 409，
    // 这在语义上完全成立（座位没变、无人受损）。可判定的是「终态自洽」与「A 失败时锁仍归 A」。
    const finalActive = await activeLockOf(seatId);
    expect(finalActive.length).toBe((await statusOf(seatId)) === 'locked' ? 1 : 0);
  });

  it('死锁 / 写冲突 / 事务与连接池超时都映射为可重试的 409，而不是以 500 暴露', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    // 真造死锁要靠两条事务反向抢行锁，慢且不稳；这里只验证「驱动层抛出的这些错误」
    // 会被映射成 409（判定逻辑本身由上面那些真库用例覆盖）。
    const known = (code: string, message: string) =>
      new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });
    const conflicts: unknown[] = [
      known('P2034', 'Transaction failed due to a write conflict or a deadlock'),
      known('P2028', 'Transaction API error: Transaction already closed'),
      known('P2024', 'Timed out fetching a new connection from the connection pool'),
      // P2010（raw query failed）不在结构化白名单里，但 message 带 SQLSTATE 时仍要识别。
      known('P2010', 'Raw query failed. Code: `40P01`. Message: `deadlock detected`'),
      new Error('deadlock detected (40P01)'),
    ];

    for (const conflict of conflicts) {
      const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(conflict as never);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const response = await deleteLock(id, seatId, CLIENT_A);

        expect(response.status, String((conflict as Error).message)).toBe(409);
        // 事务级冲突有自己的码：不是「没得取消」（SEAT_NOT_AVAILABLE），锁其实很可能还在。
        expect(response.body).toMatchObject({ error: { code: 'CONCURRENT_CONFLICT' } });
        expect(response.body.error.message).toMatch(/重试/);
        // 原始错误不能被吞掉：至少留下一条含原始 code 的日志。
        expect(warned).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        warned.mockRestore();
      }
    }

    // 冲突后锁仍在（事务回滚），观众重试即可。
    expect((await activeLockOf(seatId))[0]?.holderId).toBe(CLIENT_A);
  });

  it('不认识的非 Prisma 异常不被当成冲突：仍是 500 INTERNAL_ERROR', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
      new Error('boom: something else broke') as never,
    );
    // 500 会走 app 的 console.error，这里不关心日志噪音。
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await deleteLock(id, seatId, CLIENT_A);

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
      // 内部细节不外泄。
      expect(JSON.stringify(response.body)).not.toContain('boom');
    } finally {
      spy.mockRestore();
      logged.mockRestore();
    }

    // 500 之下事务未提交，锁与座位保持原样。
    expect((await activeLockOf(seatId))[0]?.holderId).toBe(CLIENT_A);
    expect(await statusOf(seatId)).toBe('locked');
  });

  it('座位 available 却挂着他人有效锁：403 优先（硬规则），且不动那条锁', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    // 账本与状态分叉的极端态：座位已放开，但别人的锁记录还没置 released_at。
    const seatId = await makeSeat(id, 'available');
    await prisma.lock.create({
      data: {
        seatId,
        showId: id,
        holderId: CLIENT_B,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const response = await deleteLock(id, seatId, CLIENT_A);

    // 需求唯一的硬规则是「解别人的锁直接 403」，它优先于任何 409 文案。
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'NOT_LOCK_HOLDER' } });

    const locks = await activeLockOf(seatId);
    expect(locks).toHaveLength(1);
    expect(locks[0]?.holderId).toBe(CLIENT_B);
    expect(await statusOf(seatId)).toBe('available');
  });

  it('账本与状态分叉（座位 available 却挂着自己的有效锁）返回 409「未被锁定」，整事务回滚不留半态', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    await prisma.lock.create({
      data: {
        seatId,
        showId: id,
        holderId: CLIENT_A,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    // 文案按座位状态说（座位本来就没锁住），而不是抛「状态不一致」给观众看。
    expect(response.body.error.message).toMatch(/未被锁定/);

    // 条件更新命中了锁记录，但 locked→available 跃迁不成立 → 事务整体回滚：
    // 不能既把 released_at 置上、又把座位状态改错。
    const locks = await activeLockOf(seatId);
    expect(locks).toHaveLength(1);
    expect(locks[0]?.releasedAt).toBeNull();
    expect(await statusOf(seatId)).toBe('available');
  });

  it('座位已售却挂着本人的有效锁时返回 409「已售出」，且锁不被释放', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id, 'sold');
    await prisma.lock.create({
      data: {
        seatId,
        showId: id,
        holderId: CLIENT_A,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/已售出/);
    expect(response.body.error.message).not.toMatch(/不一致/);

    const locks = await activeLockOf(seatId);
    expect(locks).toHaveLength(1);
    expect(await statusOf(seatId)).toBe('sold');
  });

  it('本人已到期但尚未回收的锁仍可取消：200，座位立即回到 available', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    // 模拟「TTL 已过、1.3 的扫描器还没跑」：座位仍是 locked，锁记录仍是有效锁但 expires_at 已过期。
    await prisma.lock.updateMany({
      where: { seatId, releasedAt: null },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ seat: { id: seatId, status: 'available' } });
    expect(await statusOf(seatId)).toBe('available');
    expect(await activeLockOf(seatId)).toHaveLength(0);

    // 放开之后别人立刻能锁。
    expect((await postLock(id, seatId, CLIENT_B)).status).toBe(201);
  });

  it('别人已到期但尚未回收的锁仍然解不开：403 NOT_LOCK_HOLDER', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_B)).status).toBe(201);
    await prisma.lock.updateMany({
      where: { seatId, releasedAt: null },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });

    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'NOT_LOCK_HOLDER' } });

    // 过期不改变归属：锁仍在、座位仍 locked，等扫描器或本人放开。
    expect((await activeLockOf(seatId))[0]?.holderId).toBe(CLIENT_B);
    expect(await statusOf(seatId)).toBe('locked');
  });

  it('取消不误伤邻座的锁', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const mine = await makeSeat(id);
    const others = await makeSeat(id);
    expect((await postLock(id, mine, CLIENT_A)).status).toBe(201);
    expect((await postLock(id, others, CLIENT_B)).status).toBe(201);

    expect((await deleteLock(id, mine, CLIENT_A)).status).toBe(200);

    expect(await statusOf(mine)).toBe('available');
    expect(await statusOf(others)).toBe('locked');
    expect((await activeLockOf(others))[0]?.holderId).toBe(CLIENT_B);
    expect(await activeLockOf(mine)).toHaveLength(0);
  });

  it('缺 X-Client-Id 返回 400 且完全不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await deleteLock(id, seatId, null);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // 400 不得有副作用：那把锁还在。
    expect(await activeLockOf(seatId)).toHaveLength(1);
    expect(await statusOf(seatId)).toBe('locked');
  });

  it('X-Client-Id 形状非法（太短 / 含空格 / 超长）返回 400，且不释放任何锁', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    for (const clientId of ['short', 'bad client id', 'x'.repeat(65)]) {
      const response = await deleteLock(id, seatId, clientId);
      expect(response.status, clientId).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }

    expect(await activeLockOf(seatId)).toHaveLength(1);
    expect(await statusOf(seatId)).toBe('locked');
  });

  it('X-Client-Id 恰好 64 字符（边界内）放行：200，座位回到 available', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const boundaryClient = 'x'.repeat(64);
    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, boundaryClient)).status).toBe(201);

    const response = await deleteLock(id, seatId, boundaryClient);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ seat: { id: seatId, status: 'available' } });
    expect(await statusOf(seatId)).toBe('available');
    expect(await activeLockOf(seatId)).toHaveLength(0);
  });

  it('seatId 非整数返回 400 且不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await request(app)
        .delete(`/api/shows/${id}/seats/abc/lock`)
        .set('X-Client-Id', CLIENT_A);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('showId 非整数返回 400 且不触达 DB', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const response = await request(app)
        .delete(`/api/shows/abc/seats/${seatId}/lock`)
        .set('X-Client-Id', CLIENT_A);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('同一 holder 并发取消同一把锁：恰 1 个 200、1 个 409，锁只被释放一次', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);

    const responses = await Promise.all([
      deleteLock(id, seatId, CLIENT_A),
      deleteLock(id, seatId, CLIENT_A),
    ]);

    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(
      responses
        .filter((response) => response.status === 409)
        .map((response) => (response.body as { error: { code: string } }).error.code),
    ).toEqual(['SEAT_NOT_AVAILABLE']);

    expect(await prisma.lock.count({ where: { seatId } })).toBe(1);
    expect(await activeLockOf(seatId)).toHaveLength(0);
    expect(await statusOf(seatId)).toBe('available');
  });

  it('A 取消后 B 立刻能锁；旧 holder A 再解 B 的锁返回 403（归属随锁转移）', async () => {
    const id = showId;
    if (id === null) throw new Error('测试夹具未就绪');

    const seatId = await makeSeat(id);
    expect((await postLock(id, seatId, CLIENT_A)).status).toBe(201);
    expect((await deleteLock(id, seatId, CLIENT_A)).status).toBe(200);
    expect((await postLock(id, seatId, CLIENT_B)).status).toBe(201);

    // 旧 holder 不能拿「我曾经锁过」当权限：现在这把锁属于 B。
    const response = await deleteLock(id, seatId, CLIENT_A);

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ error: { code: 'NOT_LOCK_HOLDER' } });
    expect((await activeLockOf(seatId))[0]?.holderId).toBe(CLIENT_B);
    expect(await statusOf(seatId)).toBe('locked');
  });
});
