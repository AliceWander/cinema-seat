import { Router } from 'express';
import type { OrderSweeperStats } from '../order/order-sweeper';
import type { LockSweeperStats } from '../seat/lock-sweeper';
import { config } from '../shared/config';

/**
 * `/health` 聚合健康（Story 3.1 决策 3 / 决策 6）。
 *
 * 探针语义从「我还活着」升级为「我活着且我的关键任务在干活」：`ok` → 200、`degraded` → 503，
 * 编排与 `curl -sf` 按状态码就能分流，不必解析 body。body 里仍带全部统计 —— 探针要能看到**差在哪**。
 *
 * 三条硬边界（规格 `Always` / `Never`）：
 * - **匿名可读**：这是机器探针，加令牌会让部署探活失效；
 * - **不泄漏明细**：body 里只有统计数字、计数与布尔，没有 `holder_id`、座位号（明细只在 `/api/ops/locks`）；
 * - **判据只有三个可观测信号**，不另立第四个（例如「`lastRunAt` 为 null」不单独判 degraded）。
 */

/**
 * 新鲜度容差：`4 × lockSweepIntervalMs`。
 *
 * `lastRunAt` 是**轮末**时间戳，下一拍 ≤1s 后开始；一轮在慢库 / 大批量下最长约 2.5s，
 * 最坏间隔 ≈3.5s。取 3s 会把「忙」误判成「死」，4 个周期仍在 NFR-2 的 ≤5s 预算内。
 */
export const DEFAULT_STALE_TOLERANCE_MS = 4 * config.lockSweepIntervalMs;

/** 下发用的统计视图：与两个 sweeper 的 `get*Stats()` 同构，时间转 ISO 串。 */
export interface SweeperStatsView {
  running: boolean;
  lastRunAt: string | null;
  rounds: number;
  skippedTicks: number;
  lastRunDurationMs: number | null;
  maxConcurrentRounds: number;
}

/** `/health` 的响应体（形状由规格的 I/O 矩阵冻结：`status` + 两组统计 + stale 计数）。 */
export interface HealthBody {
  status: 'ok' | 'degraded';
  lockSweeper: SweeperStatsView;
  orderSweeper: SweeperStatsView;
  staleExpiredLocks: number;
}

export interface HealthInputs {
  lockSweeper: LockSweeperStats;
  orderSweeper: OrderSweeperStats;
  /** `expires_at <= now - 2 × lockSweepIntervalMs` 且未释放的锁数（由座位域 `count` 出）。 */
  staleExpiredLocks: number;
  /** 与 `countStaleExpiredLocks` 用的是同一个时刻（路由里只取一次）。 */
  now: Date;
  /** 信号②的容差：`lastRunAt` 距今超过它就判 degraded。 */
  staleToleranceMs: number;
}

export interface HealthEvaluation {
  status: 'ok' | 'degraded';
  /** 只进日志，**不进 body** —— body 的形状是冻结的，任何新字段都要走规格变更。 */
  reasons: string[];
}

function toView(stats: LockSweeperStats | OrderSweeperStats): SweeperStatsView {
  return {
    running: stats.running,
    lastRunAt: stats.lastRunAt === null ? null : stats.lastRunAt.toISOString(),
    rounds: stats.rounds,
    skippedTicks: stats.skippedTicks,
    lastRunDurationMs: stats.lastRunDurationMs,
    maxConcurrentRounds: stats.maxConcurrentRounds,
  };
}

/**
 * 判据的唯一实现（纯函数，不读时钟、不碰 DB）。
 *
 * 命中任一即 `degraded`，三条**并列**判定、不聚合掩盖：一好一坏时 body 里仍能看出是哪一组坏了
 * （坏的那组 `running=false` 或 `lastRunAt` 很旧），不会被一句「整体不健康」吃掉。
 *
 * `lastRunAt === null` 不单独判 degraded：冷启动时 `running=false` 已命中信号①，
 * 而「`running=true` 且首轮还没跑完」按「尚未超期」处理 —— 否则会多出第四个信号。
 */
export function evaluateHealth({
  lockSweeper,
  orderSweeper,
  staleExpiredLocks,
  now,
  staleToleranceMs,
}: HealthInputs): HealthEvaluation {
  const reasons: string[] = [];
  const freshnessDeadline = now.getTime() - staleToleranceMs;

  if (!lockSweeper.running) {
    reasons.push('lockSweeper 未在运行（running=false）');
  }
  if (!orderSweeper.running) {
    reasons.push('orderSweeper 未在运行（running=false）');
  }
  // 严格「超过」：恰好等于容差不判 —— 矩阵行 9 的字面是 `> 4 × lockSweepIntervalMs`。
  if (lockSweeper.lastRunAt !== null && lockSweeper.lastRunAt.getTime() < freshnessDeadline) {
    reasons.push(`lockSweeper 停摆：lastRunAt 距今超过 ${staleToleranceMs}ms`);
  }
  if (orderSweeper.lastRunAt !== null && orderSweeper.lastRunAt.getTime() < freshnessDeadline) {
    reasons.push(`orderSweeper 停摆：lastRunAt 距今超过 ${staleToleranceMs}ms`);
  }
  if (staleExpiredLocks > 0) {
    reasons.push(`存在 ${staleExpiredLocks} 把已过期超过 2 个扫描周期仍未回收的锁`);
  }

  return { status: reasons.length === 0 ? 'ok' : 'degraded', reasons };
}

/**
 * 装配 `/health` 需要的依赖。全部可注入（测试用假 stats 直连，不启停真定时器，也不碰真库）。
 */
export interface HealthRouterDeps {
  getLockSweeperStats: () => LockSweeperStats;
  getOrderSweeperStats: () => OrderSweeperStats;
  /** 座位域的只读出口（组合根注入）。查询失败照常抛给 `errorHandler` → 500，不伪装成 503。 */
  countStaleExpiredLocks: (now: Date) => Promise<number>;
  /** 覆盖新鲜度容差（默认 `DEFAULT_STALE_TOLERANCE_MS`）；生产不传。 */
  staleToleranceMs?: number;
}

/**
 * `/health` 里 stale 计数的**固定预算**（毫秒）。
 *
 * 探针不能挂死：连接池被占满时 `count` 会排在别人后面一直等，`/health` 于是「不返回」——
 * 对编排来说这比「回 500」更糟（既看不出坏，也拿不到任何信号）。到点即抛错，交给 `errorHandler` 落 500。
 *
 * 取 1s：与 `config.lockSweepIntervalMs` 同量级，探针的默认超时动辄 2–5s，1s 留足回包余量。
 * **不**把超时转成 degraded：判据被规格冻结为三个可观测信号，加第四个即越界（Design Note 9 同口径）。
 */
const STALE_COUNT_TIMEOUT_MS = 1_000;

/**
 * 上一次**已打过日志**的健康状态（模块内记忆，不随 router 实例重置）。
 *
 * 秒级轮询下「持续 degraded」会灌满日志，所以只在状态**跳变**时各打一条：
 * ok → degraded（告警）、degraded → ok（恢复）。首次观测（null → 某状态）只记录不告警。
 */
let lastLoggedStatus: HealthBody['status'] | null = null;

/** 给这次查询套一个固定预算；超时抛普通 `Error`（→ 500），并给底层 promise 挂 handler 避免未处理拒绝。 */
async function countStaleWithinBudget(
  count: (now: Date) => Promise<number>,
  now: Date,
): Promise<number> {
  const counting = count(now);
  // 超时后这次查询仍可能在稍后拒绝：先挂一个 handler，否则会变成 unhandled rejection。
  counting.catch(() => undefined);

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      counting,
      new Promise<number>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`/health 的 stale 计数超过 ${STALE_COUNT_TIMEOUT_MS}ms 未返回`)),
          STALE_COUNT_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * `/health` —— 聚合健康探针。
 *
 * 查询失败（含超预算）不转 503（Design Note 9）：`degraded` 的判据被规格限死在三个信号，把 DB 故障
 * 吞成 503 会越界，且探针「非 200 即坏」照样能报警。副作用是每次失败都由 `errorHandler` 打一条
 * `[api] 未预期错误`（不随状态跳变去重）—— 已登记为已知限制。
 */
export function createHealthRouter(deps: HealthRouterDeps): Router {
  const router = Router();
  const staleToleranceMs = deps.staleToleranceMs ?? DEFAULT_STALE_TOLERANCE_MS;

  router.get('/', async (_req, res) => {
    // 只取一次 `now`，同一个值透给 stale 计数与判据：两次取时会让毫秒级边界自相矛盾。
    const now = new Date();
    const lockSweeper = deps.getLockSweeperStats();
    const orderSweeper = deps.getOrderSweeperStats();
    const staleExpiredLocks = await countStaleWithinBudget(deps.countStaleExpiredLocks, now);

    const { status, reasons } = evaluateHealth({
      lockSweeper,
      orderSweeper,
      staleExpiredLocks,
      now,
      staleToleranceMs,
    });

    // 只在状态跳变时各打一条：持续 degraded 不重复打（秒级轮询会灌日志）。
    if (status !== lastLoggedStatus) {
      if (status === 'degraded') {
        console.warn(`[health] degraded：${reasons.join('；')}`);
      } else if (lastLoggedStatus === 'degraded') {
        console.log('[health] 已恢复 ok');
      }
      lastLoggedStatus = status;
    }

    const body: HealthBody = {
      status,
      lockSweeper: toView(lockSweeper),
      orderSweeper: toView(orderSweeper),
      staleExpiredLocks,
    };

    // 降级前的 200 不能被共享代理缓存住复用（`/api/ops/locks` 同惯例）。
    res.set('Cache-Control', 'no-store');
    res.status(status === 'ok' ? 200 : 503).json(body);
  });

  return router;
}
