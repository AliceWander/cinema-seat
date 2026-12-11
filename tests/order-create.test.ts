import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { Prisma } from '../src/generated/prisma/client';
import { sweepExpiredLocks } from '../src/seat/lock-sweeper';
import { config } from '../src/shared/config';
import { prisma } from '../src/shared/db';

/**
 * 2.1 由持锁座位下单（FR-6 / ADR-2 / ADR-4）：spec-2-1-create-order-from-lock 的 I/O 矩阵十行
 * +「接管后扫描器不回收」+ 同座并发 + 金额取 show + 偏唯一索引形状。
 *
 * 全部打真库：接管判据是「账本条件更新影响 1 行」，隔离级别是 READ COMMITTED 的「对方提交后重新
 * 求值 WHERE」—— mock 掉 DB 或换 SQLite（没有 `FOR UPDATE` 语义、没有偏索引）就什么也没验证。
 *
 * 夹具约定与 1.2 / 1.5 同口径：
 * - 每个用例一对全新 holder（`newHolder`），避免跨用例的限购名额互相污染；
 * - 每个用例自建场次（`newShow`），`afterAll` 按场次倒序清 order → lock → seat → show。
 */
const app = createApp();

let showCounter = 0;
let seatCounter = 0;
let holderCounter = 0;

const createdShowIds: number[] = [];

/** 开场时间取远期固定值（与 lock-limit.test.ts 的 2099 口径一致），避免时间炸弹。 */
async function newShow(priceCents = 4500): Promise<number> {
  showCounter += 1;
  const show = await prisma.show.create({
    data: {
      title: `测试场次 · 下单 ${showCounter}`,
      screen: '测试厅',
      startsAt: new Date(Date.parse('2099-12-31T02:00:00.000Z') + showCounter * 60_000),
      priceCents,
    },
  });
  createdShowIds.push(show.id);
  return show.id;
}

async function newSeat(
  showId: number,
  status: 'available' | 'locked' | 'sold' = 'available',
): Promise<number> {
  seatCounter += 1;
  const seat = await prisma.seat.create({
    data: { showId, rowLabel: `O${seatCounter}`, colLabel: '1', status },
  });
  return seat.id;
}

function newHolder(label: string): string {
  holderCounter += 1;
  return `order-${label}-${String(holderCounter).padStart(3, '0')}`;
}

/**
 * 经**真实接口**锁座：本故事的输入态是「本人持有一把有效锁」，用直写账本伪造会绕过
 * 1.2 的事务（advisory → 跃迁 → 计数 → 插锁），失败时也看不出是谁的问题。
 */
async function lockViaApi(showId: number, seatId: number, holderId: string): Promise<string> {
  const response = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/lock`)
    .set('X-Client-Id', holderId);
  expect(response.status, `锁座前置失败：${JSON.stringify(response.body)}`).toBe(201);
  return (response.body as { lock: { expiresAt: string } }).lock.expiresAt;
}

function postOrder(showId: number, seatId: number, clientId: string | null) {
  const request_ = request(app).post(`/api/shows/${showId}/seats/${seatId}/orders`);
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

/** 该座位「活着的订单」数（pending / paid）：偏唯一索引的口径，也是并发用例的终态证据。 */
function activeOrderCount(seatId: number): Promise<number> {
  return prisma.order.count({ where: { seatId, status: { not: 'closed' } } });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  if (createdShowIds.length > 0) {
    // 与 lock 同口径：order 也没有指向 seat 的外键，必须按 show_id 自己清。
    await prisma.order.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.lock.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.show.deleteMany({ where: { id: { in: createdShowIds } } });
  }
  await prisma.$disconnect();
});

describe('POST /api/shows/:showId/seats/:seatId/orders', () => {
  it('正常下单：201 { order }，锁被接管（released_at 置位），订单 pending 且金额取 show', async () => {
    const holder = newHolder('happy');
    const showId = await newShow(4500);
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    const response = await postOrder(showId, seatId, holder);

    expect(response.status).toBe(201);
    const body = response.body as {
      order: {
        id: number;
        showId: number;
        seatId: number;
        status: string;
        amountCents: number;
        expiresAt: string;
      };
    };

    // 响应体只有 order 一层，字段就是这六个（不多不少：本故事不加订单号、不加 is_active）。
    expect(Object.keys(body)).toEqual(['order']);
    expect(Object.keys(body.order).sort()).toEqual([
      'amountCents',
      'expiresAt',
      'id',
      'seatId',
      'showId',
      'status',
    ]);
    expect(body.order.status).toBe('pending');
    expect(body.order.seatId).toBe(seatId);
    expect(body.order.showId).toBe(showId);
    // 金额只认 show.price_cents（本用例 4500），不接受请求体报价 —— NFR-4 的整数分口径。
    expect(body.order.amountCents).toBe(4500);

    // 支付窗口 = 接管时刻 + 300s（ADR-2：一套时钟）。
    const windowMs = Date.parse(body.order.expiresAt) - Date.now();
    expect(windowMs).toBeGreaterThan((config.orderPaymentWindowSeconds - 5) * 1000);
    expect(windowMs).toBeLessThanOrEqual(config.orderPaymentWindowSeconds * 1000);

    // 数据库终态：订单行 pending、金额整数分。
    const stored = await prisma.order.findUnique({
      where: { id: body.order.id },
      select: { status: true, amountCents: true, holderId: true, seatId: true, expiresAt: true },
    });
    expect(stored?.status).toBe('pending');
    expect(stored?.amountCents).toBe(4500);
    expect(stored?.holderId).toBe(holder);
    expect(stored?.seatId).toBe(seatId);
    expect(stored?.expiresAt.toISOString()).toBe(body.order.expiresAt);

    // 锁已被接管：released_at 置位（同一事务内），此后不再是「有效锁」。
    const lock = await prisma.lock.findFirst({
      where: { seatId, showId },
      select: { releasedAt: true, expiresAt: true },
    });
    expect(lock?.releasedAt).not.toBeNull();

    // 座位状态**不动**：仍是 locked。locked → sold 属 2.3，locked → available 属 2.4/2.5。
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
  });

  it('接管后扫描器不再回收：越过原 TTL，座位仍 locked、订单仍 pending、released_at 未变', async () => {
    // 先排空「已到期未回收」的锁：其它测试文件并行跑时可能留下这种行（例如 lock.test.ts 的 120s TTL 用例），
    // 它们会在下面那轮扫描里被回收。排空循环到 `hasMore === false` —— 扫描器的总预算是 1s，一批扫不完会
    // 留 `hasMore`，只调一次并不能保证排空（注入固定 `now` 时预算按「注入时钟的差值」衡量、恒不超，
    // 所以循环最多两三轮）。
    let drained = await sweepExpiredLocks({ now: new Date() });
    while (drained.hasMore) {
      drained = await sweepExpiredLocks({ now: new Date() });
    }

    const holder = newHolder('sweep');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    const created = await postOrder(showId, seatId, holder);
    expect(created.status).toBe(201);

    const before = await prisma.lock.findFirst({
      where: { seatId, showId },
      select: { id: true, releasedAt: true, expiresAt: true },
    });
    expect(before?.releasedAt).not.toBeNull();

    // 把扫描时钟推过原 TTL：若接管没写进账本，这条锁会被扫到并回收座位（1.3 的既有行为）。
    // 这里**不看** `summary.released` / `ledgerOnly` 这类全局计数：同一轮扫描会连带处理别的
    // 测试文件留下的到期锁（并行跑时更明显），全局数字与「本座位有没有被回收」无关，
    // 拿它当断言只会随机翻车。证据只取本座位自己的终态。
    await sweepExpiredLocks({ now: new Date(Date.now() + (config.lockTtlSeconds + 60) * 1000) });

    const after = await prisma.lock.findFirst({
      where: { seatId, showId },
      select: { id: true, releasedAt: true },
    });
    expect(after?.id).toBe(before?.id);
    // released_at 未被扫描器改写（接管时刻保持不变）—— 扫描器只认 `released_at IS NULL`。
    expect(after?.releasedAt?.toISOString()).toBe(before?.releasedAt?.toISOString());

    // ADR-2 的移交：座位仍 locked、订单仍 pending（计时权在订单支付窗口手里）。
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
    expect(
      await prisma.order.findUnique({ where: { id: created.body.order.id }, select: { status: true } }),
    ).toEqual({ status: 'pending' });
  });

  it('从未锁过（座位 locked 但账本无记录）：400 NO_ACTIVE_LOCK，且不产生订单', async () => {
    const holder = newHolder('never');
    const showId = await newShow();
    // 座位 locked 而账本为空：种子数据那种态，足以走到账本判定这一步。
    const seatId = await newSeat(showId, 'locked');

    const response = await postOrder(showId, seatId, holder);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'NO_ACTIVE_LOCK' } });
    // 错误体不带 order 摘要（只有 ORDER_ALREADY_EXISTS 才带）。
    expect((response.body as { order?: unknown }).order).toBeUndefined();

    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
  });

  it('本人锁已被取消（账本已置位、座位仍 locked 的残留态）：400 NO_ACTIVE_LOCK', async () => {
    const holder = newHolder('cancelled');
    const showId = await newShow();
    const seatId = await newSeat(showId, 'locked');
    // 直写账本模拟「取消后座位那一跳没走完」的脏态：本用例要钉的是**账本判定**（无未释放的本人锁 → 400）。
    await prisma.lock.create({
      data: {
        seatId,
        showId,
        holderId: holder,
        expiresAt: new Date(Date.now() + 60_000),
        releasedAt: new Date(),
      },
    });

    const response = await postOrder(showId, seatId, holder);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'NO_ACTIVE_LOCK' } });
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
  });

  it('真实取消之后再下单：400 NO_ACTIVE_LOCK（座位已回 available、账本已置位，两条都不该产出订单）', async () => {
    // 判定链（spec 的 Design Notes）：座位 `FOR UPDATE` 只判存在性与归属，状态校验在**接管成功之后**。
    // 取消已把座位放回 available 且账本置位 `released_at`，于是账本条件更新 0 行 → 补读也没命中
    // pending 订单与过期锁 → 400 NO_ACTIVE_LOCK。这正是 FR-6 的「无有效锁 → 400」，
    // 不能被座位状态校验抢成 409 SEAT_NOT_LOCKED。
    const holder = newHolder('cancelled-real');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    const cancelled = await request(app)
      .delete(`/api/shows/${showId}/seats/${seatId}/lock`)
      .set('X-Client-Id', holder);
    expect(cancelled.status).toBe(200);

    const response = await postOrder(showId, seatId, holder);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'NO_ACTIVE_LOCK' } });
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
  });

  it('本人锁已过期未回收：409 LOCK_EXPIRED，且座位与账本都没被改动', async () => {
    const holder = newHolder('expired');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    // 模拟「TTL 已过、1.3 的扫描器还没扫到」：座位仍 locked，账本行仍未释放，只有 expires_at 已过。
    const past = new Date(Date.now() - 1_000);
    await prisma.lock.updateMany({ where: { seatId, releasedAt: null }, data: { expiresAt: past } });

    const response = await postOrder(showId, seatId, holder);

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'LOCK_EXPIRED' } });
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);

    // 失败的接管不留半态：账本仍未被置位（回滚 / 未写入），座位仍 locked。
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
  });

  it('座位被他人锁：400 NO_ACTIVE_LOCK，且不回显他人身份', async () => {
    const other = newHolder('other');
    const self = newHolder('wants');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, other);

    const response = await postOrder(showId, seatId, self);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'NO_ACTIVE_LOCK' } });
    // 「谁锁的」不还给调用方：文案与错误体里都不能出现对方的 holderId。
    expect(JSON.stringify(response.body)).not.toContain(other);
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
    // 别人的锁毫发无损（更不该被接管）。
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
  });

  it('同一把锁重复下单：409 ORDER_ALREADY_EXISTS + 与首单一致的 order 摘要，不产生第二张订单', async () => {
    const holder = newHolder('repeat');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    const first = await postOrder(showId, seatId, holder);
    expect(first.status).toBe(201);

    const second = await postOrder(showId, seatId, holder);

    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ error: { code: 'ORDER_ALREADY_EXISTS' } });
    // 受控扩展：错误体顶层带 order 摘要（{ error, order }），够前端跳回支付页。
    const body = second.body as { order: { id: number; status: string; expiresAt: string } };
    expect(body.order.id).toBe(first.body.order.id);
    expect(body.order.status).toBe('pending');
    expect(body.order.expiresAt).toBe(first.body.order.expiresAt);
    expect(Object.keys(body.order).sort()).toEqual(['expiresAt', 'id', 'status']);

    // 订单总数不变（重试不产生第二张订单），锁的 released_at 保持首单接管时刻。
    expect(await prisma.order.count({ where: { seatId } })).toBe(1);
  });

  it('同座并发两单：恰 1 个 201、1 个 409，订单终态数 = 1', async () => {
    const holder = newHolder('race');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    // 同一个 holder、同一把锁、两个并发请求：第二个在座位行锁上排队，前一个提交后账本 0 行、
    // 补读到第一张订单 → 409 ORDER_ALREADY_EXISTS。
    const responses = await Promise.all([
      postOrder(showId, seatId, holder),
      postOrder(showId, seatId, holder),
    ]);

    const created = responses.filter((response) => response.status === 201);
    const conflicted = responses.filter((response) => response.status === 409);

    expect(
      responses
        .filter((response) => response.status !== 201 && response.status !== 409)
        .map((response) => `${response.status} ${JSON.stringify(response.body)}`),
    ).toEqual([]);
    expect(created).toHaveLength(1);
    expect(conflicted).toHaveLength(1);

    // 输家的码只接受两种：排队后补读到第一张订单（`ORDER_ALREADY_EXISTS`），
    // 或行锁 / 事务等待超时（`CONCURRENT_CONFLICT`，来自 P2028 / P2034 的既有映射）。
    // 后者在负载下完全合法：事务已回滚、订单仍是赢家那一张，观众重试会拿到 409 + 摘要。
    // 只要不是 5xx 就说明并发被 DB 正确串行化了。
    const conflictCode = (conflicted[0]?.body as { error: { code: string } }).error.code;
    expect(['ORDER_ALREADY_EXISTS', 'CONCURRENT_CONFLICT']).toContain(conflictCode);

    // 只有当输家读到的是「本人已有订单」时才有摘要可比 —— `CONCURRENT_CONFLICT` 不带 order 字段，
    // 硬读 `.order.id` 会抛 TypeError。
    if (conflictCode === 'ORDER_ALREADY_EXISTS') {
      expect((conflicted[0]?.body as { order: { id: number } }).order.id).toBe(
        (created[0]?.body as { order: { id: number } }).order.id,
      );
    }

    // 数据库终态才是证据：活着的订单恰 1 张、座位仍 locked、有效锁 0 条（已被接管）。
    expect(await activeOrderCount(seatId)).toBe(1);
    expect(await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } })).toEqual({
      status: 'locked',
    });
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(0);
  });

  it('取消与下单并发（cancelLock 是 lock→seat，下单是 seat→lock，方向相反）：无 5xx，终态自洽', async () => {
    const holder = newHolder('cancel-race');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    // 两条路径对同一对行反向加锁，PostgreSQL 可能判其中一条死锁（映射成 409 CONCURRENT_CONFLICT）。
    // 本用例不断言谁赢：可判定的是「没有 5xx」与「数据库终态自洽」。
    const [cancelled, ordered] = await Promise.all([
      request(app).delete(`/api/shows/${showId}/seats/${seatId}/lock`).set('X-Client-Id', holder),
      postOrder(showId, seatId, holder),
    ]);

    for (const response of [cancelled, ordered]) {
      expect(response.status, JSON.stringify(response.body)).toBeLessThan(500);
    }

    const orders = await prisma.order.count({ where: { seatId } });
    const seat = await prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } });
    // 两种赢家都会让账本收敛成「0 条有效锁」：下单接管会置位 released_at，取消也会。
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(0);

    if (orders === 1) {
      // 下单赢了：座位仍 locked，订单 pending —— 绝不能出现「订单存在但座位 available」（超卖）。
      expect(seat?.status).toBe('locked');
      expect(await prisma.order.count({ where: { seatId, status: 'pending' } })).toBe(1);
    } else {
      // 取消赢了（下单随后读到 available 的座位 → 账本 0 行 → 400）：0 张订单，座位回到可选。
      expect(orders).toBe(0);
      expect(seat?.status).toBe('available');
    }
  });

  it('本人有效锁 + 座位状态不是 locked（available / sold 的脏数据）：409 SEAT_NOT_LOCKED，接管随即回滚', async () => {
    const holder = newHolder('dirty');
    const showId = await newShow();

    for (const status of ['available', 'sold'] as const) {
      const seatId = await newSeat(showId, status);
      // 脏数据：座位已退回可选 / 已售，却还挂着一条本人的有效锁。
      await prisma.lock.create({
        data: { seatId, showId, holderId: holder, expiresAt: new Date(Date.now() + 60_000) },
      });

      const response = await postOrder(showId, seatId, holder);

      expect(response.status, status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_LOCKED' } });
      // 这条是「状态校验放在接管之后」的另一半价值：账本条件更新其实已经赢下（本人有效锁），
      // 状态校验随后拒绝并让整笔回滚 —— 所以订单没产生，`released_at` 也必须是原样 NULL
      // （接管痕迹被撤销）。若不回滚，会留下「锁已被接管、却没有任何订单」的半态。
      expect(await prisma.order.count({ where: { seatId } })).toBe(0);
      expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
      expect(
        await prisma.lock.findFirst({ where: { seatId }, select: { releasedAt: true } }),
      ).toEqual({ releasedAt: null });
    }
  });

  it('座位不存在 / 不属该场次：404 SEAT_NOT_FOUND，且不写任何行', async () => {
    const holder = newHolder('seat404');
    const showId = await newShow();
    const otherShowId = await newShow();
    const foreignSeat = await newSeat(otherShowId);

    for (const target of [2_147_483_647, foreignSeat]) {
      const response = await postOrder(showId, target, holder);
      expect(response.status, String(target)).toBe(404);
      expect(response.body).toMatchObject({ error: { code: 'SEAT_NOT_FOUND' } });
    }

    expect(await prisma.order.count({ where: { showId } })).toBe(0);
    expect(await prisma.seat.findUnique({ where: { id: foreignSeat }, select: { status: true } })).toEqual({
      status: 'available',
    });
  });

  it('场次不存在：404 SHOW_NOT_FOUND（先于座位与账本）', async () => {
    const holder = newHolder('show404');

    const response = await postOrder(2_147_483_647, 2_147_483_647, holder);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
  });

  it('缺 / 非法 X-Client-Id：400 INVALID_ARGUMENT，且完全不触达 DB', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);

    // 下单唯一的 DB 入口是 prisma.$transaction：监视它才是「不触达 DB」的真断言。
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const clientId of [null, 'short', 'bad client id', 'x'.repeat(65)]) {
        const response = await postOrder(showId, seatId, clientId);
        expect(response.status, String(clientId)).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // 400 不留任何副作用。
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
    expect(await prisma.lock.count({ where: { seatId } })).toBe(0);
  });

  it('showId / seatId 非整数：400 INVALID_ARGUMENT，且不触达 DB', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const holder = newHolder('badid');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const path of [`/api/shows/${showId}/seats/abc/orders`, `/api/shows/abc/seats/${seatId}/orders`]) {
        const response = await request(app).post(path).set('X-Client-Id', holder);
        expect(response.status, path).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('订单金额独立于场次改价：下单后再改 show.price_cents，订单里的金额不变（整数分定格）', async () => {
    const holder = newHolder('price');
    const showId = await newShow(5200);
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    const response = await postOrder(showId, seatId, holder);
    expect(response.status).toBe(201);
    expect((response.body as { order: { amountCents: number } }).order.amountCents).toBe(5200);

    await prisma.show.update({ where: { id: showId }, data: { priceCents: 9900 } });

    expect(
      await prisma.order.findUnique({ where: { id: response.body.order.id }, select: { amountCents: true } }),
    ).toEqual({ amountCents: 5200 });
  });

  it('请求体里的报价被忽略：金额只取 show.price_cents', async () => {
    const holder = newHolder('bodyprice');
    const showId = await newShow(4500);
    const seatId = await newSeat(showId);
    await lockViaApi(showId, seatId, holder);

    // 票价是服务端数据，不是客户端输入：带一个 1 分钱的报价进来，必须被无视（NFR-5 / FR-6）。
    const response = await request(app)
      .post(`/api/shows/${showId}/seats/${seatId}/orders`)
      .set('X-Client-Id', holder)
      .send({ amountCents: 1 });

    expect(response.status).toBe(201);
    expect((response.body as { order: { amountCents: number } }).order.amountCents).toBe(4500);
    expect(
      await prisma.order.findUnique({
        where: { id: response.body.order.id },
        select: { amountCents: true },
      }),
    ).toEqual({ amountCents: 4500 });
  });

  it('死锁 / 写冲突 / 事务超时映射为可重试的 409，而不是以 500 暴露', async () => {
    const holder = newHolder('p2034');
    const showId = await newShow();
    const seatId = await newSeat(showId);

    // 真造死锁要靠两条事务反向抢行锁，慢且不稳；这里只验证驱动层抛出的这些错误会被映射成 409
    // （识别逻辑本身由 tests/cancel-lock.test.ts 的真库用例与同源实现覆盖）。
    const known = (code: string, message: string) =>
      new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });
    const conflicts: unknown[] = [
      known('P2034', 'Transaction failed due to a write conflict or a deadlock'),
      known('P2028', 'Transaction API error: Transaction already closed'),
      new Error('deadlock detected (40P01)'),
    ];

    for (const conflict of conflicts) {
      const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(conflict as never);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const response = await postOrder(showId, seatId, holder);

        expect(response.status, String((conflict as Error).message)).toBe(409);
        // 事务级冲突有自己的码：不是「没有锁」（NO_ACTIVE_LOCK），事务多半已回滚。
        expect(response.body).toMatchObject({ error: { code: 'CONCURRENT_CONFLICT' } });
        expect(response.body.error.message).toMatch(/重试/);
        // 原始错误不能被吞掉：至少留下一条含原始 code 的日志。
        expect(warned).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        warned.mockRestore();
      }
    }

    // 冲突后没有留下任何订单（事务未提交）。
    expect(await prisma.order.count({ where: { seatId } })).toBe(0);
  });
});

describe('订单表的索引形状（ADR-4 / NFR-1）', () => {
  it('order_seat_active_idx 是偏唯一索引：UNIQUE (seat_id, show_id) WHERE status <> \'closed\'', async () => {
    // 只断言迁移文件存在不算证据：`prisma db push` 会按 schema 重建索引把它丢掉，
    // 迁移记录却还在 _prisma_migrations 里。所以读 pg_indexes 的真实 indexdef。
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'order_seat_active_idx'
    `;

    expect(rows).toHaveLength(1);
    const indexdef = rows[0]?.indexdef ?? '';
    expect(indexdef).toContain('UNIQUE');
    expect(indexdef).toContain('(seat_id, show_id)');
    // 枚举列与字符串字面量比较时，PostgreSQL 会把常量记成枚举类型，indexdef 里因此多一段
    // `::"OrderStatus"` 的显式 cast —— 断言只钉判定式本身，不钉这个表示细节。
    expect(indexdef).toMatch(/WHERE \(status <> 'closed'/);
  });

  it('(holder_id, status) 与 (status, expires_at) 两条普通索引存在（补读与 2.5 关单扫描）', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN ('order_holder_id_status_idx', 'order_status_expires_at_idx')
      ORDER BY indexname
    `;

    expect(rows.map((row) => row.indexname)).toEqual([
      'order_holder_id_status_idx',
      'order_status_expires_at_idx',
    ]);
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    expect(byName.get('order_holder_id_status_idx')).toContain('(holder_id, status)');
    expect(byName.get('order_status_expires_at_idx')).toContain('(status, expires_at)');
  });

  it('偏唯一索引物理拒绝同座第二条活着的订单，关单（closed）后允许再下', async () => {
    const holder = newHolder('index');
    const showId = await newShow();
    const seatId = await newSeat(showId, 'locked');
    const base = {
      showId,
      seatId,
      holderId: holder,
      amountCents: 4500,
      expiresAt: new Date(Date.now() + 60_000),
    };

    const first = await prisma.order.create({ data: base });

    // 第二条 pending 必须被偏唯一索引拒绝（影响 0 行的路径由账本条件更新保证，这里钉物理兜底）。
    const rejection = await prisma.order.create({ data: base }).then(
      () => null,
      (error: unknown) => error,
    );
    // 精确到 P2002：任何别的异常（连接错、SQL 语法错）都不该冒充「索引兜底生效」。
    expect(rejection).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((rejection as Prisma.PrismaClientKnownRequestError).code).toBe('P2002');

    // 关单后同一座位可以再下（索引是偏的，不是全量唯一）。
    await prisma.order.update({ where: { id: first.id }, data: { status: 'closed' } });
    await expect(prisma.order.create({ data: base })).resolves.toBeDefined();
    expect(await activeOrderCount(seatId)).toBe(1);
  });
});
