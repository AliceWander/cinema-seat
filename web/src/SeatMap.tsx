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
  /** 正在锁座的座位：只禁用它自己，避免重复点击，也不让整张图闪 loading。 */
  pendingSeatId?: number | null;
}

/**
 * 座位图：CSS Grid 渲染。每个座位元素只挂一个状态 class
 * （seat--available / seat--locked / seat--sold），三者互斥。
 */
export function SeatMap({ seats, loading, onSelect, pendingSeatId = null }: SeatMapProps) {
  const rows = useMemo(() => groupByRow(seats), [seats]);
  const columnCount = useMemo(() => maxColumn(seats), [seats]);
  const availableCount = seats.filter((seat) => seat.status === 'available').length;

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
                const pending = pendingSeatId === seat.id;

                return (
                  <button
                    key={seat.id}
                    type="button"
                    className={`seat seat--${seat.status}`}
                    style={{ gridColumn: Number(seat.colLabel) || undefined }}
                    // 已锁/已售不可点；可选座位发起锁座（1.2）。
                    disabled={!selectable || pending}
                    aria-label={`${seat.rowLabel}${seat.colLabel} ${STATUS_LABEL[seat.status]}`}
                    data-seat={`${seat.rowLabel}${seat.colLabel}`}
                    data-seat-status={seat.status}
                    onClick={selectable ? () => onSelect?.(seat) : undefined}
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
      </p>
    </section>
  );
}
