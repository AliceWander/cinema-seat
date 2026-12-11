import type { SeatStatus } from '../generated/prisma/enums';
import { prisma } from '../shared/db';

/**
 * 一批座位的当前状态，**一条 IN 查询**取齐，不逐条查 —— 与座位图同一条 N+1 禁令（FR-1 / NFR-3）。
 *
 * 存在的唯一理由是**表所有权**（AGENTS.md：每张表只有一个 owner 模块，禁止跨模块直接读写
 * 对方的表）。`seat` 归座位域，而订单超时关单（2.5）必须知道「这条订单的座位现在是什么状态」
 * 才能决定是走状态机放座、还是只关单（`order-only`）。2.5 初版在 `order-sweeper` 里直接
 * `prisma.seat.findMany`，等于把 `seat` 的表形状复制进订单域：加一列、换一次状态口径，
 * 就得改两个模块的两份代码，而 `seat.status` 的语义只写在座位域（ADR-3）。同一段查询在
 * 1.3 的 `lock-sweeper` 里本来也有一份 —— 抽到这里后两处共用，跨域与域内走同一个定义。
 *
 * **这是快照读，不承担正确性。** 读到 `locked` 才去调状态机，而状态机自带条件更新
 * （`WHERE id = ? AND show_id = ? AND status = 'locked'`，ADR-1），快照过期只会让状态机
 * 返回 `false`，由调用方按各自契约处置：回收侧回滚账本置位并退避，关单侧只关单并 warn。
 * 所以本函数**不开事务、不加锁、不接受 `tx`** —— 一旦接受事务句柄，调用方就会开始依赖
 * 「这个读和后面的写在同一事务里」，而这正是本函数不该提供的保证（真需要就先读后写并
 * `SELECT ... FOR UPDATE`，见 `order.service.ts` 的下单路径）。
 *
 * 返回 `Map`：调用方按 `order.seatId` 逐条取值，缺键即「座位行已不存在」，与 `null` 的
 * 「座位被删」语义正好对齐，调用方不必再区分 `undefined` 与 `null`。
 */
export async function readSeatStatuses(seatIds: readonly number[]): Promise<Map<number, SeatStatus>> {
  const unique = [...new Set(seatIds)];
  if (unique.length === 0) return new Map();

  const seats = await prisma.seat.findMany({
    where: { id: { in: unique } },
    select: { id: true, status: true },
  });

  return new Map(seats.map((seat) => [seat.id, seat.status]));
}
