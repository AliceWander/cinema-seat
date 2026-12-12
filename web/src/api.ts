import type {
  CreatedOrder,
  MockGatewayResult,
  OrderListResponse,
  OrderStatus,
  PaymentSettlement,
  SeatMapResponse,
  ShowListResponse,
} from './types';

/**
 * web 侧错误码的唯一出处（与后端 `src/shared/errors.ts` 的 `ErrorCodes` 键集必须双向相等，
 * 由 `tests/error-code-contract.test.ts` 守住 —— web 不 import src/，只能靠契约测试钉住）。
 */
export const API_ERROR_CODES = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  SHOW_NOT_FOUND: 'SHOW_NOT_FOUND',
  SEAT_NOT_FOUND: 'SEAT_NOT_FOUND',
  SEAT_NOT_AVAILABLE: 'SEAT_NOT_AVAILABLE',
  // 锁座被拒（409）：该 holder 的有效锁已达上限 4（FR-5）。与座位冲突同为 409，但原因不同 ——
  // 后端的 message 已含「最多同时锁定 4 个」的完整文案，界面直接展示即可，暂不需要按码分支。
  LOCK_LIMIT_EXCEEDED: 'LOCK_LIMIT_EXCEEDED',
  // 取消锁被拒（403）：该座位不是当前 clientId 锁的。界面按「不属于当前浏览器」措辞。
  NOT_LOCK_HOLDER: 'NOT_LOCK_HOLDER',
  // 事务级并发冲突（409，可重试）：事务已回滚、状态多半没变。与 SEAT_NOT_AVAILABLE 分开，
  // 否则「稍后重试」会被显示成「座位/锁已不在」。
  CONCURRENT_CONFLICT: 'CONCURRENT_CONFLICT',
  // 下单（Story 2.1）：该座位没有「本人的有效锁」（400）—— 从没锁过 / 已取消 / 锁在别人名下。
  // 对观众只有一个出路：回去重新锁座，故界面不必区分这三者。
  NO_ACTIVE_LOCK: 'NO_ACTIVE_LOCK',
  // 下单被拒（409）：本人的锁已过期、扫描器还没回收。与 NO_ACTIVE_LOCK 分开措辞
  // （「锁已超时」而不是「没有锁」），观众才不会以为自己点错了座位。
  LOCK_EXPIRED: 'LOCK_EXPIRED',
  // 下单被拒（409）：座位当前不是 locked（脏数据兜底）。正常流程走不到。
  SEAT_NOT_LOCKED: 'SEAT_NOT_LOCKED',
  // 下单被拒（409）：本人已为该座位下过单。**错误体顶层还带 `order: { id, status, expiresAt }`**
  // （后端 AppError.details 展开），前端据此跳回支付页；P2002 兜底触发时没有该字段。
  ORDER_ALREADY_EXISTS: 'ORDER_ALREADY_EXISTS',
  // 支付（Story 2.2）：订单不存在（404）。网关发起支付时「别人的订单」也是这个码 ——
  // 前端不该据此区分「不存在」与「不是你的」。
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  // 支付回调（409）：订单已 closed 却收到 success（钱已付、座位已放走），或已 paid 却收到 fail。
  // 同向重放是幂等 200，不会落在这里；所以这个码出现即代表「状态与这笔支付相斥」，需人工介入。
  ORDER_NOT_PAYABLE: 'ORDER_NOT_PAYABLE',
  // 运营接口（Story 3.1）：缺 `X-Operator-Token` 或令牌不匹配（403）。两者同码同文案 ——
  // 前端不该（也无法）据此区分「没配令牌」与「令牌错了」。观众界面不使用该接口，仅留契约副本。
  OPERATOR_UNAUTHORIZED: 'OPERATOR_UNAUTHORIZED',
  // 运营作废（Story 3.2）：票不存在（404）。已作废不是错误 —— 它是幂等 200（`alreadyVoided`）。
  TICKET_NOT_FOUND: 'TICKET_NOT_FOUND',
  // 运营强制释放（Story 3.2）：座位上有未关单的订单（409）。先处置订单，不要释放座位。
  ORDER_HOLDS_SEAT: 'ORDER_HOLDS_SEAT',
  // 运营强制释放（Story 3.2）：座位被未过期的有效锁持着（409）。等扫描器 / 等观众取消，不算卡死。
  LOCK_NOT_EXPIRED: 'LOCK_NOT_EXPIRED',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

/** 不是后端契约的一部分：响应体不是 JSON 时的本地兜底码，故不入 API_ERROR_CODES。 */
export const LOCAL_ERROR_CODE = 'UNKNOWN';

/**
 * `ORDER_ALREADY_EXISTS` 的错误体**顶层**额外带的订单摘要（后端 `AppError.details` 展开成
 * `{ error, order }`）。其余错误体的形状仍是纯 `{ error }`，故这里只加一个可选字段。
 * 用途：刷新页面 / 重复提交后，前端靠它**立刻**找回订单 id 并跳回支付页 —— 2.6 的 `GET /api/orders`
 * 也能查到，但要再一次往返、且订单被翻页挤出首页时还得翻，摘要省掉这一步。
 */
export interface ErrorOrderSummary {
  id: number;
  status: 'pending' | 'paid' | 'closed';
  expiresAt: string;
}

interface ApiErrorBody {
  error: { code: string; message: string };
  order?: ErrorOrderSummary;
}

/**
 * 带业务错误码的 API 错误。`code` 是后端 src/shared/errors.ts 的稳定契约，
 * 前端据此分支（如 SEAT_NOT_AVAILABLE → 「已被选择」），不去解析 message 文案。
 * `order` 只在 `ORDER_ALREADY_EXISTS` 上出现（见 `ErrorOrderSummary`）。
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly order: ErrorOrderSummary | undefined;

  constructor(message: string, code: string, status: number, order?: ErrorOrderSummary) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.order = order;
  }
}

async function readError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (body.error?.code) {
      // 顶层 `order` 原样透传：只有 ORDER_ALREADY_EXISTS 有，其它错误为 undefined。
      return new ApiError(
        body.error.message ?? '请求失败',
        body.error.code,
        response.status,
        body.order,
      );
    }
  } catch {
    // 响应不是 JSON 时退回状态码描述
  }
  return new ApiError(`请求失败：HTTP ${response.status}`, LOCAL_ERROR_CODE, response.status);
}

/** 服务端接受连接却不响应时，避免「刷新中」永久悬挂。 */
const REQUEST_TIMEOUT_MS = 10_000;

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * 只在 POST 上用（下单无请求体，支付要 `{ orderId, result }`）。
   * 传对象即按 JSON 发；传 undefined 表示没有请求体 —— 不要传 `{}`，那会让服务端多解析一次空对象。
   */
  body?: unknown;
}

async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

  const hasBody = options.body !== undefined;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      signal: combined,
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    if (timeout.aborted) throw new Error(`请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒），请稍后重试`);
    throw error; // 调用方主动取消：原样抛给上层，由调用方按 aborted 判定忽略
  }

  if (!response.ok) throw await readError(response);
  return (await response.json()) as T;
}

export function fetchShows(signal?: AbortSignal): Promise<ShowListResponse> {
  return requestJson<ShowListResponse>('/api/shows', { signal });
}

/**
 * 座位图：`X-Client-Id` 是可选头（服务端据此算 `mine`）。
 * 传 null 时不带头 —— 服务端按匿名处理并正常 200，不会 400。
 */
export function fetchSeatMap(
  showId: number,
  clientId: string | null,
  signal?: AbortSignal,
): Promise<SeatMapResponse> {
  return requestJson<SeatMapResponse>(`/api/shows/${showId}/seats`, {
    headers: clientId === null ? {} : { 'X-Client-Id': clientId },
    signal,
  });
}

/** 锁座成功后的响应体：只有这把锁，座位图 DTO 不加字段（无 lockedUntil / 无倒计时）。 */
export interface LockResponse {
  lock: {
    id: number;
    seatId: number;
    expiresAt: string;
  };
}

/** 锁座：身份随 `X-Client-Id` 上送；409 会以 ApiError(code='SEAT_NOT_AVAILABLE') 抛出。 */
export function lockSeat(
  showId: number,
  seatId: number,
  clientId: string,
  signal?: AbortSignal,
): Promise<LockResponse> {
  return requestJson<LockResponse>(`/api/shows/${showId}/seats/${seatId}/lock`, {
    method: 'POST',
    headers: { 'X-Client-Id': clientId },
    signal,
  });
}

/** 取消锁成功后的响应体：只说「这个座位回到了可选」，不暴露曾由谁持有。 */
export interface CancelLockResponse {
  seat: {
    id: number;
    status: 'available';
  };
}

/**
 * 取消自己的持锁（复用 1.4 的 DELETE，不新增接口）。
 * 403 以 ApiError(code='NOT_LOCK_HOLDER') 抛出、409 以 ApiError(code='SEAT_NOT_AVAILABLE') 抛出，
 * 两种失败在取消语境下措辞不同（见 App）。
 */
export function cancelLock(
  showId: number,
  seatId: number,
  clientId: string,
  signal?: AbortSignal,
): Promise<CancelLockResponse> {
  return requestJson<CancelLockResponse>(`/api/shows/${showId}/seats/${seatId}/lock`, {
    method: 'DELETE',
    headers: { 'X-Client-Id': clientId },
    signal,
  });
}

/** 下单响应：后端 201 `{ order }`，新建订单必为 `pending`。 */
export interface CreateOrderResponse {
  order: CreatedOrder;
}

/**
 * 由持锁座位下单（复用 2.1 的接口，不新增写路径）。
 *
 * 失败码都在 `API_ERROR_CODES` 里：`NO_ACTIVE_LOCK`(400) / `LOCK_EXPIRED`(409) /
 * `SEAT_NOT_LOCKED`(409) / `ORDER_ALREADY_EXISTS`(409，错误体**顶层**带 `order` 摘要，
 * 已由 `readError` 透传到 `ApiError.order`)。
 */
export function createOrder(
  showId: number,
  seatId: number,
  clientId: string,
  signal?: AbortSignal,
): Promise<CreateOrderResponse> {
  return requestJson<CreateOrderResponse>(`/api/shows/${showId}/seats/${seatId}/orders`, {
    method: 'POST',
    headers: { 'X-Client-Id': clientId },
    signal,
  });
}

/**
 * 模拟网关发起支付（2.2 的 `POST /api/mock-gateway/pay`）。
 *
 * `result` 是「网关这次怎么判」：`success` / `fail` 会当场结算并返回新状态；
 * `timeout` **不投递回调**，订单留在 `pending`，200 返回 `{ order: { status: 'pending' } }`，
 * 之后由 2.5 的扫描关单（前端只能等，不能自己判定超时）。
 *
 * 失败码：404 `ORDER_NOT_FOUND`（不存在或不是你的，同码不泄漏存在性）、
 * 409 `ORDER_NOT_PAYABLE`（状态与本次支付相斥）、409 `CONCURRENT_CONFLICT`、400 `INVALID_ARGUMENT`。
 */
export function payWithMockGateway(
  orderId: number,
  result: MockGatewayResult,
  clientId: string,
  signal?: AbortSignal,
): Promise<PaymentSettlement> {
  return requestJson<PaymentSettlement>('/api/mock-gateway/pay', {
    method: 'POST',
    headers: { 'X-Client-Id': clientId },
    body: { orderId, result },
    signal,
  });
}

/**
 * 订单列表（2.6 的 `GET /api/orders`）。
 *
 * 支付页需要它的两个理由：① 刷新后认回那笔 `pending` 订单（2.6 没有详情接口，只能拉一页本地匹配）；
 * ② `timeout` 之后轮询「扫描器把它关了没有」。`page_size` 用 snake_case，与后端契约一致
 * （`?pageSize=2` 会被忽略，不是契约的一部分）。
 */
export function fetchOrders(
  clientId: string,
  options: { status?: OrderStatus; pageSize?: number } = {},
  signal?: AbortSignal,
): Promise<OrderListResponse> {
  const params = new URLSearchParams();
  if (options.status !== undefined) params.set('status', options.status);
  if (options.pageSize !== undefined) params.set('page_size', String(options.pageSize));
  const query = params.toString();

  return requestJson<OrderListResponse>(`/api/orders${query === '' ? '' : `?${query}`}`, {
    headers: { 'X-Client-Id': clientId },
    signal,
  });
}
