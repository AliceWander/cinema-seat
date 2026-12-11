import { prisma } from '../shared/db';

export interface SeatLabel {
  rowLabel: string;
  colLabel: string;
}

/**
 * 一批座位的座号（行 / 列），**一条 IN 查询**取齐，不逐条查 —— 与座位图同一条 N+1 禁令
 * （FR-1 / NFR-3）。
 *
 * 存在的理由与 `seat-status.ts` 完全同源：**表所有权**（AGENTS.md：每张表只有一个 owner 模块，
 * 禁止跨模块直接读写对方的表）。`seat` 归座位域，而 2.6 的「我的订单 / 我的票」列表必须把
 * 「哪场、哪个座位」写到票面上（spec 的 Boundaries：列表附带最小可读信息，2.2b 不再发第二轮
 * 请求去拼）。订单域若直接 `prisma.seat.findMany`，就等于把 `seat` 的行形状复制进订单域 ——
 * 这正是 `tests/module-boundary.test.ts` 静态钉住的那条线。
 *
 * 为什么不是 `include`：`order` / `ticket` 在 2.2 的显式决定下**不建外键、不设反向关系**
 * （见 `prisma/schema.prisma` 的模型注释 —— 账本对座位没有级联语义），Prisma 因此没有可 `include`
 * 的关系字段。加关系字段要配一条新迁移，而本故事明确「不新增迁移 / 表 / 索引」。
 *
 * **这是快照读，不承担正确性**：只用于展示文案，不参与任何判定。不开事务、不加锁、不接受 `tx`，
 * 与 `readSeatStatuses` 同口径。返回 `Map`，缺键即「座位行已不存在」（无外键，外部改库/删场次
 * 可能留下孤儿订单行），由调用方决定怎么呈现。
 */
export async function readSeatLabels(seatIds: readonly number[]): Promise<Map<number, SeatLabel>> {
  const unique = [...new Set(seatIds)];
  if (unique.length === 0) return new Map();

  const seats = await prisma.seat.findMany({
    where: { id: { in: unique } },
    select: { id: true, rowLabel: true, colLabel: true },
  });

  return new Map(seats.map((seat) => [seat.id, { rowLabel: seat.rowLabel, colLabel: seat.colLabel }]));
}
