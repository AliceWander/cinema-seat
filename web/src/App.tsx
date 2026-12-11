import { useCallback, useEffect, useRef, useState } from 'react';
import {
  API_ERROR_CODES,
  ApiError,
  cancelLock,
  fetchSeatMap,
  fetchShows,
  lockSeat,
} from './api';
import { getClientId } from './client-id';
import { SeatMap } from './SeatMap';
import type { SeatMapResponse, SeatView, ShowSummary } from './types';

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

/**
 * 轮询周期。只是「别人锁了座，我这边多久看到」的新鲜度参数，不是业务 TTL：
 * 页面对 `visibilityState === 'visible'` 才轮询，后台标签页不跑。
 */
const POLL_INTERVAL_MS = 1000;

/**
 * 同一 clientId 的有效锁上限，与后端 `config.maxLocksPerHolder` 对齐（FR-5）。
 * web 不 import src/，这里只用于文案里的数字；换成别的值不会改变后端的判定。
 */
const MAX_LOCKS_PER_HOLDER = 4;

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return `${error.message}（${error.code}）`;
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

  const [seatMap, setSeatMap] = useState<SeatMapResponse | null>(null);
  // 首帧即加载态：否则 seatMap=null + loading=false 会闪一下「暂无座位」。
  const [seatMapLoading, setSeatMapLoading] = useState(true);
  const [seatMapError, setSeatMapError] = useState<string | null>(null);
  const [seatMapStale, setSeatMapStale] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<Date | null>(null);

  // 写操作（锁座 / 取消）的统一在途标记：同一时刻只允许一个写请求，两个动作共用这把闸。
  const [pendingSeatId, setPendingSeatId] = useState<number | null>(null);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [lockError, setLockError] = useState<string | null>(null);

  // 每次读数自增；只有最新一次的响应可以落到 state（切场次 / 手动刷新 / 轮询会互相追尾）。
  const requestSeq = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const foregroundInFlight = useRef(false);
  const backgroundInFlight = useRef(false);
  // 异步回调里拿「此刻在看哪个场次」，不能用闭包里的旧 selectedShowId。
  const selectedShowIdRef = useRef<number | null>(null);
  // 写请求序号 + 当前在途写请求的序号：收尾时按序号比对，而不是按场次 id 比对。
  // 只比场次会被 A→B→A 骗过（旧请求回来时场次 id 又和对上了），误清新写的在途标记。
  const writeSeq = useRef(0);
  const pendingWriteRef = useRef<number | null>(null);

  useEffect(() => {
    selectedShowIdRef.current = selectedShowId;
  }, [selectedShowId]);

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

  /**
   * 座位图读取的唯一入口：前台（首屏 / 手动刷新）与后台（轮询）共用同一个读接口。
   * background=true 时绝不置 loading、绝不写错误条 —— 否则每秒轮询会让 UI 一直闪。
   */
  const loadSeatMap = useCallback(
    async (showId: number, options: { background?: boolean } = {}): Promise<void> => {
      const background = options.background === true;

      if (background) {
        // 前台请求优先，轮询让路；上一拍轮询还没回就跳过本拍。
        // 关键：**不 abort 在途请求** —— 服务端响应 ≥1s 时，每拍都取消上一拍会让座位图永不更新，
        // 而且被取消的那一次连「已过期」都不会标。
        if (foregroundInFlight.current || backgroundInFlight.current) return;
        backgroundInFlight.current = true;
      } else {
        foregroundInFlight.current = true;
        // 手动的前台请求可以抢占在途的轮询（它自己会因 abort 静默退出）。
        inFlight.current?.abort();
        // 被抢占的那一拍不会再走「当前这次」的清理，标记必须在这里交接掉。
        backgroundInFlight.current = false;
      }

      requestSeq.current += 1;
      const seq = requestSeq.current;
      const controller = new AbortController();
      inFlight.current = controller;

      if (!background) {
        setSeatMapLoading(true);
        setSeatMapError(null);
      }

      try {
        const response = await fetchSeatMap(showId, getClientId(), controller.signal);
        if (seq !== requestSeq.current) return;
        setSeatMap(response);
        setRefreshedAt(new Date());
        setSeatMapStale(false);
        // 成功即证明数据是新的：连带清掉上一次（可能是前台）失败留下的错误条。
        setSeatMapError(null);
      } catch (error) {
        // 被更新的请求取代、或调用方主动取消：静默丢弃。
        if (controller.signal.aborted || seq !== requestSeq.current) return;
        // 后台失败只标「数据已过期」：不弹错误条、不置 loading（spec 的 Always 约束）。
        setSeatMapStale(true);
        if (!background) setSeatMapError(errorMessage(error));
      } finally {
        if (background) {
          // 只有「仍是当前这次」时才放手：被抢占时标记已由抢占方交接，别把新的一拍误标成空闲。
          if (inFlight.current === controller) backgroundInFlight.current = false;
        } else if (seq === requestSeq.current) {
          foregroundInFlight.current = false;
          setSeatMapLoading(false);
        }
      }
    },
    [],
  );

  // 进入页面 / 切场次拉取一次（1.1 的行为不变）。
  useEffect(() => {
    if (selectedShowId === null) {
      setSeatMap(null);
      return;
    }

    void loadSeatMap(selectedShowId);

    return () => {
      inFlight.current?.abort();
    };
  }, [selectedShowId, loadSeatMap]);

  // 页面可见时每秒轮询同一读接口；后台标签页不跑，可见性变化后下一拍自动恢复。
  useEffect(() => {
    if (selectedShowId === null) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void loadSeatMap(selectedShowId, { background: true });
    }, POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [selectedShowId, loadSeatMap]);

  const visibleSeatMap = seatMap !== null && seatMap.show.id === selectedShowId ? seatMap : null;

  /**
   * 写操作的统一在途闸：锁座与取消都先过这里。返回本次写请求的序号（null = 被挡下）。
   *
   * 判在途读 **ref** 而不是 state：`setPendingSeatId` 要到下一次渲染才生效，
   * 同一 tick 里的两次点击若都读 state 会双双放行；ref 是同步写入的，第二下必然被挡。
   */
  const beginSeatWrite = useCallback((seatId: number): number | null => {
    if (pendingWriteRef.current !== null) {
      setLockNotice('正在处理上一个座位，请稍候…');
      return null;
    }
    writeSeq.current += 1;
    pendingWriteRef.current = writeSeq.current;
    setPendingSeatId(seatId);
    setLockNotice(null);
    setLockError(null);
    return writeSeq.current;
  }, []);

  /**
   * 写操作成功后作废在途读：早于本次写入发出的轮询响应若落在成功后本地更新之后，
   * 会把座位覆盖回旧值（锁座被打回 available、取消被打回 locked）。
   * 与 1.2 的 requestSeq / inFlight 是同一套守卫，不另造第二套。
   */
  const invalidateInFlightReads = useCallback((): void => {
    requestSeq.current += 1;
    inFlight.current?.abort();
    inFlight.current = null;
    foregroundInFlight.current = false;
    backgroundInFlight.current = false;
    setSeatMapLoading(false);
  }, []);

  const handleSelectSeat = useCallback(
    async (seat: SeatView): Promise<void> => {
      if (selectedShowId === null) return;

      // 上一把锁 / 上一次取消还在途：不静默，也不发第二个写请求。
      const myWriteId = beginSeatWrite(seat.id);
      if (myWriteId === null) return;

      const showId = selectedShowId;
      const label = `${seat.rowLabel}${seat.colLabel}`;

      // 请求在途时切了场次：回来的结果属于旧场次，一律丢弃，不能写进旧场次的提示条。
      const isCurrentShow = (): boolean => selectedShowIdRef.current === showId;

      try {
        await lockSeat(showId, seat.id, getClientId());
        if (!isCurrentShow()) return;

        invalidateInFlightReads();

        // 成功后立即更新本地状态（不等下一拍轮询）：点击者马上看到「这个座位是我的」，
        // 且 mine 标记同步为 true，这样在下一次刷新前也能点它取消。
        setSeatMap((current) =>
          current === null || current.show.id !== showId
            ? current
            : {
                ...current,
                seats: current.seats.map((item) =>
                  item.id === seat.id
                    ? { ...item, status: 'locked' as const, mine: true }
                    : item,
                ),
              },
        );
        setLockNotice(`已锁定 ${label}`);

        // 再拉一拍后台刷新，与库对齐（这拍的 seq 比被作废的那次新，能正常落地）。
        void loadSeatMap(showId, { background: true });
      } catch (error) {
        if (!isCurrentShow()) return;

        // 请求已结束：不能再留着「正在处理上一个座位…」——那是只在途时才成立的话。
        setLockNotice(null);
        if (error instanceof ApiError && error.code === API_ERROR_CODES.SEAT_NOT_AVAILABLE) {
          // 409：座位已被别人先锁，或已售 —— 必须说清是「已被选择」，不能静默。
          setLockError(`${label} 已被选择，请换一个座位`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.LOCK_LIMIT_EXCEEDED) {
          // 409 但原因不是座位：本人名额已满。文案不点名座位（换哪个都锁不上），给出唯一可执行的动作 —— 释放一把。
          setLockError(`你已锁定 ${MAX_LOCKS_PER_HOLDER} 个座位，请先释放一个已锁的座位`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.CONCURRENT_CONFLICT) {
          // 409 且事务已回滚：锁多半没立起来、状态也没变，重试即可（不是「座位被抢」）。
          setLockError(`${label} 操作冲突，请稍后重试`);
        } else {
          setLockError(`${label} 锁座失败：${errorMessage(error)}`);
        }
        // 失败后拉一次最新座位图，让座位按库里的事实（已锁 / 已售）显示。
        void loadSeatMap(showId, { background: true });
      } finally {
        // #69：只清「自己那一笔」的在途标记。按序号比对，A→B→A 时旧请求也不会清掉新写请求。
        if (writeSeq.current === myWriteId) {
          pendingWriteRef.current = null;
          setPendingSeatId(null);
        }
      }
    },
    [selectedShowId, beginSeatWrite, invalidateInFlightReads, loadSeatMap],
  );

  /**
   * 取消自己的持锁（复用 1.4 的 `DELETE .../lock`，不新增接口）。
   * 成功 = 账本释放 + `locked → available` 都成立（后端保证）；成功后立即把该座位更新为
   * available，再拉一拍后台刷新对齐，别人下一拍轮询就能锁到这个座位。
   * 失败文案与锁座分开措辞：403 是「不属于当前浏览器」，409 是「这把锁已不在」。
   */
  const handleCancelSeat = useCallback(
    async (seat: SeatView): Promise<void> => {
      if (selectedShowId === null) return;

      const myWriteId = beginSeatWrite(seat.id);
      if (myWriteId === null) return;

      const showId = selectedShowId;
      const label = `${seat.rowLabel}${seat.colLabel}`;
      const isCurrentShow = (): boolean => selectedShowIdRef.current === showId;

      try {
        await cancelLock(showId, seat.id, getClientId());
        if (!isCurrentShow()) return;

        invalidateInFlightReads();

        // 成功后立即更新本地状态（不等下一拍轮询）：座位马上可点（与锁座路径对称）。
        setSeatMap((current) =>
          current === null || current.show.id !== showId
            ? current
            : {
                ...current,
                seats: current.seats.map((item) =>
                  item.id === seat.id
                    ? { ...item, status: 'available' as const, mine: false }
                    : item,
                ),
              },
        );
        setLockNotice(`已释放 ${label}`);

        void loadSeatMap(showId, { background: true });
      } catch (error) {
        if (!isCurrentShow()) return;

        setLockNotice(null);
        if (error instanceof ApiError && error.code === API_ERROR_CODES.NOT_LOCK_HOLDER) {
          // 403：这把锁挂在别人名下（串用 / 伪造 clientId）。不暴露是谁锁的。
          setLockError(`${label} 的锁不属于当前浏览器，无法释放`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.SEAT_NOT_AVAILABLE) {
          // 409 在取消语境下不是「座位被抢」，而是「没得取消」：已到期被扫描器回收，
          // 或被另一个标签页先取消了。不提示成错误态该有的「已被选择」。
          setLockError(`${label} 的锁已不在（可能已到期或被其他标签页取消）`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.CONCURRENT_CONFLICT) {
          // 409 可重试：事务已回滚，锁很可能还在自己名下 —— 不能说成「锁已不在」。
          setLockError(`${label} 操作冲突，这把锁可能仍在，请稍后重试并刷新`);
        } else {
          setLockError(`${label} 取消锁失败：${errorMessage(error)}`);
        }
        void loadSeatMap(showId, { background: true });
      } finally {
        if (writeSeq.current === myWriteId) {
          pendingWriteRef.current = null;
          setPendingSeatId(null);
        }
      }
    },
    [selectedShowId, beginSeatWrite, invalidateInFlightReads, loadSeatMap],
  );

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
                // 与场次绑定的残留一律清掉：否则页脚还显示上一场次的数据时间，
                // 上一场次没回来的写请求还会用「正在处理上一个座位」挡住新场次的第一次点击。
                setLockNotice(null);
                setLockError(null);
                setSeatMapStale(false);
                setRefreshedAt(null);
                // 作废旧的在途写序号：旧请求收尾时 `writeSeq.current === myWriteId` 不再成立，
                // 于是它既不清新场次的在途标记，也不会在 A→B→A 时误认领新请求。
                writeSeq.current += 1;
                pendingWriteRef.current = null;
                setPendingSeatId(null);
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
            onClick={() => {
              if (selectedShowId !== null) void loadSeatMap(selectedShowId);
            }}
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
      {lockError !== null ? (
        <p className="page__error" role="alert">
          {lockError}
        </p>
      ) : null}
      {lockNotice !== null ? (
        <p className="page__notice" role="status">
          {lockNotice}
        </p>
      ) : null}

      <main className="page__main">
        {showsLoading ? <p className="seat-map__hint">场次加载中…</p> : null}
        {!showsLoading && shows.length === 0 && showsError === null ? (
          <p className="seat-map__hint">暂无场次</p>
        ) : null}
        {!showsLoading && shows.length > 0 ? (
          <>
            {seatMapError !== null && visibleSeatMap !== null ? (
              <p className="page__warning" role="status">
                刷新失败，下面是上次成功获取的座位图，可能已过期。
              </p>
            ) : null}
            <SeatMap
              seats={visibleSeatMap?.seats ?? []}
              loading={seatMapLoading}
              onSelect={handleSelectSeat}
              onCancel={handleCancelSeat}
              pendingSeatId={pendingSeatId}
            />
          </>
        ) : null}
      </main>

      <footer className="page__footer">
        <span>
          点可选座位即锁定；点自己已锁的座位可释放；页面可见时每秒自动刷新座位状态，也可手动刷新。
        </span>
        {refreshedAt !== null ? (
          <span>
            数据时间：{clockFormatter.format(refreshedAt)}
            {seatMapStale ? '（已过期，等待下次刷新成功）' : ''}
          </span>
        ) : null}
      </footer>
    </div>
  );
}
