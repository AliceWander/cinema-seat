import { Router } from 'express';
import { requireClientId } from '../shared/identity';
import { cancelLock, lockSeat } from './lock.service';
import { parseSeatId, parseShowId } from './params';

const lockRouter = Router();

/**
 * POST /api/shows/:showId/seats/:seatId/lock
 *
 * 三个 400 前置（showId 非整数 / seatId 非整数 / 缺或非法 X-Client-Id）都必须在触达 DB 之前抛出；
 * Express 5 会把 async 拒绝直接交给错误中间件，所以这里不写 try/catch。
 */
lockRouter.post('/api/shows/:showId/seats/:seatId/lock', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  const seatId = parseSeatId(req.params.seatId);
  const holderId = requireClientId(req);

  const lock = await lockSeat(showId, seatId, holderId);
  res.status(201).json({ lock });
});

/**
 * DELETE /api/shows/:showId/seats/:seatId/lock
 *
 * 取消自己的持锁：与锁座同一资源路径，用 DELETE 表示「撤销这把锁」。
 * 三个 400 前置与锁座同序同口径，同样先于任何 DB 访问。
 * 成功 200（座位已回到可选）、解别人的锁 403 NOT_LOCK_HOLDER、无可取消的锁 409 SEAT_NOT_AVAILABLE。
 */
lockRouter.delete('/api/shows/:showId/seats/:seatId/lock', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  const seatId = parseSeatId(req.params.seatId);
  const holderId = requireClientId(req);

  const view = await cancelLock(showId, seatId, holderId);
  res.status(200).json(view);
});

export { lockRouter };
