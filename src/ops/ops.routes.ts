import { Router } from 'express';
import type { OpenOrderSeatKey, TicketKey } from '../order/order-reconcile.queries';
import type { VoidTicketOutcome } from '../order/void-ticket.service';
import type { ForceReleaseOutcome } from '../seat/force-release.service';
import type { ActiveLockRow } from '../seat/lock.queries';
import type { SeatStatusRow } from '../seat/seat-reconcile.queries';
import { invalidArgument } from '../shared/errors';
import { isInt4Id } from '../shared/ids';
import { toActiveLockList } from './locks.service';
import { requireOperator } from './operator-token';
import {
  collectMismatches,
  intersectMismatches,
  toReport,
  type Mismatch,
  type ReconcileReport,
} from './reconcile.service';

/**
 * 运营域的唯一路由工厂（Story 3.1 / 3.2 / 3.3）。
 *
 * 四条路径：`GET /locks`（持有锁监控）、`POST /reconcile`（对账）、
 * `POST /shows/:showId/seats/:seatId/force-release`（强制释放）、`POST /tickets/:ticketId/void`（作废）。
 *
 * **为什么合成一个 router**：3.1 与 3.3 曾各挂一次 `/api/ops`、各注入一次 `operatorToken`，
 * 前缀级中间件要加两遍。合成一处之后 `src/app.ts` 只挂一次、令牌只注入一次。
 *
 * **依赖方向不变**（`tests/module-boundary.test.ts` 钉住）：`src/ops/` 不 import
 * `src/shared/db`，也不 import 座位域 / 订单域的**实现**（只允许 `import type`）。
 * 两条写入口只调注入的写命令 —— 运营域做编排，处置逻辑落在各自域（座位域 / 订单域）的事务里。
 */

/** 装配运营路由需要的依赖。全部由组合根（`src/app.ts`）注入。 */
export interface OpsRouterDeps {
  /** 座位域的只读出口；`now` 与判 `expired` 用的是同一个时刻。 */
  listActiveLocks: (now: Date) => Promise<ActiveLockRow[]>;
  /** 座位域：全量座位状态（对账的真相侧）。 */
  listSeatStatusRows: () => Promise<SeatStatusRow[]>;
  /** 订单域：全部票的键（含作废态与退款态）。 */
  listTicketKeys: () => Promise<TicketKey[]>;
  /** 订单域：未关单（`pending` / `paid`）订单占位的键。 */
  listOpenOrderSeatKeys: () => Promise<OpenOrderSeatKey[]>;
  /** 座位域写命令：强制释放卡死座位（Story 3.2）。 */
  forceReleaseSeat: (input: { showId: number; seatId: number; now: Date }) => Promise<ForceReleaseOutcome>;
  /** 订单域写命令：作废票 + 登记退款（Story 3.2）。 */
  voidTicket: (input: { ticketId: number; now: Date }) => Promise<VoidTicketOutcome>;
  /** `config.operatorToken`：静态令牌，全等比对。 */
  operatorToken: string;
}

/**
 * 路径参数里的整数 id（showId / seatId / ticketId 同构）：非整数字面量直接 400，不触达 DB。
 *
 * 与 `src/seat/params.ts` 的两道判定同口径（正则挡字面量形状、`isInt4Id` 挡范围），但**不复用**
 * 那份实现：它是座位域的值导出，运营域 import 它就会让依赖方向反过来（边界测试要拦的正是这个）。
 * 这里只借 `src/shared/` 的 `isInt4Id` —— 范围上限仍然只有一个出处。
 */
const INT4_PATTERN = /^\d{1,10}$/;

function parseIdParam(raw: string | undefined, field: 'showId' | 'seatId' | 'ticketId'): number {
  if (raw === undefined || !INT4_PATTERN.test(raw)) {
    throw invalidArgument(`${field} 必须为正整数，收到：${raw ?? '(空)'}`);
  }
  const id = Number(raw);
  if (!isInt4Id(id)) {
    throw invalidArgument(`${field} 超出有效范围，收到：${raw}`);
  }
  return id;
}

/** 四份快照：同一个请求内取到的一组只读数据。 */
interface ReconcileSnapshot {
  seats: SeatStatusRow[];
  activeLocks: ActiveLockRow[];
  tickets: TicketKey[];
  openOrderSeats: OpenOrderSeatKey[];
}

/** 对账响应体（形状由 3.3 的 Design Note 6 冻结）。 */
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
 * 读四份窄列快照。四份并发（单影院量级、全走索引；票侧那一条内部再并发读 `refund_record`，
 * 仍由一个 reader 出口）；`now` 只取一次，与 3.1 的「一次请求只取一个当前时刻」同口径
 * （对账的锁侧不判过期，`now` 仅为出口签名一致）。
 */
async function readSnapshot(deps: OpsRouterDeps): Promise<ReconcileSnapshot> {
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
 * 不一致时的一条结构化摘要（3.3：不一致时一条摘要 `console.warn`，不逐条刷屏）。
 *
 * 带 `counts` 与少量样本：日志消费方既能按类聚合，也能一眼看到具体座位。
 * `checkedAt` / `scanned` 同进日志：只有 `total` 时读不出「什么时候、扫了多少行」。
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

export function createOpsRouter(deps: OpsRouterDeps): Router {
  const router = Router();

  /**
   * `GET /api/ops/locks` —— 当前全部持锁（Story 3.1 / FR-12）。
   *
   * 先过令牌闸再取数：未授权请求一次 DB 都不碰（无法用响应时间探测「库里有没有锁」）。
   * 本故事不做分页：持锁上限 = `maxLocksPerHolder × 座位数`，课程规模下无界增长不可达（1.2 评审已裁）。
   */
  router.get('/locks', async (req, res) => {
    // 先设头再过闸：403 响应同样是「随身份变化」的敏感回包，不能被代理缓存住。
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    // 一次请求只取一个「现在」：`expired` 与 `remainingSeconds` 必须出自同一时刻。
    const now = new Date();
    const rows = await deps.listActiveLocks(now);

    res.json(toActiveLockList(rows, now));
  });

  /**
   * `POST /api/ops/reconcile` —— 手动对账（Story 3.3 / FR-14）。
   *
   * 一次**只读**扫描四类数据、用六条固定不变式比对，返回分类计数与不一致明细，并对不一致打一条
   * 结构化告警日志。**不做定时对账、不自动修复**（ADR-5）。
   * 检出不一致**不改 HTTP 状态**：仍 200 + `status='mismatch'`（报告是数据，不是故障）。
   */
  router.post('/reconcile', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    // 健康路径只扫一次：六条规则全零时没有任何「半态」可去抖动。
    const first = await readSnapshot(deps);
    let mismatches: Mismatch[] = collectMismatches(first);
    let latest = first;

    // 首扫非空才复扫（3.3 的 Design Note 2）：4 条独立语句之间可能读到半提交态，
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

    res.json(body);
  });

  /**
   * `POST /api/ops/shows/:showId/seats/:seatId/force-release` —— 强制释放卡死座位
   * （Story 3.2 / FR-13）。
   *
   * 200 `{ released: true }`（本次处置生效）/ 200 `{ alreadyReleased: true }`（幂等重放）。
   * 409 `LOCK_NOT_EXPIRED`（未过期的锁持着，不构成卡死）/ 409 `ORDER_HOLDS_SEAT`（订单还占着）/
   * 409 `SEAT_NOT_LOCKED`（已售，不归本入口）/ 404 `SEAT_NOT_FOUND`。
   *
   * 运营域只做编排：判定、账本置位、座位跃迁、审计全部在座位域的事务里（`forceReleaseSeat`）。
   * 无请求体：座位与场次都在路径里，金额 / 理由都不改写处置语义（不读请求体就无法被伪造）。
   */
  router.post('/shows/:showId/seats/:seatId/force-release', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    // 参数在触达 DB 之前校验（与锁座 / 下单同序：403 → 400）。
    const showId = parseIdParam(req.params.showId, 'showId');
    const seatId = parseIdParam(req.params.seatId, 'seatId');

    const outcome = await deps.forceReleaseSeat({ showId, seatId, now: new Date() });
    res.json(outcome);
  });

  /**
   * `POST /api/ops/tickets/:ticketId/void` —— 作废票 + 登记退款（Story 3.2 / FR-13）。
   *
   * 200 `{ voided: true, seatReleased, refund }`；重复作废 200 `{ alreadyVoided: true, refund }`。
   * 404 `TICKET_NOT_FOUND`。
   *
   * **未开场才释放座位**：已开场的作废只让票失效 + 登记退款，座位保持 `sold`（不能再卖一次）。
   * 开场口径由订单域在事务内用注入的场次时间判定，运营域不参与。
   */
  router.post('/tickets/:ticketId/void', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    const ticketId = parseIdParam(req.params.ticketId, 'ticketId');

    const outcome = await deps.voidTicket({ ticketId, now: new Date() });
    res.json(outcome);
  });

  return router;
}
