import { Prisma } from '../generated/prisma/client';
import type { OrderStatus, RefundStatus } from '../generated/prisma/enums';
import { writeOpsAudit } from '../shared/audit';
import { config } from '../shared/config';
import { isRetryableConflict } from '../shared/conflicts';
import { prisma } from '../shared/db';
import { concurrentConflict, internalError, ticketNotFound } from '../shared/errors';
import { transitionSeat } from '../seat/seat-state';

/**
 * 运营作废（Story 3.2 / FR-13）—— 让一张已售出的票失效，并登记退款。
 *
 * **事务骨架固定**（顺序写死在事务里，是 Design Note 1 的裁定）：
 * 1. `SELECT ... FROM "ticket" WHERE id = ? FOR UPDATE` —— 行锁是「先到者改、后到者见已作废」的
 *    物理实现：并发作废同一张票在这里排队，后到者提交后读到 `voided_at` 已置位（READ COMMITTED）。
 * 2. 已作废 → 回读 `refund_record` 按幂等 200 返回，**零写入**（不重复退款、不重复释放、不写审计）。
 * 3. `SELECT ... FROM "order" WHERE id = ? FOR UPDATE` 取 `amount_cents`（票上不存金额，NFR-5）。
 * 4. 插 `refund_record`（`ticket_id` 唯一 = 物理兜底）→ 置 `ticket.voided_at` → 订单 `closed`。
 *    前三步是**判据来源**，后两步是状态变更；反序会让「票没失效、座位已放出」对下一个请求可见。
 * 5. 判开场：`show.startsAt <= now` 即已开场。未开场才把座位 `sold → available`；已开场座位保持
 *    `sold`（FR-13：开场后作废只退钱，不能把已放映的座位再卖一次）。
 * 6. 审计一行（与其他写命令同一事务，回滚时一并消失）。
 *
 * **开场时间由组合根注入**（`readShowStartsAt`）：`show` 归座位域，订单域不直读它的表。
 *
 * **金额只取 `order.amount_cents`**：不重算价格、不读请求体（NFR-5：整数分，唯一真相）。
 *
 * **不补 `order.paid_at`**（D-054）：`refund_record.created_at` 已足够回答退款时间轴。
 *
 * **为什么订单置 `closed`**：`Order.status` 只有三态，作废若不动订单就会与对账规则 5
 * （未关单订单占着一个可售座位）对撞。「已退款作废」与「未支付超时」共用终态，靠
 * `refund_record` 是否存在区分 —— 这是「不扩枚举 / R5 零误报 / 留退款台账」同时成立的唯一位置。
 */
export interface VoidTicketInput {
  ticketId: number;
  /** 本次操作的进程时钟：判开场、写 `voided_at` / `closed_at` / 退款 `created_at` / 审计，全部同源。 */
  now: Date;
}

/** 场次开场时间（座位域注入）。场次行不存在时返回 `null`。 */
export type ReadShowStartsAt = (showId: number) => Promise<Date | null>;

/** 退款登记的对外视图（`createdAt` 与其它 DTO 同口径：ISO 字符串）。 */
export interface RefundView {
  id: number;
  ticketId: number;
  orderId: number;
  /** 整数分，恒等于 `order.amountCents`（NFR-5：原样给，不除、不格式化）。 */
  amountCents: number;
  status: RefundStatus;
  createdAt: string;
}

/**
 * 作废结果。
 * - 首次生效：`{ voided: true, seatReleased, refund }`
 * - 重复作废：`{ alreadyVoided: true, refund }`（回读原退款记录，形状与首次的 `refund` 一致）
 */
export type VoidTicketOutcome =
  | { alreadyVoided: true; refund: RefundView }
  | { voided: true; seatReleased: boolean; refund: RefundView };

/** `FOR UPDATE` 读到的那一行票。`voided` 是布尔：避免把无时区时间戳读回本地时区再比较。 */
interface LockedTicket {
  id: number;
  orderId: number;
  showId: number;
  seatId: number;
  voided: boolean;
}

interface LockedOrder {
  id: number;
  status: OrderStatus;
  amountCents: number;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function toRefundView(row: {
  id: number;
  ticketId: number;
  orderId: number;
  amountCents: number;
  status: RefundStatus;
  createdAt: Date;
}): RefundView {
  return {
    id: row.id,
    ticketId: row.ticketId,
    orderId: row.orderId,
    amountCents: row.amountCents,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

async function readRefund(
  client: Prisma.TransactionClient | typeof prisma,
  ticketId: number,
): Promise<RefundView | null> {
  const row = await client.refundRecord.findUnique({
    where: { ticketId },
    select: {
      id: true,
      ticketId: true,
      orderId: true,
      amountCents: true,
      status: true,
      createdAt: true,
    },
  });
  return row === null ? null : toRefundView(row);
}

export async function voidTicket(
  input: VoidTicketInput & { readShowStartsAt: ReadShowStartsAt },
): Promise<VoidTicketOutcome> {
  const { ticketId, now, readShowStartsAt } = input;

  try {
    return await prisma.$transaction(
      async (tx) => {
        // 与结算同一手法：被行锁阻塞的 `FOR UPDATE` 由 PostgreSQL 在预算到点时取消。
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(config.settleStatementTimeoutMs)}, true)`;

        // 1. 票行锁 + 失效标记。
        const ticketRows = await tx.$queryRaw<LockedTicket[]>`
          SELECT "id",
                 "order_id" AS "orderId",
                 "show_id" AS "showId",
                 "seat_id" AS "seatId",
                 ("voided_at" IS NOT NULL) AS "voided"
          FROM "ticket"
          WHERE "id" = ${ticketId}
          FOR UPDATE
        `;
        const ticket = ticketRows[0];
        if (ticket === undefined) throw ticketNotFound(ticketId);

        // 2. 幂等分支：已作废 → 回读原退款记录，零写入、零审计。
        if (ticket.voided) {
          const existing = await readRefund(tx, ticketId);
          if (existing === null) {
            // 票已作废却没有退款记录 = 账本被外部改脏（两者是同一事务写下的）。不外泄细节。
            console.warn('[api] 票已作废但没有退款记录，疑似外部改库', ticketId);
            throw internalError();
          }
          return { alreadyVoided: true, refund: existing } satisfies VoidTicketOutcome;
        }

        // 3. 订单行锁：金额的唯一来源。加锁顺序 ticket → order，与结算的 order → seat 不重叠
        //    （结算不锁 ticket，作废不锁 seat 行），不会与之互相等待。
        const orderRows = await tx.$queryRaw<LockedOrder[]>`
          SELECT "id", "status"::text AS "status", "amount_cents" AS "amountCents"
          FROM "order"
          WHERE "id" = ${ticket.orderId}
          FOR UPDATE
        `;
        const order = orderRows[0];
        if (order === undefined) {
          // 票在、订单行没了：对账规则 1/2 之外的另一类脏数据，拒绝合成一个金额。
          console.warn('[api] 作废票时订单行缺失，疑似外部改库', ticketId, ticket.orderId);
          throw internalError();
        }

        // 4a. 退款登记（`ticket_id` 唯一：并发作废同一张票恰一次写入）。
        const created = await tx.refundRecord.create({
          data: {
            ticketId,
            orderId: order.id,
            amountCents: order.amountCents,
            // 与本次处置同一个进程时钟，不靠列的 DEFAULT CURRENT_TIMESTAMP（库时区会漂）。
            createdAt: now,
          },
          select: {
            id: true,
            ticketId: true,
            orderId: true,
            amountCents: true,
            status: true,
            createdAt: true,
          },
        });

        // 4b. 票失效：条件更新再确认一次（行锁已保证，但判据留在 SQL 里）。
        const voided = await tx.ticket.updateMany({
          where: { id: ticketId, voidedAt: null },
          data: { voidedAt: now },
        });
        if (voided.count !== 1) throw concurrentConflict();

        // 4c. 订单关闭（`closed_at` 与 2.5 的关单同一列、同一时钟口径）。
        //     `pending` 上挂票是脏数据，一并关掉；已 `closed` 的保持原样（不覆盖历史关单时刻）。
        await tx.order.updateMany({
          where: { id: order.id, status: { in: ['pending', 'paid'] } },
          data: { status: 'closed', closedAt: now },
        });

        // 5. 开场口径：`startsAt <= now` 即已开场；场次行缺失时按「已开场」处理（拿不到开场时间
        //    就不敢把座位放回可选 —— 已放映的座位再卖一次比「漏放一次」严重得多）。
        const startsAt = await readShowStartsAt(ticket.showId);
        if (startsAt === null) {
          console.warn('[api] 作废票时场次行缺失，按已开场处理（不释放座位）', ticket.showId);
        }
        const started = startsAt === null || startsAt.getTime() <= now.getTime();

        let seatReleased = false;
        if (!started) {
          // `sold → available` 只在本故事开放（`seat-state.ts` 白名单）。0 行说明座位已不在 `sold`
          // （脏数据）：不因此回滚整笔 —— FR-13 的首要目的是「票失效 + 退款登记」，回滚会让运营
          // 永远处置不了这张异常票；座位不归这张票时，放不放都不改变它现在的归属。
          seatReleased = await transitionSeat(tx, {
            seatId: ticket.seatId,
            showId: ticket.showId,
            from: 'sold',
            to: 'available',
          });
          if (!seatReleased) {
            console.warn(
              `[api] 作废票 ${ticketId} 时座位 ${ticket.seatId} 已不在 sold，跳过释放（票仍作废）`,
            );
          }
        }

        await writeOpsAudit(tx, {
          action: 'void_ticket',
          showId: ticket.showId,
          seatId: ticket.seatId,
          ticketId,
          outcome: 'applied',
          createdAt: now,
        });

        return {
          voided: true,
          seatReleased,
          refund: toRefundView(created),
        } satisfies VoidTicketOutcome;
      },
      {
        maxWait: config.settlePaymentTimeoutMs,
        timeout: config.settlePaymentTimeoutMs,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      // 事务已回滚，只能在事务外回读：撞 `refund_record.ticket_id` 唯一 = 另一个并发请求已作废
      // 同一张票（并发正确性不靠应用层判重，靠这条物理闸）。按幂等成功返回。
      const existing = await readRefund(prisma, ticketId);
      if (existing !== null) {
        console.warn('[api] 作废撞 UNIQUE (refund_record.ticket_id)，按幂等返回', ticketId);
        return { alreadyVoided: true, refund: existing } satisfies VoidTicketOutcome;
      }
      console.warn('[api] 作废撞唯一约束但回读不到退款记录，疑似外部改库', ticketId, error);
      throw internalError();
    }
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] voidTicket 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}
