import type { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';

export interface SeatTransition {
  seatId: number;
  showId: number;
  from: SeatStatus;
  to: SeatStatus;
}

/**
 * 允许的跃迁（FR-5 状态机的应用层白名单）：
 * - available → locked：锁座（1.2）
 * - locked → available：回收（1.3）/ 取消（1.4）/ 支付失败释放（2.2 的结算 fail 分支）
 * - locked → sold：出票（2.2 的结算 success 分支）
 * - sold → available：**仅** 3.2 的作废（未开场的票被作废后，座位回到可选，可再次售出）
 * 其余一律拒绝：`available → sold` 是不经持锁的非法跃迁（FR-5 明文举例）。
 *
 * 加 `sold → available` 时必须同改本白名单，否则作废释放在触库**之前**就返回 false ——
 * 那是静默失败（不是报错），票已作废而座位永远停在 `sold`。
 * 既有两条 `locked → …` 调用方各自显式传 `from` / `to`，不会误用这条新边。
 */
const ALLOWED_TRANSITIONS: ReadonlySet<string> = new Set([
  'available→locked',
  'locked→available',
  'locked→sold',
  'sold→available',
]);

function isAllowed(from: SeatStatus, to: SeatStatus): boolean {
  return from !== to && ALLOWED_TRANSITIONS.has(`${from}→${to}`);
}

/**
 * 座位状态机的唯一入口（AGENTS.md：任何 `seat.status` 变更必须经由 `src/seat/` 的状态机函数）。
 *
 * 两道闸：白名单在**触达 DB 之前**挡掉「from === to」与不在白名单的组合（返回 false，不查库）；
 * 过了白名单的仍然靠数据库判定 —— 条件更新 `... WHERE id=? AND show_id=? AND status=<from>`，
 * 影响行数 == 1 才算跃迁成功（ADR-1）。所以并发与「当前状态已变」都由 DB 拒绝，不靠应用层先查后改。
 */
export async function transitionSeat(
  tx: Prisma.TransactionClient,
  { seatId, showId, from, to }: SeatTransition,
): Promise<boolean> {
  if (!isAllowed(from, to)) return false;

  const updated = await tx.seat.updateMany({
    where: { id: seatId, showId, status: from },
    data: { status: to },
  });

  return updated.count === 1;
}
