import { Router } from 'express';
import { getSeatMap, listShows } from './seat-map.service';
import { parseShowId } from './params';

const seatMapRouter = Router();

seatMapRouter.get('/api/shows', async (_req, res) => {
  res.json(await listShows());
});

seatMapRouter.get('/api/shows/:showId/seats', async (req, res) => {
  const showId = parseShowId(req.params.showId);
  res.json(await getSeatMap(showId));
});

export { seatMapRouter };
