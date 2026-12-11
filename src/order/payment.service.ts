import { Prisma } from '../generated/prisma/client';
import type { OrderStatus } from '../generated/prisma/enums';
import { transitionSeat } from '../seat/seat-state';
import { isRetryableConflict } from '../shared/conflicts';
import { config } from '../shared/config';
import { prisma } from '../shared/db';
import { concurrentConflict, internalError, orderNotFound, orderNotPayable } from '../shared/errors';

/** 回调能携带的结果。`timeout` **不在**这里：它不产生任何回调（由 2.5 兜底）。 */
export type PaymentResult = 'success' | 'fail';

/**
 * 一次结算的结果（回调与网关共用的响应体形状）：
 * - success → `{ order: { status: 'paid' }, ticket: { id } }`
 * - fail → `{ order: { status: 'closed' } }`（**没有** ticket 键：失败不出票）
 * 幂等重放返回的形状与首次完全一致（票 id 也是同一张）。
 */
export interface PaymentSettlement {
  order: { status: OrderStatus };
  ticket?: { id: number };
}

/** `FOR UPDATE` 读到的那一行订单（`status::text` 见下）。 */
interface LockedOrder {
  id: number;
  showId: number;
  seatId: number;
  holderId: string;
  status: OrderStatus;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * 统一回调的结算（Story 2.2 / FR-7 / ADR-4）：success 与 fail **共用**这一个函数，
 * 也共用同一套幂等判断（2.4 的支付失败走 fail 分支，不另开入口）。
 *
 * **事务骨架固定**（顺序写死在事务里，测试逐条钉住）：
 * 1. `SELECT ... FROM "order" WHERE id = ? FOR UPDATE` —— 不存在的订单 → 404 `ORDER_NOT_FOUND`。
 *    行锁是「先到者改、后到者见状态已变」的物理实现：同一订单的并发回调在这里排队，
 *    前一个提交后，后一个的 `FOR UPDATE` 读到的是**已提交的新状态**（READ COMMITTED）。
 * 2. 只有在读到 `pending` 时才动数据；非 `pending` 走判定表（见下）。**禁止 last-write-wins。**
 * 3. success：座位 `locked → sold`（`transitionSeat`）→ 订单 `pending → paid` → 插 1 张票，
 *    三步同一事务；任一步影响 0 行即抛错整笔回滚（不允许「出了票座位还可选」或「订单 paid 却没票」）。
 * 4. fail：座位 `locked → available`（`transitionSeat`）→ 订单 `pending → closed`，**不出票**。
 *
 * **判定表（非 `pending` 的四种输入）**：
 * | 当前状态 | 回调 | 处置 |
 * |---|---|---|
 * | `paid`   | success | 幂等 200，回读已有票，**零写入** |
 * | `paid`   | fail    | 409 `ORDER_NOT_PAYABLE`（座位已售，不能释放） |
 * | `closed` | fail    | 幂等 200，**零写入** |
 * | `closed` | success | 409 `ORDER_NOT_PAYABLE`（钱已付、座位已放走 —— 必须显式失败） |
 * 同向重放的响应形状与首次一致，前端不必区分「第一次」与「第三次」。
 *
 * **不判 `expires_at`。** 订单状态是唯一真相：`pending` 就付、`closed` 就拒。
 * 越过 300s 但 2.5 的关单扫描还没兑现时，订单仍是 `pending` —— 此时拒绝等于「钱收了票不给」；
 * 「窗口已过」这个事实本来就由 2.5 写进状态（ADR-4 的先到者赢）。回调**不改** `expires_at`。
 *
 * **fail 不调 `releaseLockedSeat`。** 2.1 的接管已把 `lock.released_at` 置位，
 * 此刻座位域没有「有效锁」可释放；再动一次锁表会把「已由订单接管」改回「被释放」，损坏 ADR-2 的接管语义。
 * 座位这一跳直接走状态机（`locked → available` 在白名单里）。
 *
 * **金额不动**：回调不读也不写 `amount_cents`，票也不落金额（`ticket → order` 是金额唯一来源，NFR-5）。
 *
 * **加锁顺序** order → seat。其它路径（下单 seat → lock → order 插入、取消 lock → seat）都不先锁订单行，
 * 真撞上死锁 / 事务超时（P2034 / P2028 / P2024 / 40P01）按既有口径映射为可重试的 409 `CONCURRENT_CONFLICT`
 * 并打一条 warn —— 回调是可重放的，重试是安全动作。
 *
 * **物理兜底**（`ticket` 的两条唯一索引）：正常情况下 `FOR UPDATE` 已把同一订单的并发串行化，
 * 撞 `UNIQUE (order_id)` 只可能来自被外部改脏的库。撞上时事务已回滚，故在事务**外**回读一次：
 * 有票即按「已出票」的幂等成功返回（不产生第二次写入）；撞的是 `UNIQUE (seat_id, show_id)`
 * 则说明这个座位在别的订单下已出过票 —— 显式 409，绝不静默成功。
 */
export async function settlePayment({
  orderId,
  result,
}: {
  orderId: number;
  result: PaymentResult;
}): Promise<PaymentSettlement> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // Prisma 的 `timeout` 不取消已发出的语句：被行锁阻塞的 `FOR UPDATE` 会一直等到行锁释放。
        // 让 PostgreSQL 在预算到点时取消它（第三个参数 true = `SET LOCAL`，只对本事务生效）。
        // 与 `order-sweeper.ts` 的同一处写法同源 —— 那边管「关单不拖垮扫描器」，这边管
        // 「结算不拖垮回调」：回调挂住会导致网关重复投递、连接池堆积。
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(config.settleStatementTimeoutMs)}, true)`;

        // 1. 订单行锁 + 状态读取。`status::text`：让驱动把枚举列当普通文本返回。
        const rows = await tx.$queryRaw<LockedOrder[]>`
          SELECT "id",
                 "show_id" AS "showId",
                 "seat_id" AS "seatId",
                 "holder_id" AS "holderId",
                 "status"::text AS "status"
          FROM "order"
          WHERE "id" = ${orderId}
          FOR UPDATE
        `;
        const order = rows[0];
        if (order === undefined) throw orderNotFound(orderId);

        // 2. 判定表：非 pending 一律不动数据（幂等 200 或 409），见函数头。
        if (order.status !== 'pending') {
          if (order.status !== (result === 'success' ? 'paid' : 'closed')) {
            // 相斥形态：closed + success / paid + fail。
            // closed + success 是「钱已付、座位已放走」，必须留下一条日志 —— 409 会被 3.3 的对账/告警
            // 消费，而此刻仓库里还没有消费方（退款记录与告警属 3.2 / 3.3），warn 是唯一可见的痕迹。
            if (order.status === 'closed') {
              console.warn('[api] 已关单订单收到 success 回调，拒绝出票（退款记录/告警属 3.2/3.3）', orderId);
            }
            throw orderNotPayable(orderId, { currentStatus: order.status, result });
          }
          // 同向重放：回读已有票（success）或直接回读状态（fail），不做任何写入。
          if (result === 'success') {
            const ticket = await tx.ticket.findUnique({ where: { orderId }, select: { id: true } });
            if (ticket === null) {
              // paid 却没有票 = 账本被外部改脏。不外泄细节，但必须留下痕迹（3.3 对账的口径）。
              console.warn('[api] 订单已支付但没有票，疑似外部改库', orderId);
              throw internalError();
            }
            return { order: { status: 'paid' }, ticket: { id: ticket.id } } satisfies PaymentSettlement;
          }
          return { order: { status: 'closed' } } satisfies PaymentSettlement;
        }

        // 3. 座位跃迁只经状态机（AGENTS.md 单入口）。影响 0 行 = 座位已不在 `locked`（脏数据 /
        //    并发改动），整笔回滚：绝不允许「座位仍在卖、票已开出」。
        const moved = await transitionSeat(tx, {
          seatId: order.seatId,
          showId: order.showId,
          from: 'locked',
          to: result === 'success' ? 'sold' : 'available',
        });
        if (!moved) {
          // 座位已不在 `locked`（脏数据 / 被并发改动）：整笔回滚，绝不出现「座位仍在卖、票已开出」。
          console.warn(
            `[api] 订单 ${orderId} 结算时座位 ${order.seatId} 已不在 locked，整笔回滚`,
          );
          throw concurrentConflict();
        }

        // 4. 订单条件更新：`WHERE status = 'pending'` 再确认一次（行锁已保证，但判据留在 SQL 里）。
        //    `closed_at` 只随 `closed` 写（Story 2.5 / NFR-2）：关单有两个来源 —— 本分支的 fail 回调
        //    与 `order-sweeper` 的超时扫描，两处都写才不漏统计。应用时钟，与 `expires_at` 同源。
        const updated = await tx.order.updateMany({
          where: { id: orderId, status: 'pending' },
          data:
            result === 'fail'
              ? { status: 'closed', closedAt: new Date() }
              : { status: 'paid' },
        });
        if (updated.count !== 1) throw concurrentConflict();

        if (result === 'fail') return { order: { status: 'closed' } } satisfies PaymentSettlement;

        // 5. 出票：一单一票。holderId 从订单抄来（票的持有人就是下单人）。
        const ticket = await tx.ticket.create({
          data: { orderId, showId: order.showId, seatId: order.seatId, holderId: order.holderId },
          select: { id: true },
        });
        return { order: { status: 'paid' }, ticket: { id: ticket.id } } satisfies PaymentSettlement;
      },
      {
        // 与下单同一组预算：都要在 web 端 10s 请求超时之内给出确定答案。
        // 三处同源（`maxWait` / 事务 `timeout` / 事务内 `statement_timeout`），见 config 注释。
        maxWait: config.settlePaymentTimeoutMs,
        timeout: config.settlePaymentTimeoutMs,
        // READ COMMITTED 是「后到者在行锁释放后重新求值」的前提（ADR-4）。
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      // 事务已回滚，只能在事务外回读。`UNIQUE (order_id)` → 这张订单已出过票，按幂等成功返回。
      const existing = await prisma.ticket.findUnique({ where: { orderId }, select: { id: true } });
      if (existing !== null) {
        console.warn('[api] 出票撞 UNIQUE (order_id)，按幂等成功返回', orderId);
        // 只有回读到的确为 `paid` 才算「已出票」的幂等成功：票与 `paid` 是同一事务写下的，
        // 状态对不上说明库被外部改脏（票在、订单却 pending / 行已丢）。此时绝不合成一个 paid 成功 ——
        // 那会对调用方谎报「已出票」，也会掩盖「钱没落账」这件事。
        const stored = await prisma.order.findUnique({
          where: { id: orderId },
          select: { status: true },
        });
        if (stored?.status !== 'paid') {
          console.warn(
            '[api] 出票撞 UNIQUE (order_id)，但回读订单状态不是 paid，拒绝合成成功',
            orderId,
            stored?.status ?? '(订单行缺失)',
          );
          throw internalError();
        }
        return { order: { status: 'paid' }, ticket: { id: existing.id } } satisfies PaymentSettlement;
      }
      // 撞的是 `UNIQUE (seat_id, show_id)`：同一座位在别的订单下已出过票（外部改脏），
      // 必须显式失败 —— 静默成功会让两张票对应同一张椅子。
      console.warn('[api] 出票撞 UNIQUE (seat_id, show_id)，座位已在他单出票', orderId);
      throw concurrentConflict(error);
    }
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] settlePayment 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}
