import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/shared/config';
import { prisma } from '../src/shared/db';

/**
 * 1.5 持锁上限（FR-5）：spec-1-5-lock-limit 的 I/O 矩阵 9 行 + 偏索引形状。
 *
 * 全部打真库：限购的正确性来自「advisory 锁把同一 holder 串行化 + 在已提交的行上计数」，
 * mock 掉 DB 或改用 SQLite（没有 advisory 锁、也没有偏索引）就什么也没验证。
 *
 * 夹具约定：**每个用例一个全新 holder**（`newHolder`）。上限是全局的「该 holder 的有效锁行数」，
 * 跨用例复用同一个 clientId 会让前面的用例把名额提前占满，后面的断言就失去意义。
 */
const app = createApp();

const LIMIT = config.maxLocksPerHolder;

let showCounter = 0;
let seatCounter = 0;
let holderCounter = 0;

/** afterAll 按场次清库：lock 没有指向 seat 的外键，所以顺序是 lock → seat → show。 */
const createdShowIds: number[] = [];

async function newShow(): Promise<number> {
  showCounter += 1;
  // 开场时间取远期固定值：与 cancel-lock.test.ts 的 2099 口径一致，不用相对时间（避免时间炸弹），
  // 偏移用分钟而非日，计数器再大也不会拼出非法日期。
  const show = await prisma.show.create({
    data: {
      title: `测试场次 · 持锁上限 ${showCounter}`,
      screen: '测试厅',
      startsAt: new Date(Date.parse('2099-12-31T02:00:00.000Z') + showCounter * 60_000),
    },
  });
  createdShowIds.push(show.id);
  return show.id;
}

async function newSeat(targetShowId: number, status: 'available' | 'locked' | 'sold' = 'available') {
  seatCounter += 1;
  const seat = await prisma.seat.create({
    data: { showId: targetShowId, rowLabel: `S${seatCounter}`, colLabel: '1', status },
  });
  return seat.id;
}

async function newSeats(targetShowId: number, count: number): Promise<number[]> {
  const ids: number[] = [];
  for (let index = 0; index < count; index += 1) ids.push(await newSeat(targetShowId));
  return ids;
}

/** 每位 holder 独立：`X-Client-Id` 形状要求 8–64 位 `[A-Za-z0-9_-]`（见 src/shared/identity.ts）。 */
function newHolder(label: string): string {
  holderCounter += 1;
  return `limit-${label}-${String(holderCounter).padStart(3, '0')}`;
}

function postLock(targetShowId: number, seatId: number, clientId: string | null) {
  const request_ = request(app).post(`/api/shows/${targetShowId}/seats/${seatId}/lock`);
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

/**
 * 「有效锁」的口径**独立于被测实现**：直接数 raw SQL，不复刻 service 里的 Prisma where。
 * 若 helper 与实现同样写错（例如漏了 expires_at 过滤），复刻式断言会与实现一起变绿，等于没验证。
 * `expires_at` 是 `TIMESTAMP(3)`（无时区、存 UTC），裸 `now()` 会按会话时区把列当本地时间比较
 * （东八区差 8 小时），故显式 `now() AT TIME ZONE 'UTC'`。
 */
async function activeLockCount(holderId: string): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS "count"
    FROM "lock"
    WHERE holder_id = ${holderId}
      AND released_at IS NULL
      AND expires_at > (now() AT TIME ZONE 'UTC')
  `;
  return rows[0]?.count ?? -1;
}

/** 先把 holder 的 4 个名额占满，返回它持有的 4 个座位 id。每个都必须是 201（否则用例前提不成立）。 */
async function fillToLimit(holderId: string): Promise<{ showId: number; seatIds: number[] }> {
  const showId = await newShow();
  const seatIds = await newSeats(showId, LIMIT);

  for (const seatId of seatIds) {
    const response = await postLock(showId, seatId, holderId);
    expect(response.status, `第 ${seatIds.indexOf(seatId) + 1} 把锁应成功`).toBe(201);
  }
  expect(await activeLockCount(holderId)).toBe(LIMIT);

  return { showId, seatIds };
}

beforeAll(async () => {
  // 夹具自己在每个用例里建，这里只确认库可达（不可达时 global-setup 已给出提示，这里再兜一层）。
  await prisma.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  if (createdShowIds.length > 0) {
    await prisma.lock.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.show.deleteMany({ where: { id: { in: createdShowIds } } });
  }
  await prisma.$disconnect();
});

describe('POST /api/shows/:showId/seats/:seatId/lock —— 持锁上限', () => {
  it('有效锁 0–3 把时逐把 201（名额未满，照常放行）', async () => {
    const holder = newHolder('below');
    const showId = await newShow();
    const seatIds = await newSeats(showId, LIMIT);

    for (const [index, seatId] of seatIds.entries()) {
      const response = await postLock(showId, seatId, holder);
      expect(response.status, `第 ${index + 1} 把应成功`).toBe(201);
      expect(await activeLockCount(holder)).toBe(index + 1);
    }

    // 4 把都是真的有效锁，且 4 个座位都是 locked（AC1 的「前 4 个成功」）。
    expect(await activeLockCount(holder)).toBe(LIMIT);
    const locked = await prisma.seat.count({ where: { id: { in: seatIds }, status: 'locked' } });
    expect(locked).toBe(LIMIT);
  });

  it('已持 4 把时第 5 个返回 409 LOCK_LIMIT_EXCEEDED，一行都没写', async () => {
    const holder = newHolder('full');
    const { showId, seatIds } = await fillToLimit(holder);
    const fifthSeat = await newSeat(showId);

    const response = await postLock(showId, fifthSeat, holder);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'LOCK_LIMIT_EXCEEDED' } });
    // 文案必须带上限数字，前端直接展示即可。
    expect(response.body.error.message).toMatch(new RegExp(`最多同时锁定 ${LIMIT} 个`));
    // 409 不该伪装成 `SEAT_NOT_AVAILABLE`：座位冲突与名额超限是两个不同原因。
    expect((response.body as { lock?: unknown }).lock).toBeUndefined();

    // 数据库终态：仍是 4 把有效锁、4 个 locked 座位；第 5 个座位与账本完全没被碰过。
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(await prisma.seat.count({ where: { id: { in: seatIds }, status: 'locked' } })).toBe(LIMIT);
    expect(await prisma.seat.findUnique({ where: { id: fifthSeat }, select: { status: true } })).toEqual({
      status: 'available',
    });
    expect(await prisma.lock.count({ where: { seatId: fifthSeat } })).toBe(0);
  });

  it('并发 8 个不同座位：恰 4 个 201、4 个 409，终态有效锁与 locked 座位都恰为 4', async () => {
    const holder = newHolder('race');
    const showId = await newShow();
    const seatIds = await newSeats(showId, 8);

    const responses = await Promise.all(seatIds.map((seatId) => postLock(showId, seatId, holder)));

    const succeeded = responses.filter((response) => response.status === 201);
    const conflicted = responses.filter((response) => response.status === 409);
    const unexpected = responses.filter(
      (response) => response.status !== 201 && response.status !== 409,
    );

    // 500 / 超时之类会在这里暴露：并发下的串行化不能变成「假失败」。
    expect(unexpected.map((response) => `${response.status} ${JSON.stringify(response.body)}`)).toEqual([]);
    expect(succeeded).toHaveLength(LIMIT);
    expect(conflicted).toHaveLength(seatIds.length - LIMIT);

    // 4 个失败必须全是 LOCK_LIMIT_EXCEEDED（没有一个是座位冲突或别的码）。
    expect(
      conflicted.map((response) => (response.body as { error: { code: string } }).error.code),
    ).toEqual(Array.from({ length: seatIds.length - LIMIT }, () => 'LOCK_LIMIT_EXCEEDED'));

    // 数据库终态才是证据：该 holder 有效锁 = 4、locked 座位 = 4，且正好是 4 个赢家的座位。
    const winnerSeatIds = succeeded
      .map((response) => (response.body as { lock: { seatId: number } }).lock.seatId)
      .sort((left, right) => left - right);
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(
      (await prisma.seat.findMany({ where: { showId, status: 'locked' }, select: { id: true } }))
        .map((seat) => seat.id)
        .sort((left, right) => left - right),
    ).toEqual(winnerSeatIds);

    // 输家的座位一个都没被写：没有锁行、仍是 available。
    const loserSeatIds = seatIds.filter((seatId) => !winnerSeatIds.includes(seatId));
    expect(loserSeatIds).toHaveLength(seatIds.length - LIMIT);
    for (const seatId of loserSeatIds) {
      expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
      expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
        status: 'available',
      });
    }
  });

  it('4 把中有 1 把已到期未回收：不占名额，第 5 个 201', async () => {
    const holder = newHolder('expired');
    const { showId, seatIds } = await fillToLimit(holder);

    // 模拟「TTL 已过、1.3 的扫描器还没来得及回收」：座位仍 locked，锁行仍未释放，只是 expires_at 已过。
    const expiredSeat = seatIds[0];
    await prisma.lock.updateMany({
      where: { seatId: expiredSeat, releasedAt: null },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    expect(
      await prisma.seat.findUnique({ where: { id: expiredSeat }, select: { status: true } }),
    ).toEqual({ status: 'locked' });

    const fifthSeat = await newSeat(showId);
    const response = await postLock(showId, fifthSeat, holder);

    expect(response.status).toBe(201);
    // 终态：按「有效锁」口径仍是 4 把（3 把未到期 + 新锁），但账本里未释放的行有 5 条 ——
    // 这条差值正是「到期锁不占名额」的实现证据（只数 released_at IS NULL 会是 5 → 409）。
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(await prisma.lock.count({ where: { holderId: holder, releasedAt: null } })).toBe(LIMIT + 1);
  });

  it('4 把中有 1 把已取消：不占名额，第 5 个 201', async () => {
    const holder = newHolder('cancelled');
    const { showId, seatIds } = await fillToLimit(holder);

    const released = await request(app)
      .delete(`/api/shows/${showId}/seats/${seatIds[0]}/lock`)
      .set('X-Client-Id', holder);
    expect(released.status).toBe(200);
    expect(await activeLockCount(holder)).toBe(LIMIT - 1);

    const fifthSeat = await newSeat(showId);
    const response = await postLock(showId, fifthSeat, holder);

    expect(response.status).toBe(201);
    expect(await activeLockCount(holder)).toBe(LIMIT);
    // 已释放的那行仍在账本里（历史），但不再占名额。
    expect(await prisma.lock.count({ where: { holderId: holder } })).toBe(LIMIT + 1);
  });

  it('他人已持 4 把不影响本人：按 holder 隔离，互不占名额', async () => {
    const other = newHolder('other');
    await fillToLimit(other);

    const self = newHolder('self');
    const showId = await newShow();
    const seatId = await newSeat(showId);

    const response = await postLock(showId, seatId, self);

    expect(response.status).toBe(201);
    expect(await activeLockCount(self)).toBe(1);
    // 对方的 4 把原样保留：隔离是双向的，限购不能因为别人占满就把本人也挡住。
    expect(await activeLockCount(other)).toBe(LIMIT);
  });

  it('目标座位已被他人锁、本人 0 把：409 SEAT_NOT_AVAILABLE（限购未改这条判定）', async () => {
    const other = newHolder('occupied-by');
    const self = newHolder('wants');
    const showId = await newShow();
    const seatId = await newSeat(showId);

    expect((await postLock(showId, seatId, other)).status).toBe(201);
    expect(await activeLockCount(self)).toBe(0);

    const response = await postLock(showId, seatId, self);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(response.body.error.message).toMatch(/已被他人锁定/);
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
  });

  it('同座重复锁（本人）：409 SEAT_NOT_AVAILABLE，不新增锁记录（FR-5 明文，不限购口径）', async () => {
    const holder = newHolder('repeat');
    const showId = await newShow();
    const seatId = await newSeat(showId);

    expect((await postLock(showId, seatId, holder)).status).toBe(201);

    const response = await postLock(showId, seatId, holder);

    // 名额只用了 1 个，不该报 LOCK_LIMIT_EXCEEDED；重复锁的判定沿用 1.2（条件更新 0 行）。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(await prisma.lock.count({ where: { seatId } })).toBe(1);
    expect(await activeLockCount(holder)).toBe(1);
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
  });

  it('名额已满时锁不存在 / 别场次的座位仍返回 404 SEAT_NOT_FOUND（座位级错误先于限购）', async () => {
    const holder = newHolder('full-404');
    const { showId } = await fillToLimit(holder);

    const otherShowId = await newShow();
    const foreignSeat = await newSeat(otherShowId);

    // 不存在的座位、以及挂在别的场次下的座位：两者对外都是「这个场次里没有这座位」。
    for (const target of [2_147_483_647, foreignSeat]) {
      const response = await postLock(showId, target, holder);
      expect(response.status, String(target)).toBe(404);
      expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });
    }

    // 404 不改变名额：仍是那 4 把，别场次的座位也没被动过。
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(await prisma.seat.findUnique({ where: { id: foreignSeat }, select: { status: true } })).toEqual({
      status: 'available',
    });
  });

  it('名额已满时重复锁自己已持有的座位：409 SEAT_NOT_AVAILABLE（AC2 不被限购盖掉）', async () => {
    const holder = newHolder('full-repeat');
    const { showId, seatIds } = await fillToLimit(holder);

    const response = await postLock(showId, seatIds[0], holder);

    // FR-5 明文「已有有效锁时再锁返回冲突」：限购只在「座位确实可锁」时才说话，重复锁先由跃迁 0 行给出。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_AVAILABLE' } });
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(await prisma.lock.count({ where: { seatId: seatIds[0], releasedAt: null } })).toBe(1);
  });

  it('上限是 holder 的全局口径、不按场次重置：两场各 2 把后第 5 个（另一场）409', async () => {
    const holder = newHolder('cross-show');
    const showA = await newShow();
    const showB = await newShow();

    for (const seatId of await newSeats(showA, 2)) {
      expect((await postLock(showA, seatId, holder)).status).toBe(201);
    }
    for (const seatId of await newSeats(showB, 2)) {
      expect((await postLock(showB, seatId, holder)).status).toBe(201);
    }
    expect(await activeLockCount(holder)).toBe(LIMIT);

    // B 场下一个座位：名额已在 A 场用掉 2 个，跨场次累计 4 个 → 409（不是「B 场才 2 把，还能锁」）。
    const fifthSeat = await newSeat(showB);
    const response = await postLock(showB, fifthSeat, holder);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'LOCK_LIMIT_EXCEEDED' } });
    expect(await activeLockCount(holder)).toBe(LIMIT);
    expect(await prisma.seat.findUnique({ where: { id: fifthSeat }, select: { status: true } })).toEqual({
      status: 'available',
    });
  });

  it('缺 / 非法 X-Client-Id：400 INVALID_ARGUMENT，且完全不触达 DB（限购前置不变）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);

    // 锁座的 DB 入口只有 prisma.$transaction：监视它才是「不触达 DB」的真断言。
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const clientId of [null, 'short', 'bad client id', 'x'.repeat(65)]) {
        const response = await postLock(showId, seatId, clientId);
        expect(response.status, String(clientId)).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // 400 不留任何副作用（包括 advisory 锁与计数都没跑）。
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'available',
    });
    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
  });
});

describe('按 holder 计数的偏索引', () => {
  it('lock_holder_active_idx 存在于库中，且形状是 (holder_id) WHERE released_at IS NULL', async () => {
    // 只断言迁移文件存在不算证据：`prisma db push` 会按 schema 重建索引把它丢掉，
    // 迁移记录却仍留在 _prisma_migrations 里。所以读 pg_indexes 的真实 indexdef。
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'lock_holder_active_idx'
    `;

    expect(rows).toHaveLength(1);
    const indexdef = rows[0]?.indexdef ?? '';
    expect(indexdef).toContain('(holder_id)');
    expect(indexdef).toContain('WHERE (released_at IS NULL)');
    // 1.3 的到期扫描索引条件列不同，本故事不复用它。
    expect(indexdef).not.toContain('expires_at');
  });
});
