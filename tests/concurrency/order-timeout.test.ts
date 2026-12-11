import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OrderStatus, SeatStatus } from '../../src/generated/prisma/enums';
import { createApp } from '../../src/app';
import {
  getOrderSweeperStats,
  startOrderSweeper,
  stopOrderSweeper,
  sweepExpiredOrders,
} from '../../src/order/order-sweeper';
import { settlePayment } from '../../src/order/payment.service';
import { transitionSeat } from '../../src/seat/seat-state';
import { shutdown } from '../../src/server';
import { config } from '../../src/shared/config';
import { prisma } from '../../src/shared/db';

/**
 * Story 2.5 / FR-10 / NFR-2 / ADR-4：订单超时自动关单。
 *
 * spec-2.5 的 I/O 矩阵逐行，全部打真库（AGENTS.md 禁止 mock DB / SQLite 顶替）。
 * `pending` 订单一律经**真实接口**（锁座 → 下单）产生：直写 order 表会绕过 2.1 的接管事务，
 * 测的就不是真实输入态（lock 表的 `released_at` 也拿不到 2.1 写入的值）。
 *
 * 时效断言**不靠真实等 300s**：`sweepExpiredOrders({ now })` 的 `now` 可注入 —— 造「已过窗」只需
 * 给一个晚于 `expires_at` 的 Date；需要验证「扫描周期本身」时才真跑定时器，等待量级 1–4s。
 *
 * 计数断言一律用「≥ / 前后差值 / 与库内实况对齐」而不是精确相等：本文件与其它用例共用同一个库。
 */

const app = createApp();

let showCounter = 0;
let seatCounter = 0;
let holderCounter = 0;

/** 本用例创建过的场次：`afterEach` 按 ticket → order → lock → seat → show 清。 */
let createdShowIds: number[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // 还没起来 / 还没好：继续等
    }
    await sleep(50);
  }
  throw new Error(message);
}

/** 远期开场时间（与 2.1 / 2.2 的 2099 口径一致），避免时间炸弹。 */
async function newShow(): Promise<number> {
  showCounter += 1;
  const show = await prisma.show.create({
    data: {
      title: `测试场次 · 关单 ${showCounter}`,
      screen: '测试厅',
      startsAt: new Date(Date.parse('2099-12-31T02:00:00.000Z') + showCounter * 60_000),
    },
  });
  createdShowIds.push(show.id);
  return show.id;
}

async function newSeat(showId: number, status: SeatStatus = 'available'): Promise<number> {
  seatCounter += 1;
  const seat = await prisma.seat.create({
    data: { showId, rowLabel: 'A', colLabel: String(seatCounter), status },
  });
  return seat.id;
}

function newHolder(label: string): string {
  holderCounter += 1;
  return `osweep-${label}-${String(holderCounter).padStart(3, '0')}`;
}

/** 经真实接口锁座 + 下单，得到一个 `pending` 订单（关单扫描唯一合法的输入态）。 */
async function newPendingOrder(
  showId: number,
  seatId: number,
  holderId: string,
): Promise<{ orderId: number; expiresAt: Date }> {
  const locked = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/lock`)
    .set('X-Client-Id', holderId);
  expect(locked.status, `锁座前置失败：${JSON.stringify(locked.body)}`).toBe(201);

  const created = await request(app)
    .post(`/api/shows/${showId}/seats/${seatId}/orders`)
    .set('X-Client-Id', holderId);
  expect(created.status, `下单前置失败：${JSON.stringify(created.body)}`).toBe(201);

  const order = (created.body as { order: { id: number; expiresAt: string } }).order;
  return { orderId: order.id, expiresAt: new Date(order.expiresAt) };
}

/** 直接把支付窗口拨到过去 —— 不等 300s。 */
async function expireOrder(orderId: number, at: Date): Promise<void> {
  await prisma.order.update({ where: { id: orderId }, data: { expiresAt: at } });
}

function orderStatus(orderId: number): Promise<OrderStatus | undefined> {
  return prisma.order
    .findUnique({ where: { id: orderId }, select: { status: true } })
    .then((row) => row?.status);
}

function seatStatus(seatId: number): Promise<SeatStatus | undefined> {
  return prisma.seat
    .findUnique({ where: { id: seatId }, select: { status: true } })
    .then((row) => row?.status);
}

/**
 * 关单时刻（Story 2.5 / NFR-2）。`pending → closed` 有**两个**写入点：本扫描器与 2.2 的 fail 回调。
 * 上面用注入的扫描时钟写，所以注入值与库值可以逐值比对 —— 这条断言就是「NFR-2 在生产可查」的证据。
 */
function closedAt(orderId: number): Promise<Date | null | undefined> {
  return prisma.order
    .findUnique({ where: { id: orderId }, select: { closedAt: true } })
    .then((row) => row?.closedAt);
}

function ticketCount(orderId: number): Promise<number> {
  return prisma.ticket.count({ where: { orderId } });
}

/** 轮询到订单变成目标状态，返回「发现变化」的时刻（毫秒时间戳）。 */
async function waitForOrderStatus(
  orderId: number,
  status: OrderStatus,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await orderStatus(orderId)) === status) return Date.now();
    await sleep(20);
  }
  throw new Error(`订单 ${orderId} 未在 ${timeoutMs}ms 内变为 ${status}`);
}

/**
 * 等到数据库里出现「正被行锁阻塞、且语句形态匹配 `pattern`」的后端。
 * 用它把「本轮已读完到期集合、还没处理到这一条」这类窗口钉死，比固定 sleep 可靠。
 *
 * **前置条件**：读 `pg_stat_activity.query` 需要 `pg_read_all_stats` / `pg_monitor` 角色
 * （本仓默认用 postgres，天然满足）。没有权限时本 helper 直接失败而不是静默跳过 ——
 * 并发用例是 NFR-2 的关键证据，跳过等于没有证据。
 */
async function waitForBlockedStatement(pattern: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let waiting: number;
    try {
      const rows = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS "waiting"
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND state = 'active'
          AND wait_event_type = 'Lock'
          AND regexp_replace(query, '[[:space:]]+', ' ', 'g') ~* ${pattern}
      `;
      waiting = rows[0]?.waiting ?? 0;
    } catch (error) {
      throw new Error(
        '无法观测行锁阻塞：需要 pg_read_all_stats / pg_monitor 权限，且探测正则需与 Prisma 生成的 ' +
          `语句形态匹配（正则：${pattern}）。原始错误：${String(error)}`,
      );
    }
    if (waiting > 0) return;
    await sleep(20);
  }
  throw new Error(`关单扫描器未在预期时间内卡在被阻塞的语句上（探测正则：${pattern}）`);
}

/** 等扫描器真的卡在「更新 order.status」这条语句上。 */
function waitForBlockedOrderUpdate(timeoutMs = 3_000): Promise<void> {
  return waitForBlockedStatement('update .*"order" set "status"', timeoutMs);
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
});

afterEach(async () => {
  // 先停扫描器（并等它在途那一轮收尾），再清账本：否则下一拍会把下一个用例的夹具也关掉。
  await stopOrderSweeper();
  vi.restoreAllMocks();
  if (createdShowIds.length > 0) {
    // 四张表都没有外键（删场次不级联），必须按 show_id 自己清，顺序 ticket → order → lock → seat。
    await prisma.ticket.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.order.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.lock.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.seat.deleteMany({ where: { showId: { in: createdShowIds } } });
    await prisma.show.deleteMany({ where: { id: { in: createdShowIds } } });
  }
  createdShowIds = [];
});

afterAll(async () => {
  await stopOrderSweeper();
  await prisma.$disconnect();
});

describe('sweepExpiredOrders：I/O 矩阵', () => {
  it('正常超窗：pending + expires_at 已过 → 订单 closed、座位 available、票 0', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('normal'));
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 60_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.closed).toBeGreaterThanOrEqual(1);
    // failed 是整轮计数（共用库里可能混入别人的到期订单），判据在下面的终态断言上。
    expect(summary.failed).toBeLessThan(1);
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('关单写入 closed_at，值等于注入的扫描时钟（NFR-2 的生产侧证据）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('closed-at'));
    // 固定注入值：写进库的必须就是判定过期用的那个时钟，而不是服务端 now() ——
    // 否则「关单 ≤5s」只能靠测试内的相对时间断言，生产库里仍无从回看。
    const now = new Date(Date.parse('2026-12-11T00:00:00.000Z'));
    await expireOrder(orderId, new Date(now.getTime() - 60_000));

    await sweepExpiredOrders({ now });

    expect(await orderStatus(orderId)).toBe('closed');
    expect(await closedAt(orderId)).toEqual(now);
  });

  it('座位已不在 locked 的「仅关单」分支也写 closed_at（关单是出口，不能漏统计）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('order-only'));
    // 绕过状态机把座位改成 available，制造 order-only 分支（座位脏，但订单仍须被关）。
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'available' } });
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 60_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.orderOnly).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(orderId)).toBe('closed');
    // 只关单、不动座位的分支同样要落关单时刻：统计口径是「离开 pending 的时刻」，不是「放座的时刻」。
    expect(await closedAt(orderId)).toEqual(now);
  });

  it('再扫同一单：已 closed 不再命中（scanned 只等于此刻库里的到期 pending 数）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('again'));
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    await sweepExpiredOrders({ now });

    // 与库内容对齐的对照：去掉查询里的 `status: 'pending'` 时，这条已关单的行会被取到 →
    // scanned 比 due 多 1。
    const due = await prisma.order.count({
      where: { status: 'pending', expiresAt: { lte: now } },
    });
    const second = await sweepExpiredOrders({ now });

    expect(second.scanned).toBe(due);
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('未到窗：expires_at 仍大于 now 的 pending 订单不动（到窗口前 1ms 也不动）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId, expiresAt } = await newPendingOrder(showId, seatId, newHolder('future'));

    // 接口写的窗口就是 300s（ADR-2 的钉值），这里顺带钉一次「不动」的时间边界。
    expect(expiresAt.getTime() - Date.now()).toBeGreaterThan(
      config.orderPaymentWindowSeconds * 1000 - 30_000,
    );

    await sweepExpiredOrders({ now: new Date(expiresAt.getTime() - 1) });

    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('已支付但过窗：paid 不动，座位仍 sold、票仍 1（谓词里的 status 挡住）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('paid'));

    const paid = await request(app)
      .post('/api/payments/callback')
      .send({ orderId, result: 'success' });
    expect(paid.status, `支付回调失败：${JSON.stringify(paid.body)}`).toBe(200);

    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 60_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.failed).toBeLessThan(1);
    expect(await orderStatus(orderId)).toBe('paid');
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await ticketCount(orderId)).toBe(1);
  });

  it('网关 timeout 不落地（2.2）→ 注入时钟越过窗口 → 一拍内关单并放座（2.5 兜底）', async () => {
    // 跨故事接缝：两侧各自都有证据（2.2 证 timeout 不写库，2.5 证越窗即关单），
    // 但「timeout 的单到底会不会被兜底关掉」此前没有任何一条链走过 —— 客户端的
    // timeout 分支算的是「网关没回话」，能不能收场全押在这条接缝上。
    const holder = newHolder('gw-timeout-seam');
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId, expiresAt } = await newPendingOrder(showId, seatId, holder);

    const gateway = await request(app)
      .post('/api/mock-gateway/pay')
      .set('X-Client-Id', holder)
      .send({ orderId, result: 'timeout' });
    expect(gateway.status, `网关 timeout 失败：${JSON.stringify(gateway.body)}`).toBe(200);
    // 2.2 的契约：收了请求但没回话 ≠ 失败，原样回读状态，一个字节都不写。
    expect(gateway.body).toEqual({ order: { status: 'pending' } });
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');

    // 2.5 的契约：窗口一过，下一拍就收场 —— 不等回调（timeout 根本没有回调），也不真等 300s。
    const afterWindow = new Date(expiresAt.getTime() + 1);
    await sweepExpiredOrders({ now: afterWindow });

    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await closedAt(orderId)).toEqual(afterWindow);
    expect(await ticketCount(orderId)).toBe(0);

    // 兜底的意义在出口：这个座位必须能再卖一次，否则「timeout」就等于永久损耗库存。
    const relocked = await request(app)
      .post(`/api/shows/${showId}/seats/${seatId}/lock`)
      .set('X-Client-Id', newHolder('gw-timeout-next'));
    expect(relocked.status, `关单后重新锁座失败：${JSON.stringify(relocked.body)}`).toBe(201);
  });

  it('回调与扫描并发（回调先赢）：关单影响 0 行 → 记 skipped，座位 sold、票 1', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const holder = newHolder('race-paid');
    const { orderId } = await newPendingOrder(showId, seatId, holder);
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 占住订单行（= 2.2 结算的 `FOR UPDATE`），扫描器随后会卡在同一行的条件更新上；
    // 放行时本事务按 2.2 的顺序提交结算（座位 locked→sold → 订单 pending→paid → 插票），
    // 扫描器的 WHERE 在行锁释放后重新求值 → `status = 'pending'` 已是 0 行。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
      markRowHeld();
      await gate;
      await transitionSeat(tx, { seatId, showId, from: 'locked', to: 'sold' });
      await tx.order.updateMany({
        where: { id: orderId, status: 'pending' },
        data: { status: 'paid' },
      });
      await tx.ticket.create({ data: { orderId, showId, seatId, holderId: holder } });
    });
    await rowHeld;

    const sweepStartedAt = Date.now();
    const sweep = sweepExpiredOrders({ now });
    await waitForBlockedOrderUpdate();

    // 时序前提：检测到阻塞时那条关单事务还没走到 `statement_timeout`，否则下面测的是「语句被取消」，
    // 而不是「条件更新 0 行」。阈值取预算减 50ms，只为给 20ms 轮询与调度留余量 ——
    // 它只是本用例的前提，不是被测行为：负载下偶发变慢时它先红，说明要放宽前提，而非实现坏了。
    expect(
      Date.now() - sweepStartedAt,
      `阻塞检测耗时超出关单事务预算（${config.lockSweepReleaseTimeoutMs}ms）内的前提窗口`,
    ).toBeLessThan(config.lockSweepReleaseTimeoutMs - 50);

    releaseBlocker();
    await blocker;

    const summary = await sweep;

    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect(await orderStatus(orderId)).toBe('paid');
    expect(await seatStatus(seatId)).toBe('sold');
    expect(await ticketCount(orderId)).toBe(1);
  });

  it('回调与扫描并发（扫描先赢）：过期订单被关掉，随后 success 回调 409，钱不落账', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('race-closed'));
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    const summary = await sweepExpiredOrders({ now });
    expect(summary.closed).toBeGreaterThanOrEqual(1);

    const late = await request(app)
      .post('/api/payments/callback')
      .send({ orderId, result: 'success' });

    // 不是 5xx：座位已放走，必须显式 409（退款记录 / 告警属 3.2 / 3.3）。
    expect(late.status).toBe(409);
    expect((late.body as { error: { code: string } }).error.code).toBe('ORDER_NOT_PAYABLE');
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('关闭后再投 fail 回调：按 2.2 判定表 200 幂等，座位仍 available、票 0', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('closed-then-fail'));
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));
    await sweepExpiredOrders({ now });
    expect(await orderStatus(orderId)).toBe('closed');

    // 2.2 的判定表：`closed` + fail 是**同向重放**（幂等 200、零写入），只有 `closed` + success 才 409。
    const replay = await request(app)
      .post('/api/payments/callback')
      .send({ orderId, result: 'fail' });

    expect(replay.status, `重放 fail 失败：${JSON.stringify(replay.body)}`).toBe(200);
    expect(replay.body).toEqual({ order: { status: 'closed' } });
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(await ticketCount(orderId)).toBe(0);
  });

  it('真并发（扫描 vs settlePayment）：恰一方赢，无第三种半态', async () => {
    for (let round = 0; round < 5; round += 1) {
      const showId = await newShow();
      const seatId = await newSeat(showId);
      const { orderId } = await newPendingOrder(showId, seatId, newHolder(`live-${round}`));
      const now = new Date();
      await expireOrder(orderId, new Date(now.getTime() - 1_000));

      const settled = await Promise.allSettled([
        sweepExpiredOrders({ now }),
        settlePayment({ orderId, result: 'success' }),
      ]);

      // 后到者可以输（ORDER_NOT_PAYABLE），但任何一方都不该 5xx / 抛未知错误。
      for (const result of settled) {
        if (result.status === 'rejected') {
          expect(
            (result.reason as { code?: string }).code,
            `并发下出现非预期错误：${String(result.reason)}`,
          ).toBe('ORDER_NOT_PAYABLE');
        }
      }

      const status = await orderStatus(orderId);
      const seat = await seatStatus(seatId);
      const tickets = await ticketCount(orderId);
      // 两种合法终态，二者必居其一：回调赢 → paid / sold / 1 票；扫描赢 → closed / available / 0 票。
      if (status === 'paid') {
        expect(seat).toBe('sold');
        expect(tickets).toBe(1);
      } else if (status === 'closed') {
        expect(seat).toBe('available');
        expect(tickets).toBe(0);
      } else {
        throw new Error(`并发后订单停在 ${String(status)}（既没被支付也没被关单）`);
      }
    }
  });

  it('座位已不在 locked（available）：订单仍 closed，座位不动，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('dirty-avail'));
    // 脏数据：订单仍 pending，座位被外部改回可选（取消 / 回收留下的残留态）。
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'available' } });
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.orderOnly).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    // 关单是出口：座位脏不能把订单永远卡在 pending。
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`订单 ${orderId}（`))).toBe(
      true,
    );
  });

  it('座位已售（数据不一致）：订单 closed，seat.status 保持 sold，记一条 warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('dirty-sold'));
    await prisma.seat.update({ where: { id: seatId }, data: { status: 'sold' } });
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.orderOnly).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(orderId)).toBe('closed');
    // 绝不能把已售座位打回可选（AGENTS.md：座位状态唯一入口是状态机）。
    expect(await seatStatus(seatId)).toBe('sold');
    expect(warn.mock.calls.some((call) => String(call[0]).includes('已售'))).toBe(true);
  });

  it('座位已删除：订单 closed、无行可改、warn，且不中断同轮其他订单', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();

    const orphanSeatId = await newSeat(showId);
    const { orderId: orphanOrderId } = await newPendingOrder(
      showId,
      orphanSeatId,
      newHolder('orphan'),
    );
    // order 没有外键（2.1 的设计），删座不会级联删订单 —— 这正是要容忍的孤儿行。
    await prisma.seat.delete({ where: { id: orphanSeatId } });

    const healthySeatId = await newSeat(showId);
    const { orderId: healthyOrderId } = await newPendingOrder(
      showId,
      healthySeatId,
      newHolder('healthy'),
    );

    const now = new Date();
    await expireOrder(orphanOrderId, new Date(now.getTime() - 2_000));
    await expireOrder(healthyOrderId, new Date(now.getTime() - 1_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.orderOnly).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    expect(await orderStatus(orphanOrderId)).toBe('closed');
    expect(warn.mock.calls.some((call) => String(call[0]).includes('已删除'))).toBe(true);
    // 同轮的正常订单照常关单 + 放座。
    expect(await orderStatus(healthyOrderId)).toBe('closed');
    expect(await seatStatus(healthySeatId)).toBe('available');

    // 下一轮它已不在待关集合里：孤儿行只被处理一次，不会长期占据批次队首。
    warn.mockClear();
    await sweepExpiredOrders({ now });
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`订单 ${orphanOrderId}（`))).toBe(
      false,
    );
  });

  it('场次不符的脏行：订单仍 closed、座位不动、warn 写明场次不符，下一拍不再重复处理', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();
    const otherShowId = await newShow();

    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('show-mismatch'));

    // 脏行：座位被挂到另一个场次（order / lock 都没有外键，删场次也不级联）。
    // 快照仍读到 `locked`，所以会进状态机；但 `releaseLockedSeat` 的 WHERE 带 `show_id`，
    // 与订单的 `show_id` 不符 → 永远命中 0 行（`order-only-race`），而不是「并发中被改走」。
    await prisma.seat.update({ where: { id: seatId }, data: { showId: otherShowId } });
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));

    const summary = await sweepExpiredOrders({ now });

    expect(summary.orderOnly).toBeGreaterThanOrEqual(1);
    expect(summary.failed).toBeLessThan(1);
    // ① 关单是出口：脏座位不能把订单永远卡在 pending。
    expect(await orderStatus(orderId)).toBe('closed');
    // ② 座位没被乱放：场次不符 ≠ 并发改走，绝不能把 locked 打回 available（那是别人的场次）。
    expect(await seatStatus(seatId)).toBe('locked');
    // ③ warn 文案要能区分成因，否则运维看到「并发中被改走」会去查不可复现的竞态。
    const mismatchWarn = warn.mock.calls.find((call) =>
      String(call[0]).includes(`订单 ${orderId}（`),
    );
    expect(mismatchWarn, '场次不符的脏行没有留下 warn').toBeDefined();
    expect(String(mismatchWarn?.[0])).toContain('场次不符');

    // ④ 下一拍不再重复处理它（已 closed，不在待关集合里；座位脏也不会让它每拍重试一次）。
    warn.mockClear();
    const due = await prisma.order.count({
      where: { status: 'pending', expiresAt: { lte: now } },
    });
    const second = await sweepExpiredOrders({ now });

    expect(second.scanned).toBe(due);
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`订单 ${orderId}（`))).toBe(
      false,
    );
  });

  it('单条抛错不影响同轮其他订单：卡住的那条在预算内被取消，其余照常关单', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();

    const stuckSeatId = await newSeat(showId);
    const { orderId: stuckOrderId } = await newPendingOrder(
      showId,
      stuckSeatId,
      newHolder('stuck'),
    );
    const healthySeatId = await newSeat(showId);
    const { orderId: healthyOrderId } = await newPendingOrder(
      showId,
      healthySeatId,
      newHolder('healthy-2'),
    );

    await expireOrder(stuckOrderId, new Date(Date.now() - 2_000));
    await expireOrder(healthyOrderId, new Date(Date.now() - 1_000));

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 占住「先到期」那条订单的行，并一直占着 —— 那条关单会在 statement_timeout（500ms）处被取消。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${stuckOrderId} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    try {
      // 不注入时钟、不放宽预算：用默认的 1s 预算跑，证明卡住的那条只占约 500ms。
      const sweptAt = Date.now();
      const summary = await sweepExpiredOrders();
      const elapsedMs = Date.now() - sweptAt;

      expect(elapsedMs).toBeLessThan(1_500);
      expect(summary.failed).toBeGreaterThanOrEqual(1);
      expect(summary.closed).toBeGreaterThanOrEqual(1);
      expect(await orderStatus(healthyOrderId)).toBe('closed');
      expect(await seatStatus(healthySeatId)).toBe('available');
      // 失败那条整条回滚：订单仍 pending、座位仍 locked。
      expect(await orderStatus(stuckOrderId)).toBe('pending');
      expect(await seatStatus(stuckSeatId)).toBe('locked');

      const failureWarn = warn.mock.calls.find((call) =>
        String(call[0]).includes(`关闭订单 ${stuckOrderId}（`),
      );
      expect(failureWarn).toBeDefined();
      // 是数据库取消的语句（PostgreSQL 57014），不是 Prisma 的事务超时（P2028）。
      expect(JSON.stringify((failureWarn?.[1] as { meta?: unknown })?.meta)).toContain('57014');
    } finally {
      releaseBlocker();
      await blocker;
    }
  });

  it('失败订单进入跨轮退避：窗口内不再被取到，窗口到期后重试并关单', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('backoff'));

    // 固定注入时钟：退避表的 `retryAt` 按它计算，才能逐值的推进而不是真等。
    const t0 = new Date(Date.parse('2026-12-11T03:00:00.000Z'));
    await expireOrder(orderId, new Date(t0.getTime() - 60_000));

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    try {
      // 第一拍：行锁占住 → 关单在 statement_timeout 处被取消 → 计入 failed 并写退避表（1s）。
      const first = await sweepExpiredOrders({ now: t0 });
      expect(first.failed).toBeGreaterThanOrEqual(1);
      expect(await orderStatus(orderId)).toBe('pending');
    } finally {
      releaseBlocker();
      await blocker;
    }

    // 退避窗口内（t0 + 500ms < retryAt = t0 + 1s）：这一条必须不出现在批次里。
    // 它此刻已经可被关（行锁已释放、也已过窗）—— 若还进了批次就会立刻 closed，
    // 所以「仍是 pending」就是「确实被排除」的证据，不必依赖全局计数。
    const inWindow = await sweepExpiredOrders({ now: new Date(t0.getTime() + 500) });
    expect(await orderStatus(orderId)).toBe('pending');
    expect(inWindow.failed).toBe(0);

    // 窗口过后（t0 + 1.5s）重新入队并成功关单：退避是「推迟」而不是「丢弃」。
    await sweepExpiredOrders({ now: new Date(t0.getTime() + 1_500) });
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await closedAt(orderId)).toEqual(new Date(t0.getTime() + 1_500));
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`关闭订单 ${orderId}（`))).toBe(
      true,
    );
  });

  it('失败订单在同一轮内不重复取（`notIn` 去重）：去掉它，这一拍的预算会全耗在坏行上', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();

    // 批大小 1：坏行排在最前（到期更早），健康行排在后面 —— 只有把坏行从下一批里排除，
    // 健康行才轮得到。去掉 `notIn` 时坏行会被反复取到，500ms 一次的失败在 1s 预算内
    // 就吃掉整拍，健康行永远关不掉。
    const stuckSeatId = await newSeat(showId);
    const { orderId: stuckOrderId } = await newPendingOrder(
      showId,
      stuckSeatId,
      newHolder('dedupe-stuck'),
    );
    const healthySeatId = await newSeat(showId);
    const { orderId: healthyOrderId } = await newPendingOrder(
      showId,
      healthySeatId,
      newHolder('dedupe-healthy'),
    );
    const now = new Date();
    await expireOrder(stuckOrderId, new Date(now.getTime() - 5_000));
    await expireOrder(healthyOrderId, new Date(now.getTime() - 1_000));

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${stuckOrderId} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    try {
      // 不注入时钟、不放宽预算：要的就是「真实 1s 预算下坏行不许独占」这个行为。
      const summary = await sweepExpiredOrders({ limit: 1 });

      expect(summary.failed).toBeGreaterThanOrEqual(1);
      // 关键断言：坏行被排除后，同轮的下一批才轮得到健康行。
      expect(await orderStatus(healthyOrderId)).toBe('closed');
      expect(await seatStatus(healthySeatId)).toBe('available');
      expect(await orderStatus(stuckOrderId)).toBe('pending');
    } finally {
      releaseBlocker();
      await blocker;
    }

    // 退避表不是公共状态：健康行被关掉后它的记录已清，坏行仍留着一条（等下一次重试）。
    expect(warn.mock.calls.some((call) => String(call[0]).includes(`关闭订单 ${stuckOrderId}（`))).toBe(
      true,
    );
  });

  it('limit 是批大小而不是轮大小：一轮内继续取批直到排空', async () => {
    const showId = await newShow();
    const now = new Date();
    const orderIds: number[] = [];
    const seatIds: number[] = [];
    for (const offset of [3_000, 2_000, 1_000]) {
      const seatId = await newSeat(showId);
      const { orderId } = await newPendingOrder(showId, seatId, newHolder('batch'));
      await expireOrder(orderId, new Date(now.getTime() - offset));
      seatIds.push(seatId);
      orderIds.push(orderId);
    }

    const summary = await sweepExpiredOrders({ now, limit: 1 });

    expect(summary.scanned).toBeGreaterThanOrEqual(3);
    expect(summary.closed).toBeGreaterThanOrEqual(3);
    expect(summary.hasMore).toBe(false);
    for (const orderId of orderIds) expect(await orderStatus(orderId)).toBe('closed');
    for (const seatId of seatIds) expect(await seatStatus(seatId)).toBe('available');
  });

  it('总预算到点即收手：本轮只处理一批，剩余留下一拍（hasMore）', async () => {
    const showId = await newShow();
    // 注入一个每读一次前进 400ms 的时钟（默认预算 1000ms），让「轮中预算耗尽」可复现。
    const base = Date.now();
    let reads = 0;
    const clock = (): Date => new Date(base + reads++ * 400);

    const orderIds: number[] = [];
    for (const offset of [3_000, 2_000, 1_000]) {
      const seatId = await newSeat(showId);
      const { orderId } = await newPendingOrder(showId, seatId, newHolder('budget'));
      await expireOrder(orderId, new Date(base - offset));
      orderIds.push(orderId);
    }

    // 读 1（轮起点 0ms）→ 读 2（取批 400ms，未超预算）→ 读 3（第 1 条之前 800ms，处理它）→
    // 读 4（回到循环顶部 1200ms）→ 超预算，不再取第二批。
    const summary = await sweepExpiredOrders({ now: clock });

    expect(summary.scanned).toBe(1);
    expect(summary.hasMore).toBe(true);
    const stillPending = await Promise.all(
      orderIds.map(async (orderId) => (await orderStatus(orderId)) === 'pending'),
    );
    expect(stillPending.filter(Boolean).length).toBeGreaterThanOrEqual(2);

    // 下一拍把它们补上。
    const next = await sweepExpiredOrders({ now: new Date() });
    expect(next.hasMore).toBe(false);
    for (const orderId of orderIds) expect(await orderStatus(orderId)).toBe('closed');
  });

  it('limit 传 0 / 负数被钳到 1：最早到期的订单不会被饿死', async () => {
    const showId = await newShow();
    const now = new Date();
    for (const bad of [0, -5]) {
      const seatId = await newSeat(showId);
      const { orderId } = await newPendingOrder(showId, seatId, newHolder(`limit-${bad}`));
      await expireOrder(orderId, new Date(now.getTime() - 1_000));

      const summary = await sweepExpiredOrders({ now, limit: bad });

      expect(summary.scanned, `limit=${bad}`).toBeGreaterThanOrEqual(1);
      expect(await orderStatus(orderId)).toBe('closed');
      expect(await seatStatus(seatId)).toBe('available');
    }
  });

  it('不写 lock 表：关单后回读 lock.released_at 仍是 2.1 接管时的值', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const holder = newHolder('ledger');
    const { orderId } = await newPendingOrder(showId, seatId, holder);

    const before = await prisma.lock.findFirst({
      where: { seatId, showId },
      select: { id: true, releasedAt: true },
    });
    expect(before?.releasedAt, '2.1 的接管应已置位 released_at').not.toBeNull();

    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));
    await sweepExpiredOrders({ now });

    const after = await prisma.lock.findMany({ where: { seatId, showId } });
    // 行数与内容都不变：碰 released_at 等于把「已接管」改回「被释放」（ADR-2）。
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before?.id);
    expect(after[0]?.releasedAt?.toISOString()).toBe(before?.releasedAt?.toISOString());
    expect(await orderStatus(orderId)).toBe('closed');
    expect(await seatStatus(seatId)).toBe('available');
  });

  it('关闭后出口恢复：同一座位能重新锁座（201）并重新下单（201）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('exit'));
    const now = new Date();
    await expireOrder(orderId, new Date(now.getTime() - 1_000));
    await sweepExpiredOrders({ now });
    expect(await orderStatus(orderId)).toBe('closed');

    // 偏唯一索引 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'` 放行第二张订单。
    const holder2 = newHolder('exit-2');
    const relocked = await request(app)
      .post(`/api/shows/${showId}/seats/${seatId}/lock`)
      .set('X-Client-Id', holder2);
    expect(relocked.status, `重新锁座失败：${JSON.stringify(relocked.body)}`).toBe(201);

    const reordered = await request(app)
      .post(`/api/shows/${showId}/seats/${seatId}/orders`)
      .set('X-Client-Id', holder2);
    expect(reordered.status, `重新下单失败：${JSON.stringify(reordered.body)}`).toBe(201);

    const secondOrderId = (reordered.body as { order: { id: number } }).order.id;
    expect(secondOrderId).not.toBe(orderId);
    expect(await orderStatus(secondOrderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');
  });

  it('关单扫描的索引存在且形状正确（改 DDL 会红）', async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'order' AND indexname = 'order_status_expires_at_idx'
    `;

    expect(rows).toHaveLength(1);
    const indexdef = rows[0]?.indexdef ?? '';
    expect(indexdef).toContain('(status, expires_at)');
  });
});

describe('周期调度（startOrderSweeper / stopOrderSweeper）', () => {
  it('start 连调两次幂等（只建一个定时器），未启动时 stop 直接返回', async () => {
    // 从未启动：stop 是空操作，不抛错也不挂起（shutdown 会无条件调它）。
    await expect(stopOrderSweeper()).resolves.toBeUndefined();
    expect(getOrderSweeperStats().running).toBe(false);

    // 重复 start 必须幂等：第二个定时器会让每一拍跑两轮，重入保护被自己打穿。
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    startOrderSweeper();
    expect(getOrderSweeperStats().running).toBe(true);
    expect(() => startOrderSweeper()).not.toThrow();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(getOrderSweeperStats().running).toBe(true);
  });

  it('定时器按 1s 周期关单：过窗后一个扫描周期内 closed，端到端 ≤5s', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('tick'));

    // 不用 300s：把支付窗口摆到 ~1.2s 后即可（300s 的钉值由 config 与下发接口守）。
    const expiresAt = new Date(Date.now() + 1_200);
    await expireOrder(orderId, expiresAt);

    const startedAt = Date.now();
    startOrderSweeper();

    // 未到窗前不得被动。
    await sleep(900);
    expect(await orderStatus(orderId)).toBe('pending');

    const observedAt = await waitForOrderStatus(orderId, 'closed', 5_000);
    const delayMs = observedAt - expiresAt.getTime();

    // 到期点 + 一个扫描周期内；上限留 500ms 给轮询粒度与调度抖动。
    expect(delayMs).toBeGreaterThanOrEqual(0);
    expect(delayMs).toBeLessThanOrEqual(config.lockSweepIntervalMs + 500);
    expect(observedAt - startedAt).toBeLessThanOrEqual(5_000);
    expect(await seatStatus(seatId)).toBe('available');

    const stats = getOrderSweeperStats();
    expect(stats.rounds).toBeGreaterThanOrEqual(1);
    expect(stats.lastRunAt).toBeInstanceOf(Date);
    expect(stats.lastRunDurationMs).toBeGreaterThanOrEqual(0);
  });

  it('重入保护：一轮超过扫描周期时，下一拍被跳过，任何时刻只有一轮在跑', async () => {
    const showId = await newShow();
    const firstSeatId = await newSeat(showId);
    const { orderId: firstOrderId } = await newPendingOrder(
      showId,
      firstSeatId,
      newHolder('reentry-a'),
    );
    const secondSeatId = await newSeat(showId);
    const { orderId: secondOrderId } = await newPendingOrder(
      showId,
      secondSeatId,
      newHolder('reentry-b'),
    );
    await expireOrder(firstOrderId, new Date(Date.now() - 2_000));
    await expireOrder(secondOrderId, new Date(Date.now() - 1_000));

    let markRowsHeld: () => void = () => undefined;
    const rowsHeld = new Promise<void>((resolve) => {
      markRowsHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // 两行都被占住：每条关单都在 statement_timeout（500ms）处被取消，第一轮要 1s 多才结束，
    // 必然与 1s 后的下一拍相撞。
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${firstOrderId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${secondOrderId} FOR UPDATE`;
      markRowsHeld();
      await gate;
    });
    await rowsHeld;

    const before = getOrderSweeperStats();
    startOrderSweeper();
    let skipped = false;
    try {
      skipped = await waitFor(
        async () => getOrderSweeperStats().skippedTicks - before.skippedTicks >= 1,
        6_000,
        '两条订单都卡住时第一轮仍未超过一个扫描周期（重入保护没有被触发）',
      ).then(
        () => true,
        () => false,
      );
    } finally {
      releaseBlocker();
      await blocker;
    }
    expect(skipped).toBe(true);

    // 慢轮结束后扫描继续推进（不是卡死），两条订单最终都被关掉。
    await waitForOrderStatus(firstOrderId, 'closed', 9_000);
    await waitForOrderStatus(secondOrderId, 'closed', 9_000);
    const after = getOrderSweeperStats();
    expect(after.rounds - before.rounds).toBeGreaterThanOrEqual(2);
    // 重入标志失效时这里会变成 2。
    expect(after.maxConcurrentRounds).toBe(1);
  });

  it('整轮查询失败（坏时钟触发 Prisma 参数校验）：warn 后进程不退出，下一拍恢复', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('badclock'));
    await expireOrder(orderId, new Date(Date.now() - 60_000));

    let nowImpl: () => Date = () => new Date(Number.NaN);
    startOrderSweeper({ now: () => nowImpl() });

    await sleep(1_500);

    expect(getOrderSweeperStats().rounds).toBeGreaterThanOrEqual(1);
    expect(warn.mock.calls.some((call) => String(call[0]).includes('本轮扫描整体失败'))).toBe(true);
    // 整轮放弃：订单与座位都没被半途改掉。
    expect(await orderStatus(orderId)).toBe('pending');
    expect(await seatStatus(seatId)).toBe('locked');

    // 时钟恢复后，下一拍把积压的到期订单补上 —— 进程仍在跑。
    nowImpl = () => new Date();
    await waitForOrderStatus(orderId, 'closed', 5_000);
    await waitFor(async () => (await seatStatus(seatId)) === 'available', 5_000, '座位未回到 available');
  });

  it('shutdown 等在途轮收尾后才返回（先停两个扫描器，再断连接）', async () => {
    const showId = await newShow();
    const seatId = await newSeat(showId);
    const { orderId } = await newPendingOrder(showId, seatId, newHolder('shutdown'));
    await expireOrder(orderId, new Date(Date.now() - 1_000));

    let markRowHeld: () => void = () => undefined;
    const rowHeld = new Promise<void>((resolve) => {
      markRowHeld = resolve;
    });
    let releaseBlocker: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const blocker = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "order" WHERE "id" = ${orderId} FOR UPDATE`;
      markRowHeld();
      await gate;
    });
    await rowHeld;

    startOrderSweeper();
    await waitForBlockedOrderUpdate(); // 在途轮已卡在关单更新上

    let settled = false;
    const stopping = shutdown('TEST-SIGTERM').then(() => {
      settled = true;
    });

    // 只等 150ms：被阻塞的语句最晚在 500ms（语句级超时）被取消，在途轮随后就结束。
    await sleep(150);
    // 把「先停扫描器」换到 $disconnect 之后，这里就会立刻为 true。
    expect(settled, 'shutdown 在在途轮收尾前就返回了（关停顺序被破坏）').toBe(false);

    releaseBlocker();
    await blocker;
    await stopping;

    expect(getOrderSweeperStats().running).toBe(false);
  });
});
