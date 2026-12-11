import { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';
import { releaseLockedSeat } from '../seat/seat-release';
import { config } from '../shared/config';
import { prisma } from '../shared/db';

/**
 * 订单超时关单（Story 2.5 / FR-10 / NFR-2 / ADR-4）：进程内 1s 周期扫描，单实例。
 *
 * 与 1.3 的 `src/seat/lock-sweeper.ts` **同构**（批循环 + 单批预算 + 跨轮退避 + 重入保护 +
 * 关停等在途轮），只换两件事：
 * 1. **选取集合**：`status = 'pending' AND expires_at <= now`（订单域），不是 `released_at IS NULL`。
 *    两集合按定义不相交 —— `pending` 单的锁已被 2.1 的接管置位 `released_at`，1.3 不再看它；
 *    本模块也**不写** `lock` 表（碰它就是「已接管 → 被释放」，ADR-2 的接管痕迹会被改回去）。
 * 2. **失败不回头**：座位不在 `locked` 时**只关单**并 warn，不回滚 —— 关单是这条订单的唯一出口，
 *    不能让脏座位把订单永远卡在 `pending`（1.3 那边相反：状态机没赢就回滚账本置位，本轮跳过）。
 *
 * 谓词必须**同时**含 `status = 'pending'` 与 `expires_at <= now`：只看时间会把「越窗但 2.2 已出票」
 * 的 `paid` 订单改 `closed`（2.2 的裁定是「判定只认订单状态」，时间不参与）。条件更新把这两项
 * 都写进 `WHERE`，所以即使读到的是上一拍的快照、或被回调抢先，影响行数都会是 0 —— 后到者放弃，
 * 恰一方赢（ADR-4）。
 *
 * **事务顺序固定：先订单行、后座位。** 订单行是本模块与 2.2 结算的唯一同步点：2.2 用
 * `SELECT ... FOR UPDATE`，这里用条件更新，两者在同一行锁上排队。先放座位会留下
 * 「座位已可选、订单仍 pending」的窗口，回调随后撞 `locked → sold` 0 行而整笔回滚 ——
 * 钱收了票出不了。反过来（本实现）最坏的残余态是「订单 `closed`、座位仍 `locked`」：这条路径只可能
 * 来自「座位 `show_id` 与订单不符」的脏行（`releaseLockedSeat` 的 WHERE 带 `show_id`）或外部改库，
 * 由下面那条 warn 暴露。它**不是**另一条出口 —— 这把锁的 `released_at` 已被 2.1 的接管置位，
 * 1.3 的回收与 1.4 的取消都只认 `released_at IS NULL`，两条都碰不到它，只能按 README 的
 * 手工释放改库。
 *
 * **时间只用应用时钟**：`expires_at` 是 `TIMESTAMP(3)` 无时区，与 SQL `now()`（timestamptz）比较
 * 在东八区会差 8 小时。所以 `now` 是可注入的 `Date`（NFR-2 的时效断言靠注入时钟推进，不真等 300s）。
 *
 * 周期 / 批大小 / 单条事务预算 / 退避一律沿用 `config.lockSweep*`（ADR-2：不新造参数）；
 * 退避表按 `orderId` 记，与 1.3 的按 `lockId` 各记各的，不共用状态。
 */

export interface OrderSweepSummary {
  /** 本轮真正尝试处理过的条数（跨批累加；因预算没轮到的不算）。 */
  scanned: number;
  /** 订单 `closed` 且座位回 `available` 的条数。 */
  closed: number;
  /** 只关了订单、没动座位的条数（座位已不在 `locked` / 已售 / 已删 / 并发中被改走 / 场次不符）。 */
  orderOnly: number;
  /** 订单已不是 `pending`（回调或另一拍先赢）—— 条件更新影响 0 行，计入退避。 */
  skipped: number;
  /** 单条抛错的条数（已 warn，不影响同轮其他订单）。 */
  failed: number;
  /** 到总预算收手时是否还有到期订单没处理（留给下一拍）。排空时为 false。 */
  hasMore: boolean;
}

export interface OrderSweepOptions {
  /**
   * 到期判定的「现在」。可以是固定 `Date`（测试注入），也可以是 `() => Date`（每批求值一次）；
   * 默认每批取进程时间。与 1.3 同口径：不用「读库时间」。
   */
  now?: Date | (() => Date);
  /** 单批取多少条（不是单轮上限），默认 `config.lockSweepBatchSize`；非有限数或小于 1 会被钳到合法值。 */
  limit?: number;
  /** 本轮总预算（毫秒），默认 `config.lockSweepIntervalMs`；非有限数回落到默认值。 */
  budgetMs?: number;
}

export interface OrderSweeperOptions {
  /** 时钟源，默认 `() => new Date()`。仅供测试注入（NFR-2），生产不传。 */
  now?: () => Date;
}

export interface OrderSweeperStats {
  /** 已跑完的轮数（整轮失败也算一轮）。 */
  rounds: number;
  /** 因为上一轮未结束而被跳过的拍数（重入保护生效的计数）。 */
  skippedTicks: number;
  /** 历史最大并发轮数。重入保护正常时恒为 1。 */
  maxConcurrentRounds: number;
  /** 定时器是否在跑。 */
  running: boolean;
  /** 最近一轮结束的时刻；从未跑过为 null。整轮失败也会更新。 */
  lastRunAt: Date | null;
  /** 最近一轮耗时（毫秒）；从未跑过为 null。 */
  lastRunDurationMs: number | null;
}

interface ExpiredOrder {
  id: number;
  seatId: number;
  showId: number;
}

type CloseOutcome =
  /** 订单 closed + 座位回 available。 */
  | { kind: 'closed' }
  /** 订单 closed，座位一行没碰；`seatStatus` 是批读快照（null = 座位已不存在）。 */
  | { kind: 'order-only'; seatStatus: SeatStatus | null }
  /** 订单 closed，但快照说 locked、真调状态机时没赢下跃迁（并发中被改走，或座位 `show_id` 与订单不符）。 */
  | { kind: 'order-only-race' }
  /** 订单已不是 pending（回调 / 另一拍先赢）：影响 0 行，座位不碰。 */
  | { kind: 'skipped' };

/**
 * 关一条到期订单：订单条件更新 → 座位 `locked → available`，同一事务。
 *
 * `seatStatus` 来自本轮批量读取，只用来**决定要不要调状态机**，不承担正确性：
 * 真正的互斥由订单条件更新（与 2.2 的 `FOR UPDATE` 同行排队）与 `releaseLockedSeat` 的
 * `WHERE status='locked'` 判定给出。
 *
 * 返回值里不带日志：warn 由调用方在事务**提交之后**记，否则提交失败会留下「已关单」的假日志。
 */
async function closeExpiredOrder(
  order: ExpiredOrder,
  seatStatus: SeatStatus | null,
  now: Date,
): Promise<CloseOutcome> {
  return prisma.$transaction(
    async (tx) => {
      // Prisma 的 timeout 不取消已发出的语句，被行锁阻塞的更新会一直等到行锁释放；
      // 这里让 PostgreSQL 在预算到点时取消它（第三个参数 true 等价 SET LOCAL，只对本事务生效）。
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(config.lockSweepReleaseTimeoutMs)}, true)`;

      // 「这条订单还归关单管吗」的唯一判据：`status` 与 `expires_at` 都写在 WHERE 里。
      // 回调抢先（paid）、另一拍抢先（closed）、或订单被外部改脏，都会让这里影响 0 行 ——
      // 此时座位一行都不碰。**先订单后座位**是硬顺序，见文件头。
      //
      // `closed_at` 与 `expires_at` 判定共用注入的 `now`（同一个时钟源）：NFR-2 的「关单 ≤5s」
      // 在库里可回看，且注入时钟的用例能直接断言写入值与注入值一致。2.2 的 fail 回调是第二个写入点。
      const closed = await tx.order.updateMany({
        where: { id: order.id, status: 'pending', expiresAt: { lte: now } },
        data: { status: 'closed', closedAt: now },
      });

      if (closed.count !== 1) return { kind: 'skipped' } as const;

      // 订单已经是 closed，下面的一切都**不能**再抛错回滚 —— 关单是出口，座位脏只是要留痕的事。
      if (seatStatus !== 'locked') {
        // available：订单还在 pending 时座位已被放走（取消 / 1.3 回收的残留）；
        // sold：数据不一致（已售座位挂着 pending 订单）；null：座位已删（order 没有外键）。
        // 三种都只关单，绝不把已售座位打回可选（AGENTS.md：座位状态唯一入口是状态机）。
        return { kind: 'order-only', seatStatus } as const;
      }

      // 与 1.4 的取消 / 1.3 的回收共用「放开座位」这一步（decision-log.md D-049）；
      // 置位判据与失败处置留在各自的调用方（这里是不回滚、只 warn）。
      const moved = await releaseLockedSeat(tx, { seatId: order.seatId, showId: order.showId });
      if (!moved) return { kind: 'order-only-race' } as const;

      return { kind: 'closed' } as const;
    },
    {
      maxWait: config.lockSweepReleaseTimeoutMs,
      timeout: config.lockSweepReleaseTimeoutMs,
      // 与锁座 / 结算同源：判定依赖「对方提交后重新求值 WHERE」。
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    },
  );
}

/** 一批订单的座位状态一次取齐（一条 IN 查询），不逐条查 —— 与座位图同一条 N+1 禁令。 */
async function loadSeatStatuses(batch: ExpiredOrder[]): Promise<Map<number, SeatStatus>> {
  const seatIds = [...new Set(batch.map((order) => order.seatId))];
  const seats = await prisma.seat.findMany({
    where: { id: { in: seatIds } },
    select: { id: true, status: true },
  });
  return new Map(seats.map((seat) => [seat.id, seat.status]));
}

/**
 * `order-only` 的 warn 文案：四种情况分开写 —— 已售座位挂着 pending 订单是**数据不一致**，
 * 与「座位已删除」不是一回事，合并成一句会让人分不清该修数据还是修代码。
 */
function orderOnlyWarning(
  order: ExpiredOrder,
  outcome: { kind: 'order-only'; seatStatus: SeatStatus | null } | { kind: 'order-only-race' },
): string {
  const head = `[order-sweeper] 订单 ${order.id}（座位 ${order.seatId}）已超时，已关单，`;
  if (outcome.kind === 'order-only-race') {
    // 快照说 `locked`、真调状态机却没赢：两种成因，文案都要覆盖 ——
    // ① 座位在本条事务之前被并发改走（外部改库 / 别的路径）；
    // ② 座位与订单的 `show_id` 不符（脏行，状态机的 WHERE 带 `show_id`，永远命中 0 行）。
    return `${head}但座位已不在 locked（并发中被改走，或座位与订单的场次不符），未改座位状态`;
  }
  if (outcome.seatStatus === null) {
    return `${head}但座位已删除，未改座位状态`;
  }
  if (outcome.seatStatus === 'sold') {
    return `${head}但座位已售（已售座位不该有 pending 订单，属数据不一致），未改座位状态`;
  }
  return `${head}但座位本就是 available，未调状态机`;
}

/**
 * 失败 / 跳过订单的退避表（orderId → 可重试时刻的毫秒值）。
 * 进程内状态，只影响调度，不参与正确性判定；与 1.3 的 `retryAfterByLockId` 各记各的。
 *
 * `failures` 是**连续失败次数**，决定抛错订单的下一次退避时长；到点后记录要保留到下一次尝试
 * 为止（不能一到可重试时刻就删，否则每次失败都从第一档重算，永远递增不上去）。
 */
interface BackoffEntry {
  /** 可以再次尝试的最早时刻（毫秒时间戳，按注入的扫描时钟计）。 */
  retryAt: number;
  /** 连续失败次数；`skipped` 记为 0（它不递增，固定退避满上限）。 */
  failures: number;
}

const retryAfterByOrderId = new Map<number, BackoffEntry>();

/** 抛错订单的跨轮退避：按连续失败次数翻倍，上限 `lockSweepRetryBackoffMs`。返回这次等多少毫秒。 */
function deferAfterFailure(orderId: number, nowMs: number): number {
  const failures = (retryAfterByOrderId.get(orderId)?.failures ?? 0) + 1;
  const delayMs = Math.min(
    config.lockSweepFailureBackoffBaseMs * 2 ** (failures - 1),
    config.lockSweepRetryBackoffMs,
  );
  retryAfterByOrderId.set(orderId, { retryAt: nowMs + delayMs, failures });
  return delayMs;
}

/**
 * 跑一轮关单：在总预算内反复取批直到排空，返回本轮统计。
 *
 * - `now` 每取一批重取一次：长轮里中途到期的订单不必再等一整轮；注入固定值时它保持固定。
 * - 总预算默认 `config.lockSweepIntervalMs`：到点就不再启动新的关单，把剩余留给下一拍
 *   （`hasMore` 置位）。预算检查放在取批**之前**，预算为 0 的轮不该还发空查询。
 * - `failed` / `skipped` 的订单进入跨轮退避（抛错递增、跳过固定满 `lockSweepRetryBackoffMs`），
 *   退避中的 id 从查询里排除 —— 否则坏行每拍重试一次、吃掉整轮预算。
 *
 * 查询本身抛错时**整轮放弃**（异常向上抛，由 `tick` warn 后等下一拍）；单条关单抛错只 warn 并继续。
 */
export async function sweepExpiredOrders(options: OrderSweepOptions = {}): Promise<OrderSweepSummary> {
  // 与 1.3 同口径钳值：`take: 0` 会让到期订单永远饿死，负数在 Prisma 里是「从尾部取」，
  // 会把最早到期的那条挤出批次；NaN / Infinity 会让 take 抛错或让预算变成 NaN。
  const rawLimit = options.limit ?? config.lockSweepBatchSize;
  const batchSize = Number.isFinite(rawLimit)
    ? Math.max(1, Math.trunc(rawLimit))
    : config.lockSweepBatchSize;

  const rawBudget = options.budgetMs ?? config.lockSweepIntervalMs;
  const budgetMs = Number.isFinite(rawBudget)
    ? Math.max(0, rawBudget)
    : config.lockSweepIntervalMs;

  const source = options.now;
  const readNow = (): Date => (typeof source === 'function' ? source() : (source ?? new Date()));

  // 预算用**注入时钟的差值**衡量（与到期判定同一个时钟源）：测试注入固定 now 时行为可复现，
  // 系统时钟回拨时 `now - startedAt` 只会变小（本轮不因预算收手）。
  const startedAtMs = readNow().getTime();
  const overBudget = (atMs: number): boolean => atMs - startedAtMs >= budgetMs;

  const summary: OrderSweepSummary = {
    scanned: 0,
    closed: 0,
    orderOnly: 0,
    skipped: 0,
    failed: 0,
    hasMore: false,
  };

  for (;;) {
    const now = readNow();
    const nowMs = now.getTime();

    if (overBudget(nowMs)) {
      summary.hasMore = true;
      break;
    }

    // 清掉不会再被取到的记录，避免 Map 无界增长：到了可重试时刻、又过了一个上限周期仍没被取到，
    // 说明这条订单已经不在到期集合里（已被回调结算 / 被别的拍关单 / 行已删）。
    const backoffCapMs = config.lockSweepRetryBackoffMs;
    for (const [orderId, entry] of retryAfterByOrderId) {
      if (entry.retryAt + backoffCapMs <= nowMs) retryAfterByOrderId.delete(orderId);
    }

    const excluded = [...retryAfterByOrderId]
      .filter(([, entry]) => entry.retryAt > nowMs)
      .map(([orderId]) => orderId);

    const batch: ExpiredOrder[] = await prisma.order.findMany({
      where: {
        status: 'pending',
        expiresAt: { lte: now },
        ...(excluded.length > 0 ? { id: { notIn: excluded } } : {}),
      },
      select: { id: true, seatId: true, showId: true },
      // 固定顺序：先到期的先关，批次边界可复现。
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });

    if (batch.length === 0) break; // 排空

    const statusBySeatId = await loadSeatStatuses(batch);

    for (const order of batch) {
      // 到点就不再启动新的一条：剩余留给下一拍，而不是把这一轮拖长。
      if (overBudget(readNow().getTime())) {
        summary.hasMore = true;
        break;
      }

      summary.scanned += 1;

      try {
        const outcome = await closeExpiredOrder(
          order,
          statusBySeatId.get(order.seatId) ?? null,
          now,
        );

        if (outcome.kind === 'closed') {
          summary.closed += 1;
          retryAfterByOrderId.delete(order.id);
        } else if (outcome.kind === 'skipped') {
          summary.skipped += 1;
          // 回调赢了的那类会自然离开待关集合，退避无害；真正会一直留在集合里的只有坏行。
          retryAfterByOrderId.set(order.id, { retryAt: nowMs + backoffCapMs, failures: 0 });
        } else {
          summary.orderOnly += 1;
          retryAfterByOrderId.delete(order.id);
          // 事务已提交才记这条 warn（提交失败会走下面的 catch）。
          console.warn(orderOnlyWarning(order, outcome));
        }
      } catch (error) {
        summary.failed += 1;
        const delayMs = deferAfterFailure(order.id, nowMs);
        console.warn(
          `[order-sweeper] 关闭订单 ${order.id}（座位 ${order.seatId}）失败，本拍跳过，` +
            `${delayMs / 1000}s 后再试（连续失败 ${retryAfterByOrderId.get(order.id)?.failures} 次）`,
          error,
        );
      }
    }

    if (summary.hasMore) break;
    if (batch.length < batchSize) break; // 不足一批 = 已排空
  }

  // 跳过汇总成一条（不逐条刷）：否则被回调抢先的订单既无日志也无退避。
  if (summary.skipped > 0) {
    console.warn(
      `[order-sweeper] 本轮跳过 ${summary.skipped} 条到期订单（已被回调结算或已被另一拍关单，` +
        `影响 0 行即放弃），${config.lockSweepRetryBackoffMs / 1000}s 内不再重试`,
    );
  }

  return summary;
}

// ---------------------------------------------------------------------------
// 周期调度：与 1.3 同构的单实例 `setInterval`（ADR-2），重入靠一个布尔标志。
// 这个标志**不是**并发正确性的依据（那是订单行条件更新的事），只保证「一轮未跑完不起下一轮」。
// ---------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
let inFlightPromise: Promise<void> | null = null;
let inFlight = false;
let activeRounds = 0;
let rounds = 0;
let skippedTicks = 0;
let maxConcurrentRounds = 0;
let lastRunAt: Date | null = null;
let lastRunDurationMs: number | null = null;

export function getOrderSweeperStats(): OrderSweeperStats {
  return {
    rounds,
    skippedTicks,
    maxConcurrentRounds,
    running: timer !== null,
    lastRunAt,
    lastRunDurationMs,
  };
}

function tick(clock: () => Date): void {
  if (inFlight) {
    skippedTicks += 1;
    console.warn('[order-sweeper] 上一轮尚未结束，跳过本拍（重入保护）');
    return;
  }

  inFlight = true;
  const startedAt = Date.now();
  const round = (async () => {
    activeRounds += 1;
    if (activeRounds > maxConcurrentRounds) maxConcurrentRounds = activeRounds;

    try {
      // 传函数而不是 `clock()`：`sweepExpiredOrders` 每取一批求值一次。
      const summary = await sweepExpiredOrders({ now: clock });
      if (
        summary.closed > 0 ||
        summary.orderOnly > 0 ||
        summary.skipped > 0 ||
        summary.failed > 0
      ) {
        console.log(
          `[order-sweeper] 本轮：扫描 ${summary.scanned} / 关单并放座 ${summary.closed} / ` +
            `仅关单 ${summary.orderOnly} / 跳过 ${summary.skipped} / 失败 ${summary.failed}` +
            (summary.hasMore ? ' / 还有剩余留给下一拍' : ''),
        );
      }
    } catch (error) {
      // 整轮放弃（查询就挂了）：warn 后等下一拍重试，进程不退出。
      console.warn('[order-sweeper] 本轮扫描整体失败，下一拍重试', error);
    } finally {
      activeRounds -= 1;
      inFlight = false;
      inFlightPromise = null;
      rounds += 1;
      lastRunAt = new Date();
      lastRunDurationMs = Date.now() - startedAt;
    }
  })();

  inFlightPromise = round;
}

/**
 * 拉起周期扫描。重复调用是幂等的（已在跑就直接返回）。
 * `unref()` 让定时器不单独撑住进程：进程退出只看 HTTP server 等真实句柄。
 */
export function startOrderSweeper(options: OrderSweeperOptions = {}): void {
  if (timer !== null) return;

  const clock = options.now ?? (() => new Date());
  timer = setInterval(() => {
    tick(clock);
  }, config.lockSweepIntervalMs);
  timer.unref();

  console.log(`[order-sweeper] 已启动，扫描周期 ${config.lockSweepIntervalMs}ms`);
}

/**
 * 停扫描并等待在途那一轮收尾 —— 调用方（`shutdown`）随后会 `prisma.$disconnect()`，
 * 若还有一轮在跑，会在断开后拿到「连接已关闭」的伪错误。
 *
 * 与 1.3 同口径：它**不设上限**，会一直等到在途那一轮结束。调用方若不能无限等，需要自己加超时
 * （`src/server.ts` 就是 3s，并且与 1.3 的停等在**并行**里等，上限不叠加）。
 */
export async function stopOrderSweeper(): Promise<void> {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }

  const pending = inFlightPromise;
  if (pending !== null) await pending;
}
