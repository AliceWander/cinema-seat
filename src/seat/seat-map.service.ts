import type { SeatStatus } from '../generated/prisma/enums';
import { prisma } from '../shared/db';
import { showNotFound } from '../shared/errors';

export interface ShowSummary {
  id: number;
  title: string;
  screen: string;
  startsAt: string;
}

export interface SeatView {
  id: number;
  rowLabel: string;
  colLabel: string;
  status: SeatStatus;
}

export interface SeatMapView {
  show: ShowSummary;
  seats: SeatView[];
}

/**
 * 座位图排序：先排号（A→H），再按座号数值（1→12）。
 * colLabel 是字符串，直接按字典序会得到 1,10,11,12,2…，所以转数值比较。
 */
function compareSeats(a: SeatView, b: SeatView): number {
  if (a.rowLabel !== b.rowLabel) return a.rowLabel < b.rowLabel ? -1 : 1;
  const delta = Number(a.colLabel) - Number(b.colLabel);
  if (Number.isFinite(delta) && delta !== 0) return delta;
  return a.colLabel.localeCompare(b.colLabel);
}

/** 列场次：开场时间升序。 */
export async function listShows(): Promise<{ shows: ShowSummary[] }> {
  const shows = await prisma.show.findMany({
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    select: { id: true, title: true, screen: true, startsAt: true },
  });

  return {
    shows: shows.map((show) => ({
      id: show.id,
      title: show.title,
      screen: show.screen,
      startsAt: show.startsAt.toISOString(),
    })),
  };
}

/**
 * 座位图：单次聚合查询（findUnique + include）返回整场座位，禁止逐座位查询（N+1）。
 * 状态直接取 seat.status，不用锁/票记录反推（ADR-3）。
 */
export async function getSeatMap(showId: number): Promise<SeatMapView> {
  const show = await prisma.show.findUnique({
    where: { id: showId },
    select: {
      id: true,
      title: true,
      screen: true,
      startsAt: true,
      seats: {
        select: { id: true, rowLabel: true, colLabel: true, status: true },
      },
    },
  });

  if (show === null) throw showNotFound(showId);

  return {
    show: {
      id: show.id,
      title: show.title,
      screen: show.screen,
      startsAt: show.startsAt.toISOString(),
    },
    seats: [...show.seats].sort(compareSeats),
  };
}
