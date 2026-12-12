import { prisma } from '../shared/db';

/**
 * 对账用的两份订单域账本出口（Story 3.3 / FR-14）。
 *
 * 对账要读「全部票」与「全部未关单占位」，而既有查询都不可复用：
 * `findPendingSeatIds` 限本人（`holderId` + 只认 `pending`），`listOrders` / `listTickets` 强制
 * `holderId` 且分页 —— 拿它们拼全量既慢又会漏行。所以订单域补两个窄列只读函数，
 * 表所有权不变（`order` / `ticket` 只归订单域），运营域经组合根注入调用。
 *
 * **票的「失效」由 `voided_at` 表达**（Story 3.2）：`TicketKey` 带 `voided`，对账规则 2 只对
 * **有效票**说话 —— 已作废的票不再要求座位 `sold`（它的座位已被放回可选，可能已经再卖出去了）。
 * 但规则 1 反过来只认「有没有票行」：已作废的票同样证明这个座位卖出过（已开场作废的终态是
 * 「座位 `sold` + 票已失效」），2026-12-12 人方裁定「任意票行即一致」。
 *
 * `TicketKey.refunded` 供规则 6 用（同日裁定）：票已作废却没有退款登记，说明作废只写了一半。
 */

/**
 * 一张票的定位键：`(showId, seatId)`，与座位状态、锁统一口径。
 *
 * `voided` 是作废态（Story 3.2）：`voided_at IS NOT NULL`。不是「票的第二状态机」——
 * 票只有「有效 / 已作废」两态，且作废是不可逆的一次性事实。
 */
export interface TicketKey {
  showId: number;
  seatId: number;
  voided: boolean;
  /** 是否有退款登记（`refund_record` 有对应 `ticket_id` 行）：规则 6 判「作废是否落了退款账」。 */
  refunded: boolean;
}

/** 一份「未关单订单占位」的定位键：同上。 */
export interface OpenOrderSeatKey {
  showId: number;
  seatId: number;
}

/**
 * 全部票的键（单查询、窄列）。
 *
 * 不排序：报告顺序由 `src/ops/reconcile.service.ts` 统一给出。也不做去重 ——
 * `UNIQUE (seat_id, show_id) WHERE voided_at IS NULL` 只保证「一座一**有效**票」，
 * 同一座位的历史作废票可以有任意多张；对账侧的 `(type, showId, seatId)` 去重会把它收敛成一条。
 *
 * `voidedAt` 映射成 `voided: boolean`：对账只需要「参不参与规则 2」，不需要时刻。
 *
 * **退款态在同一条函数里补读**（2026-12-12 规则 6）：`ticket` 与 `refund_record` 都归订单域，
 * 两条窄列读在域内 `Promise.all` 并发，对外仍是**一个** reader —— 组合根的注入缝与 403 的
 * 「四个 reader 零调用」断言都不必改（多一个 reader 就多一条没人用的装配参数）。
 */
export async function listTicketKeys(): Promise<TicketKey[]> {
  const [rows, refunds] = await Promise.all([
    prisma.ticket.findMany({ select: { id: true, showId: true, seatId: true, voidedAt: true } }),
    prisma.refundRecord.findMany({ select: { ticketId: true } }),
  ]);
  const refundedTicketIds = new Set(refunds.map((row) => row.ticketId));

  return rows.map((row) => ({
    showId: row.showId,
    seatId: row.seatId,
    voided: row.voidedAt !== null,
    refunded: refundedTicketIds.has(row.id),
  }));
}

/**
 * 未关单（`pending` / `paid`）订单占用的座位键（单查询、窄列）。
 *
 * **两种状态都算占位**（Design Note 3）：订单接管锁时把 `lock.released_at` 置位、座位保持
 * `locked`，所以「无有效锁但有未关单订单」是正常形态 —— 只算 `pending` 会让每次支付成功后的
 * 座位被规则 4 误报成「无主的 locked」。
 *
 * 不判 `expires_at`：状态是唯一真相（ADR-3 / ADR-4），窗口过期但关单扫描器还没扫到的 `pending`
 * 订单**仍然付得成**，把它排除会让规则 4 在每次关单慢一拍时报假阳性。
 */
export async function listOpenOrderSeatKeys(): Promise<OpenOrderSeatKey[]> {
  return prisma.order.findMany({
    where: { status: { in: ['pending', 'paid'] } },
    select: { showId: true, seatId: true },
  });
}

/**
 * 该座位是否有未关单（`pending` / `paid`）订单 —— 运营强制释放的判定输入（Story 3.2）。
 *
 * 为什么单独一个窄列 `count` 而不复用 `listOpenOrderSeatKeys`：那会把**全库**未关单订单拉回来，
 * 只为回答「这一格有没有」。这里走 `(seat_id, show_id)` 的偏唯一索引
 * `order_seat_active_idx`（`WHERE status <> 'closed'`），等值命中至多 1 行。
 *
 * 谓词与 `listOpenOrderSeatKeys` 完全一致（两种状态都算占位）：只算 `pending` 会让「支付成功
 * 但还没开场」的座位被强制释放回可选 —— 那张票还在观众手里。
 *
 * 作为 `src/seat/force-release.service.ts` 的注入依赖：座位域不碰 `order` 表（表所有权）。
 */
export async function hasOpenOrderOnSeat(showId: number, seatId: number): Promise<boolean> {
  const count = await prisma.order.count({
    where: { showId, seatId, status: { in: ['pending', 'paid'] } },
  });
  return count > 0;
}
