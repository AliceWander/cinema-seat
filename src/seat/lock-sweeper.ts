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
 */

/** 单轮最多处理多少条到期锁。批次大小不是时效参数（时效由扫描周期决定），故留在本模块。 */
const SWEEP_BATCH_LIMIT = 100;

/**
 * 单条回收的事务预算。到期回收是后台任务：一条卡死的行（被长事务占着）不值得拖住整轮，
 * 宁可本拍放弃它、下一拍重试 —— 所以预算压得比锁座（3s/5s）更紧。
 */
const RELEASE_MAX_WAIT_MS = 2_000;
const RELEASE_TIMEOUT_MS = 2_000;

export interface SweepSummary {
  /** 本轮从库里取到的到期锁条数（已受 `limit` 约束）。 */
  scanned: number;
  /** 座位回 `available` 的条数。 */
  released: number;
  /** 只置了账本 `released_at`、没动座位的条数（孤儿锁 / 已售座位）。 */
  ledgerOnly: number;
  /** 账本已被他人改掉、或状态机没赢下跃迁 —— 本轮跳过，不计错误。 */
  skipped: number;
  /** 单条抛错的条数（已 warn，不影响同轮其他锁）。 */
  failed: number;
}

export interface SweepOptions {
  /** 到期判定的「现在」。默认取进程时间，测试注入固定值即可不真实等待。 */
  now?: Date;
  /** 本轮最多取多少条，默认 `SWEEP_BATCH_LIMIT`。 */
  limit?: number;
}

export interface LockSweeperOptions {
  /**
   * 时钟源，默认 `() => new Date()`。仅供测试注入（NFR-2：时效断言用可注入时钟推进，
   * 不靠真实等待），生产不传。
   */
  now?: () => Date;
}

export interface LockSweeperStats {
  /** 已跑完的轮数。 */
  rounds: number;
  /** 因为上一轮未结束而被跳过的拍数（重入保护生效的计数）。 */
  skippedTicks: number;
  /** 历史最大并发轮数。重入保护正常时恒为 1。 */
  maxConcurrentRounds: number;
  /** 定时器是否在跑。 */
  running: boolean;
}

interface ExpiredLock {
  id: number;
  seatId: number;
  showId: number;
}

type ReleaseOutcome = 'released' | 'ledger-only' | 'skipped';

/** 内部信号：账本已置位、但状态机没赢下跃迁 —— 抛出以回滚整条事务（不提交半态）。 */
class ReleaseAborted extends Error {}

/**
 * 回收一条到期锁：账本条件更新 + 状态机，同一事务。
 *
 * `seatStatus` 来自本轮批量读取（`null` 表示座位已不存在，1.2 的 `lock` 没有外键，
 * 删场次不会级联删锁）。它只用来**决定要不要调状态机**，不承担正确性：
 * 真正的互斥由账本条件更新与 `transitionSeat` 的 `WHERE status='locked'` 判定。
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

        if (claimed.count !== 1) return 'skipped';

        if (seatStatus === 'locked') {
          const moved = await transitionSeat(tx, {
            seatId: lock.seatId,
            showId: lock.showId,
            from: 'locked',
            to: 'available',
          });

          // 状态机没赢（并发下座位已被改走）：回滚账本置位，本轮跳过，不计错误。
          if (!moved) throw new ReleaseAborted(`座位 ${lock.seatId} 已不在 locked`);
          return 'released';
        }

        // 座位不在 locked 时不强改状态：
        // - available：孤儿锁（种子数据 / 历史遗留），只清账本；
        // - sold：已售座位挂着一把到期锁，绝不能把已售打回可选，只清账本；
        // - 座位已不存在：同样只清账本，让账本收敛。
        console.warn(
          `[sweeper] 锁 ${lock.id}（座位 ${lock.seatId}）已到期，但座位状态为 ` +
            `${seatStatus ?? '已删除'}，只置 released_at，不改座位状态`,
        );
        return 'ledger-only';
      },
      {
        maxWait: RELEASE_MAX_WAIT_MS,
        timeout: RELEASE_TIMEOUT_MS,
        // 与锁座同源：判定依赖「对方提交后重新求值 WHERE」。
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (error instanceof ReleaseAborted) return 'skipped';
    throw error;
  }
}

/**
 * 跑一轮回收，返回本轮统计。可注入 `now`（默认进程时间）。
 *
 * 查询本身抛错时**整轮放弃**（异常向上抛，由 `tick` warn 后等下一拍），
 * 因为「这一轮看到的到期集合」已不可信，继续逐条处理只会制造更难排查的半态。
 * 单条处理抛错则只 warn 并继续下一条。
 */
export async function sweepExpiredLocks(options: SweepOptions = {}): Promise<SweepSummary> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? SWEEP_BATCH_LIMIT;

  const expired: ExpiredLock[] = await prisma.lock.findMany({
    where: { releasedAt: null, expiresAt: { lte: now } },
    select: { id: true, seatId: true, showId: true },
    // 固定顺序让 `limit` 截断可复现（先到期的先回收）。
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: limit,
  });

  const summary: SweepSummary = {
    scanned: expired.length,
    released: 0,
    ledgerOnly: 0,
    skipped: 0,
    failed: 0,
  };
  if (expired.length === 0) return summary;

  // 座位状态一次取齐（一条 IN 查询），不逐条查 —— 与座位图同一条 N+1 禁令。
  const seatIds = [...new Set(expired.map((lock) => lock.seatId))];
  const seats = await prisma.seat.findMany({
    where: { id: { in: seatIds } },
    select: { id: true, status: true },
  });
  const statusBySeatId = new Map<number, SeatStatus>(seats.map((seat) => [seat.id, seat.status]));

  for (const lock of expired) {
    try {
      const outcome = await releaseExpiredLock(lock, statusBySeatId.get(lock.seatId) ?? null, now);

      if (outcome === 'released') summary.released += 1;
      else if (outcome === 'ledger-only') summary.ledgerOnly += 1;
      else summary.skipped += 1;
    } catch (error) {
      summary.failed += 1;
      console.warn(`[sweeper] 回收锁 ${lock.id}（座位 ${lock.seatId}）失败，本拍跳过，下一拍重试`, error);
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

export function getLockSweeperStats(): LockSweeperStats {
  return { rounds, skippedTicks, maxConcurrentRounds, running: timer !== null };
}

function tick(clock: () => Date): void {
  if (inFlight) {
    skippedTicks += 1;
    console.warn('[sweeper] 上一轮尚未结束，跳过本拍（重入保护）');
    return;
  }

  inFlight = true;
  const round = (async () => {
    activeRounds += 1;
    if (activeRounds > maxConcurrentRounds) maxConcurrentRounds = activeRounds;

    try {
      const summary = await sweepExpiredLocks({ now: clock() });
      if (summary.released > 0 || summary.ledgerOnly > 0 || summary.failed > 0) {
        console.log(
          `[sweeper] 本轮：扫描 ${summary.scanned} / 回收 ${summary.released} / ` +
            `仅清账本 ${summary.ledgerOnly} / 跳过 ${summary.skipped} / 失败 ${summary.failed}`,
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
 */
export async function stopLockSweeper(): Promise<void> {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }

  const pending = inFlightPromise;
  if (pending !== null) await pending;
}
