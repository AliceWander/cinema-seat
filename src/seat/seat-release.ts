import type { Prisma } from '../generated/prisma/client';
import { transitionSeat } from './seat-state';

/**
 * 「释放一把锁」的共用一步：账本已置位 `released_at` 之后，把座位从 `locked` 放回 `available`。
 *
 * 只抽这一步，不抽整条释放路径（ADR 级取舍，见 `decision-log.md` D-049）。两条调用方
 * （`cancelLock` / `releaseExpiredLock`）真正不同的三处**刻意留在原处**：
 * - 账本置位的 WHERE：取消按 `(seat_id, show_id, holder_id)`，回收按 `id` + `expires_at <= now`。
 * - 成功判据：取消是 `>= 1`（库被外部改脏时仍能放开），回收必须恰好 `1`（否则这条锁不归本拍管）。
 * - 失败处置：取消落补读把 404 / 403 / 409 说准；回收 `throw` 回滚账本置位、计入跳过并退避。
 * 若抽成一个带 `where` 参数的通用函数，上面三项会一起被塞进参数与返回值里，
 * 「这条锁凭什么算释放成功」在读代码时就看不见了 —— 而它正是 FR-2 / NFR-1 的判据所在。
 *
 * 共用的部分是**顺序与事务**：账本置位与座位放开必须在**同一事务**里，且**先账本后座位**。
 * 反过来（先放座位）会让「座位已可选、锁仍有效」的半态对下一个请求可见：别人能锁到它，
 * 而账本里还有一条未释放的锁，于是同一个座位出现两个持有者 —— 那是 FR-2 禁止的事。
 *
 * 调用方还要保证两件事：
 * - 账本置位已经成功（说明这条锁确实归它处置）之后才调本函数；
 * - 座位确实是 `locked` 才调。回收对 `available`（孤儿锁）/ `sold`（数据不一致）/ 座位已删的
 *   记录只清账本，绝不能把已售座位打回可选。
 *
 * 返回 `false` 表示状态机没赢下跃迁（座位已不在 `locked`，或 `show_id` 与座位不符）。
 * 是回滚整条事务还是只记账，由调用方按自己的契约决定，本函数不替它们定。
 */
export async function releaseLockedSeat(
  tx: Prisma.TransactionClient,
  { seatId, showId }: { seatId: number; showId: number },
): Promise<boolean> {
  return transitionSeat(tx, { seatId, showId, from: 'locked', to: 'available' });
}
