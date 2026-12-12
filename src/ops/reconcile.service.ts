import type { TicketKey } from '../order/order-reconcile.queries';
import type { SeatStatusRow } from '../seat/seat-reconcile.queries';

/**
 * 对账的六条不变式（Story 3.3 / FR-14；规则 5 由 3.2 追加，规则 1 口径修订与规则 6 由
 * 2026-12-12 人方裁定追加）。
 *
 * 这个文件**只做纯集合运算**：输入是四份已经取好的只读快照（座位状态 / 有效锁 / 全部票 /
 * 未关单占位），输出分类计数与明细。一个 ORM 都不碰、不读时钟、不写日志 —— 路由负责取数与告警，
 * 所以这里能拿假数据单测，也能被「双扫取交集」复用两次而彼此无副作用。
 *
 * 键一律 `(showId, seatId)`：`seatId` 单独在跨场次时不可比（`ticket` / `lock` 各自带 `showId`）。
 */

/**
 * 六类不一致。
 *
 * 命名与冻结块的不变式一一对应（顺序即规则编号）：
 * 1. `SOLD_WITHOUT_TICKET` —— `status='sold'` 但**一行票都没有**（存在任意票行、含已作废的票，即一致）；
 * 2. `TICKET_WITHOUT_SOLD_SEAT` —— 有**有效**票但座位存在且 `status≠'sold'`；
 * 3. `ACTIVE_LOCK_ON_UNLOCKED_SEAT` —— 有效锁（`released_at IS NULL`）但座位存在且 `status≠'locked'`；
 * 4. `LOCKED_SEAT_WITHOUT_OWNER` —— `status='locked'` 但既无有效锁、也无未关单订单占位；
 * 5. `ORDER_ON_SELLABLE_SEAT` —— 未关单（`pending` / `paid`）订单的座位存在且 `status='available'`
 *    （3.2 作废的连锁：订单若不关，退掉的座位会一边被人卖、一边挂着未完成订单）；
 * 6. `VOIDED_WITHOUT_REFUND` —— 票已作废（`voided_at IS NOT NULL`）却无退款登记（`refund_record` 无行）。
 *
 * 逐条独立计数、不合并成一句「不一致」：处置动作不同（补票 / 查票 / 释放锁 / 找订单 / 查订单 / 查退款），
 * 合并之后就只剩「有人得去看一眼」。
 */
export const MISMATCH_TYPES = [
  'SOLD_WITHOUT_TICKET',
  'TICKET_WITHOUT_SOLD_SEAT',
  'ACTIVE_LOCK_ON_UNLOCKED_SEAT',
  'LOCKED_SEAT_WITHOUT_OWNER',
  'ORDER_ON_SELLABLE_SEAT',
  'VOIDED_WITHOUT_REFUND',
] as const;

export type MismatchType = (typeof MISMATCH_TYPES)[number];

export type ReconcileCounts = Record<MismatchType, number>;

/**
 * 一条不一致。
 *
 * `seatMissing` 只对「账本指向不存在的座位」（规则 2 / 3）出现：
 * 模型之间没有外键，删场次不会级联删票 / 锁，孤儿行只能靠 `seatId` 反查座位集合发现。
 * 不用 `INNER JOIN` 把它们静默吞掉 —— 那会把「票在、座位没了」这种最该被看见的脏数据变成一致。
 */
export interface Mismatch {
  type: MismatchType;
  showId: number;
  seatId: number;
  /** 仅在 `seat` 行缺失时出现（规则 1 / 4 由座位驱动，天然不会有）。 */
  seatMissing?: boolean;
}

/** 账本行的最小键：`ActiveLockRow` / `TicketKey` / `OpenOrderSeatKey` 都结构上满足它。 */
export interface SeatKey {
  showId: number;
  seatId: number;
}

/** 一次对账的输入：四份只读快照 + 明细上限。 */
export interface ReconcileInput {
  seats: readonly SeatStatusRow[];
  /** 有效锁（`released_at IS NULL`）：`listActiveLocks` 的行天然满足本形状。 */
  activeLocks: readonly SeatKey[];
  /**
   * 全部票的键，带作废态与退款态（`TicketKey.voided` / `refunded`）。
   *
   * 两态各管一条规则：`voided` 让票退出规则 2（3.2），但仍是规则 1 的「有票」凭据；
   * `voided && !refunded` 归规则 6。
   */
  tickets: readonly TicketKey[];
  /** 未关单（`pending` / `paid`）订单占位的键。 */
  openOrderSeats: readonly SeatKey[];
  /** 明细上限，默认 `DEFAULT_MISMATCH_LIMIT`；`counts` 不受它影响。 */
  limit?: number;
}

export interface ReconcileReport {
  /** `total === 0` 即 `consistent`：报告是数据，不是故障（检出不一致仍是 HTTP 200）。 */
  status: 'consistent' | 'mismatch';
  /** 全量不一致条数 = `counts` 四项之和，**不受明细截断影响**。 */
  total: number;
  /** 全量真值：即使明细被截断，这里仍是每条规则的完整计数。 */
  counts: ReconcileCounts;
  /** 按 `type` / `showId` / `seatId` 升序、同一键只出现一次，已按 `limit` 截断。 */
  mismatches: Mismatch[];
  /** `total > mismatches.length`：明细被截断，别把 `mismatches` 当全量读。 */
  truncated: boolean;
}

/** 明细默认上限（规格 `Always`：可截断，默认 200，并带 `truncated`）。 */
export const DEFAULT_MISMATCH_LIMIT = 200;

function keyOf(showId: number, seatId: number): string {
  return `${showId}:${seatId}`;
}

/** 去重键：`(type, showId, seatId)` 三元组，type 里不含 `\u0000`，拼起来不会撞。 */
function mismatchKeyOf(mismatch: Mismatch): string {
  return `${mismatch.type}\u0000${keyOf(mismatch.showId, mismatch.seatId)}`;
}

/**
 * 六条规则的全量明细：已按 `(type, showId, seatId)` 去重并升序，**不截断**。
 *
 * `type` 的「升序」取字符串字典序（与 JSON 消费者对 `type` 直接排序的结果一致），
 * 再按 `showId`、`seatId` 数值升序 —— 顺序是契约的一部分：两次请求、两台机器给出的报告可逐行比对。
 */
export function collectMismatches(input: Omit<ReconcileInput, 'limit'>): Mismatch[] {
  // 座位按 (showId, seatId) 建索引：账本侧的孤儿行只能靠这里「查不到」发现。
  const seatByKey = new Map<string, SeatStatusRow>();
  for (const seat of input.seats) seatByKey.set(keyOf(seat.showId, seat.id), seat);

  // 规则 1 只认「有没有票行」：已作废的票同样证明这个座位卖出过 —— 已开场作废的终态是
  // 「座位 `sold` + 票已失效」，把作废票排除会让每次开场后退票都留一条假阳性（2026-12-12 裁定）。
  // 规则 2 反过来只认有效票（3.2），所以那边逐张票判 `voided`，不建集合。
  const allTicketKeys = new Set(
    input.tickets.map((ticket) => keyOf(ticket.showId, ticket.seatId)),
  );
  const activeLockKeys = new Set(input.activeLocks.map((lock) => keyOf(lock.showId, lock.seatId)));
  const openOrderKeys = new Set(
    input.openOrderSeats.map((order) => keyOf(order.showId, order.seatId)),
  );

  const found = new Map<string, Mismatch>();
  const record = (type: MismatchType, showId: number, seatId: number, seatMissing = false): void => {
    const candidate: Mismatch = seatMissing
      ? { type, showId, seatId, seatMissing: true }
      : { type, showId, seatId };
    const dedupeKey = mismatchKeyOf(candidate);
    // 同一 (type, showId, seatId) 只记一条：脏库里重复的票 / 锁行不该把一条事实报成多条。
    if (!found.has(dedupeKey)) found.set(dedupeKey, candidate);
  };

  for (const seat of input.seats) {
    // 规则 1：座位是 `sold`，却一行票都没有（含已作废的票也算「有票」）。
    if (seat.status === 'sold' && !allTicketKeys.has(keyOf(seat.showId, seat.id))) {
      record('SOLD_WITHOUT_TICKET', seat.showId, seat.id);
    }

    // 规则 4：座位是 `locked`，但既没有有效锁、也没有未关单订单占位。
    // 订单接管后座位保持 `locked` 而锁已释放 —— 有未关单订单就是合法形态（Design Note 3）。
    if (seat.status === 'locked') {
      const key = keyOf(seat.showId, seat.id);
      if (!activeLockKeys.has(key) && !openOrderKeys.has(key)) {
        record('LOCKED_SEAT_WITHOUT_OWNER', seat.showId, seat.id);
      }
    }
  }

  for (const ticket of input.tickets) {
    // 规则 6（2026-12-12 裁定）：票已作废、却没有退款登记 —— 「作废」与「退款台账」是同一笔事实的
    // 两面，只写一面说明有一半没落地（事务中途失败 / 有人手工改库）。判据只有这两个字段：
    // 不看金额、不看订单、不读时钟，结论与扫描时刻无关。
    if (ticket.voided && !ticket.refunded) {
      record('VOIDED_WITHOUT_REFUND', ticket.showId, ticket.seatId);
    }

    // 规则 2 只对**有效票**说话（3.2）：作废票的座位已被放回可选（未开场）或仍 sold（已开场），
    // 两种都不是「票与非 sold 座位不一致」，把作废票算进来会让每次退票都报一条假阳性。
    if (ticket.voided) continue;

    // 规则 2：有效票在，座位不是 `sold`（或座位行根本不存在）。
    const seat = seatByKey.get(keyOf(ticket.showId, ticket.seatId));
    if (seat === undefined) {
      record('TICKET_WITHOUT_SOLD_SEAT', ticket.showId, ticket.seatId, true);
    } else if (seat.status !== 'sold') {
      record('TICKET_WITHOUT_SOLD_SEAT', ticket.showId, ticket.seatId);
    }
  }

  for (const lock of input.activeLocks) {
    // 规则 3：有效锁压在不是一个 `locked` 的座位上（座位行不存在时也算 —— 孤儿锁同样要看见）。
    const seat = seatByKey.get(keyOf(lock.showId, lock.seatId));
    if (seat === undefined) {
      record('ACTIVE_LOCK_ON_UNLOCKED_SEAT', lock.showId, lock.seatId, true);
    } else if (seat.status !== 'locked') {
      record('ACTIVE_LOCK_ON_UNLOCKED_SEAT', lock.showId, lock.seatId);
    }
  }

  for (const order of input.openOrderSeats) {
    // 规则 5（3.2）：未关单订单占着的座位却是 `available` —— 一边能被人买、一边还挂着未完成订单。
    //
    // 判据刻意只看这两条（Design Note 4）：不检查 `expires_at`（那是 2.5 的账），不检查票
    // （票的一致性归规则 1/2）。因此「`pending` 订单 + 座位 `locked`」的接管形态仍然零误报。
    // 座位行不存在（孤儿订单）不归本规则：那不是「可售座位上挂着订单」。
    const seat = seatByKey.get(keyOf(order.showId, order.seatId));
    if (seat !== undefined && seat.status === 'available') {
      record('ORDER_ON_SELLABLE_SEAT', order.showId, order.seatId);
    }
  }

  return [...found.values()].sort((left, right) => {
    if (left.type !== right.type) return left.type < right.type ? -1 : 1;
    if (left.showId !== right.showId) return left.showId - right.showId;
    return left.seatId - right.seatId;
  });
}

/**
 * 明细 → 报告：`counts` 恒为全量真值，`mismatches` 按 `limit` 截断并标 `truncated`。
 *
 * 截断与计数分离是刻意的：把两者一起截掉会让「还有 50 条没报」这件事不可见，
 * 运营就会以为修完前 200 条就干净了。
 */
export function toReport(
  mismatches: readonly Mismatch[],
  limit: number = DEFAULT_MISMATCH_LIMIT,
): ReconcileReport {
  // 字面量按 type 字典序排列：JSON 里的键序稳定，人读与机器 diff 都少一层噪音。
  const counts: ReconcileCounts = {
    ACTIVE_LOCK_ON_UNLOCKED_SEAT: 0,
    LOCKED_SEAT_WITHOUT_OWNER: 0,
    ORDER_ON_SELLABLE_SEAT: 0,
    SOLD_WITHOUT_TICKET: 0,
    TICKET_WITHOUT_SOLD_SEAT: 0,
    VOIDED_WITHOUT_REFUND: 0,
  };
  for (const mismatch of mismatches) counts[mismatch.type] += 1;

  return {
    status: mismatches.length === 0 ? 'consistent' : 'mismatch',
    total: mismatches.length,
    counts,
    mismatches: mismatches.slice(0, limit),
    truncated: mismatches.length > limit,
  };
}

/**
 * 一次对账（纯函数）：六规则 → 去重排序 → 全量计数 + 明细截断。
 *
 * 路由的「健康路径单扫、命中后复扫取交集」由调用方编排：这里不读两次、不比较两次 ——
 * 双扫是「读快照之间的半提交态」的处置，不是对账规则的一部分。
 */
export function reconcile(input: ReconcileInput): ReconcileReport {
  return toReport(collectMismatches(input), input.limit);
}

/**
 * 双扫取交集：只保留**两次都命中**的 `(type, showId, seatId)`。
 *
 * 4 条独立语句会读到「座位已 `sold`、票尚未可见」这类半提交态（前者在事务提交前读到旧值、
 * 后者读到新值），单扫会把它报成 `SOLD_WITHOUT_TICKET`。复扫仍在提交中途时，交集同样会把它滤掉；
 * 真正的不一致在两次扫描里都成立，因此不受影响。
 *
 * 第二扫的对象优先（座位在第二扫已出现 / 消失时，`seatMissing` 以最终快照为准）；
 * 顺序沿用第一扫（两边已用同一比较器排序，交集保持同一顺序）。
 */
export function intersectMismatches(
  first: readonly Mismatch[],
  second: readonly Mismatch[],
): Mismatch[] {
  const later = new Map(second.map((mismatch) => [mismatchKeyOf(mismatch), mismatch]));

  const kept: Mismatch[] = [];
  for (const mismatch of first) {
    const hit = later.get(mismatchKeyOf(mismatch));
    if (hit !== undefined) kept.push(hit);
  }
  return kept;
}
