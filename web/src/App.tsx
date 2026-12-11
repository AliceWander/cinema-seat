import { useCallback, useEffect, useRef, useState } from 'react';
import {
  API_ERROR_CODES,
  ApiError,
  cancelLock,
  createOrder,
  fetchOrders,
  fetchSeatMap,
  fetchShows,
  lockSeat,
  payWithMockGateway,
} from './api';
import { getClientId } from './client-id';
import { PaymentPanel } from './PaymentPanel';
import { SeatMap } from './SeatMap';
import type {
  MockGatewayResult,
  OrderItem,
  OrderStatus,
  SeatMapResponse,
  SeatView,
  ShowSummary,
} from './types';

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

/**
 * 已关闭订单的成因：`closed_at` 早于 `expires_at` → 网关回 fail 当场关单；否则窗口到期被扫描关单。
 *
 * 两个值都来自后端，前端不碰本地时钟。之前这里只按「当前面板是点 timeout 打开的」猜成因，
 * 于是另一标签页点「失败」把订单关掉时，这一侧会显示「支付超时」—— 把失败说成超时，
 * 正是 spec 的 Always 里禁止的那类措辞错位。
 */
function closedReasonOf(order: OrderItem): 'fail' | 'timeout' {
  const closedAt = order.closedAt === null ? Number.NaN : Date.parse(order.closedAt);
  const expiresAt = Date.parse(order.expiresAt);
  if (Number.isNaN(closedAt) || Number.isNaN(expiresAt)) return 'timeout';
  return closedAt < expiresAt ? 'fail' : 'timeout';
}

/** 窗口到期后的关单轮询：每秒一次、最多 30 次（≥2.5 的 ≤5s 时延，留足抖动余量）。 */
const CLOSE_POLL_INTERVAL_MS = 1000;
const CLOSE_POLL_MAX_ATTEMPTS = 30;

/**
 * 支付面板的状态。
 *
 * `phase` 独立于 `order.status`：`timeout` 之后前端手里的订单仍是 `pending`，阶段要等后端说
 * `closed` 才切换 —— 面板的「已关闭」只能由服务端事实驱动（spec 的 Always）。
 */
interface PayPanelState {
  order: OrderItem;
  phase: OrderStatus;
  ticketId: number | null;
  /** `closed` 的成因：网关回 fail（当场关单）/ 窗口到期由扫描关单。 */
  closedReason: 'fail' | 'timeout' | null;
}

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

  // 2.2b：刚锁下的座位（操作条入口）与支付面板。
  const [orderSeat, setOrderSeat] = useState<SeatView | null>(null);
  const [payState, setPayState] = useState<PayPanelState | null>(null);
  const [paying, setPaying] = useState<MockGatewayResult | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  // 倒计时用的「现在」：只驱动展示，不参与任何状态判定（判定只认后端 status）。
  const [now, setNow] = useState(() => Date.now());
  // 用户是否亲手切过场次。刷新恢复时要把场次对齐到订单所在场，但不能覆盖用户的选择。
  const userPickedShow = useRef(false);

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
        // 锁完立刻给「去支付」的入口：观众此刻的下一步意图就是付钱，不该再去别处找按钮。
        setOrderSeat(seat);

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
        // 刚释放的座位不该还挂着「去支付」——那笔锁已经没了。
        setOrderSeat((current) => (current !== null && current.id === seat.id ? null : current));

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

  /**
   * 把一笔订单装进支付面板。阶段直接取后端 `status` —— 前端不猜。
   *
   * 不在这里清 `payError`：`ORDER_NOT_PAYABLE` 的处置顺序是「先报错、再重新读订单」，
   * 若打开面板顺手清错误，刚写进去的文案会被自己抹掉。
   */
  const openOrderPanel = useCallback((item: OrderItem): void => {
    setOrderSeat(null);
    setPaying(null);
    setNow(Date.now());
    setPayState({
      order: item,
      phase: item.status,
      ticketId: null,
      // closed 订单也可能被打开（409 摘要找回 / NOT_PAYABLE 恢复重读）：成因在打开时就按
      // 后端时间戳算好。轮询只在 phase=pending 时跑，救不了这条路；留 null 会被面板兜底成
      // 「支付失败」——扫描关单（真超时）的订单就被说错了，与 round 1 修的轮询路径同一类病。
      closedReason: item.status === 'closed' ? closedReasonOf(item) : null,
    });
    // 刷新恢复后面板与座位图必须指同一场；用户亲手切过场次时不抢。
    setSelectedShowId((current) => (userPickedShow.current ? current : item.showId));
  }, []);

  /** 按 id 找回订单并打开面板（2.6 没有详情接口：拉一页列表本地匹配）。 */
  const openOrderById = useCallback(
    async (orderId: number): Promise<boolean> => {
      try {
        const response = await fetchOrders(getClientId(), { pageSize: 100 });
        const item = response.items.find((row) => row.id === orderId);
        if (item === undefined) return false;
        openOrderPanel(item);
        return true;
      } catch {
        return false;
      }
    },
    [openOrderPanel],
  );

  // 刷新恢复：最近一笔 `pending` 订单 = 观众离开支付页时的现场，直接把面板放回来。
  // 只恢复 `pending`：`paid` / `closed` 是终态，把用户按回一个已结束的面板没有意义。
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const response = await fetchOrders(getClientId(), { status: 'pending', pageSize: 100 });
        if (cancelled) return;
        const pendingOrder = response.items[0];
        if (pendingOrder === undefined) return;
        setPayError(null);
        openOrderPanel(pendingOrder);
      } catch {
        // 恢复失败不影响选座：锁座、下单仍可正常走。
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [openOrderPanel]);

  /**
   * 去支付：由持锁座位下单（2.1）。成功即打开面板；409 `ORDER_ALREADY_EXISTS` 不是错误，
   * 是「你已经下过单」—— 摘要里带 id，直接把这笔订单找回来，观众的感觉是「回到支付页」。
   */
  const handleOrder = useCallback(
    async (seat: SeatView): Promise<void> => {
      if (selectedShowId === null) return;

      const myWriteId = beginSeatWrite(seat.id);
      if (myWriteId === null) return;

      const showId = selectedShowId;
      const label = `${seat.rowLabel}${seat.colLabel}`;
      const showRef =
        visibleSeatMap === null
          ? null
          : { title: visibleSeatMap.show.title, startsAt: visibleSeatMap.show.startsAt };

      const isCurrentShow = (): boolean => selectedShowIdRef.current === showId;

      try {
        const { order } = await createOrder(showId, seat.id, getClientId());
        if (!isCurrentShow()) return;

        setLockNotice(null);
        setLockError(null);
        setPayError(null);
        openOrderPanel({
          id: order.id,
          showId: order.showId,
          seatId: order.seatId,
          status: order.status,
          amountCents: order.amountCents,
          expiresAt: order.expiresAt,
          createdAt: new Date().toISOString(),
          closedAt: null,
          show: showRef,
          seat: { rowLabel: seat.rowLabel, colLabel: seat.colLabel },
        });
        // 座位图要立刻显示「待支付」（`pending` 标记由服务端算，这一拍把本地状态带到位）。
        void loadSeatMap(showId, { background: true });
      } catch (error) {
        if (!isCurrentShow()) return;

        if (error instanceof ApiError && error.code === API_ERROR_CODES.ORDER_ALREADY_EXISTS) {
          const existing = error.order;
          if (existing !== undefined && (await openOrderById(existing.id))) {
            setLockError(null);
            return;
          }
          // 矩阵原文：「摘要缺失（P2002 兜底）时提示『该座位已有订单，请刷新』」——按矩阵措辞。
          setLockError(`${label} 已有订单，请刷新页面`);
          return;
        }

        setLockNotice(null);
        if (error instanceof ApiError && error.code === API_ERROR_CODES.NO_ACTIVE_LOCK) {
          setLockError(`这把锁已失效（可能已取消或已到期），请重新选座`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.LOCK_EXPIRED) {
          setLockError(`${label} 的锁已超时，请重新选座`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.SEAT_NOT_LOCKED) {
          setLockError(`${label} 座位状态异常，请刷新后重试`);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.CONCURRENT_CONFLICT) {
          setLockError(`${label} 下单冲突，请稍后重试`);
        } else {
          setLockError(`${label} 下单失败：${errorMessage(error)}`);
        }
        void loadSeatMap(showId, { background: true });
      } finally {
        if (writeSeq.current === myWriteId) {
          pendingWriteRef.current = null;
          setPendingSeatId(null);
        }
      }
    },
    [selectedShowId, visibleSeatMap, beginSeatWrite, openOrderPanel, openOrderById, loadSeatMap],
  );

  /** 点「待支付」的座位：找回那笔订单打开面板（座位图按 id 找订单，2.6 没有详情接口）。 */
  const handlePaySeat = useCallback(
    async (seat: SeatView): Promise<void> => {
      if (selectedShowId === null) return;
      const showId = selectedShowId;
      const label = `${seat.rowLabel}${seat.colLabel}`;

      try {
        const response = await fetchOrders(getClientId(), { status: 'pending', pageSize: 100 });
        const item = response.items.find((row) => row.seatId === seat.id && row.showId === showId);
        if (item === undefined) {
          setLockError(`${label} 的待支付订单没查到，已刷新座位图`);
          void loadSeatMap(showId, { background: true });
          return;
        }
        setPayError(null);
        setLockError(null);
        openOrderPanel(item);
      } catch (error) {
        setLockError(`读取订单失败：${errorMessage(error)}`);
      }
    },
    [selectedShowId, openOrderPanel, loadSeatMap],
  );

  /**
   * 模拟网关支付。三种结果都由后端定状态，前端只跟着改面板：
   * `success` → `paid` + 票号；`fail` → `closed`；`timeout` → 订单**仍是** `pending`（不投递回调），
   * 面板继续显示倒计时，到期后由下面的轮询等 2.5 的扫描关单。
   */
  const handlePay = useCallback(
    async (result: MockGatewayResult): Promise<void> => {
      if (payState === null || paying !== null) return;

      const { order } = payState;
      setPaying(result);
      setPayError(null);

      try {
        const settlement = await payWithMockGateway(order.id, result, getClientId());
        const status = settlement.order.status;

        setPayState((current) => {
          if (current === null || current.order.id !== order.id) return current;
          return {
            ...current,
            phase: status,
            ticketId: settlement.ticket?.id ?? current.ticketId,
            closedReason:
              status === 'closed'
                ? result === 'timeout'
                  ? 'timeout'
                  : 'fail'
                : current.closedReason,
          };
        });

        if (status !== 'pending') {
          // 座位图要跟着变：`paid` → 该格 `sold`；`closed` → 该格回到 `available`。
          void loadSeatMap(order.showId, { background: true });
        }
      } catch (error) {
        if (error instanceof ApiError && error.code === API_ERROR_CODES.ORDER_NOT_FOUND) {
          // 与他人订单同码（2.2 不泄漏存在性）：不细究，退回座位图。
          setPayState(null);
          setLockError('订单不存在或已失效，已退回座位图');
          void loadSeatMap(order.showId, { background: true });
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.ORDER_NOT_PAYABLE) {
          setPayError('订单状态与本次支付相斥，已重新读取订单，请确认后再操作');
          await openOrderById(order.id);
        } else if (error instanceof ApiError && error.code === API_ERROR_CODES.CONCURRENT_CONFLICT) {
          setPayError('操作冲突，请稍后重试');
        } else if (!(error instanceof ApiError)) {
          // 网络中断 / 请求超时：请求可能已经到达后端并完成结算，**不能**断言「支付失败」。
          setPayError('网络异常，支付结果未知，请刷新页面确认订单状态');
        } else {
          setPayError(`支付失败：${errorMessage(error)}`);
        }
      } finally {
        setPaying(null);
      }
    },
    [payState, paying, loadSeatMap, openOrderById],
  );

  // 面板开着时每秒推进「现在」：只喂倒计时，不参与任何判定。
  useEffect(() => {
    if (payState === null || payState.phase !== 'pending') return;

    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [payState]);

  /**
   * 窗口到期后的关单轮询：**只问后端「关了吗」**。前端自己的时钟到点不构成「已关闭」——
   * 关单是 2.5 的扫描做的，界面抢先说关就是假一致（spec 的 Always / Design Notes）。
   * 上限 30 拍后停手并提示手动刷新，不假装成功。
   */
  useEffect(() => {
    if (payState === null || payState.phase !== 'pending') return;

    const orderId = payState.order.id;
    const deadline = Date.parse(payState.order.expiresAt);
    if (Number.isNaN(deadline)) return;

    let attempts = 0;
    const timer = window.setInterval(() => {
      if (Date.now() < deadline) return;

      attempts += 1;
      if (attempts > CLOSE_POLL_MAX_ATTEMPTS) {
        window.clearInterval(timer);
        setPayError('还没等到关单结果，请稍后手动刷新页面确认');
        return;
      }

      void (async () => {
        try {
          const response = await fetchOrders(getClientId(), { pageSize: 100 });
          const item = response.items.find((row) => row.id === orderId);
          if (item === undefined || item.status === 'pending') return;

          const reason = closedReasonOf(item);
          setPayState((current) => {
            if (current === null || current.order.id !== orderId) return current;
            return {
              order: item,
              phase: item.status,
              ticketId: current.ticketId,
              closedReason: item.status === 'closed' ? (current.closedReason ?? reason) : current.closedReason,
            };
          });
          void loadSeatMap(item.showId, { background: true });
        } catch {
          // 网络抖动：下一拍再试（上限由 attempts 兜住）。
        }
      })();
    }, CLOSE_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [payState, loadSeatMap]);

  const payRemainingSeconds =
    payState === null
      ? 0
      : Math.max(0, Math.ceil((Date.parse(payState.order.expiresAt) - now) / 1000));

  const payShowLabel =
    payState?.order.show === null || payState?.order.show === undefined
      ? '场次未知'
      : `${payState.order.show.title} · ${formatTime(payState.order.show.startsAt)}`;

  const paySeatLabel =
    payState?.order.seat === null || payState?.order.seat === undefined
      ? '座位未知'
      : `${payState.order.seat.rowLabel}${payState.order.seat.colLabel}`;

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
                userPickedShow.current = true;
                setSelectedShowId(value === '' ? null : Number(value));
                // 与场次绑定的残留一律清掉：否则页脚还显示上一场次的数据时间，
                // 上一场次没回来的写请求还会用「正在处理上一个座位」挡住新场次的第一次点击。
                setLockNotice(null);
                setLockError(null);
                setOrderSeat(null);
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

      {payState !== null ? (
        <PaymentPanel
          order={payState.order}
          phase={payState.phase}
          ticketId={payState.ticketId}
          closedReason={payState.closedReason}
          paying={paying}
          remainingSeconds={payRemainingSeconds}
          showLabel={payShowLabel}
          seatLabel={paySeatLabel}
          error={payError}
          onPay={(result) => {
            void handlePay(result);
          }}
          onDismiss={() => {
            setPayState(null);
            setPayError(null);
            // 收起面板不等于取消订单：座位仍是 `locked` + `pending`，点它还能回来继续付。
            if (selectedShowId !== null) void loadSeatMap(selectedShowId, { background: true });
          }}
        />
      ) : null}

      {payState === null && orderSeat !== null ? (
        <div className="page__notice" role="status">
          {orderSeat.rowLabel}
          {orderSeat.colLabel} 已锁定 ·{' '}
          <button
            type="button"
            className="button"
            onClick={() => {
              void handleOrder(orderSeat);
            }}
            disabled={pendingSeatId !== null}
          >
            {pendingSeatId === orderSeat.id ? '下单中…' : '去支付'}
          </button>
        </div>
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
              onPay={(seat) => {
                void handlePaySeat(seat);
              }}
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
