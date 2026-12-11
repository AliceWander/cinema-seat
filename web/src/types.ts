/** 与后端接口契约一致的前端类型（座位状态只有三态，ADR-3）。 */
export type SeatStatus = 'available' | 'locked' | 'sold';

/** 订单状态（ADR-3）：`pending` 待支付 / `paid` 已支付 / `closed` 已关闭。 */
export type OrderStatus = 'pending' | 'paid' | 'closed';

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
  /**
   * 服务端按当前 `X-Client-Id` 比对**待支付订单**得出的「这格正等你付钱」（去支付入口的依据）。
   *
   * 与 `mine` 互斥地表达两个动作：订单接管时会置位 `lock.released_at`，所以待支付的座位
   * 必然 `mine=false` —— 用 `mine` 当支付入口就等于让界面显示「他人锁定」。
   */
  pending: boolean;
}

export interface ShowListResponse {
  shows: ShowSummary[];
}

export interface SeatMapResponse {
  show: ShowSummary;
  seats: SeatView[];
}

/** 订单列表项附带的场次 / 座位最小可读信息（后端 `ShowRefView` / `SeatRefView`）。 */
export interface ShowRef {
  title: string;
  startsAt: string;
}

export interface SeatRef {
  rowLabel: string;
  colLabel: string;
}

/**
 * 订单列表项（后端 `OrderListItemView`）。
 *
 * 2.6 只提供列表、没有详情接口：支付页刷新后靠「拉一页、本地按 id 匹配」认回订单，
 * 这也解释了为什么这个类型必须带齐面板要显示的字段（金额、窗口截止、场次、座位）。
 */
export interface OrderItem {
  id: number;
  showId: number;
  seatId: number;
  status: OrderStatus;
  /** 整数分（NFR-5）：展示时除 100，禁止参与任何金额运算。 */
  amountCents: number;
  expiresAt: string;
  createdAt: string;
  closedAt: string | null;
  show: ShowRef | null;
  seat: SeatRef | null;
}

export interface OrderListResponse {
  total: number;
  page: number;
  pageSize: number;
  items: OrderItem[];
}

/** 下单响应（后端 `OrderView`）：新建订单必为 `pending`。 */
export interface CreatedOrder {
  id: number;
  showId: number;
  seatId: number;
  status: 'pending';
  amountCents: number;
  expiresAt: string;
}

/** 模拟网关的三种结果：`timeout` 表示「不投递回调」，订单留在 `pending` 由 2.5 扫描关单。 */
export type MockGatewayResult = 'success' | 'fail' | 'timeout';

/** 网关 / 回调的结算响应：成功带票号，失败只有状态。 */
export interface PaymentSettlement {
  order: { status: OrderStatus };
  ticket?: { id: number };
}
