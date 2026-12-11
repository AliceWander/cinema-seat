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
  /**
   * 这把有效锁是不是当前 `X-Client-Id` 的（取消入口的唯一依据）。
   * 只回答「是不是你的」，不暴露 holderId；匿名请求全 false。
   */
  mine: boolean;
  /**
   * 当前 `X-Client-Id` 是否有**待支付的订单**覆盖这个座位（支付入口的依据，Story 2.2b）。
   *
   * 与 `mine` 分开是两个动作各要一个答案：`mine=true` 才能「取消」，`pending=true` 才能
   * 「去支付」。订单接管时会置位 `lock.released_at`，所以一笔待支付订单的座位必然
   * `mine=false`（锁已归订单）—— 合成一个布尔就会产出「可取消但取消必得 409」的按钮。
   *
   * 值由调用方注入（路由层从订单域取 id 集合），座位域不认识订单语义；匿名请求全 false。
   */
  pending: boolean;
}

export interface SeatMapView {
  show: ShowSummary;
  seats: SeatView[];
}

/**
 * 座位图排序：先排号（A→H），再按座号数值（1→12）。
 * colLabel 是字符串，直接按字典序会得到 1,10,11,12,2…，所以转数值比较。
 */
function compareSeats(
  a: Pick<SeatView, 'rowLabel' | 'colLabel'>,
  b: Pick<SeatView, 'rowLabel' | 'colLabel'>,
): number {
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
 *
 * `mine` 的唯一来源是服务端：带 holderId 时**再**发一条按 holder 的查询（`select seatId`，
 * 走 `lock_holder_active_idx`），判定条件与 1.5 的「有效锁」完全一致 ——
 * `holder_id = ?` **且** `released_at IS NULL` **且** `expires_at > 应用时钟`。
 * 不允许前端用「本地记录过的 seatId 集合」推断：刷新即丢、跨标签页不一致、到期不自知。
 * 有头时固定两条 SQL（不随座位数增长），匿名时仍只有原来那一条。
 *
 * `pendingSeatIds` 由调用方（组合根）从订单域取来注入：**纯值参数，不是订单对象** ——
 * 座位域只回答「这一格要不要标成待支付」，不认识 `pending` 订单的语义，也就不产生对订单域的依赖。
 * 缺省空集（1.1 的只读契约不变，`pending` 全 false）。
 */
export async function getSeatMap(
  showId: number,
  holderId: string | null,
  pendingSeatIds: ReadonlySet<number> = new Set(),
): Promise<SeatMapView> {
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

  // 与 lockSeat 的计数、扫描器用同一个应用时钟（ADR-2）：到期但尚未回收的锁不算有效锁，
  // 界面因此不提供取消入口（点下去只会拿到 409）。
  const mineSeatIds = await findMineSeatIds(showId, holderId);

  return {
    show: {
      id: show.id,
      title: show.title,
      screen: show.screen,
      startsAt: show.startsAt.toISOString(),
    },
    seats: [...show.seats]
      .sort(compareSeats)
      .map((seat) => ({
        ...seat,
        mine: mineSeatIds.has(seat.id),
        pending: holderId === null ? false : pendingSeatIds.has(seat.id),
      })),
  };
}

/** 当前 holder 在该场次的有效锁座位集合；匿名（null）直接空集，不查库。 */
async function findMineSeatIds(showId: number, holderId: string | null): Promise<Set<number>> {
  if (holderId === null) return new Set();

  const locks = await prisma.lock.findMany({
    where: { holderId, showId, releasedAt: null, expiresAt: { gt: new Date() } },
    select: { seatId: true },
  });

  return new Set(locks.map((lock) => lock.seatId));
}
