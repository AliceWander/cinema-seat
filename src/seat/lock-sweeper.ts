import { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';
import { config } from '../shared/config';
import { prisma } from '../shared/db';
import { transitionSeat } from './seat-state';

/**
 * 到期锁回收（FR-3 / NFR-2 / ADR-2）：进程内 1s 周期扫描，单实例。
 *
 * 三条不变量决定了这里的形状：
 * 1. **到期判定只用应用时钟**（`new Date()`，与 1.2 写 `expires_at` 同源）。`expires_at` 是
 *    `TIMESTAMP(3)` 无时区，若用 SQL 的 `now()`（timestamptz）比较，东八区会差 8 小时
 *    （deferred-work 第 3 条）。所以 `now` 是可注入的 `Date`，不是「读库时间」。
 * 2. **只扫 `released_at IS NULL`**（ADR-2：只回收未被订单接管的锁），已释放 / 已接管的行不碰。
 * 3. **成功判据全在 DB**：账本条件更新影响 1 行 **且** `transitionSeat(locked→available)` 返回 true，
 *    两步同一事务；任一不成立整条回滚。进程内没有任何锁参与正确性判定。
 *
 * **依赖 1.2 的偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`**：
 * 「同一座位至多一条未释放锁」是这里「置位这条锁 → 座位回 available」不会误放别人锁的前提。
 * 若该约束被降级成普通索引或删掉，同一座位可能并存两条未释放锁，本函数会凭其中一条
 * 把另一条仍有效的锁所对应的座位放回可选 —— 那正是 FR-2 / NFR-1 要禁止的超售。
 */

/**
 * 单批取多少条。**批次大小与时效现在是耦合的**：一轮会在总预算
 * （`config.lockSweepIntervalMs`，见 `sweepExpiredLocks`）内反复取批直到排空，
 * 批大小只决定「每批查多少行」，轮长由预算封顶，不再由「批大小 × 单条预算」决定。
 */
const SWEEP_BATCH_LIMIT = 100;

/**
 * 单条回收的事务预算。到期回收是后台任务：一条卡死的行（被长事务占着）不值得拖住整轮，
 * 宁可本拍放弃它、下一拍重试 —— 所以预算压得比锁座（3s/5s）更紧。
 *
 * 取 500ms / 500ms（最坏一条 1s）：这样「轮首一拍 + 最坏一条」≈ 2s，既在 NFR-2 的 5s 回收上限之内，
 * 也短于 `src/server.ts` 关停时对扫描器的 3s 停等上限 —— 否则 shutdown 会必然放弃等待。
 * 最坏一条 1s，仍在 1s 预算内被 break 收手：预算到点后不再启动新的一条，剩余留给下一拍。
 */
const RELEASE_MAX_WAIT_MS = 500;
const RELEASE_TIMEOUT_MS = 500;

/**
 * 失败锁的跨轮退避：同一条锁失败后 30s 内不再取。
 *
 * 纯调度手段，**不参与正确性**（正确性仍只由账本条件更新与状态机判定）：没有它时，
 * 一条卡死的锁每轮都排在最前、吃掉整轮预算，后面的到期座位被无限顺延。
 * 退避时刻用扫描时钟（注入 `now` 时同源），所以测试可以「把时钟拨过 30s」而不真等。
 */
const RETRY_BACKOFF_MS = 30_000;

export interface SweepSummary {
  /** 本轮真正尝试处理过的条数（跨批累加；因预算没轮到的不算）。 */
  scanned: number;
  /** 座位回 `available` 的条数。 */
  released: number;
  /** 只置了账本 `released_at`、没动座位的条数（孤儿锁 / 已售座位 / 座位已删）。 */
  ledgerOnly: number;
  /** 账本已被他人改掉、或状态机没赢下跃迁 —— 本轮跳过，不计错误。 */
  skipped: number;
  /** 单条抛错的条数（已 warn，不影响同轮其他锁）。 */
  failed: number;
  /** 到总预算收手时是否还有到期锁没处理（留给下一拍）。排空时为 false。 */
  hasMore: boolean;
}

export interface SweepOptions {
  /**
   * 到期判定的「现在」。可以是固定 `Date`（测试注入），也可以是 `() => Date`（每批求值一次，
   * 长轮里中途到期的锁不必再等一整轮）。默认每批取进程时间。
   */
  now?: Date | (() => Date);
  /** 单批取多少条（不是单轮上限），默认 `SWEEP_BATCH_LIMIT`；非有限数或小于 1 会被钳到合法值。 */
  limit?: number;
  /** 本轮总预算（毫秒），默认 `config.lockSweepIntervalMs`；非有限数回落到默认值。 */
  budgetMs?: number;
}

export interface LockSweeperOptions {
  /**
   * 时钟源，默认 `() => new Date()`。仅供测试注入（NFR-2：时效断言用可注入时钟推进，
   * 不靠真实等待），生产不传。
   */
  now?: () => Date;
}

export interface LockSweeperStats {
  /** 已跑完的轮数（整轮失败也算一轮）。 */
  rounds: number;
  /** 因为上一轮未结束而被跳过的拍数（重入保护生效的计数）。 */
  skippedTicks: number;
  /** 历史最大并发轮数。重入保护正常时恒为 1。 */
  maxConcurrentRounds: number;
  /** 定时器是否在跑。 */
  running: boolean;
  /** 最近一轮结束的时刻；从未跑过为 null。整轮失败也会更新 —— 它才是「进程还在扫」的信号。 */
  lastRunAt: Date | null;
  /** 最近一轮耗时（毫秒）；从未跑过为 null。 */
  lastRunDurationMs: number | null;
}

interface ExpiredLock {
  id: number;
  seatId: number;
  showId: number;
}

type ReleaseOutcome =
  | { kind: 'released' }
  | { kind: 'ledger-only'; seatStatus: SeatStatus | null }
  | { kind: 'skipped' };

/** 内部信号：账本已置位、但状态机没赢下跃迁 —— 抛出以回滚整条事务（不提交半态）。 */
class ReleaseAborted extends Error {}

/**
 * 回收一条到期锁：账本条件更新 + 状态机，同一事务。
 *
 * `seatStatus` 来自本轮批量读取（`null` 表示座位已不存在，1.2 的 `lock` 没有外键，
 * 删场次不会级联删锁）。它只用来**决定要不要调状态机**，不承担正确性：
 * 真正的互斥由账本条件更新与 `transitionSeat` 的 `WHERE status='locked'` 判定。
 *
 * 返回值里不带日志：`ledger-only` 的 warn 由调用方在事务**提交之后**记，
 * 否则提交失败会留下一条「已清账本」的假日志。
 */
async function releaseExpiredLock(
  lock: ExpiredLock,
  seatStatus: SeatStatus | null,
  now: Date,
): Promise<ReleaseOutcome> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // 「这条锁还归回收管吗」的唯一判据：取消（1.4）、订单接管（Epic 2）、
        // 另一拍先回收，都会让这里影响 0 行 —— 此时座位一行都不碰。
        const claimed = await tx.lock.updateMany({
          where: { id: lock.id, releasedAt: null, expiresAt: { lte: now } },
          data: { releasedAt: now },
        });

        if (claimed.count !== 1) return { kind: 'skipped' } as const;

        if (seatStatus === 'locked') {
          const moved = await transitionSeat(tx, {
            seatId: lock.seatId,
            showId: lock.showId,
            from: 'locked',
            to: 'available',
          });

          // 状态机没赢（并发下座位已被改走）：回滚账本置位，本轮跳过，不计错误。
          if (!moved) throw new ReleaseAborted(`座位 ${lock.seatId} 已不在 locked`);
          return { kind: 'released' } as const;
        }

        // 座位不在 locked 时不强改状态：
        // - available：孤儿锁（种子数据 / 历史遗留），只清账本；
        // - sold：已售座位挂着一把到期锁，绝不能把已售打回可选，只清账本；
        // - 座位已不存在：同样只清账本，让账本收敛（否则这类行会长期占据批次队首）。
        return { kind: 'ledger-only', seatStatus } as const;
      },
      {
        maxWait: RELEASE_MAX_WAIT_MS,
        timeout: RELEASE_TIMEOUT_MS,
        // 与锁座同源：判定依赖「对方提交后重新求值 WHERE」。
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (error instanceof ReleaseAborted) return { kind: 'skipped' };
    throw error;
  }
}

/** 一批锁的座位状态一次取齐（一条 IN 查询），不逐条查 —— 与座位图同一条 N+1 禁令。 */
async function loadSeatStatuses(batch: ExpiredLock[]): Promise<Map<number, SeatStatus>> {
  const seatIds = [...new Set(batch.map((lock) => lock.seatId))];
  const seats = await prisma.seat.findMany({
    where: { id: { in: seatIds } },
    select: { id: true, status: true },
  });
  return new Map(seats.map((seat) => [seat.id, seat.status]));
}

/** 失败锁的退避表（lockId → 可重试时刻的毫秒值）。进程内状态，只影响调度，不影响正确性。 */
const retryAfterByLockId = new Map<number, number>();

/**
 * 跑一轮回收：在总预算内反复取批直到排空，返回本轮统计。
 *
 * - `now` 每取一批重取一次：长轮里中途到期的锁不必再等一整轮；注入固定值时它保持固定。
 * - 总预算默认 `config.lockSweepIntervalMs`：到点就不再启动新的回收，把剩余留给下一拍
 *   （`hasMore` 置位）。一条已在跑的事务收不了手，所以最坏轮长 ≈ 预算 + 单条事务预算。
 * - 本轮 `failed` / `skipped` 的 id 会从后续批次里排除（成功回收的行已因账本置位消失）；
 *   `failed` 的行还会进入跨轮退避（`RETRY_BACKOFF_MS`）。
 *
 * 查询本身抛错时**整轮放弃**（异常向上抛，由 `tick` warn 后等下一拍），
 * 因为「这一轮看到的到期集合」已不可信，继续逐条处理只会制造更难排查的半态。
 * 单条处理抛错则只 warn 并继续下一条。
 */
export async function sweepExpiredLocks(options: SweepOptions = {}): Promise<SweepSummary> {
  // 钳到 >= 1：`take: 0` 一条都不取（到期锁永远饿死），负数在 Prisma 里是「从尾部取」，
  // 会把最早到期的那条挤出批次。NaN / Infinity 会让 take 直接抛错或让 deadline 变成 NaN，同样兜住。
  const rawLimit = options.limit ?? SWEEP_BATCH_LIMIT;
  const batchSize = Number.isFinite(rawLimit)
    ? Math.max(1, Math.trunc(rawLimit))
    : SWEEP_BATCH_LIMIT;

  const rawBudget = options.budgetMs ?? config.lockSweepIntervalMs;
  const budgetMs = Number.isFinite(rawBudget)
    ? Math.max(0, rawBudget)
    : config.lockSweepIntervalMs;
  const deadline = Date.now() + budgetMs;

  const source = options.now;
  const readNow = (): Date => {
    if (typeof source === 'function') return source();
    return source ?? new Date();
  };

  const summary: SweepSummary = {
    scanned: 0,
    released: 0,
    ledgerOnly: 0,
    skipped: 0,
    failed: 0,
    hasMore: false,
  };
  // 本轮 failed / skipped 的 id：这些行不会因账本置位而消失，不排除就会被同一轮反复取到。
  const retryIds: number[] = [];

  for (;;) {
    const now = readNow();
    const nowMs = now.getTime();

    // 清掉已过退避期的记录，避免 Map 无界增长。
    for (const [lockId, retryAt] of retryAfterByLockId) {
      if (retryAt <= nowMs) retryAfterByLockId.delete(lockId);
    }

    // 只排除「本轮失败/跳过」与「退避中」的 id。成功回收的行已因 released_at 置位不会再被取到，
    // 把它们也塞进 notIn 只会让绑定参数随批数膨胀。
    const excluded = [...retryIds, ...retryAfterByLockId.keys()];

    const batch: ExpiredLock[] = await prisma.lock.findMany({
      where: {
        releasedAt: null,
        expiresAt: { lte: now },
        ...(excluded.length > 0 ? { id: { notIn: excluded } } : {}),
      },
      select: { id: true, seatId: true, showId: true },
      // 固定顺序：先到期的先回收，批次边界可复现。
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
    });

    if (batch.length === 0) break; // 排空

    const statusBySeatId = await loadSeatStatuses(batch);

    for (const lock of batch) {
      // 到点就不再启动新的一条：剩余留给下一拍，而不是把这一轮拖长。
      if (Date.now() >= deadline) {
        summary.hasMore = true;
        break;
      }

      summary.scanned += 1;

      try {
        const outcome = await releaseExpiredLock(
          lock,
          statusBySeatId.get(lock.seatId) ?? null,
          now,
        );

        if (outcome.kind === 'released') {
          summary.released += 1;
          retryAfterByLockId.delete(lock.id);
        } else if (outcome.kind === 'skipped') {
          summary.skipped += 1;
          retryIds.push(lock.id);
        } else {
          summary.ledgerOnly += 1;
          retryAfterByLockId.delete(lock.id);
          // 事务已提交才记这条 warn（提交失败会走下面的 catch）。
          console.warn(
            `[sweeper] 锁 ${lock.id}（座位 ${lock.seatId}）已到期，但座位状态为 ` +
              `${outcome.seatStatus ?? '已删除'}，只置 released_at，不改座位状态`,
          );
        }
      } catch (error) {
        summary.failed += 1;
        retryIds.push(lock.id);
        // 失败锁退避：否则它每轮都排在最前、吃光预算，其余到期座位被永久顺延。
        retryAfterByLockId.set(lock.id, nowMs + RETRY_BACKOFF_MS);
        console.warn(
          `[sweeper] 回收锁 ${lock.id}（座位 ${lock.seatId}）失败，本拍跳过，` +
            `${RETRY_BACKOFF_MS / 1000}s 后再试`,
          error,
        );
      }
    }

    if (summary.hasMore) break;
    if (batch.length < batchSize) break; // 不足一批 = 已排空
    if (Date.now() >= deadline) {
      summary.hasMore = true;
      break;
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// 周期调度：单实例进程内的 setInterval（ADR-2），重入靠一个布尔标志。
// 这个标志**不是**座位互斥的依据（那是 DB 的事），只保证「一轮未跑完不起下一轮」。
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

export function getLockSweeperStats(): LockSweeperStats {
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
    console.warn('[sweeper] 上一轮尚未结束，跳过本拍（重入保护）');
    return;
  }

  inFlight = true;
  const startedAt = Date.now();
  const round = (async () => {
    activeRounds += 1;
    if (activeRounds > maxConcurrentRounds) maxConcurrentRounds = activeRounds;

    try {
      // 传函数而不是 `clock()`：`sweepExpiredLocks` 每取一批求值一次，
      // 长轮里中途到期的锁不必再等一整轮（整轮固定同一时刻会让「每批重取」形同虚设）。
      const summary = await sweepExpiredLocks({ now: clock });
      // `skipped` 也要打：整轮全是 skipped 时（例如锁一直被他人抢先）一条日志都没有的话，
      // 永久跳过的锁就完全不可观测。
      if (
        summary.released > 0 ||
        summary.ledgerOnly > 0 ||
        summary.skipped > 0 ||
        summary.failed > 0
      ) {
        console.log(
          `[sweeper] 本轮：扫描 ${summary.scanned} / 回收 ${summary.released} / ` +
            `仅清账本 ${summary.ledgerOnly} / 跳过 ${summary.skipped} / 失败 ${summary.failed}` +
            (summary.hasMore ? ' / 还有剩余留给下一拍' : ''),
        );
      }
    } catch (error) {
      // 整轮放弃（查询就挂了）：warn 后等下一拍重试，进程不退出。
      console.warn('[sweeper] 本轮扫描整体失败，下一拍重试', error);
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
export function startLockSweeper(options: LockSweeperOptions = {}): void {
  if (timer !== null) return;

  const clock = options.now ?? (() => new Date());
  timer = setInterval(() => {
    tick(clock);
  }, config.lockSweepIntervalMs);
  timer.unref();

  console.log(`[sweeper] 已启动，扫描周期 ${config.lockSweepIntervalMs}ms`);
}

/**
 * 停扫描并等待在途那一轮收尾 —— 调用方（`shutdown`）随后会 `prisma.$disconnect()`，
 * 若还有一轮在跑，会在断开后拿到「连接已关闭」的伪错误。
 *
 * 注意：它**不设上限**，在途轮卡在行锁上时会一直等（单条事务预算 2s，但一条已经在跑的
 * 事务收不了手）。调用方若不能无限等，需要自己加超时。
 */
export async function stopLockSweeper(): Promise<void> {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }

  const pending = inFlightPromise;
  if (pending !== null) await pending;
}
