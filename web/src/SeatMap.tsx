import { useMemo, type CSSProperties } from 'react';
import type { SeatStatus, SeatView } from './types';

export const STATUS_LABEL: Record<SeatStatus, string> = {
  available: '可选',
  locked: '已锁',
  sold: '已售',
};

/** 图例按固定顺序展示，避免颜色语义漂移。 */
const STATUS_ORDER: SeatStatus[] = ['available', 'locked', 'sold'];

interface SeatRow {
  label: string;
  seats: SeatView[];
}

function groupByRow(seats: SeatView[]): SeatRow[] {
  const rows = new Map<string, SeatView[]>();
  for (const seat of seats) {
    const bucket = rows.get(seat.rowLabel);
    if (bucket === undefined) {
      rows.set(seat.rowLabel, [seat]);
    } else {
      bucket.push(seat);
    }
  }
  return [...rows.entries()].map(([label, rowSeats]) => ({ label, seats: rowSeats }));
}

function maxColumn(seats: SeatView[]): number {
  return seats.reduce((max, seat) => {
    const column = Number(seat.colLabel);
    return Number.isFinite(column) && column > max ? column : max;
  }, 0);
}

interface SeatMapProps {
  seats: SeatView[];
  loading: boolean;
  /** 点可选座位触发锁座；不传则座位图保持只读（1.1 的契约不变）。 */
  onSelect?: (seat: SeatView) => void;
  /** 点「自己锁的」座位触发取消（`mine` 由服务端给出）；不传则自己的锁也保持只读。 */
  onCancel?: (seat: SeatView) => void;
  /**
   * 点「待支付订单覆盖的」座位触发去支付（`pending` 由服务端给出，Story 2.2b）。
   * 不传时这些座位保持不可点 —— 与 `onCancel` 同一条纪律：不给看起来能点却没动作的按钮。
   */
  onPay?: (seat: SeatView) => void;
  /** 正在写（锁座 / 取消）的座位：只禁用它自己，避免重复点击，也不让整张图闪 loading。 */
  pendingSeatId?: number | null;
}

/**
 * 座位图：CSS Grid 渲染。每个座位元素只挂一个状态 class
 * （seat--available / seat--locked / seat--sold），三者互斥；`is-mine` 只是附加标记，
 * 不参与状态语义，也不能写成 `seat--mine`（契约测试按 `seat--*` 前缀数状态类）。
 */
export function SeatMap({
  seats,
  loading,
  onSelect,
  onCancel,
  onPay,
  pendingSeatId = null,
}: SeatMapProps) {
  const rows = useMemo(() => groupByRow(seats), [seats]);
  const columnCount = useMemo(() => maxColumn(seats), [seats]);
  const availableCount = seats.filter((seat) => seat.status === 'available').length;
  const mineCount = seats.filter((seat) => seat.mine).length;
  const pendingCount = seats.filter((seat) => seat.pending).length;

  if (loading && seats.length === 0) {
    return <p className="seat-map__hint">座位图加载中…</p>;
  }

  if (seats.length === 0) {
    return <p className="seat-map__hint">暂无座位</p>;
  }

  return (
    <section className="seat-map" aria-label="座位图" aria-busy={loading}>
      <p className="seat-map__screen">银幕</p>

      <div
        className="seat-map__rows"
        style={{ '--col-count': columnCount } as CSSProperties}
        data-seat-map-rows=""
      >
        {rows.map((row) => (
          <div className="seat-row" key={row.label}>
            <span className="seat-row__label" aria-hidden="true">
              {row.label}
            </span>
            <div className="seat-row__seats">
              {row.seats.map((seat) => {
                const selectable = seat.status === 'available';
                // mineMark 只表示「服务端说这把锁是你的」；cancellable 还要求调用方真的接了取消，
                // 否则按钮看起来可点、点下去却没动作（比不可点更糟）。
                const mineMark = seat.status === 'locked' && seat.mine;
                const cancellable = mineMark && onCancel !== undefined;
                // 待支付订单覆盖的座位：`mine` 必为 false（订单接管时锁已置 released_at），
                // 所以它靠自己的标记变成可点，否则就是本故事要修的那个「自己的座位点不动」。
                // 与 `cancellable` 同时成立（脏数据）时优先给「去支付」：取消那一下必然 409。
                const payable = seat.status === 'locked' && seat.pending && onPay !== undefined;
                const pending = pendingSeatId === seat.id;

                return (
                  <button
                    key={seat.id}
                    type="button"
                    className={`seat seat--${seat.status}${cancellable ? ' is-mine' : ''}${seat.pending ? ' is-pending' : ''}`}
                    style={{ gridColumn: Number(seat.colLabel) || undefined }}
                    // 已锁（非本人）/已售不可点；可选座位发起锁座（1.2），自己锁的发起取消（1.4b），
                    // 待支付的座位发起去支付（2.2b）。
                    disabled={!(selectable || payable || cancellable) || pending}
                    aria-label={
                      payable
                        ? `${seat.rowLabel}${seat.colLabel} 待支付，点此继续支付`
                        : cancellable
                          ? `${seat.rowLabel}${seat.colLabel} 已锁定（你锁的），点此释放`
                          : mineMark
                            ? `${seat.rowLabel}${seat.colLabel} 已锁定（你锁的）`
                            : `${seat.rowLabel}${seat.colLabel} ${STATUS_LABEL[seat.status]}`
                    }
                    title={
                      payable
                        ? `${seat.rowLabel}${seat.colLabel} 点此继续支付`
                        : cancellable
                          ? `${seat.rowLabel}${seat.colLabel} 点此释放`
                          : undefined
                    }
                    data-seat={`${seat.rowLabel}${seat.colLabel}`}
                    data-seat-status={seat.status}
                    data-seat-mine={seat.mine ? 'true' : 'false'}
                    data-seat-pending={seat.pending ? 'true' : 'false'}
                    onClick={
                      selectable
                        ? () => onSelect?.(seat)
                        : payable
                          ? () => onPay?.(seat)
                          : cancellable
                            ? () => onCancel?.(seat)
                            : undefined
                    }
                  >
                    {seat.colLabel}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <ul className="legend">
        {STATUS_ORDER.map((status) => (
          <li className="legend__item" key={status}>
            <span className={`legend__dot legend__dot--${status}`} aria-hidden="true" />
            {STATUS_LABEL[status]}
          </li>
        ))}
      </ul>

      <p className="seat-map__summary">
        可选 {availableCount} / 共 {seats.length} 座
        {mineCount > 0
          ? ` · 你已锁 ${mineCount} 把${onCancel === undefined ? '' : '（点自己已锁的座位可释放）'}`
          : ''}
        {pendingCount > 0
          ? ` · 待支付 ${pendingCount} 个${onPay === undefined ? '' : '（点待支付的座位可继续付款）'}`
          : ''}
      </p>
    </section>
  );
}
