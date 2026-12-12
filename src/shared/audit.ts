import type { Prisma } from '../generated/prisma/client';

/**
 * 运营处置审计的唯一写入口（Story 3.2 / FR-13「每一步留痕可追溯」）。
 *
 * **为什么落在 `src/shared/` 而不是 `src/ops/`**：写审计的是**两个域各自的事务**
 * （座位域的强制释放、订单域的作废）。域边界规则是单向的 —— `src/seat/` 与 `src/order/`
 * 不得 import `src/ops/`（`tests/module-boundary.test.ts` 钉住），而 `src/shared/` 是两域都能
 * 依赖的公共层。放进运营域就会逼着两个域反向依赖运营域，为了一行审计破掉整条依赖方向。
 *
 * **为什么必须由调用方传 `tx`**：审计与处置结果必须同生共死 —— 处置事务回滚时审计行也要消失。
 * 用全局 `prisma` 写会让「座位没放成、审计却记了一笔」这种半态落库（spec 反向验证④）。
 *
 * **只在生效时写**：幂等重放（`alreadyReleased` / `alreadyVoided`）不写行，否则「重复点两次」
 * 会被读成两次处置（Design Note 6）。这条由调用方保证 —— 本函数不做判定，它只负责落一行。
 */

/** 两种运营处置动作。字符串进库，是审计表的稳定契约（改动即历史行失去可读性）。 */
export type OpsAction = 'force_release' | 'void_ticket';

/** 处置结果。目前只有「已生效」一种；幂等分支根本不落行，所以不需要 `skipped`。 */
export type OpsOutcome = 'applied';

/** 一行审计输入：目标 id 按域分列（座位域填 show/seat，订单域填 ticket，show/seat 可一并带上）。 */
export interface OpsAuditEntry {
  action: OpsAction;
  /** 座位域目标。作废也带上（票上有 `show_id` / `seat_id`），便于按座位复盘。 */
  showId?: number;
  seatId?: number;
  /** 订单域目标：被作废的票。 */
  ticketId?: number;
  outcome: OpsOutcome;
  /** 操作时刻（应用进程时钟）：与本次处置用的 `now` 同源，不另取一次时钟。 */
  createdAt: Date;
}

export async function writeOpsAudit(
  tx: Prisma.TransactionClient,
  entry: OpsAuditEntry,
): Promise<void> {
  await tx.opsActionLog.create({
    data: {
      action: entry.action,
      showId: entry.showId ?? null,
      seatId: entry.seatId ?? null,
      ticketId: entry.ticketId ?? null,
      outcome: entry.outcome,
      createdAt: entry.createdAt,
    },
  });
}
