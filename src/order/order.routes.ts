import { Router } from 'express';
import { requireClientId } from '../shared/identity';
import { parseSeatId, parseShowId } from '../seat/params';
import { createOrderFromLock } from './order.service';

const orderRouter = Router();

/**
 * POST /api/shows/:showId/seats/:seatId/orders —— 由持锁座位下单（Story 2.1 / FR-6）。
 *
 * 路径挂在座位下面而不是 `/api/orders`：这条路径的**前置条件就是「这把锁」**，
 * URL 写清 show + seat 才能让「没有有效锁」「座位不是 locked」两类失败有意义
 * （与 1.2 的 `POST .../lock` 同一形状，读者不必记两个资源树）。
 *
 * 三个 400 前置（showId 非整数 / seatId 非整数 / 缺或非法 `X-Client-Id`）都必须在触达 DB 之前抛出；
 * Express 5 会把 async 拒绝直接交给错误中间件，所以这里不写 try/catch。
 * 成功 201 `{ order }`；`ORDER_ALREADY_EXISTS` 的错误体额外带顶层 `order` 摘要
 * （`src/shared/errors.ts` 的 `AppError.details`，由 `serializeError` 展开）。
 */
orderRouter.post('/api/shows/:showId/seats/:seatId/orders', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  const seatId = parseSeatId(req.params.seatId);
  const holderId = requireClientId(req);

  const order = await createOrderFromLock(showId, seatId, holderId);
  res.status(201).json({ order });
});

export { orderRouter };
