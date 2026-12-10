import { Router } from 'express';
import { invalidArgument } from '../shared/errors';
import { getSeatMap, listShows } from './seat-map.service';

const seatMapRouter = Router();

/** PostgreSQL int4 上限：超出即不存在，无需触达 DB。 */
const MAX_INT4 = 2_147_483_647;
const SHOW_ID_PATTERN = /^\d{1,10}$/;

/** showId 必须是正整数（十进制字面量）：非整数直接 400，不触达 DB。 */
function parseShowId(raw: string | undefined): number {
  if (raw === undefined || !SHOW_ID_PATTERN.test(raw)) {
    throw invalidArgument(`showId 必须为正整数，收到：${raw ?? '(空)'}`);
  }
  const showId = Number(raw);
  if (!Number.isSafeInteger(showId) || showId <= 0 || showId > MAX_INT4) {
    throw invalidArgument(`showId 超出有效范围，收到：${raw}`);
  }
  return showId;
}

seatMapRouter.get('/api/shows', async (_req, res) => {
  res.json(await listShows());
});

seatMapRouter.get('/api/shows/:showId/seats', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  res.json(await getSeatMap(showId));
});

export { seatMapRouter };
