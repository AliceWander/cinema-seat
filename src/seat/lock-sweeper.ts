import { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';
import { config } from '../shared/config';
import { prisma } from '../shared/db';
import { releaseLockedSeat } from './seat-release';

/**
 * 到期锁回收（FR-3 / NFR-2 / ADR-2）：进程内 1s 周期扫描，单实例。
 *
 * 三条不变量决定了这里的形状：
 * 1. **到期判定只用应用时钟**（`new Date()`，与 1.2 写 `expires_at` 同源）。`expires_at` 是
 *    `TIMESTAMP(3)` 无时区，若用 SQL 的 `now()`（timestamptz）比较，东八区会差 8 小时
 *    （deferred-work 第 3 条）。所以 `now` 是可注入的 `Date`，不是「读库时间」。
 * 2. **只扫 `released_at IS NULL`**（ADR-2：只回收未被订单接管的锁），已释放 / 已接管的行不碰。
 * 3. **成功判据全在 DB**：账本条件更新影响 1 行 **且** 座位放回可选（`releaseLockedSeat`，
 *    内部即 `transitionSeat(locked→available)`）返回 true，两步同一事务；任一不成立整条回滚。
 *    进程内没有任何锁参与正确性判定。
 *
 * **时效口径**：正常锁的回收只由 `config.lockSweepIntervalMs`（1s 周期）与总预算决定 ——
 * 单批单条的正常路径在「到期点 + 一个周期」内完成。跨轮退避**只**作用于「这一条已经失败或跳过」
 * 的锁，避免它每拍重试一次吃掉整轮预算；它不改变正常锁的回收时效。退避分两档：
 * - **抛错的锁**（行锁超时、连接池等待超时、死锁等）按**连续失败次数递增**：首次等
 *   `config.lockSweepFailureBackoffBaseMs`（一个扫描周期），之后逐次翻倍，上限
 *   `config.lockSweepRetryBackoffMs`。临时故障（例如连接池被瞬时占满）下一拍就重试；
 *   只有连续失败的坏行才会被逐步压到 30s 一次。
 * - **状态机没赢下跃迁的锁**（`skipped`）是确定性的坏行，直接退避满 `config.lockSweepRetryBackoffMs`。
 *
 * **单条回收的时长上限**：Prisma 的事务 `timeout` 不会中断一条已经发出的语句（实测：`timeout: 500`
 * 时，被行锁阻塞的更新在 2527ms 才返回），所以每条回收事务开头都用 `set_config(..., true)` 设了
 * 等长的 `statement_timeout`，由 PostgreSQL 在预算内取消被阻塞的语句。一条被长事务占住的行
 * 最多拖住本拍约一个 `lockSweepReleaseTimeoutMs`，不会把整轮无限期拖住。
 * 取到期锁与取座位状态的两条批量查询走连接池、不在事务预算内：连接池被占满时它们要等到
 * 有空闲连接才会返回，这是本模块唯一不受预算约束的等待。
 *
 * **依赖 1.2 的偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`**：
 * 「同一座位至多一条未释放锁」是这里「置位这条锁 → 座位回 available」不会误放别人锁的前提。
 * 若该约束被降级成普通索引或删掉，同一座位可能并存两条未释放锁，本函数会凭其中一条
 * 把另一条仍有效的锁所对应的座位放回可选 —— 那正是 FR-2 / NFR-1 要禁止的超售。
 *
 * 批大小、单条事务预算、退避时长都是时效/资源参数，集中放在 `src/shared/config.ts`（ADR-2）。
 */

export interface SweepSummary {
  /** 本轮真正尝试处理过的条数（跨批累加；因预算没轮到的不算）。 */
  scanned: number;
  /** 座位回 `available` 的条数。 */
  released: number;
  /** 只置了账本 `released_at`、没动座位的条数（孤儿锁 / 已售座位 / 座位已删）。 */
  ledgerOnly: number;
  /** 账本已被他人改掉、或状态机没赢下跃迁 —— 本轮跳过，计入退避。 */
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
  /** 单批取多少条（不是单轮上限），默认 `config.lockSweepBatchSize`；非有限数或小于 1 会被钳到合法值。 */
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
 * 返回值里不带日志：warn 由调用方在事务**提交之后**记，否则提交失败会留下「已清账本」的假日志。
 */
async function releaseExpiredLock(
  lock: ExpiredLock,
  seatStatus: SeatStatus | null,
  now: Date,
): Promise<ReleaseOutcome> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // 数据库侧的语句超时：Prisma 的 timeout 不会取消已经发出的语句，一条被行锁阻塞的更新
        // 会一直等到行锁释放。这里让 PostgreSQL 在预算到点时取消它（第三个参数 true 等价于
        // SET LOCAL，只对本事务生效），使「单条回收最多占一个预算」真正成立。
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(config.lockSweepReleaseTimeoutMs)}, true)`;

        // 「这条锁还归回收管吗」的唯一判据：取消（1.4）、订单接管（Epic 2）、
        // 另一拍先回收，都会让这里影响 0 行 —— 此时座位一行都不碰。
        const claimed = await tx.lock.updateMany({
          where: { id: lock.id, releasedAt: null, expiresAt: { lte: now } },
          data: { releasedAt: now },
        });

        if (claimed.count !== 1) return { kind: 'skipped' } as const;

        if (seatStatus === 'locked') {
          // 与 1.4 的取消共用「账本置位后放开座位」这一步（`decision-log.md` D-049）；
          // 置位 WHERE、`== 1` 的判据与失败回滚都留在本函数，两边的契约本就不同。
          const moved = await releaseLockedSeat(tx, { seatId: lock.seatId, showId: lock.showId });

          // 状态机没赢（并发下座位已被改走，或 show_id 与座位不符的坏行）：回滚账本置位，本轮跳过。
          if (!moved) throw new ReleaseAborted(`座位 ${lock.seatId} 已不在 locked`);
          return { kind: 'released' } as const;
        }

        // 座位不在 locked 时不强改状态（三种情况用不同的 warn 文案，见 `ledgerOnlyWarning`）：
        // - available：孤儿锁（种子数据 / 历史遗留）；
        // - sold：已售座位挂着一把到期锁（数据不一致），绝不能把已售打回可选；
        // - 座位已不存在：同样只清账本，让账本收敛（否则这类行会长期占据批次队首）。
        return { kind: 'ledger-only', seatStatus } as const;
      },
      {
        maxWait: config.lockSweepReleaseTimeoutMs,
        timeout: config.lockSweepReleaseTimeoutMs,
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

/**
 * `ledger-only` 的 warn 文案：三种情况分开写 —— 已售座位挂到期锁是**数据不一致**，
 * 与「种子数据里的孤儿锁」不是一回事，合并成一句会让人分不清该修数据还是修代码。
 */
function ledgerOnlyWarning(lock: ExpiredLock, seatStatus: SeatStatus | null): string {
  const head = `[sweeper] 锁 ${lock.id}（座位 ${lock.seatId}）已到期，`;
  if (seatStatus === null) {
    return `${head}但座位已删除，只置 released_at，不改座位状态`;
  }
  if (seatStatus === 'sold') {
    return `${head}但座位已售（已售座位不该有未释放锁，属数据不一致），只置 released_at，不改座位状态`;
  }
  return `${head}但座位本就是 available（孤儿锁），只清账本，不调状态机`;
}

/**
 * 失败 / 跳过锁的退避表（lockId → 可重试时刻的毫秒值）。
 * 进程内状态，只影响调度，不参与正确性判定。
 *
 * `failures` 是**连续失败次数**，决定抛错锁的下一次退避时长；到点后记录要保留到下一次尝试为止
 * （不能一到可重试时刻就删，否则每次失败都重新从第一档算起，永远递增不上去）。锁被成功处理后删除记录。
 */
interface BackoffEntry {
  /** 可以再次尝试的最早时刻（毫秒时间戳，按注入的扫描时钟计）。 */
  retryAt: number;
  /** 连续失败次数；`skipped` 记为 0（它不递增，固定退避满上限）。 */
  failures: number;
}

const retryAfterByLockId = new Map<number, BackoffEntry>();

/**
 * 抛错锁的跨轮退避：按连续失败次数翻倍（首次一个基准时长），上限 `lockSweepRetryBackoffMs`。
 * 返回这次要等多少毫秒。调用方负责在成功处理后删除记录，让下一次失败重新从第一档算起。
 */
function deferAfterFailure(lockId: number, nowMs: number): number {
  const failures = (retryAfterByLockId.get(lockId)?.failures ?? 0) + 1;
  const delayMs = Math.min(
    config.lockSweepFailureBackoffBaseMs * 2 ** (failures - 1),
    config.lockSweepRetryBackoffMs,
  );
  retryAfterByLockId.set(lockId, { retryAt: nowMs + delayMs, failures });
  return delayMs;
}

/**
 * 跑一轮回收：在总预算内反复取批直到排空，返回本轮统计。
 *
 * - `now` 每取一批重取一次：长轮里中途到期的锁不必再等一整轮；注入固定值时它保持固定。
 * - 总预算默认 `config.lockSweepIntervalMs`：到点就不再启动新的回收，把剩余留给下一拍
 *   （`hasMore` 置位）。预算检查放在取批**之前**：预算为 0 的轮不该还发空查询。
 * - `failed` / `skipped` 的行进入跨轮退避（抛错递增、跳过固定满 `config.lockSweepRetryBackoffMs`），
 *   退避中的 id 从查询里排除 —— 否则坏行每拍重试一次、吃掉整轮预算。
 *
 * 查询本身抛错时**整轮放弃**（异常向上抛，由 `tick` warn 后等下一拍），
 * 因为「这一轮看到的到期集合」已不可信，继续逐条处理只会制造更难排查的半态。
 * 单条处理抛错则只 warn 并继续下一条。
 */
export async function sweepExpiredLocks(options: SweepOptions = {}): Promise<SweepSummary> {
  // 钳到 >= 1：`take: 0` 一条都不取（到期锁永远饿死），负数在 Prisma 里是「从尾部取」，
  // 会把最早到期的那条挤出批次。NaN / Infinity 会让 take 直接抛错或让预算变成 NaN，同样兜住。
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

  // 预算用**注入时钟的差值**衡量，不用 `Date.now()` + 固定 deadline：
  // 一是与到期判定同一个时钟源（测试注入固定 now 时行为可复现）；
  // 二是系统时钟回拨时 `now - startedAt` 只会变小（本轮不因预算收手），
  //    而墙钟 deadline 在回拨后会「恒已过期」，扫描直接停摆。
  const startedAtMs = readNow().getTime();
  const overBudget = (atMs: number): boolean => atMs - startedAtMs >= budgetMs;

  const summary: SweepSummary = {
    scanned: 0,
    released: 0,
    ledgerOnly: 0,
    skipped: 0,
    failed: 0,
    hasMore: false,
  };

  for (;;) {
    const now = readNow();
    const nowMs = now.getTime();

    // 预算到点：连取批都不做（预算为 0 的轮不该每拍还发两次空查询）。
    if (overBudget(nowMs)) {
      summary.hasMore = true;
      break;
    }

    // 清掉不会再被取到的记录，避免 Map 无界增长：到了可重试时刻、又过了一个上限周期仍没被取到，
    // 说明这条锁已经不在到期集合里（被取消、被回收或已删除）。到期集合里仍在退避中的记录保留着，
    // 失败次数才能跨轮累加。
    const backoffCapMs = config.lockSweepRetryBackoffMs;
    for (const [lockId, entry] of retryAfterByLockId) {
      if (entry.retryAt + backoffCapMs <= nowMs) retryAfterByLockId.delete(lockId);
    }

    // 仍在退避期内的 id 不取：失败 / 跳过的行不会因账本置位而消失，不排除就会被同一轮（和下一轮）
    // 反复取到；成功回收的行则已因 `released_at` 置位自然消失，不需要进这个列表。
    const excluded = [...retryAfterByLockId]
      .filter(([, entry]) => entry.retryAt > nowMs)
      .map(([lockId]) => lockId);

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
      if (overBudget(readNow().getTime())) {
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
          // 账本被他人改动的那类会自然消失，退避无害；状态机没赢的类型（如 show_id 与座位不符
          // 的坏行）会一直留在待回收集合里，退避是防止它每拍重试的唯一手段。
          retryAfterByLockId.set(lock.id, { retryAt: nowMs + backoffCapMs, failures: 0 });
        } else {
          summary.ledgerOnly += 1;
          retryAfterByLockId.delete(lock.id);
          // 事务已提交才记这条 warn（提交失败会走下面的 catch）。
          console.warn(ledgerOnlyWarning(lock, outcome.seatStatus));
        }
      } catch (error) {
        summary.failed += 1;
        const delayMs = deferAfterFailure(lock.id, nowMs);
        console.warn(
          `[sweeper] 回收锁 ${lock.id}（座位 ${lock.seatId}）失败，本拍跳过，` +
            `${delayMs / 1000}s 后再试（连续失败 ${retryAfterByLockId.get(lock.id)?.failures} 次）`,
          error,
        );
      }
    }

    if (summary.hasMore) break;
    if (batch.length < batchSize) break; // 不足一批 = 已排空
    // 这一整批处理完后是否已超预算，交给循环顶部那次检查：它在取下一条批之前判定，
    // 不会多发查询，这里不再重复判一次。
  }

  // 跳过汇总成一条（不逐条刷）：否则坏行（如 show_id 与座位不符）既无日志也无退避，
  // 每秒重试一次且完全不可见。
  if (summary.skipped > 0) {
    console.warn(
      `[sweeper] 本轮跳过 ${summary.skipped} 条到期锁（账本已被他人改动，或状态机未赢下跃迁，` +
        `例如 show_id 与座位不符），${config.lockSweepRetryBackoffMs / 1000}s 内不再重试`,
    );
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
 * 注意：它**不设上限**，会一直等到在途那一轮结束。正常情况下在途轮最长约 2.5s：回收事务里的语句
 * 被 `statement_timeout` 限制在 `config.lockSweepReleaseTimeoutMs` 以内，整轮到预算即不再启动新的回收。
 * 仍可能无限等的一种情况是连接池被占满：取到期锁的批量查询在拿到空闲连接之前不会返回。
 * 调用方若不能无限等，需要自己加超时（`src/server.ts` 就是 3s）。
 */
export async function stopLockSweeper(): Promise<void> {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }

  const pending = inFlightPromise;
  if (pending !== null) await pending;
}
