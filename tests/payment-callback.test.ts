import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/shared/config';
import { prisma } from '../src/shared/db';

/**
 * 2.2 模拟支付网关与统一回调（FR-7 / ADR-4 / NFR-4 / NFR-5）：
 * spec-2.2 的 I/O 矩阵逐行 + N≥3 重放 + 并发同 order + 票数与座位终态 + 金额整数分。
 *
 * 全部打真库：幂等的证据是「同一订单行被 FOR UPDATE 串行化后读到已提交的新状态」，
 * mock 掉 DB 或换 SQLite（没有 `FOR UPDATE`、没有唯一索引语义）就什么也没验证。
 *
 * 夹具与 2.1 同口径：每个用例一对全新 holder、自建场次与座位，`pending` 订单一律经**真实接口**
 * （锁座 → 下单）产生 —— 直写 order 表会绕过 2.1 的接管事务，测的就不是真实输入态了。
 * `afterAll` 清理顺序：ticket → order → lock → seat → show（四张表都没有外键，必须按 show_id 自己清）。
 */
const app = createApp();

let showCounter = 0;
let seatCounter = 0;
let holderCounter = 0;

const createdShowIds: number[] = [];

/** 开场时间取远期固定值（与 2.1 的 2099 口径一致），避免时间炸弹。 */
async function newShow(priceCents = 4500): Promise<number> {
  showCounter += 1;
  const show = await prisma.show.create({
    data: {
      title: `测试场次 · 支付 ${showCounter}`,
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
    data: { showId, rowLabel: `P${seatCounter}`, colLabel: '1', status },
  });
  return seat.id;
}

function newHolder(label: string): string {
  holderCounter += 1;
  return `pay-${label}-${String(holderCounter).padStart(3, '0')}`;
}

/** 经真实接口锁座 + 下单，得到一个 `pending` 订单（这就是回调唯一合法的输入态）。 */
async function newPendingOrder(
  showId: number,
  seatId: number,
  holderId: string,
): Promise<{ orderId: number; amountCents: number }> {
  const locked = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/lock`)
    .set('X-Client-Id', holderId);
  expect(locked.status, `锁座前置失败：${JSON.stringify(locked.body)}`).toBe(201);

  const created = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/orders`)
    .set('X-Client-Id', holderId);
  expect(created.status, `下单前置失败：${JSON.stringify(created.body)}`).toBe(201);

  const order = (created.body as { order: { id: number; amountCents: number } }).order;
  return { orderId: order.id, amountCents: order.amountCents };
}

/** 回调入口：**不带**任何身份头（网关不认人）。 */
function postCallback(body: unknown) {
  return request(app).post('/api/payments/callback').send(body as object);
}

function payViaGateway(body: unknown, clientId: string | null) {
  const request_ = request(app).post('/api/mock-gateway/pay');
  return clientId === null ? request_.send(body as object) : request_.set('X-Client-Id', clientId).send(body as object);
}

function seatStatus(seatId: number): Promise<string | undefined> {
  return prisma.seat.findUnique({ where: { id: seatId }, select: { status: true } }).then((row) => row?.status);
}

function orderStatus(orderId: number): Promise<string | undefined> {
  return prisma.order
    .findUnique({ where: { id: orderId }, select: { status: true } })
    .then((row) => row?.status);
}

/**
 * 关单时刻（Story 2.5 / NFR-2）。`pending → closed` 有**两个**写入点：2.5 的超时扫描与
 * 2.2 的 fail 回调。缺一统计就漏一半 —— 两处各有一条断言钉住。
 */
function closedAt(orderId: number): Promise<Date | null | undefined> {
  return prisma.order
    .findUnique({ where: { id: orderId }, select: { closedAt: true } })
    .then((row) => row?.closedAt);
}

function ticketCount(orderId: number): Promise<number> {
  return prisma.ticket.count({ where: { orderId } });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  if (createdShowIds.length > 0) {
    // 与 order / lock 同口径：ticket 也没有指向 seat 的外键，必须按 show_id 自己清。
    await prisma.ticket.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.order.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.lock.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.show.deleteMany({ where: { id: { in: createdShowIds } } });
  }
  await prisma.$disconnect();
});

describe('POST /api/payments/callback —— success', () => {
  it('pending 订单收到 success：同一事务内订单 paid、座位 sold、恰 1 张票，响应 200', async () => {
    const holder = newHolder('ok');
    const showId = await newShow(4500);
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const response = await postCallback({ orderId, result: 'success' });

    expect(response.status).toBe(200);
    const body = response.body as { order: { status: string }; ticket: { id: number } };
    // 形状：只有 order 一层 + ticket 一层（fail 分支没有 ticket 键，见下一个用例）。
    expect(Object.keys(response.body).sort()).toEqual(['order', 'ticket']);
    expect(body.order.status).toBe('paid');
    expect(typeof body.ticket.id).toBe('number');

    // 三处写入的终态（同一事务）：订单 paid、座位 sold、票恰 1 张且字段与订单一致。
    expect(await orderStatus(orderId)).toBe('paid');
    // success 不是关单，`closed_at` 必须仍为空 —— 否则 2.5 的关单统计会混进已支付订单。
    expect(await closedAt(orderId)).toBeNull();
    expect(await seatStatus(seatId)).toBe('sold');
    const tickets = await prisma.ticket.findMany({
      where: { orderId },
      select: { id: true, showId: true, seatId: true, holderId: true },
    });
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.id).toBe(body.ticket.id);
    expect(tickets[0]?.showId).toBe(showId);
    expect(tickets[0]?.seatId).toBe(seatId);
    expect(tickets[0]?.holderId).toBe(holder);
  });

  it('金额不动：success 之后订单 amount_cents 仍是下单时的整数分（NFR-5）', async () => {
    const holder = newHolder('amount');
    const showId = await newShow(4999);
    const seatId = await newSeat(showId);
    const { orderId, amountCents } = await newPendingOrder(showId, seatId, holder);
    expect(amountCents).toBe(4999);

    const response = await postCallback({ orderId, result: 'success' });
    expect(response.status).toBe(200);

    const stored = await prisma.order.findUnique({
      where: { id: orderId },
      select: { amountCents: true },
    });
    expect(stored).toEqual({ amountCents: 4999 });
    // 票不落金额：唯一真相是 order.amount_cents（票表里根本没有金额列，见文件末尾的列形状断言）。
  });

  it('同一 success 重放 N=3：每次 200 且响应一致，票数恒 1、座位仍 sold', async () => {
    const holder = newHolder('replay');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const first = await postCallback({ orderId, result: 'success' });
    expect(first.status).toBe(200);

    const replays = [];
    for (let i = 0; i < 3; i += 1) {
      replays.push(await postCallback({ orderId, result: 'success' }));
    }

    for (const replay of replays) {
      expect(replay.status).toBe(200);
      // 响应与首次完全一致（同一张票、同一状态）—— 前端不必区分「第一次」与「第三次」。
      expect(replay.body).toEqual(first.body);
    }

    expect(await ticketCount(orderId)).toBe(1);
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await orderStatus(orderId)).toBe('paid');
  });

  it('越过 300s 但订单仍 pending（2.5 还没关单）：200 且正常出票 —— 先到者赢', async () => {
    const holder = newHolder('late');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 把支付窗口推到过去（等价于「窗口已过、关单扫描还没兑现」）：订单状态是唯一真相。
    await prisma.order.update({ where: { id: orderId }, data: { expiresAt: new Date(Date.now() - 1_000) } });

    const response = await postCallback({ orderId, result: 'success' });

    expect(response.status).toBe(200);
    expect(await orderStatus(orderId)).toBe('paid');
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await ticketCount(orderId)).toBe(1);
  });
});

describe('POST /api/payments/callback —— fail', () => {
  it('pending 订单收到 fail：订单 closed、座位 available、票 0 张，不依赖任何时间推进', async () => {
    const holder = newHolder('fail');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const response = await postCallback({ orderId, result: 'fail' });

    expect(response.status).toBe(200);
    // fail 分支没有 ticket 键（失败不出票）。
    expect(response.body).toEqual({ order: { status: 'closed' } });
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);

    // 关单时刻落库（NFR-2 的生产侧证据）：fail 回调是「关单」的两个写入点之一，
    // 另一个是 2.5 的 `order-sweeper`（它的用例断言写入值等于注入的扫描时钟）。
    const closedTime = await closedAt(orderId);
    expect(closedTime, 'fail 回调必须写 closed_at').not.toBeNull();
    expect(Math.abs(Date.now() - (closedTime?.getTime() ?? 0))).toBeLessThan(10_000);

    // 座位真的能被别人立刻锁走：available 不是账面上的。
    const other = newHolder('after-fail');
    const relocked = await request(app)
      .post(`/api/shows/${showId}/seats/${seatId}/lock`)
      .set('X-Client-Id', other);
    expect(relocked.status, JSON.stringify(relocked.body)).toBe(201);
  });

  it('fail 重放：200、无任何写入（订单仍 closed、座位仍 available、票 0 张）', async () => {
    const holder = newHolder('fail-replay');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const first = await postCallback({ orderId, result: 'fail' });
    expect(first.status).toBe(200);

    // 重放前把座位人为改回 locked、并补一条有效锁：若重放真的「又释放了一次」，
    // 这里会看到座位被打回 available —— 用它当「无写入」的放大镜。
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'locked' } });
    await prisma.lock.create({
      data: {
        seatId,
        showId,
        holderId: newHolder('squatter'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    for (let i = 0; i < 2; i += 1) {
      const replay = await postCallback({ orderId, result: 'fail' });
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);
    }

    // 重放没有碰座位（仍是刚改成的 locked）、没有碰锁账本、没有出票。
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await prisma.lock.count({ where: { seatId, releasedAt: null } })).toBe(1);
    expect(await ticketCount(orderId)).toBe(0);
    expect(await orderStatus(orderId)).toBe('closed');
  });
});

describe('POST /api/payments/callback —— 相斥状态（409 ORDER_NOT_PAYABLE）', () => {
  it('success 打到已关单：409，不出票、座位不动', async () => {
    const holder = newHolder('closed-success');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 先由 fail 关单（座位回 available），再补一把锁把座位放回 locked —— 让「座位不动」可被观测。
    expect((await postCallback({ orderId, result: 'fail' })).status).toBe(200);
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'locked' } });

    const response = await postCallback({ orderId, result: 'success' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' } });
    // 错误体形状不变：不带 details / 不带 ticket。
    expect(Object.keys(response.body)).toEqual(['error']);
    expect(await ticketCount(orderId)).toBe(0);
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await orderStatus(orderId)).toBe('closed');
  });

  it('fail 打到已支付：409，不释放座位', async () => {
    const holder = newHolder('paid-fail');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    expect((await postCallback({ orderId, result: 'success' })).status).toBe(200);

    const response = await postCallback({ orderId, result: 'fail' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' } });
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await orderStatus(orderId)).toBe('paid');
    expect(await ticketCount(orderId)).toBe(1);
  });
});

describe('POST /api/payments/callback —— 参数与不存在的订单', () => {
  it('订单不存在：404 ORDER_NOT_FOUND', async () => {
    const response = await postCallback({ orderId: 2_147_483_647, result: 'success' });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });
  });

  it('非法 result / 非法 orderId：400 INVALID_ARGUMENT，且完全不触达 DB', async () => {
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      const badBodies: unknown[] = [
        { orderId: 1, result: 'timeout' }, // timeout 不走回调（由 2.5 兜底）
        { orderId: 1, result: 'SUCCESS' },
        { orderId: 1 },
        { orderId: 0, result: 'success' },
        { orderId: -1, result: 'success' },
        { orderId: 1.5, result: 'success' },
        { orderId: '1', result: 'success' },
        { orderId: 2_147_483_648, result: 'success' },
        { orderId: null, result: 'success' },
        { result: 'success' },
        {}, // 无 body 字段
        [], // 不是对象
      ];

      for (const body of badBodies) {
        const response = await postCallback(body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('回调入口不校验身份：完全不带 X-Client-Id 也能正常结算', async () => {
    const holder = newHolder('noheader');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // postCallback 本身就不带任何头：这条用例把这个前提钉在契约上（网关不认人）。
    const response = await postCallback({ orderId, result: 'success' });
    expect(response.status).toBe(200);
    expect(await orderStatus(orderId)).toBe('paid');
  });
});

describe('POST /api/mock-gateway/pay —— mock 网关三态', () => {
  it('success：回调被投递，座位变 sold、出 1 张票', async () => {
    const holder = newHolder('gw-ok');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const response = await payViaGateway({ orderId, result: 'success' }, holder);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ order: { status: 'paid' } });
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await ticketCount(orderId)).toBe(1);

    // 座位图上的证据：该座位已经是 sold（回调真的走到了座位域，而不是只改订单）。
    const map = await request(app).get(`/api/shows/${showId}/seats`);
    const seat = (map.body as { seats: { id: number; status: string }[] }).seats.find((s) => s.id === seatId);
    expect(seat?.status).toBe('sold');
  });

  it('fail：订单 closed、座位 available、票 0 张', async () => {
    const holder = newHolder('gw-fail');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const response = await payViaGateway({ orderId, result: 'fail' }, holder);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ order: { status: 'closed' } });
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('timeout：无任何回调、无任何写入，订单仍 pending、座位仍 locked', async () => {
    const holder = newHolder('gw-timeout');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const response = await payViaGateway({ orderId, result: 'timeout' }, holder);

    // 200 + 原样回读状态（不是 201、不是 409）：网关「收了请求但没回话」不等于失败。
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ order: { status: 'pending' } });

    // 硬证据：三张表一个字节都没动。
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await ticketCount(orderId)).toBe(0);
    const stored = await prisma.order.findUnique({ where: { id: orderId }, select: { expiresAt: true } });
    expect(stored?.expiresAt.getTime()).toBeGreaterThan(Date.now() - 1_000);
  });

  it('非本人订单发起支付：404 ORDER_NOT_FOUND，不泄漏存在性', async () => {
    const owner = newHolder('gw-owner');
    const intruder = newHolder('gw-intruder');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, owner);

    for (const result of ['success', 'fail', 'timeout'] as const) {
      const response = await payViaGateway({ orderId, result }, intruder);
      expect(response.status, result).toBe(404);
      expect(response.body).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });
      // 「不是你的」与「不存在」必须是同一句文案：不能出现订单持有人、座位号等信息。
      // 座位号这一条**不能**写成子串包含：`String(seatId)` 会被 orderId 自己命中
      // （orderId=1002 里就有 '2'），座位 id 一多必然假红。改断言「文案里出现的数字恰为 orderId」——
      // 精确到「只有这一个数字」，比子串更强，且不受 id 大小影响。
      expect(JSON.stringify(response.body)).not.toContain(owner);
      expect(JSON.stringify(response.body).match(/\d+/g), result).toEqual([String(orderId)]);
    }

    // 别人的订单毫发无损。
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('缺 / 非法 X-Client-Id：400 INVALID_ARGUMENT，且先于任何 DB 访问（不会是 404）', async () => {
    // 用一个**不存在**的 orderId：若身份校验晚于 DB 查询，这里会先撞到 404 ORDER_NOT_FOUND。
    // 拿到 400 就证明「缺头 / 头非法」在触达 DB 之前就被拒了。
    const missingOrderId = 2_147_483_647;

    for (const clientId of [null, 'short', 'bad client id', 'x'.repeat(65)]) {
      const response = await payViaGateway({ orderId: missingOrderId, result: 'success' }, clientId);
      expect(response.status, String(clientId)).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }

    // 对照：同样的 orderId、合法的头 → 才该是 404（证明上面那四条不是被 orderId 挡下的）。
    const control = await payViaGateway({ orderId: missingOrderId, result: 'success' }, newHolder('gw-404'));
    expect(control.status).toBe(404);
    expect(control.body).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });
  });

  it('非法 result / 非法 orderId：400 INVALID_ARGUMENT（timeout 合法，success/fail 也合法）', async () => {
    const holder = newHolder('gw-bad');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    for (const body of [
      { orderId, result: 'pending' },
      { orderId, result: 'PAID' },
      { orderId, result: '' },
      { orderId: 0, result: 'success' },
      { orderId: 'abc', result: 'success' },
      { result: 'success' },
    ]) {
      const response = await payViaGateway(body, holder);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    }

    // 400 不留副作用：订单仍 pending、座位仍 locked、无票。
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await ticketCount(orderId)).toBe(0);
  });
});

describe('并发同 order 的 success 回调（ADR-4 / NFR-1）', () => {
  it('两个并发回调：两个都 200、恰 1 次写入，票数 1、座位 sold', async () => {
    const holder = newHolder('race');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const [first, second] = await Promise.all([
      postCallback({ orderId, result: 'success' }),
      postCallback({ orderId, result: 'success' }),
    ]);

    // 后到者在订单行锁上排队，前一个提交后读到 `paid` → 幂等返回，所以两个都该是 200。
    for (const response of [first, second]) {
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body).toMatchObject({ order: { status: 'paid' } });
    }
    // 两个响应指向同一张票：票只有一张。
    expect((first.body as { ticket: { id: number } }).ticket.id).toBe(
      (second.body as { ticket: { id: number } }).ticket.id,
    );

    expect(await ticketCount(orderId)).toBe(1);
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await orderStatus(orderId)).toBe('paid');
  });

  it('success 与 fail 并发（方向相反）：各自落在 200 / 409，终态自洽且不与写入相斥', async () => {
    const holder = newHolder('race-mixed');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 先到者赢：赢的是 success → 座位 sold + 1 张票；赢的是 fail → 座位 available + 0 张票。
    // 无论谁赢，输家都必须是「同向重放 200」或「相斥 409」—— 400 / 404 / 5xx 都是回归。
    const [success, failure] = await Promise.all([
      postCallback({ orderId, result: 'success' }),
      postCallback({ orderId, result: 'fail' }),
    ]);

    for (const response of [success, failure]) {
      expect([200, 409], JSON.stringify(response.body)).toContain(response.status);
      if (response.status !== 200) continue;
      // 200 的那个必须是一次真实结算的结果：`{ order: { status } }`，且 `paid` 时必须有票。
      const body = response.body as { order: { status: string }; ticket?: { id: number } };
      expect(typeof body.order.status).toBe('string');
      if (body.order.status === 'paid') expect(typeof body.ticket?.id).toBe('number');
    }
    // 方向相斥时输家只允许是 409 ORDER_NOT_PAYABLE（不是 400 / 404 / 5xx）。
    for (const response of [success, failure]) {
      if (response.status === 409) {
        expect(response.body).toMatchObject({ error: { code: 'ORDER_NOT_PAYABLE' } });
      }
    }

    const status = await orderStatus(orderId);
    const seat = await seatStatus(seatId);
    const tickets = await ticketCount(orderId);

    if (status === 'paid') {
      expect(seat).toBe('sold');
      expect(tickets).toBe(1);
    } else {
      expect(status).toBe('closed');
      expect(seat).toBe('available');
      expect(tickets).toBe(0);
    }
  });
});

describe('脏库：座位已不在 locked（结算必须整笔回滚）', () => {
  it('pending 订单的座位被直接改成 available：success 回调 409 CONCURRENT_CONFLICT，订单仍 pending、票 0 张、座位仍 available', async () => {
    const holder = newHolder('dirty-seat');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 模拟外部改库：订单仍 pending（本该对应一个 locked 座位），座位却被放回了可选。
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'available' } });

    const response = await postCallback({ orderId, result: 'success' });

    // 状态机 0 行 → 整笔回滚：绝不「座位仍在卖、票已开出」，也不把座位顺手改成 sold。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'CONCURRENT_CONFLICT' } });
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await ticketCount(orderId)).toBe(0);
    expect(await seatStatus(seatId)).toBe('available');
  });
});

describe('脏库：票表与订单状态不一致（绝不合成成功）', () => {
  it('订单已 paid 却没有票：success 回调 500 INTERNAL_ERROR，不凭空造票、不动座位', async () => {
    const holder = newHolder('paid-no-ticket');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 模拟外部改库：订单被直接置 paid，票却没有（正常路径下两者同一事务写入）。
    await prisma.order.update({ where: { id: orderId }, data: { status: 'paid' } });

    const response = await postCallback({ orderId, result: 'success' });

    // 「已出票」的幂等成功必须回读到票；回读不到就说明账本被改脏 —— 合成 200 等于谎报票已出。
    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(await ticketCount(orderId)).toBe(0);
    expect(await seatStatus(seatId)).toBe('locked');
  });

  it('pending 订单下已直插一张票（撞 UNIQUE(order_id)）：整笔回滚、订单仍 pending，500 而非合成 200', async () => {
    const holder = newHolder('dup-order-ticket');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 票在、订单却 pending：票与 paid 本该同一事务写下，这种组合只可能来自外部改库。
    await prisma.ticket.create({ data: { orderId, showId, seatId, holderId: holder } });

    const response = await postCallback({ orderId, result: 'success' });

    // 撞 UNIQUE(order_id) → 事务回滚 → 回读到票但订单不是 paid → 拒绝合成成功（不掩盖「钱没落账」）。
    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await ticketCount(orderId)).toBe(1);
  });

  it('同一座位已在他单出过票（撞 UNIQUE(seat_id, show_id)）：409 CONCURRENT_CONFLICT，不回滚成 200', async () => {
    const holder = newHolder('dup-seat-ticket');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    // 另一张订单先给同一座位出了票：真实库里被订单偏唯一索引挡住，这里直插模拟外部改库。
    await prisma.ticket.create({
      data: { orderId: orderId + 1_000_000, showId, seatId, holderId: 'someone-else' },
    });

    const response = await postCallback({ orderId, result: 'success' });

    // 静默成功会让两张票对应同一张椅子：必须显式失败，且整笔回滚（座位回 locked、订单回 pending）。
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'CONCURRENT_CONFLICT' } });
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await ticketCount(orderId)).toBe(0);
  });
});

describe('结算的事务预算（statement_timeout，NFR-1）', () => {
  it('订单行被占住时，回调在事务预算内被数据库取消并映射为 409，不会一直等下去', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const holder = newHolder('settle-blocked');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 用另一条连接占住订单行：结算事务的 `SELECT ... FOR UPDATE` 会被真正阻塞。
    // blocker 自己的事务预算要放宽到结算预算之上，否则先过期的是它。
    const blocker = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
        markRowHeld();
        await gate;
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    await rowHeld;

    try {
      const startedAt = Date.now();
      const response = await postCallback({ orderId, result: 'success' });
      const elapsedMs = Date.now() - startedAt;

      // Prisma 的 timeout 不取消已发出的语句；没有事务内 `statement_timeout` 时，
      // 这个请求会一直挂到 blocker 释放为止 —— 也就没有上界可断言。
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: 'CONCURRENT_CONFLICT' } });
      expect(elapsedMs).toBeLessThan(config.settlePaymentTimeoutMs + 2_000);
      expect(elapsedMs).toBeGreaterThanOrEqual(config.settleStatementTimeoutMs - 500);
      // 是数据库取消语句（SQLSTATE 57014，驱动把裸查询错误包成 P2010 并把 SQLSTATE 放进 meta），
      // 不是 Prisma 侧的事务超时（P2028）：两者都会映射为 409，但只有前者证明 `statement_timeout`
      // 真的写进了事务。
      const conflictWarn = warn.mock.calls.find((call) =>
        String(call[0]).includes('settlePayment 遇到可重试冲突'),
      );
      expect(conflictWarn).toBeDefined();
      expect(JSON.stringify((conflictWarn?.[2] as { meta?: unknown })?.meta)).toContain('57014');
      expect(await orderStatus(orderId)).toBe('pending');
      expect(await seatStatus(seatId)).toBe('locked');
      expect(await ticketCount(orderId)).toBe(0);
    } finally {
      releaseBlocker();
      await blocker;
    }
  });
});

describe('ticket 表的结构与索引（ADR-4 / NFR-4 / FR-11）', () => {
  it('索引形状：UNIQUE (order_id) 与 UNIQUE (seat_id, show_id) WHERE voided_at IS NULL', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'ticket'
      ORDER BY indexname
    `;
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));

    // 「一单一票」：幂等键 order_id 的物理兜底，仍是**全量**唯一（作废不放开补开第二张票）。
    expect(byName.get('ticket_order_id_key')).toContain('UNIQUE');
    expect(byName.get('ticket_order_id_key')).toContain('(order_id)');
    // 「一座一**有效**票」（Story 3.2）：作废后座位可再售，故全量唯一改成偏唯一；
    // 旧的 `ticket_seat_id_show_id_key` 已由 3.2 的迁移 DROP，不能再回来。
    expect(byName.get('ticket_seat_id_show_id_key')).toBeUndefined();
    expect(byName.get('ticket_seat_show_voided_key')).toContain('UNIQUE');
    expect(byName.get('ticket_seat_show_voided_key')).toContain('(seat_id, show_id)');
    expect(byName.get('ticket_seat_show_voided_key')).toContain('voided_at IS NULL');
  });

  it('查票索引：holder_id 单列索引存在且不是唯一（FR-11 的 WHERE 正是它）', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'ticket' AND indexname = 'ticket_holder_id_idx'
    `;

    expect(rows).toHaveLength(1);
    const indexdef = rows[0]?.indexdef ?? '';
    expect(indexdef).toContain('(holder_id)');
    // 一个人在同一场次可以持有多张票（不同座位）：唯一约束会把它变成「一场一票」。
    expect(indexdef).not.toContain('UNIQUE');
  });

  it('票表不存金额、不存三态状态：列就是 order_id / show_id / seat_id / holder_id / created_at / voided_at', async () => {
    const rows = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ticket'
      ORDER BY column_name
    `;
    // NFR-5：金额的唯一真相是 order.amount_cents；票上冗余一份就有第二个真相（3.3 对账无法裁）。
    // Story 3.2：只有 `voided_at` 这一个失效事实（可空时间戳），没有 `status` 三态列 ——
    // 「有效 / 已作废」是不可逆的一次性事实，三态枚举会造出没有事实来源的中间态。
    expect(rows.map((row) => row.column_name)).toEqual([
      'created_at',
      'holder_id',
      'id',
      'order_id',
      'seat_id',
      'show_id',
      'voided_at',
    ]);
  });

  it('同一订单第二条票被物理拒绝（P2002），同一座位在第二张订单下也被拒绝', async () => {
    const holder = newHolder('p2002');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const first = await prisma.ticket.create({ data: { orderId, showId, seatId, holderId: holder } });

    // ① 一单一票。
    await expect(
      prisma.ticket.create({ data: { orderId, showId, seatId, holderId: holder } }),
    ).rejects.toMatchObject({ code: 'P2002' });

    // ② 一座一票：把首单关掉（否则 order 的**偏**唯一索引 `(seat_id, show_id) WHERE status <> 'closed'`
    //    会先挡住第二张订单，测不到票表），再让新订单尝试给同一座位出票 —— 仍然必须被拒。
    await prisma.order.update({ where: { id: orderId }, data: { status: 'closed' } });
    const otherOrder = await prisma.order.create({
      data: {
        showId,
        seatId,
        holderId: holder,
        amountCents: 4500,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await expect(
      prisma.ticket.create({ data: { orderId: otherOrder.id, showId, seatId, holderId: holder } }),
    ).rejects.toMatchObject({ code: 'P2002' });

    expect(await prisma.ticket.count({ where: { showId } })).toBe(1);
    expect(first.id).toBeGreaterThan(0);
  });
});
