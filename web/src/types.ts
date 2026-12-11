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
  /**
   * 服务端按当前 `X-Client-Id` 比对有效锁得出的「是不是你锁的」（取消入口的唯一依据）。
   * 前端不得用本地记录推断；匿名请求由服务端保证全 false。
   */
  mine: boolean;
}

export interface ShowListResponse {
  shows: ShowSummary[];
}

export interface SeatMapResponse {
  show: ShowSummary;
  seats: SeatView[];
}
