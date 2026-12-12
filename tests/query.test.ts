import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../src/shared/pagination';
import { prisma } from '../src/shared/db';

/**
 * 2.6 订单与票查询（FR-11）：spec-2.6 的 I/O 矩阵逐行 + 「他人数据不可见」+ 越界分页 + 「票上没有金额」。
 *
 * 全部打真库：这条读路径的承诺是「`holder_id` 进 WHERE、`count` 与 `findMany` 同一快照」，
 * mock 掉 DB 就什么也没验证。
 *
 * 夹具与 2.1 / 2.2 同口径：每个用例一对全新 holder、自建场次，`afterAll` 按 show_id 倒序清
 * ticket → order → lock → seat → show（四张表都没有外键）。
 *
 * 造数据的两种方式，各用在该用的地方：
 * - **真实接口**（锁座 → 下单 → 回调）：三种状态与票的用例。状态是支付链路的产物，
 *   直写 order 表会绕过 2.1 / 2.2 的事务，测的就不是真实输入态了。
 * - **直插 order 行**：分页与排序的用例。这里要验证的是读路径的计数与排序，25 单走真实接口
 *   只是把用例拖慢并引入支付回调等无关前置（与 order-create.test.ts 的索引用例同一取舍）。
 */
const app = createApp();

let showCounter = 0;
let seatCounter = 0;
let holderCounter = 0;

const createdShowIds: number[] = [];
const showTitles = new Map<number, string>();
/** 与 `showTitles` 同源：断言用快照，不用全局计数器重算 —— 同一用例里再建一场就会算错。 */
const showStartsAt = new Map<number, string>();

/** 开场时间取远期固定值（与 2.1 / 2.2 的 2099 口径一致），避免时间炸弹。 */
async function newShow(priceCents = 4500): Promise<number> {
  showCounter += 1;
  const title = `测试场次 · 查询 ${showCounter}`;
  const show = await prisma.show.create({
    data: {
      title,
      screen: '测试厅',
      startsAt: new Date(Date.parse('2099-12-31T02:00:00.000Z') + showCounter * 60_000),
      priceCents,
    },
  });
  createdShowIds.push(show.id);
  showTitles.set(show.id, title);
  showStartsAt.set(show.id, show.startsAt.toISOString());
  return show.id;
}

/** 座号（行 / 列）由计数器派生，(showId, rowLabel, colLabel) 天然唯一；返回值可直接用于断言。 */
async function newSeat(showId: number): Promise<{ id: number; rowLabel: string; colLabel: string }> {
  seatCounter += 1;
  const rowLabel = `Q${seatCounter}`;
  const colLabel = String((seatCounter % 12) + 1);
  const seat = await prisma.seat.create({
    data: { showId, rowLabel, colLabel, status: 'available' },
  });
  return { id: seat.id, rowLabel, colLabel };
}

function newHolder(label: string): string {
  holderCounter += 1;
  return `query-${label}-${String(holderCounter).padStart(3, '0')}`;
}

/** 经真实接口锁座 + 下单，得到一个 `pending` 订单（2.1 的真实输入态）。 */
async function createOrderViaApi(
  showId: number,
  seatId: number,
  holderId: string,
): Promise<number> {
  const locked = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/lock`)
    .set('X-Client-Id', holderId);
  expect(locked.status, `锁座前置失败：${JSON.stringify(locked.body)}`).toBe(201);

  const created = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/orders`)
    .set('X-Client-Id', holderId);
  expect(created.status, `下单前置失败：${JSON.stringify(created.body)}`).toBe(201);

  return (created.body as { order: { id: number } }).order.id;
}

function postCallback(body: unknown) {
  return request(app).post('/api/payments/callback').send(body as object);
}

/** 直插 `pending` 订单（只用于分页 / 排序用例，见文件头注释）。 */
async function seedPendingOrder(
  showId: number,
  holderId: string,
  createdAt: Date,
): Promise<number> {
  const seat = await newSeat(showId);
  const order = await prisma.order.create({
    data: {
      showId,
      seatId: seat.id,
      holderId,
      amountCents: 4500,
      expiresAt: new Date(Date.now() + 300_000),
      createdAt,
    },
  });
  return order.id;
}

function getOrders(clientId: string | null, query = '') {
  const request_ = request(app).get(`/api/orders${query}`);
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

function getTickets(clientId: string | null, query = '') {
  const request_ = request(app).get(`/api/tickets${query}`);
  return clientId === null ? request_ : request_.set('X-Client-Id', clientId);
}

/** 列表响应体（与 `PagedView` 同形）。测试里用窄类型读，避免 any 把形状错误吞掉。 */
interface PagedBody<TItem> {
  total: number;
  page: number;
  pageSize: number;
  items: TItem[];
}

interface OrderItem {
  id: number;
  showId: number;
  seatId: number;
  status: string;
  amountCents: number;
  expiresAt: string;
  createdAt: string;
  closedAt: string | null;
  show: { title: string; startsAt: string } | null;
  seat: { rowLabel: string; colLabel: string } | null;
}

interface TicketItem {
  id: number;
  orderId: number;
  showId: number;
  seatId: number;
  createdAt: string;
  /** Story 3.2：作废态由 `GET /api/tickets` 承载（不新建验票端点）。 */
  voided: boolean;
  show: { title: string; startsAt: string } | null;
  seat: { rowLabel: string; colLabel: string } | null;
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

afterAll(async () => {
  if (createdShowIds.length > 0) {
    await prisma.ticket.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.order.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.lock.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.show.deleteMany({ where: { id: { in: createdShowIds } } });
  }
  await prisma.$disconnect();
});

describe('GET /api/orders', () => {
  it('本人 pending / paid / closed 各一张：total=3，按 createdAt 倒序，附带场次与座位的最小信息', async () => {
    const holder = newHolder('three');
    const showId = await newShow(4500);
    const seat1 = await newSeat(showId);
    const seat2 = await newSeat(showId);
    const seat3 = await newSeat(showId);

    // 三条真实链路：pending（只下单）、paid（回调 success）、closed（回调 fail）。
    const pendingId = await createOrderViaApi(showId, seat1.id, holder);
    const paidId = await createOrderViaApi(showId, seat2.id, holder);
    const closedId = await createOrderViaApi(showId, seat3.id, holder);
    expect((await postCallback({ orderId: paidId, result: 'success' })).status).toBe(200);
    expect((await postCallback({ orderId: closedId, result: 'fail' })).status).toBe(200);

    // 三条订单的 created_at 挤在同一秒里，显式拉开：本用例要钉的是「按 createdAt 倒序」，
    // 依赖「插入先后」在毫秒边界上会偶发翻车（同毫秒时由 id DESC 兜底，见专门用例）。
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    await prisma.order.update({ where: { id: pendingId }, data: { createdAt: new Date(base) } });
    await prisma.order.update({ where: { id: paidId }, data: { createdAt: new Date(base + 1_000) } });
    await prisma.order.update({ where: { id: closedId }, data: { createdAt: new Date(base + 2_000) } });

    const response = await getOrders(holder);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // 响应随身份变化，任何共享缓存都会把 A 的订单发给 B（与座位图的 mine 同理）。
    expect(response.headers['cache-control']).toBe('no-store');

    const body = response.body as PagedBody<OrderItem>;
    expect(Object.keys(body).sort()).toEqual(['items', 'page', 'pageSize', 'total']);
    expect(body.total).toBe(3);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(body.items.map((item) => item.id)).toEqual([closedId, paidId, pendingId]);
    expect(body.items.map((item) => item.status)).toEqual(['closed', 'paid', 'pending']);

    // 字段就是这些，不多不少：不回显 holderId，只带场次 / 座位的最小可读信息。
    expect(Object.keys(body.items[0]!).sort()).toEqual([
      'amountCents',
      'closedAt',
      'createdAt',
      'expiresAt',
      'id',
      'seat',
      'seatId',
      'show',
      'showId',
      'status',
    ]);
    expect(JSON.stringify(body)).not.toContain(holder);

    // closedAt 只有 fail 关单的那张有值（2.5 的落库列），其余为 null —— 别把 null 当成「字段缺失」。
    // 顺序是 closed / paid / pending（createdAt 倒序）。
    expect(body.items[0]!.closedAt).not.toBeNull(); // fail 回调写应用时钟
    expect(Number.isNaN(Date.parse(body.items[0]!.closedAt ?? ''))).toBe(false);
    expect(body.items[1]!.closedAt).toBeNull(); // paid 不写该列
    expect(body.items[2]!.closedAt).toBeNull(); // 未关单的 pending

    const paidItem = body.items[1]!;
    expect(paidItem.amountCents).toBe(4500); // 整数分原样返回（NFR-5）
    expect(Number.isInteger(paidItem.amountCents)).toBe(true);
    expect(paidItem.show).toEqual({
      title: showTitles.get(showId),
      startsAt: showStartsAt.get(showId),
    });
    expect(paidItem.seat).toEqual({ rowLabel: seat2.rowLabel, colLabel: seat2.colLabel });
    // 时间一律 ISO 字符串（与 OrderView / SeatView 同口径）。
    expect(paidItem.createdAt).toBe(new Date(base + 1_000).toISOString());
  });

  it('他人订单存在：我的 items 与 total 都不含他的', async () => {
    const mine = newHolder('mine');
    const other = newHolder('other');
    const showId = await newShow();
    const mineSeat = await newSeat(showId);
    const otherSeat = await newSeat(showId);
    const otherSeat2 = await newSeat(showId);

    const mineId = await createOrderViaApi(showId, mineSeat.id, mine);
    const otherId1 = await createOrderViaApi(showId, otherSeat.id, other);
    const otherId2 = await createOrderViaApi(showId, otherSeat2.id, other);

    const response = await getOrders(mine);
    const body = response.body as PagedBody<OrderItem>;

    expect(response.status).toBe(200);
    expect(body.total).toBe(1);
    expect(body.items.map((item) => item.id)).toEqual([mineId]);
    // 不泄漏存在性线索：别人的 id 与身份都不出现在响应里。
    // 不要用 `JSON.stringify(body).not.toContain(String(id))` —— id 会被时间戳 / 金额的数字子串误命中
    // （orderId=20 与 `createdAt` 里的 `2026`），id 一多就必然假红。断言 id 列表本身不含。
    expect(body.items.map((item) => item.id)).not.toContain(otherId1);
    expect(body.items.map((item) => item.id)).not.toContain(otherId2);
    expect(JSON.stringify(body)).not.toContain(other);

    // 对照组：对方的视角里也只看得到自己的两条。
    const otherBody = (await getOrders(other)).body as PagedBody<OrderItem>;
    expect(otherBody.total).toBe(2);
    expect(otherBody.items.map((item) => item.id).sort()).toEqual([otherId1, otherId2].sort());
  });

  it('status 过滤：只返回 paid，total 同步收窄', async () => {
    const holder = newHolder('filter');
    const showId = await newShow();
    const seats = [await newSeat(showId), await newSeat(showId), await newSeat(showId)];

    await createOrderViaApi(showId, seats[0]!.id, holder);
    const paidId = await createOrderViaApi(showId, seats[1]!.id, holder);
    const closedId = await createOrderViaApi(showId, seats[2]!.id, holder);
    expect((await postCallback({ orderId: paidId, result: 'success' })).status).toBe(200);
    expect((await postCallback({ orderId: closedId, result: 'fail' })).status).toBe(200);

    const all = (await getOrders(holder)).body as PagedBody<OrderItem>;
    expect(all.total).toBe(3);

    for (const status of ['paid', 'closed', 'pending'] as const) {
      const response = await getOrders(holder, `?status=${status}`);
      expect(response.status, status).toBe(200);
      const body = response.body as PagedBody<OrderItem>;
      expect(body.items.every((item) => item.status === status)).toBe(true);
      expect(body.total).toBe(body.items.length);
    }

    const paid = (await getOrders(holder, '?status=paid')).body as PagedBody<OrderItem>;
    expect(paid.total).toBe(1);
    expect(paid.items[0]?.id).toBe(paidId);
  });

  it('非法 status（REFUNDED / 空串 / 大小写不符）：400 INVALID_ARGUMENT，且不触达 DB', async () => {
    const holder = newHolder('bad-status');

    // 读路径唯一的 DB 入口是 count + findMany 的 `$transaction`：监视它才是「不触达 DB」的真断言。
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const query of ['?status=REFUNDED', '?status=', '?status=Paid', '?status=pending&status=paid']) {
        const response = await getOrders(holder, query);
        expect(response.status, query).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('缺省分页：page=1、pageSize=20；25 单时第二页 5 条且 total=25', async () => {
    const holder = newHolder('paging');
    const showId = await newShow();
    const base = Date.parse('2026-02-01T00:00:00.000Z');
    const ids: number[] = [];
    for (let index = 0; index < 25; index += 1) {
      ids.push(await seedPendingOrder(showId, holder, new Date(base + index * 1_000)));
    }

    const first = await getOrders(holder);
    expect(first.status).toBe(200);
    const firstBody = first.body as PagedBody<OrderItem>;
    expect(firstBody.total).toBe(25);
    expect(firstBody.page).toBe(1);
    expect(firstBody.pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(firstBody.items).toHaveLength(20);
    // createdAt DESC：第一页从最新的一单开始。
    expect(firstBody.items[0]?.id).toBe(ids[24]);

    const second = await getOrders(holder, '?page_size=20&page=2');
    const secondBody = second.body as PagedBody<OrderItem>;
    expect(second.status).toBe(200);
    expect(secondBody.total).toBe(25);
    expect(secondBody.page).toBe(2);
    expect(secondBody.items).toHaveLength(5);
    expect(secondBody.items[0]?.id).toBe(ids[4]);
    // 两页拼起来恰好是全部 25 条，无重复、无空洞（同毫秒的 id DESC 兜底也是为这条）。
    const all = [...firstBody.items, ...secondBody.items].map((item) => item.id);
    expect(new Set(all).size).toBe(25);

    // 上限本身合法：page_size=100 是 200，最多 100 条。
    const max = await getOrders(holder, `?page_size=${MAX_PAGE_SIZE}`);
    expect(max.status).toBe(200);
    expect((max.body as PagedBody<OrderItem>).pageSize).toBe(MAX_PAGE_SIZE);
    expect((max.body as PagedBody<OrderItem>).items).toHaveLength(25);
  });

  it('超出末页：page=99 → 200、items=[]、total 不变（不是 404）', async () => {
    const holder = newHolder('beyond');
    const showId = await newShow();
    await createOrderViaApi(showId, (await newSeat(showId)).id, holder);

    const response = await getOrders(holder, '?page=99');

    expect(response.status).toBe(200);
    const body = response.body as PagedBody<OrderItem>;
    expect(body.items).toEqual([]);
    expect(body.total).toBe(1);
  });

  it('越界 / 非整数分页参数：400 INVALID_ARGUMENT，且不触达 DB', async () => {
    const holder = newHolder('bad-page');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);
    // 只 spy `$transaction` 不够：把 count 挪到事务外面直连也会「不触达事务」。这一层堵的正是那个改法。
    const directCount = vi.spyOn(prisma.order, 'count');

    try {
      for (const query of [
        '?page_size=101',
        '?page_size=0',
        '?page=0',
        '?page=-1',
        '?page=1.5',
        '?page=abc',
        '?page_size=abc',
        '?page=',
        '?page_size=',
        // 重复参数（Express 里是数组）：取第一个等于替调用方猜，故 400。
        '?page=1&page=2',
        '?page_size=1&page_size=2',
        // 位数过长的串：能过正则，但超出双精度精确表示（`Number.isSafeInteger` 拦），
        // 以及能算成安全整数、但偏移量溢出的 page。
        '?page=99999999999999999999',
        '?page=9007199254740990',
        // 不静默钳制：101 必须是 400，而不是「给 100 条且不吭声」。
      ]) {
        const response = await getOrders(holder, query);
        expect(response.status, query).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
      expect(directCount).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      directCount.mockRestore();
    }
  });

  it('createdAt 同毫秒时按 id DESC 兜底（否则分页边界会重复或漏行）', async () => {
    const holder = newHolder('tiebreak');
    const showId = await newShow();
    const sameInstant = new Date('2026-03-01T00:00:00.000Z');

    const first = await seedPendingOrder(showId, holder, sameInstant);
    const second = await seedPendingOrder(showId, holder, sameInstant);
    const third = await seedPendingOrder(showId, holder, sameInstant);

    const body = (await getOrders(holder, '?page_size=2')).body as PagedBody<OrderItem>;
    expect(body.total).toBe(3);
    expect(body.items.map((item) => item.id)).toEqual([third, second]);

    const next = (await getOrders(holder, '?page_size=2&page=2')).body as PagedBody<OrderItem>;
    expect(next.items.map((item) => item.id)).toEqual([first]);
  });

  it('缺 / 非法 X-Client-Id：400 INVALID_ARGUMENT，且先于任何 DB 访问', async () => {
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const clientId of [null, 'short', 'bad client id', 'x'.repeat(65)]) {
        const response = await getOrders(clientId);
        expect(response.status, String(clientId)).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('两人并发查：各自只见自己的（身份进 WHERE，不是查完再筛）', async () => {
    const holderA = newHolder('race-a');
    const holderB = newHolder('race-b');
    const showId = await newShow();

    const aIds: number[] = [];
    const bIds: number[] = [];
    for (let index = 0; index < 2; index += 1) {
      const seat = await newSeat(showId);
      aIds.push(await createOrderViaApi(showId, seat.id, holderA));
    }
    for (let index = 0; index < 3; index += 1) {
      const seat = await newSeat(showId);
      bIds.push(await createOrderViaApi(showId, seat.id, holderB));
    }

    const [responseA, responseB] = await Promise.all([getOrders(holderA), getOrders(holderB)]);

    const bodyA = responseA.body as PagedBody<OrderItem>;
    const bodyB = responseB.body as PagedBody<OrderItem>;
    expect(bodyA.total).toBe(2);
    expect(bodyB.total).toBe(3);
    expect(bodyA.items.map((item) => item.id).sort()).toEqual(aIds.sort());
    expect(bodyB.items.map((item) => item.id).sort()).toEqual(bIds.sort());
  });
});

describe('GET /api/tickets', () => {
  it('本人 2 张票：total=2，每张含 orderId / 场次标题与开场时间 / 座位行列 / createdAt，且没有金额', async () => {
    const holder = newHolder('tickets');
    const showId = await newShow(4500);
    const seat1 = await newSeat(showId);
    const seat2 = await newSeat(showId);

    const orderId1 = await createOrderViaApi(showId, seat1.id, holder);
    const orderId2 = await createOrderViaApi(showId, seat2.id, holder);
    expect((await postCallback({ orderId: orderId1, result: 'success' })).status).toBe(200);
    expect((await postCallback({ orderId: orderId2, result: 'success' })).status).toBe(200);

    const response = await getTickets(holder);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    const body = response.body as PagedBody<TicketItem>;
    expect(Object.keys(body).sort()).toEqual(['items', 'page', 'pageSize', 'total']);
    expect(body.total).toBe(2);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(body.items).toHaveLength(2);

    expect(Object.keys(body.items[0]!).sort()).toEqual([
      'createdAt',
      'id',
      'orderId',
      'seat',
      'seatId',
      'show',
      'showId',
      'voided',
    ]);

    const byOrder = new Map(body.items.map((item) => [item.orderId, item]));
    const first = byOrder.get(orderId1);
    expect(first?.showId).toBe(showId);
    expect(first?.seatId).toBe(seat1.id);
    expect(first?.show).toEqual({
      title: showTitles.get(showId),
      startsAt: showStartsAt.get(showId),
    });
    expect(first?.seat).toEqual({ rowLabel: seat1.rowLabel, colLabel: seat1.colLabel });
    expect(Number.isNaN(Date.parse(first?.createdAt ?? ''))).toBe(false);

    // 票上没有金额、没有状态机：金额的唯一真相是 order.amount_cents（NFR-5），票只有
    // 「有效 / 已作废」这一个布尔（Story 3.2），不是三态 status。
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('amountCents');
    expect(serialized).not.toContain('"status"');
    // 有效票恒为 false：作废是唯一会把它变 true 的路径。
    expect(body.items.every((item) => item.voided === false)).toBe(true);
    expect(serialized).not.toContain(holder);
  });

  it('票只列本人的：他人的票不进 items，也不进 total', async () => {
    const mine = newHolder('t-mine');
    const other = newHolder('t-other');
    const showId = await newShow();

    const mineOrderId = await createOrderViaApi(showId, (await newSeat(showId)).id, mine);
    const otherOrderId = await createOrderViaApi(showId, (await newSeat(showId)).id, other);
    expect((await postCallback({ orderId: mineOrderId, result: 'success' })).status).toBe(200);
    expect((await postCallback({ orderId: otherOrderId, result: 'success' })).status).toBe(200);

    const body = (await getTickets(mine)).body as PagedBody<TicketItem>;
    expect(body.total).toBe(1);
    expect(body.items[0]?.orderId).toBe(mineOrderId);
    expect(JSON.stringify(body)).not.toContain(other);
  });

  it('票列表带 status：400 INVALID_ARGUMENT（票没有状态列），且不触达 DB', async () => {
    const holder = newHolder('t-status');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const query of ['?status=paid', '?status=']) {
        const response = await getTickets(holder, query);
        expect(response.status, query).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('越界分页参数与缺 / 非法身份头：400 INVALID_ARGUMENT，且不触达 DB', async () => {
    const holder = newHolder('t-bad');

    const spy = vi.spyOn(prisma, '$transaction').mockImplementation((() => {
      throw new Error('DB 不应被触达');
    }) as never);

    try {
      for (const query of ['?page_size=101', '?page=0', '?page=1.5']) {
        const response = await getTickets(holder, query);
        expect(response.status, query).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      for (const clientId of [null, 'short', 'bad client id', 'x'.repeat(65)]) {
        const response = await getTickets(clientId);
        expect(response.status, String(clientId)).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('超出末页与缺省分页：page=99 返回空 items + 真实 total', async () => {
    const holder = newHolder('t-beyond');
    const showId = await newShow();
    const orderId = await createOrderViaApi(showId, (await newSeat(showId)).id, holder);
    expect((await postCallback({ orderId, result: 'success' })).status).toBe(200);

    const beyond = await getTickets(holder, '?page=99');
    expect(beyond.status).toBe(200);
    const body = beyond.body as PagedBody<TicketItem>;
    expect(body.items).toEqual([]);
    expect(body.total).toBe(1);
    expect(body.pageSize).toBe(DEFAULT_PAGE_SIZE);
  });
});

describe('读路径的两条硬约束', () => {
  it('count 与 items 在同一 RepeatableRead 事务里取（同事务 ≠ 同快照）', async () => {
    const holder = newHolder('rr');
    const showId = await newShow();
    await createOrderViaApi(showId, (await newSeat(showId)).id, holder);

    const spy = vi.spyOn(prisma, '$transaction');

    try {
      expect((await getOrders(holder)).status).toBe(200);
      expect((await getTickets(holder)).status).toBe(200);
    } finally {
      const levels = (
        spy.mock.calls as unknown as [unknown, { isolationLevel?: string } | undefined][]
      ).map((call) => call[1]?.isolationLevel);
      spy.mockRestore();
      // 数组式 `$transaction([...])` 也是「同一事务」，但 READ COMMITTED 下两条语句各取快照，
      // total 与 items 照样会漂。这条钉的是「必须显式 RepeatableRead」，不是「用了事务」。
      expect(levels).toEqual(['RepeatableRead', 'RepeatableRead']);
    }
  });

  it('孤儿行的 show / seat 渲染成 null 且不丢行（否则 total 与 items 口径分叉）', async () => {
    const holder = newHolder('orphan');
    const showId = await newShow();
    const seat = await newSeat(showId);
    const orderId = await createOrderViaApi(showId, seat.id, holder);

    // 无外键：删场次 / 座位不会级联删订单，这正是列表要如实呈现的脏数据。
    await prisma.seat.delete({ where: { id: seat.id } });
    await prisma.show.delete({ where: { id: showId } });

    const body = (await getOrders(holder)).body as PagedBody<OrderItem>;
    expect(body.total).toBe(1);
    expect(body.items[0]?.id).toBe(orderId);
    expect(body.items[0]?.show).toBeNull();
    expect(body.items[0]?.seat).toBeNull();
  });
});

describe('分页上限、空结果与票侧排序', () => {
  it('page_size=100 是上限且真的截断：105 单时第一页 100 条、第二页 5 条、total=105', async () => {
    const holder = newHolder('cap');
    const showId = await newShow();
    const base = Date.parse('2026-04-01T00:00:00.000Z');

    // 直插（105 单走真实接口只会拖慢用例）：这里验的是 `take` 与 `skip` 的真实截断。
    await prisma.seat.createMany({
      data: Array.from({ length: 105 }, (_, index) => ({
        showId,
        rowLabel: `C${index}`,
        colLabel: '1',
        status: 'available' as const,
      })),
    });
    const seats = await prisma.seat.findMany({
      where: { showId },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    await prisma.order.createMany({
      data: seats.map((seat, index) => ({
        showId,
        seatId: seat.id,
        holderId: holder,
        amountCents: 4500,
        expiresAt: new Date(base + 300_000),
        createdAt: new Date(base + index * 1_000),
      })),
    });

    const first = (await getOrders(holder, `?page_size=${MAX_PAGE_SIZE}`)).body as PagedBody<OrderItem>;
    expect(first.total).toBe(105);
    expect(first.items).toHaveLength(MAX_PAGE_SIZE);

    const second = (await getOrders(holder, `?page_size=${MAX_PAGE_SIZE}&page=2`)).body as PagedBody<OrderItem>;
    expect(second.items).toHaveLength(5);
    // 两页无交集：截断不是「把 105 条塞进 100 条再重复 5 条」。
    const overlap = first.items.filter((item) => second.items.some((other) => other.id === item.id));
    expect(overlap).toEqual([]);
  });

  it('新身份（没有任何订单 / 票）：200、total=0、items=[]（不是 404）', async () => {
    const holder = newHolder('empty');

    const orders = await getOrders(holder);
    expect(orders.status).toBe(200);
    expect(orders.body).toEqual({ total: 0, page: 1, pageSize: DEFAULT_PAGE_SIZE, items: [] });

    const tickets = await getTickets(holder);
    expect(tickets.status).toBe(200);
    expect(tickets.body).toEqual({ total: 0, page: 1, pageSize: DEFAULT_PAGE_SIZE, items: [] });
  });

  it('票列表同样按 createdAt 倒序、同毫秒按 id DESC 兜底', async () => {
    const holder = newHolder('t-order');
    const showId = await newShow();
    const seat1 = await newSeat(showId);
    const seat2 = await newSeat(showId);
    const orderId1 = await createOrderViaApi(showId, seat1.id, holder);
    const orderId2 = await createOrderViaApi(showId, seat2.id, holder);
    expect((await postCallback({ orderId: orderId1, result: 'success' })).status).toBe(200);
    expect((await postCallback({ orderId: orderId2, result: 'success' })).status).toBe(200);

    const created = await prisma.ticket.findMany({
      where: { orderId: { in: [orderId1, orderId2] } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    // 压成同一毫秒：唯一起作用的排序键就只剩 id。
    await prisma.ticket.updateMany({
      where: { orderId: { in: [orderId1, orderId2] } },
      data: { createdAt: new Date('2026-05-01T00:00:00.000Z') },
    });

    const body = (await getTickets(holder)).body as PagedBody<TicketItem>;
    expect(body.items.map((item) => item.id)).toEqual([created[1]!.id, created[0]!.id]);
  });
});
