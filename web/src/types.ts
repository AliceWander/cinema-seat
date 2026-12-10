/** 与后端接口契约一致的前端类型（座位状态只有三态，ADR-3）。 */
export type SeatStatus = 'available' | 'locked' | 'sold';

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

export interface ShowListResponse {
  shows: ShowSummary[];
}

export interface SeatMapResponse {
  show: ShowSummary;
  seats: SeatView[];
}
