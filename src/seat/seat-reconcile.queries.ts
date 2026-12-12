import type { SeatStatus } from '../generated/prisma/enums';
import { prisma } from '../shared/db';

/**
 * 对账用的座位只读出口（Story 3.3 / FR-14）。
 *
 * 座位状态的唯一真相源是 `seat.status`（ADR-3），所以对账的「真相侧」必须由座位域自己给出：
 * 运营域不能碰 `seat` 表，也不能用「有没有锁记录 / 票记录」反推座位状态 —— 那正是假阳性的来源。
 * 与 `lock.queries.ts` 同口径：只是一个窄列只读函数，由组合根注入给 `src/ops/`。
 */

/**
 * 一行座位状态：`id` 是座位主键（票 / 锁用它定位座位），`showId` 与它一起构成对账键
 * `(showId, seatId)` —— 单看 `seatId` 在跨场次时不可比。
 */
export interface SeatStatusRow {
  id: number;
  showId: number;
  status: SeatStatus;
}

/**
 * 全部座位状态（单查询、窄列）。
 *
 * 为什么整库而不是按场次收窄：对账是运营的全库检查，四条规则都要在**同一份快照**上判 ——
 * 按场次分多次取会在场次之间造出时间差，而「座位 ↔ 锁 ↔ 票」本来就可能跨场次核对
 * （票 / 锁带着自己的 `showId`）。单影院量级下一次全表窄列读就是 4 条走索引查询里的一条。
 *
 * 不排序：报告的顺序由 `src/ops/reconcile.service.ts` 按 `(type, showId, seatId)` 统一给出，
 * 取数侧不制造第二种顺序口径。
 */
export async function listSeatStatusRows(): Promise<SeatStatusRow[]> {
  return prisma.seat.findMany({
    select: { id: true, showId: true, status: true },
  });
}
