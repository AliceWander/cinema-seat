import { Prisma } from '../generated/prisma/client';
import type { OrderStatus } from '../generated/prisma/enums';
import { readSeatLabels } from '../seat/seat-labels';
import { readShowRefs } from '../seat/show-refs';
import { prisma } from '../shared/db';
import type { Pagination } from '../shared/pagination';

/**
 * 订单与票的只读查询（Story 2.6 / FR-11）。整条路径只读：不开事务写、不碰状态机、不新增表或索引。
 *
 * **越权由过滤实现，没有 403 分支。** `where: { holderId }` 是过滤的唯一落点 —— 他人数据根本
 * 不进结果集，`total` 同口径。这是「没有入口就没有可被绕过的权限判定」那一支：本模块只提供
 * 列表，没有「拿别人的 id 来取」的参数，所以也不存在需要 403 拦的那一步（与 1.1 的 `mine`、
 * 2.2 的「不泄漏存在性」同源）。
 */

/** 场次的最小可读信息：「哪一场」。`startsAt` 与其它 DTO 同口径，对外一律 ISO 字符串。 */
export interface ShowRefView {
  title: string;
  startsAt: string;
}

/**
 * 座位的最小可读信息：「哪个座」。
 *
 * 刻意**结构化抄一份**而不是 `type SeatRefView = SeatLabel`：后者把座位域的内部类型直接变成公开
 * API 契约，座位域哪天给 `SeatLabel` 加字段（或改名），响应形状会静默跟着变而没有任何一处
 * 「这是一次 API 变更」的痕迹。抄一份之后，漂移会在这里显形。
 */
export interface SeatRefView {
  rowLabel: string;
  colLabel: string;
}

/**
 * 订单列表项。
 *
 * 刻意**不含 `holderId`**：调用方已知自己的身份，回显只扩大泄漏面。
 * `amountCents` 是整数分原样返回（NFR-5）：不做除法、不做本地化、不当浮点用。
 */
export interface OrderListItemView {
  id: number;
  showId: number;
  seatId: number;
  status: OrderStatus;
  amountCents: number;
  expiresAt: string;
  createdAt: string;
  /** 关单时刻（2.5 落库）：`closed` 的订单靠它说明「什么时候关的」，其余状态为 `null`。 */
  closedAt: string | null;
  show: ShowRefView | null;
  seat: SeatRefView | null;
}

/**
 * 票列表项：**没有金额、没有状态**。
 *
 * - 没有金额是 2.2 的显式决定（NFR-5：`order.amount_cents` 是唯一真相）；查询接口若为了「方便」
 *   顺手 join 出来一个 `amountCents`，就会在响应里制造第二个真相的读法，退款对账出现两种口径。
 * - 没有「状态机」：票只有「有效 / 已作废」两态，且作废是不可逆的一次性事实（Story 3.2），
 *   故用一个布尔 `voided` 表达式，而不是三态 `status`（票表没有状态列）。
 *
 * `voided` 是 3.2 的唯一对外出口：不新建验票 / 检票端点，作废态由观众自己的票列表承载
 * （历史可见：作废票仍属于本人，`where` 不变）。
 */
export interface TicketListItemView {
  id: number;
  orderId: number;
  showId: number;
  seatId: number;
  createdAt: string;
  /** 已作废（Story 3.2）：`voided_at IS NOT NULL`。座位已释放（未开场）或仍 `sold`（已开场）。 */
  voided: boolean;
  show: ShowRefView | null;
  seat: SeatRefView | null;
}

/** 列表响应：`total` 与 `items` 同源（同一个 `WHERE`、同一快照），分页元信息原样回传。 */
export interface PagedView<TItem> {
  total: number;
  page: number;
  pageSize: number;
  items: TItem[];
}

export interface ListOrdersOptions extends Pagination {
  /** 白名单由路由层用 `OrderStatus` 枚举校验过；这里的类型只是把契约写进签名。 */
  status?: OrderStatus;
}

/**
 * 本人在这两个维度上「正等着付钱」的座位集合（Story 2.2b 用：座位图的 `pending` 标记）。
 *
 * **不判 `expires_at`。** 订单状态是唯一真相（ADR-3 / ADR-4）：`settlePayment` 也只判状态
 * ——「`pending` 就付、`closed` 就拒」，`expires_at` 过了但扫描器还没关掉的订单**仍然付得成**。
 * 因此这里按时间过滤会把「还能付的订单」从界面上抹掉，座位反而显示成「他人锁定」然后被点开
 * 付不了 —— 那是本故事要修的 bug 的另一种形态。窗口到点的事实由 2.5 写进状态，不在这里猜。
 *
 * 只回 id 集合：调用方（座位域的 `getSeatMap`）只需要「是不是这一格」，不需要订单对象，
 * 也就不必让座位域认识订单语义（依赖方向：订单域可依赖座位域，反之不许）。
 */
export async function findPendingSeatIds(showId: number, holderId: string): Promise<Set<number>> {
  const rows = await prisma.order.findMany({
    where: { holderId, showId, status: 'pending' },
    select: { seatId: true },
  });

  return new Set(rows.map((row) => row.seatId));
}

/**
 * 列表附带的场次 / 座位信息：**固定两次批量读**，不随页大小增长，更不逐条补查（N+1）。
 *
 * 为什么不是 `include`：`order` / `ticket` 按 2.2 的显式决定不建外键、不设反向关系
 * （`prisma/schema.prisma` 的模型注释），Prisma 没有可 `include` 的关系字段；补关系要新增迁移，
 * 而本故事禁止新增迁移 / 表 / 索引。
 *
 * 两张表都归座位域（`show` 与 `seat`），所以都走座位域的出口：`readShowRefs` / `readSeatLabels`
 * （表所有权，AGENTS.md）。订单域在这里**一次 ORM 都不碰别人的表** —— 否则就是
 * `tests/module-boundary.test.ts` 要拦的跨表读。
 *
 * 缺键 → `null`（而不是丢行）：这两张表没有外键，外部改库可能留下孤儿订单行。丢掉它会让
 * `total` 与 `items` 的口径分叉（spec 的「同源」要求），把脏数据如实呈现出来更诚实。
 */
async function loadRefs(
  showIds: readonly number[],
  seatIds: readonly number[],
): Promise<{ shows: Map<number, ShowRefView>; seats: Map<number, SeatRefView> }> {
  const [shows, seats] = await Promise.all([readShowRefs(showIds), readSeatLabels(seatIds)]);

  return {
    shows: new Map(
      [...shows].map(([id, show]) => [
        id,
        { title: show.title, startsAt: show.startsAt.toISOString() },
      ]),
    ),
    seats,
  };
}

/**
 * 本人的订单列表（FR-11）。
 *
 * `count` 与 `findMany` 必须**同一快照**：数组式 `$transaction([count, findMany])` 虽然同事务，
 * 但 READ COMMITTED 下每条语句各取新快照 —— `count` 看到 25、翻页期间别人关了一张单、
 * `findMany` 只剩 24 条，索引就对不齐（前端表现为「第 2 页多出一条重复行」）。所以用交互式事务
 * 显式指定 `RepeatableRead`：一次快照读到底。只读事务在 RR 下不会产生序列化失败，代价只有一次快照。
 *
 * 排序 `createdAt DESC, id DESC`：`createdAt` 同毫秒时按 `id` 兜底，否则 offset 分页的边界会重复
 * 或漏行（同一毫秒的几条在两次查询里的相对顺序不稳定）。
 */
export async function listOrders(
  holderId: string,
  options: ListOrdersOptions,
): Promise<PagedView<OrderListItemView>> {
  // 过滤的唯一落点。`holderId` 进 WHERE，而不是「查出全量再在内存里筛」——
  // 后者既慢，又容易在后续重构里漏掉某个分支。
  const where =
    options.status === undefined ? { holderId } : { holderId, status: options.status };

  const [total, rows] = await prisma.$transaction(
    async (tx) => {
      const counted = await tx.order.count({ where });
      const page = await tx.order.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: options.skip,
        take: options.take,
        select: {
          id: true,
          showId: true,
          seatId: true,
          status: true,
          amountCents: true,
          expiresAt: true,
          closedAt: true,
          createdAt: true,
        },
      });
      return [counted, page] as const;
    },
    // 只读事务，不持有行锁；`maxWait` / `timeout` 与写路径的预算同口径（web 端 10s 之内给答案）。
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 3_000, timeout: 5_000 },
  );

  const refs = await loadRefs(
    rows.map((row) => row.showId),
    rows.map((row) => row.seatId),
  );

  return {
    total,
    page: options.page,
    pageSize: options.pageSize,
    items: rows.map((row) => ({
      id: row.id,
      showId: row.showId,
      seatId: row.seatId,
      status: row.status,
      // 整数分原样返回（NFR-5）：不除、不格式化、不转浮点。
      amountCents: row.amountCents,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      closedAt: row.closedAt === null ? null : row.closedAt.toISOString(),
      show: refs.shows.get(row.showId) ?? null,
      seat: refs.seats.get(row.seatId) ?? null,
    })),
  };
}

/**
 * 本人的票列表（FR-11）。
 *
 * 与 `listOrders` 同骨架：`count` / `findMany` 同一 `RepeatableRead` 快照、`createdAt DESC, id DESC`、
 * `holderId` 进 WHERE。
 * 唯一的差别是**没有 `status` 形参** —— 票没有状态列，`GET /api/tickets?status=...` 在路由层
 * 一律 400，而不是静默忽略（忽略会让前端先做出一个「只看有效票」的开关，上线后才发现它什么都没过滤）。
 * 作废态走 `voided` 布尔字段（Story 3.2），不是过滤参数：作废票仍属本人，历史必须可见。
 */
export async function listTickets(
  holderId: string,
  options: Pagination,
): Promise<PagedView<TicketListItemView>> {
  const where = { holderId };

  const [total, rows] = await prisma.$transaction(
    async (tx) => {
      const counted = await tx.ticket.count({ where });
      const page = await tx.ticket.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: options.skip,
        take: options.take,
        select: {
          id: true,
          orderId: true,
          showId: true,
          seatId: true,
          createdAt: true,
          voidedAt: true,
        },
      });
      return [counted, page] as const;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 3_000, timeout: 5_000 },
  );

  const refs = await loadRefs(
    rows.map((row) => row.showId),
    rows.map((row) => row.seatId),
  );

  return {
    total,
    page: options.page,
    pageSize: options.pageSize,
    items: rows.map((row) => ({
      id: row.id,
      orderId: row.orderId,
      showId: row.showId,
      seatId: row.seatId,
      createdAt: row.createdAt.toISOString(),
      voided: row.voidedAt !== null,
      show: refs.shows.get(row.showId) ?? null,
      seat: refs.seats.get(row.seatId) ?? null,
    })),
  };
}
