import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { voidTicket } from '../src/order/void-ticket.service';
import { writeOpsAudit } from '../src/shared/audit';
import { prisma } from '../src/shared/db';

/**
 * 运营强制释放与作废（Story 3.2 / FR-13 / NFR-4）—— 冻结块 I/O 矩阵的 12 行、AC1–AC10、AC12。
 *
 * 取数与写路径全部走真实现（`createApp()` 不传 overrides），只把「令牌」当成 external input：
 * 幂等、并发、开场口径这些判据都依赖数据库的行锁与唯一约束，注入假实现会把要验的东西一起换掉。
 *
 * 夹具分两场：`showFuture`（2027 开场，未开场）与 `showStarted`（2026 开场，已开场）。
 * 每次断言只针对本夹具的 `showId`：对账 / 审计表都是全库的，别人留下的行不该让本文件红。
 */
const OPERATOR_TOKEN = 'test-operator-token';
const HOLDER = 'ops-actions-holder';
const app = createApp();

const SECOND = 1000;
const PRICE_CENTS = 4500;

let showFuture = 0;
let showStarted = 0;
/** 附加场次：隔离「本身就不一致」的夹具形态，免得污染 `showFuture` 的「对账干净」断言。 */
let showExtra = 0;

/**
 * 一个**在 `show` 表里不存在**的场次 id（超出任何自增序列，且在 int4 范围内）。
 * `order` / `ticket` 都没有外键，因此可以造出「票指向不存在的场次」这一形态 ——
 * `seat` 有外键，所以「座位也一起不存在」没法造，见用例里的说明。
 */
const MISSING_SHOW_ID = 2_000_000_001;

/** 座位与账本 id（按用途命名，断言里读起来就是矩阵行）。 */
const fx = {
  expiredLockSeat: 0,
  expiredLockId: 0,
  noLedgerSeat: 0,
  validLockSeat: 0,
  validLockId: 0,
  orderHeldSeat: 0,
  orderHeldId: 0,
  availableSeat: 0,
  soldSeat: 0,
  /** 未开场作废的主用票。 */
  voidSeat: 0,
  voidOrderId: 0,
  voidTicketId: 0,
  /** 重复作废。 */
  repeatSeat: 0,
  repeatTicketId: 0,
  /** 并发作废。 */
  concurrentSeat: 0,
  concurrentTicketId: 0,
  /** 开场边界（直接调 service，`now === startsAt`）。 */
  boundarySeat: 0,
  boundaryTicketId: 0,
  /** 已开场作废。 */
  startedSeat: 0,
  startedTicketId: 0,
  /** `locked` 座位 + `paid` 订单（带票）：`paid` 同样算占位。 */
  paidOrderSeat: 0,
  paidOrderId: 0,
  /** `available` 座位 + `paid` 订单 + 有效票：作废时座位已不在 `sold`（部分成功语义）。 */
  seatNotSoldSeat: 0,
  seatNotSoldTicketId: 0,
  /** 票的 `showId` 在库里不存在（孤儿票）时指向的真实 `sold` 座位。 */
  missingShowSeat: 0,
  /** 注入「拿不到开场时间」的用例：座位与票同场次，才能证明座位没被释放。 */
  missingShowInjectedSeat: 0,
  missingShowInjectedTicketId: 0,
  /** 同一座位并发强制释放。 */
  concurrentReleaseSeat: 0,
};

/** 给一个已存在的 `sold` 座位补上「已支付订单 + 票」（支付成功后的正常账本形态）。 */
async function makeSoldOn(
  showId: number,
  seatId: number,
): Promise<{ seatId: number; orderId: number; ticketId: number }> {
  const order = await prisma.order.create({
    data: {
      showId,
      seatId,
      holderId: HOLDER,
      status: 'paid',
      amountCents: PRICE_CENTS,
      expiresAt: new Date(Date.now() + 300 * SECOND),
    },
  });
  const ticket = await prisma.ticket.create({
    data: { orderId: order.id, showId, seatId, holderId: HOLDER },
  });
  return { seatId, orderId: order.id, ticketId: ticket.id };
}

/** 造一张「已售出」的座位：sold + paid 订单 + 票。 */
async function makeSoldSeat(
  showId: number,
  colLabel: string,
): Promise<{ seatId: number; orderId: number; ticketId: number }> {
  const seat = await prisma.seat.create({
    data: { showId, rowLabel: 'B', colLabel, status: 'sold' },
  });
  return makeSoldOn(showId, seat.id);
}

function forceRelease(showId: number, seatId: number, token: string | null = OPERATOR_TOKEN) {
  const pending = request(app).post(`/api/ops/shows/${showId}/seats/${seatId}/force-release`);
  return token === null ? pending : pending.set('X-Operator-Token', token);
}

function voidRequest(ticketId: number, token: string | null = OPERATOR_TOKEN) {
  const pending = request(app).post(`/api/ops/tickets/${ticketId}/void`);
  return token === null ? pending : pending.set('X-Operator-Token', token);
}

async function auditsOf(seatId: number) {
  return prisma.opsActionLog.findMany({
    where: { seatId },
    orderBy: { id: 'asc' },
    select: { action: true, outcome: true, showId: true, seatId: true, ticketId: true },
  });
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;

  const future = await prisma.show.create({
    data: {
      title: '测试场次 · 3.2 未开场',
      screen: '测试厅',
      // 远期固定值（与 seed 同理）：若被时间追上，所有「未开场」断言会整体反转。
      startsAt: new Date('2027-06-01T11:30:00.000Z'),
      priceCents: PRICE_CENTS,
      seats: {
        create: [
          { rowLabel: 'A', colLabel: '1', status: 'locked' },
          { rowLabel: 'A', colLabel: '2', status: 'locked' },
          { rowLabel: 'A', colLabel: '3', status: 'locked' },
          { rowLabel: 'A', colLabel: '4', status: 'locked' },
          { rowLabel: 'A', colLabel: '5', status: 'available' },
          { rowLabel: 'A', colLabel: '6', status: 'sold' },
        ],
      },
    },
    include: { seats: true },
  });
  showFuture = future.id;

  const started = await prisma.show.create({
    data: {
      title: '测试场次 · 3.2 已开场',
      screen: '测试厅',
      startsAt: new Date('2026-01-01T00:00:00.000Z'),
      priceCents: PRICE_CENTS,
    },
  });
  showStarted = started.id;

  // 附加场次（未开场）：放「本身就不满足不变式」的夹具（`locked` + `paid` 订单 + 票、
  // `available` + `paid` 订单 + 票），这样 `showFuture` 仍能在作废后保持「对账零不一致」。
  const extra = await prisma.show.create({
    data: {
      title: '测试场次 · 3.2 附加形态',
      screen: '测试厅',
      startsAt: new Date('2027-07-01T11:30:00.000Z'),
      priceCents: PRICE_CENTS,
      seats: {
        create: [
          { rowLabel: 'A', colLabel: '1', status: 'locked' },
          { rowLabel: 'A', colLabel: '2', status: 'available' },
          { rowLabel: 'A', colLabel: '3', status: 'sold' },
          { rowLabel: 'A', colLabel: '4', status: 'locked' },
          { rowLabel: 'A', colLabel: '5', status: 'sold' },
        ],
      },
    },
    include: { seats: true },
  });
  showExtra = extra.id;
  const extraIdByCol = new Map(extra.seats.map((seat) => [seat.colLabel, seat.id]));
  const extraSeatId = (col: string): number => {
    const id = extraIdByCol.get(col);
    if (id === undefined) throw new Error(`附加夹具座位缺失：${col}`);
    return id;
  };

  const idByCol = new Map(future.seats.map((seat) => [seat.colLabel, seat.id]));
  const seatId = (col: string): number => {
    const id = idByCol.get(col);
    if (id === undefined) throw new Error(`夹具座位缺失：${col}`);
    return id;
  };

  fx.expiredLockSeat = seatId('1');
  fx.noLedgerSeat = seatId('2');
  fx.validLockSeat = seatId('3');
  fx.orderHeldSeat = seatId('4');
  fx.availableSeat = seatId('5');
  fx.soldSeat = seatId('6');

  const now = Date.now();

  // 座位 1：卡死形态之一 —— `locked` + 一条已过期但未回收的锁。
  const expiredLock = await prisma.lock.create({
    data: {
      showId: showFuture,
      seatId: fx.expiredLockSeat,
      holderId: HOLDER,
      expiresAt: new Date(now - SECOND),
    },
  });
  fx.expiredLockId = expiredLock.id;

  // 座位 2：卡死形态之二 —— `locked` 但没有任何账本（种子库与 1.3 遗留的形态）。

  // 座位 3：`locked` + 一把**未过期**的有效锁（不构成卡死）。
  const validLock = await prisma.lock.create({
    data: {
      showId: showFuture,
      seatId: fx.validLockSeat,
      holderId: HOLDER,
      expiresAt: new Date(now + 120 * SECOND),
    },
  });
  fx.validLockId = validLock.id;

  // 座位 4：订单接管 —— 锁已释放、座位仍 `locked`、订单 `pending`。
  await prisma.lock.create({
    data: {
      showId: showFuture,
      seatId: fx.orderHeldSeat,
      holderId: HOLDER,
      expiresAt: new Date(now + 120 * SECOND),
      releasedAt: new Date(now),
    },
  });
  const heldOrder = await prisma.order.create({
    data: {
      showId: showFuture,
      seatId: fx.orderHeldSeat,
      holderId: HOLDER,
      status: 'pending',
      amountCents: PRICE_CENTS,
      expiresAt: new Date(now + 300 * SECOND),
    },
  });
  fx.orderHeldId = heldOrder.id;

  // 座位 6：已售 + 已支付订单 + 票（强制释放不该碰它）。
  await makeSoldOn(showFuture, fx.soldSeat);

  // 未开场作废的主用例 / 重复作废 / 并发作废 / 开场边界 —— 各占一座（同场次、不同列）。
  const voidFixture = await makeSoldSeat(showFuture, '7');
  fx.voidSeat = voidFixture.seatId;
  fx.voidOrderId = voidFixture.orderId;
  fx.voidTicketId = voidFixture.ticketId;

  const repeat = await makeSoldSeat(showFuture, '8');
  fx.repeatSeat = repeat.seatId;
  fx.repeatTicketId = repeat.ticketId;

  const concurrent = await makeSoldSeat(showFuture, '9');
  fx.concurrentSeat = concurrent.seatId;
  fx.concurrentTicketId = concurrent.ticketId;

  // 开场边界：`now === startsAt` 的形态归「已开场」一侧（作废后座位必须仍 sold）。
  const boundary = await makeSoldSeat(showStarted, '2');
  fx.boundarySeat = boundary.seatId;
  fx.boundaryTicketId = boundary.ticketId;

  // 已开场：同一形态，但 `startsAt <= now`，作废后座位必须仍 `sold`。
  const startedFixture = await makeSoldSeat(showStarted, '1');
  fx.startedSeat = startedFixture.seatId;
  fx.startedTicketId = startedFixture.ticketId;

  // 附加场次 A1：订单接管（锁已释放、座位仍 `locked`）+ 订单 **`paid`** + 票。
  // `paid` 同样算占位：只按 `pending` 计数时，这条会静默放走一个已经卖出去的座位。
  fx.paidOrderSeat = extraSeatId('1');
  await prisma.lock.create({
    data: {
      showId: showExtra,
      seatId: fx.paidOrderSeat,
      holderId: HOLDER,
      expiresAt: new Date(now + 120 * SECOND),
      releasedAt: new Date(now),
    },
  });
  const paidOrder = await makeSoldOn(showExtra, fx.paidOrderSeat);
  fx.paidOrderId = paidOrder.orderId;

  // 附加场次 A2：`available` 座位 + `paid` 订单 + 有效票 —— 座位已不在 `sold` 的作废形态。
  fx.seatNotSoldSeat = extraSeatId('2');
  fx.seatNotSoldTicketId = (await makeSoldOn(showExtra, fx.seatNotSoldSeat)).ticketId;

  // 附加场次 A3：`sold` + `paid` 订单 + 票，用于「拿不到开场时间 → 按已开场处理」。
  fx.missingShowInjectedSeat = extraSeatId('3');
  fx.missingShowInjectedTicketId = (await makeSoldOn(showExtra, fx.missingShowInjectedSeat)).ticketId;

  // 附加场次 A4：`locked` 且没有任何账本 —— 并发强制释放的靶子。
  fx.concurrentReleaseSeat = extraSeatId('4');

  // 附加场次 A5：`sold` 但没有票 —— 孤儿票（场次不存在的票）指向的那一格。
  fx.missingShowSeat = extraSeatId('5');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  const showIds = [showFuture, showStarted, showExtra, MISSING_SHOW_ID];
  // 表之间没有外键：按「后写的先清」顺序删干净（退款行先于票 / 订单）。
  const orders = await prisma.order.findMany({
    where: { showId: { in: showIds } },
    select: { id: true },
  });
  await prisma.refundRecord.deleteMany({ where: { orderId: { in: orders.map((row) => row.id) } } });
  await prisma.opsActionLog.deleteMany({ where: { showId: { in: showIds } } });
  await prisma.ticket.deleteMany({ where: { showId: { in: showIds } } });
  await prisma.order.deleteMany({ where: { showId: { in: showIds } } });
  await prisma.lock.deleteMany({ where: { showId: { in: showIds } } });
  await prisma.seat.deleteMany({ where: { showId: { in: showIds } } });
  await prisma.show.deleteMany({ where: { id: { in: showIds } } });
  await prisma.$disconnect();
});

describe('强制释放（矩阵行 1–3、5、6）', () => {
  it('座位 locked + 已过期锁 → 200 { released: true }：账本置位、座位回可选、审计 1 行', async () => {
    const response = await forceRelease(showFuture, fx.expiredLockSeat);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ released: true });
    expect(response.headers['cache-control']).toBe('no-store');

    const lock = await prisma.lock.findUnique({ where: { id: fx.expiredLockId } });
    expect(lock?.releasedAt).not.toBeNull();

    const seat = await prisma.seat.findUnique({ where: { id: fx.expiredLockSeat } });
    expect(seat?.status).toBe('available');

    const audits = await auditsOf(fx.expiredLockSeat);
    expect(audits).toEqual([
      {
        action: 'force_release',
        outcome: 'applied',
        showId: showFuture,
        seatId: fx.expiredLockSeat,
        ticketId: null,
      },
    ]);
  });

  it('座位 locked 但没有任何账本 → 200 { released: true }（只放座位），审计 1 行', async () => {
    const response = await forceRelease(showFuture, fx.noLedgerSeat);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ released: true });

    const seat = await prisma.seat.findUnique({ where: { id: fx.noLedgerSeat } });
    expect(seat?.status).toBe('available');
    expect(await auditsOf(fx.noLedgerSeat)).toHaveLength(1);
  });

  it('同一座位重复强制释放 → 200 { alreadyReleased: true }，不写第二行审计', async () => {
    const response = await forceRelease(showFuture, fx.expiredLockSeat);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ alreadyReleased: true });
    // 审计仍只有首次那 1 行：幂等重放不是第二次处置（Design Note 6）。
    expect(await auditsOf(fx.expiredLockSeat)).toHaveLength(1);
  });

  it('座位本就 available → 200 { alreadyReleased: true }，零审计', async () => {
    const response = await forceRelease(showFuture, fx.availableSeat);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ alreadyReleased: true });
    expect(await auditsOf(fx.availableSeat)).toHaveLength(0);
  });

  it('座位被未过期的有效锁持着 → 409 LOCK_NOT_EXPIRED，账本 / 座位 / 审计三者都不动', async () => {
    const response = await forceRelease(showFuture, fx.validLockSeat);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('LOCK_NOT_EXPIRED');

    const lock = await prisma.lock.findUnique({ where: { id: fx.validLockId } });
    expect(lock?.releasedAt).toBeNull();
    const seat = await prisma.seat.findUnique({ where: { id: fx.validLockSeat } });
    expect(seat?.status).toBe('locked');
    expect(await auditsOf(fx.validLockSeat)).toHaveLength(0);
  });

  it('座位被未关单订单占着 → 409 ORDER_HOLDS_SEAT，订单 / 座位 / 审计都不动', async () => {
    const response = await forceRelease(showFuture, fx.orderHeldSeat);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ORDER_HOLDS_SEAT');

    const order = await prisma.order.findUnique({ where: { id: fx.orderHeldId } });
    expect(order?.status).toBe('pending');
    const seat = await prisma.seat.findUnique({ where: { id: fx.orderHeldSeat } });
    expect(seat?.status).toBe('locked');
    expect(await auditsOf(fx.orderHeldSeat)).toHaveLength(0);
  });

  it('座位被 `paid` 订单占着同样拒绝 → 409 ORDER_HOLDS_SEAT，订单 / 座位 / 审计都不动', async () => {
    // `paid` 与 `pending` 都是「订单还活着」（`listOpenOrderSeatKeys` 与 `hasOpenOrderOnSeat` 同一谓词）：
    // 只算 `pending` 会让「支付成功、还没开场」的座位被强制释放回可选 —— 那张票还在观众手里。
    const response = await forceRelease(showExtra, fx.paidOrderSeat);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ORDER_HOLDS_SEAT');

    const order = await prisma.order.findUnique({ where: { id: fx.paidOrderId } });
    expect(order?.status).toBe('paid');
    const seat = await prisma.seat.findUnique({ where: { id: fx.paidOrderSeat } });
    expect(seat?.status).toBe('locked');
    expect(await auditsOf(fx.paidOrderSeat)).toHaveLength(0);
  });

  it('同一座位并发强制释放：恰一个 released、恰一个 alreadyReleased、审计恰 1 行', async () => {
    // 座位行 `FOR UPDATE` 把两次处置排队：后到者在行锁释放后读到**已提交**的 `available`，
    // 于是自然落到幂等分支。两次都判 `locked` 就会写出两行审计、甚至两次跃迁。
    const [left, right] = await Promise.all([
      forceRelease(showExtra, fx.concurrentReleaseSeat),
      forceRelease(showExtra, fx.concurrentReleaseSeat),
    ]);

    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(right.status, JSON.stringify(right.body)).toBe(200);

    const bodies = [left.body as Record<string, unknown>, right.body as Record<string, unknown>];
    expect(bodies.filter((body) => body.released === true)).toHaveLength(1);
    expect(bodies.filter((body) => body.alreadyReleased === true)).toHaveLength(1);

    expect(await auditsOf(fx.concurrentReleaseSeat)).toHaveLength(1);
    const seat = await prisma.seat.findUnique({ where: { id: fx.concurrentReleaseSeat } });
    expect(seat?.status).toBe('available');
  });

  it('座位已售 → 409 SEAT_NOT_LOCKED（强制释放只管 locked），审计零行', async () => {
    const response = await forceRelease(showFuture, fx.soldSeat);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SEAT_NOT_LOCKED');
    const seat = await prisma.seat.findUnique({ where: { id: fx.soldSeat } });
    expect(seat?.status).toBe('sold');
    expect(await auditsOf(fx.soldSeat)).toHaveLength(0);
  });

  it('座位不存在 / 不属于该场次 → 404 SEAT_NOT_FOUND，零写入', async () => {
    const wrongShow = await forceRelease(showStarted, fx.soldSeat);
    expect(wrongShow.status).toBe(404);
    expect(wrongShow.body.error.code).toBe('SEAT_NOT_FOUND');

    const missing = await forceRelease(showFuture, 99_999_999);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('SEAT_NOT_FOUND');
  });

  it('路径 id 非正整数 → 400 INVALID_ARGUMENT（不触达写命令）', async () => {
    const spy = vi.fn(async () => ({ released: true as const }));
    const spied = createApp({ forceReleaseSeat: spy });

    for (const path of [
      `/api/ops/shows/abc/seats/1/force-release`,
      `/api/ops/shows/1/seats/1.5/force-release`,
      `/api/ops/shows/0/seats/1/force-release`,
    ]) {
      const response = await request(spied).post(path).set('X-Operator-Token', OPERATOR_TOKEN);
      expect(response.status, path).toBe(400);
      expect(response.body.error.code).toBe('INVALID_ARGUMENT');
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('作废（矩阵行 7–10、AC4–AC7）', () => {
  it('未开场作废 → 200 voided + 座位释放 + 退款 1 行（金额取订单）+ 订单 closed + 审计 1 行', async () => {
    const response = await voidRequest(fx.voidTicketId);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const body = response.body as {
      voided: true;
      seatReleased: boolean;
      refund: {
        id: number;
        ticketId: number;
        orderId: number;
        amountCents: number;
        status: string;
        createdAt: string;
      };
    };
    expect(body.voided).toBe(true);
    expect(body.seatReleased).toBe(true);
    expect(body.refund.ticketId).toBe(fx.voidTicketId);
    expect(body.refund.orderId).toBe(fx.voidOrderId);
    // 金额只取 `order.amountCents`（NFR-5）：整数分原样。
    expect(body.refund.amountCents).toBe(PRICE_CENTS);
    expect(body.refund.status).toBe('registered');
    expect(body.refund.createdAt).toBe(new Date(body.refund.createdAt).toISOString());
    expect(response.headers['cache-control']).toBe('no-store');

    const ticket = await prisma.ticket.findUnique({ where: { id: fx.voidTicketId } });
    expect(ticket?.voidedAt).not.toBeNull();

    const refunds = await prisma.refundRecord.findMany({ where: { ticketId: fx.voidTicketId } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.amountCents).toBe(PRICE_CENTS);

    const seat = await prisma.seat.findUnique({ where: { id: fx.voidSeat } });
    expect(seat?.status).toBe('available');

    const order = await prisma.order.findUnique({ where: { id: fx.voidOrderId } });
    expect(order?.status).toBe('closed');
    expect(order?.closedAt).not.toBeNull();

    const audits = await auditsOf(fx.voidSeat);
    expect(audits).toEqual([
      {
        action: 'void_ticket',
        outcome: 'applied',
        showId: showFuture,
        seatId: fx.voidSeat,
        ticketId: fx.voidTicketId,
      },
    ]);

    // 处置完立刻对账：本场次此刻应当干净。这一句是**规则 5 的检出能力**所在 ——
    // 若作废只放座、不把订单置 closed，「座位 available + 订单 paid」会当场被 R5 报出来。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reconciled = await request(app)
      .post('/api/ops/reconcile')
      .set('X-Operator-Token', OPERATOR_TOKEN);
    expect(reconciled.status).toBe(200);
    const report = reconciled.body as {
      mismatches: { type: string; showId: number; seatId: number }[];
    };
    expect(report.mismatches.filter((mismatch) => mismatch.showId === showFuture)).toEqual([]);
  });

  it('已开场作废 → 票失效 + 退款登记，但座位保持 sold（FR-13）', async () => {
    const response = await voidRequest(fx.startedTicketId);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const body = response.body as { voided: true; seatReleased: boolean; refund: { amountCents: number } };
    expect(body.voided).toBe(true);
    expect(body.seatReleased).toBe(false);
    expect(body.refund.amountCents).toBe(PRICE_CENTS);

    const seat = await prisma.seat.findUnique({ where: { id: fx.startedSeat } });
    expect(seat?.status).toBe('sold');

    const ticket = await prisma.ticket.findUnique({ where: { id: fx.startedTicketId } });
    expect(ticket?.voidedAt).not.toBeNull();

    expect(
      await prisma.refundRecord.count({ where: { ticketId: fx.startedTicketId } }),
    ).toBe(1);
    expect(await auditsOf(fx.startedSeat)).toHaveLength(1);
  });

  it('重复作废同一张票 → 200 { alreadyVoided: true, refund }：退款仍 1 行、座位不变、审计仍 1 行', async () => {
    const first = await voidRequest(fx.repeatTicketId);
    expect(first.status).toBe(200);
    const firstRefund = (first.body as { refund: { id: number } }).refund.id;

    const second = await voidRequest(fx.repeatTicketId);

    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const body = second.body as { alreadyVoided: true; refund: { id: number } };
    expect(body.alreadyVoided).toBe(true);
    // 回读的是**原**退款记录（同一行），不是新插一行。
    expect(body.refund.id).toBe(firstRefund);
    expect(body).not.toHaveProperty('voided');

    expect(await prisma.refundRecord.count({ where: { ticketId: fx.repeatTicketId } })).toBe(1);
    expect(await auditsOf(fx.repeatSeat)).toHaveLength(1);

    const seat = await prisma.seat.findUnique({ where: { id: fx.repeatSeat } });
    expect(seat?.status).toBe('available');
  });

  it('票不存在 → 404 TICKET_NOT_FOUND', async () => {
    const response = await voidRequest(99_999_999);

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('TICKET_NOT_FOUND');
  });

  it('并发作废同一张票 → 恰一份退款、恰一次释放、恰一行审计（AC7）', async () => {
    const [left, right] = await Promise.all([
      voidRequest(fx.concurrentTicketId),
      voidRequest(fx.concurrentTicketId),
    ]);

    expect(left.status, JSON.stringify(left.body)).toBe(200);
    expect(right.status, JSON.stringify(right.body)).toBe(200);

    const bodies = [left.body as Record<string, unknown>, right.body as Record<string, unknown>];
    // 恰一个 `voided: true`、恰一个 `alreadyVoided: true`（先到者改、后到者见已作废）。
    expect(bodies.filter((body) => body.voided === true)).toHaveLength(1);
    expect(bodies.filter((body) => body.alreadyVoided === true)).toHaveLength(1);

    expect(await prisma.refundRecord.count({ where: { ticketId: fx.concurrentTicketId } })).toBe(1);
    expect(await auditsOf(fx.concurrentSeat)).toHaveLength(1);

    const seat = await prisma.seat.findUnique({ where: { id: fx.concurrentSeat } });
    expect(seat?.status).toBe('available');
  });

  it('开场边界：`startsAt == now` 视为已开场（不释放座位）', async () => {
    const startsAt = new Date('2027-06-01T11:30:00.000Z');

    const outcome = await voidTicket({
      ticketId: fx.boundaryTicketId,
      now: startsAt,
      readShowStartsAt: async () => startsAt,
    });

    expect(outcome).toMatchObject({ voided: true, seatReleased: false });
    const seat = await prisma.seat.findUnique({ where: { id: fx.boundarySeat } });
    expect(seat?.status).toBe('sold');
  });

  it('座位已不在 `sold` 时作废：票照废、退款照登记，`seatReleased:false` 且不回滚', async () => {
    // 部分成功语义：FR-13 首要目的是「票失效 + 退款登记」，座位已不归这张票时放不放都不改变归属 ——
    // 回滚（409）会让运营永远处置不了这张异常票，那正是本故事要修的问题。
    const response = await voidRequest(fx.seatNotSoldTicketId);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ voided: true, seatReleased: false });

    const ticket = await prisma.ticket.findUnique({ where: { id: fx.seatNotSoldTicketId } });
    expect(ticket?.voidedAt).not.toBeNull();
    expect(await prisma.refundRecord.count({ where: { ticketId: fx.seatNotSoldTicketId } })).toBe(1);
    expect(await auditsOf(fx.seatNotSoldSeat)).toHaveLength(1);

    // 座位保持 `available`（既没被「释放」成别的状态，也没被这次作废打回 `locked`）。
    const seat = await prisma.seat.findUnique({ where: { id: fx.seatNotSoldSeat } });
    expect(seat?.status).toBe('available');
  });

  it('拿不到开场时间（场次行缺失）→ 按已开场处理，不释放座位', async () => {
    // ① 票的 `showId` 在 `show` 表里不存在：`order` / `ticket` 都没有外键，所以这种孤儿票造得出来；
    //    `seat` 有外键（`ON DELETE CASCADE`），因此「座位也一起不存在」造不出来 —— 座位取它真实指向的
    //    那一格（`sold`），本条验证「不作废失败、也不动座位」。
    const orphanOrder = await prisma.order.create({
      data: {
        showId: MISSING_SHOW_ID,
        seatId: fx.missingShowSeat,
        holderId: HOLDER,
        status: 'paid',
        amountCents: PRICE_CENTS,
        expiresAt: new Date(Date.now() + 300 * SECOND),
      },
    });
    const orphanTicket = await prisma.ticket.create({
      data: {
        orderId: orphanOrder.id,
        showId: MISSING_SHOW_ID,
        seatId: fx.missingShowSeat,
        holderId: HOLDER,
      },
    });

    const response = await voidRequest(orphanTicket.id);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ voided: true, seatReleased: false });
    expect(await prisma.refundRecord.count({ where: { ticketId: orphanTicket.id } })).toBe(1);
    expect((await prisma.seat.findUnique({ where: { id: fx.missingShowSeat } }))?.status).toBe('sold');

    // ② 同一个「拿不到开场时间」的判据，但座位与票同场次（座位可被跃迁）：直接注入 `null`。
    //    若把安全默认改成「拿不到就当未开场」（`startsAt !== null && startsAt <= now`），
    //    座位会被放回 `available`，本条即红。
    const outcome = await voidTicket({
      ticketId: fx.missingShowInjectedTicketId,
      now: new Date(),
      readShowStartsAt: async () => null,
    });

    expect(outcome).toMatchObject({ voided: true, seatReleased: false });
    expect(
      (await prisma.seat.findUnique({ where: { id: fx.missingShowInjectedSeat } }))?.status,
    ).toBe('sold');
    expect(
      await prisma.refundRecord.count({ where: { ticketId: fx.missingShowInjectedTicketId } }),
    ).toBe(1);
  });

  it('作废后再售同一座位 → 第二张票插入成功，两张票中恰一张 voided_at IS NULL（AC9）', async () => {
    // 上一条「未开场作废」已把 `voidSeat` 放回可选：这里是它的真实再售路径（付款成功出第二张票）。
    const secondOrder = await prisma.order.create({
      data: {
        showId: showFuture,
        seatId: fx.voidSeat,
        holderId: HOLDER,
        status: 'paid',
        amountCents: PRICE_CENTS,
        expiresAt: new Date(Date.now() + 300 * SECOND),
      },
    });
    const secondTicket = await prisma.ticket.create({
      data: { orderId: secondOrder.id, showId: showFuture, seatId: fx.voidSeat, holderId: HOLDER },
    });
    // 再售的结算会把座位推到 sold（`locked → sold`）；这里补上同一步，夹具才与真实终态一致。
    await prisma.seat.update({ where: { id: fx.voidSeat }, data: { status: 'sold' } });

    const tickets = await prisma.ticket.findMany({
      where: { seatId: fx.voidSeat, showId: showFuture },
      select: { id: true, voidedAt: true },
    });
    expect(tickets).toHaveLength(2);
    expect(tickets.filter((ticket) => ticket.voidedAt === null)).toHaveLength(1);
    expect(tickets.find((ticket) => ticket.id === secondTicket.id)?.voidedAt).toBeNull();

    // 座位回到 `sold`（新票已出）：这正是「一座一有效票」的完整语义。
    const seat = await prisma.seat.findUnique({ where: { id: fx.voidSeat } });
    expect(seat?.status).toBe('sold');

    // 反向：偏唯一索引仍然挡住「同一座位两张**有效**票」（超卖的最终闸）。去掉它这条会红 ——
    // 只断言「作废后能再售」是不够的：没有索引时那个插入同样成功，缺口就藏起来了。
    // 同一座位只能有一条**未关单**订单（`order_seat_active_idx`），故先把第二张订单关掉再开第三张 ——
    // 这条用例要验的是票侧的偏唯一索引，不是订单侧的那条闸。
    await prisma.order.update({ where: { id: secondOrder.id }, data: { status: 'closed' } });

    const thirdOrder = await prisma.order.create({
      data: {
        showId: showFuture,
        seatId: fx.voidSeat,
        holderId: HOLDER,
        status: 'paid',
        amountCents: PRICE_CENTS,
        expiresAt: new Date(Date.now() + 300 * SECOND),
      },
    });
    // 先把它关单（否则撞的是订单侧的 `order_seat_active_idx`，那是另一条闸，与本条无关）。
    await prisma.order.update({ where: { id: thirdOrder.id }, data: { status: 'closed' } });

    await expect(
      prisma.ticket.create({
        data: { orderId: thirdOrder.id, showId: showFuture, seatId: fx.voidSeat, holderId: HOLDER },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    // 收尾：这张多余订单不该留在夹具里。
    await prisma.order.delete({ where: { id: thirdOrder.id } });
  });

  it('作废态从观众侧可见：GET /api/tickets 里该票 voided=true（不新建验票端点）', async () => {
    const response = await request(app).get('/api/tickets?page_size=100').set('X-Client-Id', HOLDER);

    expect(response.status).toBe(200);
    const body = response.body as { items: { id: number; voided: boolean }[] };
    const voided = body.items.find((item) => item.id === fx.voidTicketId);
    expect(voided?.voided).toBe(true);
    // 新售出的那张（未作废）为 false —— 布尔不是恒 true。
    expect(body.items.some((item) => item.voided === false)).toBe(true);
  });
});

describe('作废后对账（AC10）', () => {
  it('未开场作废完成后跑对账：本次作废不新增任何不一致', async () => {
    // 对账是全库的：种子库 / 别的用例留下的行可能让 `total > 0`，因此只断言「本夹具的座位不在明细里」。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const response = await request(app)
      .post('/api/ops/reconcile')
      .set('X-Operator-Token', OPERATOR_TOKEN);

    expect(response.status).toBe(200);
    const body = response.body as {
      status: string;
      total: number;
      mismatches: { type: string; showId: number; seatId: number }[];
    };

    expect(body.mismatches.filter((mismatch) => mismatch.showId === showFuture)).toEqual([]);
    // 已作废票的座位（voidSeat）已再售出、订单已 closed：三条规则都不该报它。
    expect(
      body.mismatches.filter(
        (mismatch) => mismatch.showId === showFuture && mismatch.seatId === fx.voidSeat,
      ),
    ).toEqual([]);
  });

  it('已开场作废的座位**不再**被规则 1 报出（人方 2026-12-12 裁定：`sold` 只要求存在任意票行）', async () => {
    // 旧口径（3.2 交付时）把这一格报成 `SOLD_WITHOUT_TICKET`：座位仍 `sold`、票已失效。
    // 人方 2026-12-12 裁定规则 1 改为「存在任意票行（含已作废）即一致」，并明确判据不得引入
    // `starts_at` / 当前时间 —— 否则对账结论就会随扫描时刻漂移。这条用例按裁定**故意翻转**：
    // 同一夹具现在必须一条都不报；同时钉住规则 6 不误报（该票有退款行，作废是完整的）。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const response = await request(app)
      .post('/api/ops/reconcile')
      .set('X-Operator-Token', OPERATOR_TOKEN);
    expect(response.status).toBe(200);
    const body = response.body as {
      mismatches: { type: string; showId: number; seatId: number }[];
    };

    // 按座位过滤而不是整场过滤：其他用例在 `showStarted` 留下什么与本条判据无关。
    const onStartedSeat = body.mismatches.filter(
      (mismatch) => mismatch.showId === showStarted && mismatch.seatId === fx.startedSeat,
    );
    expect(onStartedSeat).toEqual([]);
    expect(onStartedSeat).not.toContainEqual({ type: 'SOLD_WITHOUT_TICKET', showId: showStarted, seatId: fx.startedSeat });
    expect(onStartedSeat).not.toContainEqual({ type: 'VOIDED_WITHOUT_REFUND', showId: showStarted, seatId: fx.startedSeat });
  });
});

describe('运营令牌闸（AC8）', () => {
  it('缺令牌 / 错令牌：两个新端点都 403、body 逐字节相同、no-store，且写命令零调用', async () => {
    const forceReleaseSeat = vi.fn(async () => ({ released: true as const }));
    const voidTicketSpy = vi.fn(async () => ({ alreadyVoided: true as const, refund: {} as never }));
    const spied = createApp({ forceReleaseSeat, voidTicket: voidTicketSpy });

    const paths = ['/api/ops/shows/1/seats/2/force-release', '/api/ops/tickets/3/void'];

    for (const path of paths) {
      const missing = await request(spied).post(path);
      const wrong = await request(spied).post(path).set('X-Operator-Token', 'not-the-token');

      expect(missing.status, path).toBe(403);
      expect(wrong.status, path).toBe(403);
      expect(missing.body.error.code).toBe('OPERATOR_UNAUTHORIZED');
      expect(wrong.text).toBe(missing.text);
      expect(missing.headers['cache-control']).toBe('no-store');
      expect(wrong.headers['cache-control']).toBe('no-store');
    }

    // 未授权一次写都不发生：否则 403 也成了一条「能不能改库」的探测通道。
    expect(forceReleaseSeat).not.toHaveBeenCalled();
    expect(voidTicketSpy).not.toHaveBeenCalled();

    // 反证：带对令牌时写命令恰好各调一次（不是「怎么都不调」）。
    await request(spied)
      .post(paths[0]!)
      .set('X-Operator-Token', OPERATOR_TOKEN);
    await request(spied)
      .post(paths[1]!)
      .set('X-Operator-Token', OPERATOR_TOKEN);
    expect(forceReleaseSeat).toHaveBeenCalledTimes(1);
    expect(voidTicketSpy).toHaveBeenCalledTimes(1);
  });
});

describe('审计行（FR-13 留痕）', () => {
  it('本夹具的审计行只记实际生效的处置，且 outcome 恒为 applied', async () => {
    const rows = await prisma.opsActionLog.findMany({
      where: { showId: showFuture },
      select: { action: true, outcome: true },
    });

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.outcome === 'applied')).toBe(true);
    expect(new Set(rows.map((row) => row.action))).toEqual(
      new Set(['force_release', 'void_ticket']),
    );

    // 失败 / 幂等的座位一行都没有（矩阵行 3/4/5/6 的「不写审计」在这里汇总钉一次）。
    for (const seatId of [
      fx.validLockSeat,
      fx.orderHeldSeat,
      fx.availableSeat,
      fx.soldSeat,
    ]) {
      expect(await auditsOf(seatId), `座位 ${seatId} 不该有审计行`).toEqual([]);
    }
  });

  it('审计行随事务回滚一起消失（writeOpsAudit 只能拿事务句柄写）', async () => {
    // 这条钉的是「审计与处置同生共死」：若有人把 `writeOpsAudit` 改成用全局 `prisma` 写，
    // 处置失败也会留下「处置过一笔」的假记录，本用例立刻红。
    const before = await prisma.opsActionLog.count();

    await expect(
      prisma.$transaction(async (tx) => {
        await writeOpsAudit(tx, {
          action: 'force_release',
          showId: showFuture,
          seatId: fx.noLedgerSeat,
          outcome: 'applied',
          createdAt: new Date(),
        });
        throw new Error('rollback on purpose');
      }),
    ).rejects.toThrow('rollback on purpose');

    expect(await prisma.opsActionLog.count()).toBe(before);
  });

  it('审计与处置同一事务：写命令抛错时不留行（回滚语义的静态旁证）', async () => {
    // 座位 4 仍被 `pending` 订单占着：处置在事务内抛 409，审计行不该出现。
    const before = await prisma.opsActionLog.count({ where: { seatId: fx.orderHeldSeat } });
    await forceRelease(showFuture, fx.orderHeldSeat);
    const after = await prisma.opsActionLog.count({ where: { seatId: fx.orderHeldSeat } });

    expect(after).toBe(before);
  });
});
