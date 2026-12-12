import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import {
  listOpenOrderSeatKeys,
  listTicketKeys,
  type OpenOrderSeatKey,
  type TicketKey,
} from './order/order-reconcile.queries';
import { getOrderSweeperStats, type OrderSweeperStats } from './order/order-sweeper';
import { orderRouter } from './order/order.routes';
import { paymentRouter } from './order/payment.routes';
import { queryRouter } from './order/query.routes';
import { findPendingSeatIds } from './order/query.service';
import { createHealthRouter } from './ops/health.routes';
import { createOpsRouter } from './ops/locks.routes';
import { createReconcileRouter } from './ops/reconcile.routes';
import { listActiveLocks, countStaleExpiredLocks, type ActiveLockRow } from './seat/lock.queries';
import { getLockSweeperStats, type LockSweeperStats } from './seat/lock-sweeper';
import { lockRouter } from './seat/lock.routes';
import { createSeatMapRouter } from './seat/seat-map.routes';
import { listSeatStatusRows, type SeatStatusRow } from './seat/seat-reconcile.queries';
import { config } from './shared/config';
import { routeNotFound, serializeError } from './shared/errors';

const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(routeNotFound(req.method, req.path));
};

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const { status, body } = serializeError(error);
  if (status >= 500) {
    console.error('[api] 未预期错误', error);
  }
  res.status(status).json(body);
};

/**
 * 组合根本进程注入的全部实现（Story 3.1 起 `createApp` 接受覆盖）。
 *
 * 为什么需要这个缝：supertest 装配的 app 从不调用 `startLockSweeper` / `startOrderSweeper`，
 * 两个 sweeper 恒为 `running=false` —— 「健康应为 200」在 HTTP 层将不可达。测试直接传假 stats，
 * 不启停真定时器（AC8 的「判据用例不依赖真定时器」）。
 *
 * 八个实现对应八条跨域只读依赖：座位图的 `pending`、两组扫描器统计、持锁列表、stale 计数，
 * 以及 3.3 对账的三份账本（座位状态、全部票、未关单占位）。
 */
export interface AppDeps {
  findPendingSeatIds: (showId: number, holderId: string) => Promise<ReadonlySet<number>>;
  getLockSweeperStats: () => LockSweeperStats;
  getOrderSweeperStats: () => OrderSweeperStats;
  listActiveLocks: (now: Date) => Promise<ActiveLockRow[]>;
  countStaleExpiredLocks: (now: Date) => Promise<number>;
  /** 3.3 对账：座位真相侧（座位域）。 */
  listSeatStatusRows: () => Promise<SeatStatusRow[]>;
  /** 3.3 对账：全部票的键（订单域）。 */
  listTicketKeys: () => Promise<TicketKey[]>;
  /** 3.3 对账：未关单（`pending` / `paid`）订单占位的键（订单域）。 */
  listOpenOrderSeatKeys: () => Promise<OpenOrderSeatKey[]>;
}

const defaultDeps: AppDeps = {
  findPendingSeatIds,
  getLockSweeperStats,
  getOrderSweeperStats,
  listActiveLocks,
  countStaleExpiredLocks,
  listSeatStatusRows,
  listTicketKeys,
  listOpenOrderSeatKeys,
};

/**
 * Express 装配：健康检查 + 座位域只读路由 + 锁座写路由 + 订单域下单/支付路由 + 订单/票查询 +
 * 运营只读路由 + 404/错误中间件。
 *
 * `overrides` 只服务测试（见 `AppDeps`）；生产调用 `createApp()` 即取全部真实实现。
 */
export function createApp(overrides: Partial<AppDeps> = {}): express.Express {
  const app = express();
  const deps: AppDeps = { ...defaultDeps, ...overrides };

  app.disable('x-powered-by');
  app.use(express.json());

  // 3.1：`/health` 从静态 `{status:'ok'}` 改为聚合健康（匿名可读、degraded → 503、body 无持锁明细）。
  // 放在 `express.json()` 之后与旧位置一致：GET 没有请求体，顺序无依赖。
  app.use(
    '/health',
    createHealthRouter({
      getLockSweeperStats: deps.getLockSweeperStats,
      getOrderSweeperStats: deps.getOrderSweeperStats,
      countStaleExpiredLocks: deps.countStaleExpiredLocks,
    }),
  );

  // 座位图：`pending` 标记需要订单域的只读查询，**在这里绑定**（组合根是唯一允许同时依赖两域的地方，
  // 座位域自己不 import 订单域）。见 `src/seat/seat-map.routes.ts` 的 `SeatMapRouterDeps` 注释。
  app.use(createSeatMapRouter({ findPendingSeatIds: deps.findPendingSeatIds }));
  app.use(lockRouter);
  app.use(orderRouter);
  // 2.2：统一支付回调（无身份头）+ mock 网关发起支付（需 X-Client-Id 且校验订单归属）。
  // 同一个 router 两条路径：回调是「机器投递」，网关是「本人发起」，入口语义不同但共用一套幂等。
  app.use(paymentRouter);
  // 2.6：订单与票的只读列表（`GET /api/orders` / `GET /api/tickets`），身份只从 `X-Client-Id` 取，
  // 只查本人名下、no-store。放在写路由之后、404 之前：路径与写路由不重叠，顺序没有语义作用。
  app.use(queryRouter);

  // 3.1：运营只读接口（`GET /api/ops/locks`）。令牌闸在路由内部，运营域自己不碰任何表 ——
  // 取数走座位域的只读出口，由这里注入。观众路由一律不 import `src/ops/`（静态契约钉住方向）。
  app.use(
    '/api/ops',
    createOpsRouter({
      listActiveLocks: deps.listActiveLocks,
      operatorToken: config.operatorToken,
    }),
  );

  // 3.3：手动对账（`POST /api/ops/reconcile`）。同一道令牌闸、同样先 `no-store` 再过闸；
  // 四份数据的出口分属座位域 / 订单域，**只能在这里拼**（运营域不 import 两域的实现，也不碰表）。
  // 与 `/locks` 共用同一个挂载点：路径不同（`/locks` vs `/reconcile`），先挂谁无差别。
  app.use(
    '/api/ops',
    createReconcileRouter({
      listSeatStatusRows: deps.listSeatStatusRows,
      listActiveLocks: deps.listActiveLocks,
      listTicketKeys: deps.listTicketKeys,
      listOpenOrderSeatKeys: deps.listOpenOrderSeatKeys,
      operatorToken: config.operatorToken,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
