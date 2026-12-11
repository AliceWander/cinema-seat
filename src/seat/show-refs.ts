import { prisma } from '../shared/db';

/** 一场电影的最小可读信息：「哪一场、什么时候」。 */
export interface ShowRef {
  title: string;
  /** 对外格式（ISO 字符串）由调用方决定 —— 座位域只管把事实读出来。 */
  startsAt: Date;
}

/**
 * 一批场次的标题与开场时间，**一条 IN 查询**取齐，不逐条查（FR-1 / NFR-3 的同一条 N+1 禁令）。
 *
 * 与 `seat-status.ts` / `seat-labels.ts` 同一个理由：**表所有权**（AGENTS.md：每张表只有一个
 * owner 模块，禁止跨模块直接读写对方的表）。`show` 归座位域 —— 座位图（`seat-map.service.ts`）
 * 与锁座（`lock.service.ts`）都在这里读写它，`show` 的存在性与排期语义只在这一侧。2.6 的订单 /
 * 票列表要把「哪一场」写到票面上，若在订单域直接 `prisma.show.findMany`，就会把 `show` 的行形状
 * 复制进订单域，成为 `tests/module-boundary.test.ts` 要拦的第三条跨表读。
 *
 * **已知例外（意图保留，不是遗漏）**：`order.service.ts` 的下单事务里有一处 `tx.show.findUnique`
 * 取 `price_cents`。它必须与插订单同事务才成立（金额要与订单同一快照定格，NFR-5），
 * 抽到座位域就得把 `tx` 递出来，反而让「金额在哪个事务里定格」变得不可见。边界测试因此
 * 把它钉成**唯一例外**：多出第二处即红。
 *
 * 快照读、只用于展示：不开事务、不加锁、不接受 `tx`（与 `readSeatStatuses` 同口径）。
 * 缺键即「场次行已不存在」（无外键，删场次不会级联删订单），由调用方决定怎么呈现。
 */
export async function readShowRefs(showIds: readonly number[]): Promise<Map<number, ShowRef>> {
  const unique = [...new Set(showIds)];
  if (unique.length === 0) return new Map();

  const shows = await prisma.show.findMany({
    where: { id: { in: unique } },
    select: { id: true, title: true, startsAt: true },
  });

  return new Map(shows.map((show) => [show.id, { title: show.title, startsAt: show.startsAt }]));
}
