import { Router } from 'express';
import { requireClientId } from '../shared/identity';
import { lockSeat } from './lock.service';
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

export { lockRouter };
