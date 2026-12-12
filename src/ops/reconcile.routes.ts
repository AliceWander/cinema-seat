import { Router } from 'express';
import type { OpenOrderSeatKey, TicketKey } from '../order/order-reconcile.queries';
import type { ActiveLockRow } from '../seat/lock.queries';
import type { SeatStatusRow } from '../seat/seat-reconcile.queries';
import { requireOperator } from './operator-token';
import {
  collectMismatches,
  intersectMismatches,
  toReport,
  type Mismatch,
  type ReconcileReport,
} from './reconcile.service';

/**
 * `POST /api/ops/reconcile` —— 手动对账（Story 3.3 / FR-14）。
 *
 * 一次**只读**扫描四类数据、用四条固定不变式比对，返回分类计数与不一致明细，并对不一致打一条
 * 结构化告警日志。**不做定时对账、不自动修复**（ADR-5：定时会让「注入 → 检出」在测试里不确定；
 * 修复属 3.2 的处置路径）。
 *
 * 检出不一致**不改 HTTP 状态**：仍 200 + `status='mismatch'`。报告是数据，不是故障 ——
 * 409 会让管道分不清「接口报错」与「报出了不一致」，503 会污染 `/health` 的探针语义。
 */

/** 装配对账路由需要的只读依赖；全部由组合根（`src/app.ts`）注入。 */
export interface ReconcileRouterDeps {
  /** 座位域：全量座位状态（真相侧）。 */
  listSeatStatusRows: () => Promise<SeatStatusRow[]>;
  /** 座位域：有效锁（`released_at IS NULL`）。与 `GET /api/ops/locks` 共用同一个出口。 */
  listActiveLocks: (now: Date) => Promise<ActiveLockRow[]>;
  /** 订单域：全部票的键（票无状态列）。 */
  listTicketKeys: () => Promise<TicketKey[]>;
  /** 订单域：未关单（`pending` / `paid`）订单占位的键。 */
  listOpenOrderSeatKeys: () => Promise<OpenOrderSeatKey[]>;
  /** `config.operatorToken`：静态令牌，全等比对（与 3.1 同一道闸）。 */
  operatorToken: string;
}

/** 四份快照：同一个请求内取到的一组只读数据。 */
interface ReconcileSnapshot {
  seats: SeatStatusRow[];
  activeLocks: ActiveLockRow[];
  tickets: TicketKey[];
  openOrderSeats: OpenOrderSeatKey[];
}

/** 响应体（形状由规格 Design Note 6 冻结）。 */
export interface ReconcileResponse extends ReconcileReport {
  /** 进程时间（ISO）：报告是在这一刻生成的。 */
  checkedAt: string;
  /** 这一份快照读了多少行 —— 用于判断「零不一致」是真干净还是根本没读到数据。 */
  scanned: {
    seats: number;
    activeLocks: number;
    tickets: number;
    openOrders: number;
  };
}

/**
 * 读四份窄列快照。四条语句并发（单影院量级、全走索引）；`now` 只取一次，
 * 与 3.1 的「一次请求只取一个当前时刻」同口径（对账的锁侧不判过期，`now` 仅为出口签名一致）。
 */
async function readSnapshot(deps: ReconcileRouterDeps): Promise<ReconcileSnapshot> {
  const now = new Date();
  const [seats, activeLocks, tickets, openOrderSeats] = await Promise.all([
    deps.listSeatStatusRows(),
    deps.listActiveLocks(now),
    deps.listTicketKeys(),
    deps.listOpenOrderSeatKeys(),
  ]);

  return { seats, activeLocks, tickets, openOrderSeats };
}

function scannedOf(snapshot: ReconcileSnapshot): ReconcileResponse['scanned'] {
  return {
    seats: snapshot.seats.length,
    activeLocks: snapshot.activeLocks.length,
    tickets: snapshot.tickets.length,
    openOrders: snapshot.openOrderSeats.length,
  };
}

/** 告警日志里最多带几条明细：够定位，不至于把一整屏刷进日志。 */
const LOGGED_SAMPLES = 10;

/**
 * 不一致时的一条结构化摘要（规格：不一致时一条摘要 `console.warn`，不逐条刷屏）。
 *
 * 带 `counts` 与少量样本：日志消费方既能按类聚合，也能一眼看到具体座位。
 * `checkedAt` / `scanned` 同进日志：只有 `total` 时读不出「什么时候、扫了多少行」——
 * 零不一致到底是真干净还是根本没读到数据，靠 `scanned` 才判得了。
 */
function warnMismatch(body: ReconcileResponse): void {
  console.warn(
    '[ops] 对账发现不一致',
    JSON.stringify({
      checkedAt: body.checkedAt,
      scanned: body.scanned,
      total: body.total,
      truncated: body.truncated,
      counts: body.counts,
      sample: body.mismatches.slice(0, LOGGED_SAMPLES),
    }),
  );
}

export function createReconcileRouter(deps: ReconcileRouterDeps): Router {
  const router = Router();

  router.post('/reconcile', async (req, res) => {
    // 先设头再过闸（与 3.1 同顺序）：403 同样是随身份变化的敏感回包，不能被代理缓存住。
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    // 健康路径只扫一次：四条规则全零时没有任何「半态」可去抖动。
    const first = await readSnapshot(deps);
    let mismatches: Mismatch[] = collectMismatches(first);
    let latest = first;

    // 首扫非空才复扫（Design Note 2）：4 条独立语句之间可能读到半提交态，
    // 只留两次都命中的键。真不一致两次都在，因此不会被滤掉。
    if (mismatches.length > 0) {
      latest = await readSnapshot(deps);
      mismatches = intersectMismatches(mismatches, collectMismatches(latest));
    }

    const report = toReport(mismatches);
    const body: ReconcileResponse = {
      status: report.status,
      checkedAt: new Date().toISOString(),
      scanned: scannedOf(latest),
      total: report.total,
      counts: report.counts,
      mismatches: report.mismatches,
      truncated: report.truncated,
    };

    if (body.total > 0) warnMismatch(body);

    // 检出不一致仍是 200：报告是数据，不是故障。
    res.json(body);
  });

  return router;
}
