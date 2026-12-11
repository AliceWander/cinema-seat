import type { SeatMapResponse, ShowListResponse } from './types';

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
  // 取消锁被拒（403）：该座位不是当前 clientId 锁的。本次只加后端接口，界面尚未使用该码。
  NOT_LOCK_HOLDER: 'NOT_LOCK_HOLDER',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

/** 不是后端契约的一部分：响应体不是 JSON 时的本地兜底码，故不入 API_ERROR_CODES。 */
export const LOCAL_ERROR_CODE = 'UNKNOWN';

interface ApiErrorBody {
  error: { code: string; message: string };
}

/**
 * 带业务错误码的 API 错误。`code` 是后端 src/shared/errors.ts 的稳定契约，
 * 前端据此分支（如 SEAT_NOT_AVAILABLE → 「已被选择」），不去解析 message 文案。
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

async function readError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (body.error?.code) {
      return new ApiError(body.error.message ?? '请求失败', body.error.code, response.status);
    }
  } catch {
    // 响应不是 JSON 时退回状态码描述
  }
  return new ApiError(`请求失败：HTTP ${response.status}`, LOCAL_ERROR_CODE, response.status);
}

/** 服务端接受连接却不响应时，避免「刷新中」永久悬挂。 */
const REQUEST_TIMEOUT_MS = 10_000;

interface RequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      signal: combined,
      headers: { Accept: 'application/json', ...options.headers },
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

export function fetchSeatMap(showId: number, signal?: AbortSignal): Promise<SeatMapResponse> {
  return requestJson<SeatMapResponse>(`/api/shows/${showId}/seats`, { signal });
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
