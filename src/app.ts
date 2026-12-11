import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { orderRouter } from './order/order.routes';
import { paymentRouter } from './order/payment.routes';
import { queryRouter } from './order/query.routes';
import { findPendingSeatIds } from './order/query.service';
import { lockRouter } from './seat/lock.routes';
import { createSeatMapRouter } from './seat/seat-map.routes';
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

/** Express 装配：健康检查 + 座位域只读路由 + 锁座写路由 + 订单域下单/支付路由 + 订单/票查询 + 404/错误中间件。 */
export function createApp(): express.Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // 座位图：`pending` 标记需要订单域的只读查询，**在这里绑定**（组合根是唯一允许同时依赖两域的地方，
  // 座位域自己不 import 订单域）。见 `src/seat/seat-map.routes.ts` 的 `SeatMapRouterDeps` 注释。
  app.use(createSeatMapRouter({ findPendingSeatIds }));
  app.use(lockRouter);
  app.use(orderRouter);
  // 2.2：统一支付回调（无身份头）+ mock 网关发起支付（需 X-Client-Id 且校验订单归属）。
  // 同一个 router 两条路径：回调是「机器投递」，网关是「本人发起」，入口语义不同但共用一套幂等。
  app.use(paymentRouter);
  // 2.6：订单与票的只读列表（`GET /api/orders` / `GET /api/tickets`），身份只从 `X-Client-Id` 取，
  // 只查本人名下、no-store。放在写路由之后、404 之前：路径与写路由不重叠，顺序没有语义作用。
  app.use(queryRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
