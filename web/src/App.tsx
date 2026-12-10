import { useEffect, useState } from 'react';
import { fetchSeatMap, fetchShows } from './api';
import { SeatMap } from './SeatMap';
import type { SeatMapResponse, ShowSummary } from './types';

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const clockFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '未知错误';
}

/** startsAt 不可解析/超出 Intl 范围时降级，避免 RangeError 打白整页。 */
function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '时间未知';
  try {
    return timeFormatter.format(date);
  } catch {
    return '时间未知';
  }
}

export default function App() {
  const [shows, setShows] = useState<ShowSummary[]>([]);
  const [showsLoading, setShowsLoading] = useState(true);
  const [showsError, setShowsError] = useState<string | null>(null);

  const [selectedShowId, setSelectedShowId] = useState<number | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);

  const [seatMap, setSeatMap] = useState<SeatMapResponse | null>(null);
  // 首帧即加载态：否则 seatMap=null + loading=false 会闪一下「暂无座位」。
  const [seatMapLoading, setSeatMapLoading] = useState(true);
  const [seatMapError, setSeatMapError] = useState<string | null>(null);
  const [seatMapStale, setSeatMapStale] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<Date | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    setShowsLoading(true);
    setShowsError(null);

    fetchShows(controller.signal)
      .then((response) => {
        if (cancelled) return;
        setShows(response.shows);
        setSelectedShowId((current) => current ?? response.shows[0]?.id ?? null);
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setShowsError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setShowsLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  // 进入页面拉取一次；手动刷新用 refreshToken 触发同一条路径（不做轮询/推送）。
  useEffect(() => {
    if (selectedShowId === null) {
      setSeatMap(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    setSeatMapLoading(true);
    setSeatMapError(null);

    fetchSeatMap(selectedShowId, controller.signal)
      .then((response) => {
        if (cancelled) return;
        setSeatMap(response);
        setRefreshedAt(new Date());
        setSeatMapStale(false);
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setSeatMapError(errorMessage(error));
        // 保留旧图供参考，但标记为不可信，避免把过期数据当最新。
        setSeatMapStale(true);
      })
      .finally(() => {
        if (!cancelled) setSeatMapLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedShowId, refreshToken]);

  const visibleSeatMap = seatMap !== null && seatMap.show.id === selectedShowId ? seatMap : null;

  return (
    <div className="page">
      <header className="page__header">
        <div className="page__heading">
          <h1>选座</h1>
          <p className="page__subtitle">
            {visibleSeatMap === null
              ? '选择场次查看座位状态'
              : `${visibleSeatMap.show.title} · ${visibleSeatMap.show.screen} · ${formatTime(visibleSeatMap.show.startsAt)}（北京时间）`}
          </p>
        </div>

        <div className="page__actions">
          <label className="page__select">
            <span>场次</span>
            <select
              value={selectedShowId ?? ''}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setSelectedShowId(value === '' ? null : Number(value));
              }}
              disabled={shows.length === 0}
            >
              {shows.length === 0 ? <option value="">暂无场次</option> : null}
              {shows.map((show) => (
                <option key={show.id} value={show.id}>
                  {formatTime(show.startsAt)} · {show.title}（{show.screen}）
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            className="button"
            onClick={() => setRefreshToken((token) => token + 1)}
            disabled={selectedShowId === null || seatMapLoading}
          >
            {seatMapLoading ? '刷新中…' : '刷新座位图'}
          </button>
        </div>
      </header>

      {showsError !== null ? (
        <p className="page__error" role="alert">
          场次加载失败：{showsError}
        </p>
      ) : null}
      {seatMapError !== null ? (
        <p className="page__error" role="alert">
          座位图刷新失败：{seatMapError}
        </p>
      ) : null}

      <main className="page__main">
        {showsLoading ? <p className="seat-map__hint">场次加载中…</p> : null}
        {!showsLoading && shows.length === 0 && showsError === null ? (
          <p className="seat-map__hint">暂无场次</p>
        ) : null}
        {!showsLoading && shows.length > 0 ? (
          <>
            {seatMapStale && visibleSeatMap !== null ? (
              <p className="page__warning" role="status">
                刷新失败，下面是上次成功获取的座位图，可能已过期。
              </p>
            ) : null}
            <SeatMap seats={visibleSeatMap?.seats ?? []} loading={seatMapLoading} />
          </>
        ) : null}
      </main>

      <footer className="page__footer">
        <span>进入页面时拉取一次；状态更新请点「刷新座位图」（实时推送在 1.2 锁座之后提供）。</span>
        {refreshedAt !== null ? (
          <span>
            数据时间：{clockFormatter.format(refreshedAt)}
            {seatMapStale ? '（已过期，刷新失败）' : ''}
          </span>
        ) : null}
      </footer>
    </div>
  );
}
