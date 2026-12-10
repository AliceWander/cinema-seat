import type { SeatMapResponse, ShowListResponse } from './types';

interface ApiErrorBody {
  error: { code: string; message: string };
}

async function readError(response: Response): Promise<Error> {
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (body.error?.message) return new Error(`${body.error.message}（${body.error.code}）`);
  } catch {
    // 响应不是 JSON 时退回状态码描述
  }
  return new Error(`请求失败：HTTP ${response.status}`);
}

/** 服务端接受连接却不响应时，避免「刷新中」永久悬挂。 */
const REQUEST_TIMEOUT_MS = 10_000;

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);

  let response: Response;
  try {
    response = await fetch(url, { signal: combined, headers: { Accept: 'application/json' } });
  } catch (error) {
    if (timeout.aborted) throw new Error(`请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒），请稍后重试`);
    throw error; // 调用方主动取消：原样抛给上层，由调用方按 aborted 判定忽略
  }

  if (!response.ok) throw await readError(response);
  return (await response.json()) as T;
}

export function fetchShows(signal?: AbortSignal): Promise<ShowListResponse> {
  return getJson<ShowListResponse>('/api/shows', signal);
}

export function fetchSeatMap(showId: number, signal?: AbortSignal): Promise<SeatMapResponse> {
  return getJson<SeatMapResponse>(`/api/shows/${showId}/seats`, signal);
}
