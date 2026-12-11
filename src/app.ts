import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { orderRouter } from './order/order.routes';
import { lockRouter } from './seat/lock.routes';
import { seatMapRouter } from './seat/seat-map.routes';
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

/** Express 装配：健康检查 + 座位域只读路由 + 锁座写路由 + 订单域下单路由 + 404/错误中间件。 */
export function createApp(): express.Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use(seatMapRouter);
  app.use(lockRouter);
  app.use(orderRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
