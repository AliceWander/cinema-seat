import { Router } from 'express';
import { optionalClientId } from '../shared/identity';
import { getSeatMap, listShows } from './seat-map.service';
import { parseShowId } from './params';

const seatMapRouter = Router();

seatMapRouter.get('/api/shows', async (_req, res) => {
  res.json(await listShows());
});

/**
 * `X-Client-Id` 是可选头：缺头 / 非法头按匿名处理（`mine` 全 false）并返回 200，绝不 400 ——
 * 这是 1.1 的公开只读接口，加可选头不能让它变成会拒绝请求的接口。
 */
seatMapRouter.get('/api/shows/:showId/seats', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  // 响应随 `X-Client-Id` 变化（`mine`）：任何共享缓存都可能把 A 的视图发给匿名者 / 另一个 holder，
  // 因此这条必须禁缓存。只加在这一条：`/api/shows` 的响应与身份无关，保持默认。
  res.set('Cache-Control', 'no-store');
  res.json(await getSeatMap(showId, optionalClientId(req)));
});

export { seatMapRouter };
