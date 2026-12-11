import { invalidArgument } from '../shared/errors';
import { isInt4Id } from '../shared/ids';

const INT4_PATTERN = /^\d{1,10}$/;

/**
 * 路径参数里的整数 id（showId / seatId 同构）：非整数字面量直接 400，不触达 DB。
 * 1.1 的 GET 与 1.2 的 POST 共用，避免两处各自解析出不一致的口径。
 *
 * 两道判定各管一件事，别合并：正则挡的是**字面量形状**（`1.5` / `-1` / `abc` / 超长串），
 * 数字范围（正整数 + int4 上限）问 `src/shared/ids.ts` —— 回调入口的 JSON 数字走同一个 `isInt4Id`，
 * 上限因此只有一个出处。
 */
function parseIdParam(raw: string | undefined, field: 'showId' | 'seatId'): number {
  if (raw === undefined || !INT4_PATTERN.test(raw)) {
    throw invalidArgument(`${field} 必须为正整数，收到：${raw ?? '(空)'}`);
  }
  const id = Number(raw);
  if (!isInt4Id(id)) {
    throw invalidArgument(`${field} 超出有效范围，收到：${raw}`);
  }
  return id;
}

export function parseShowId(raw: string | undefined): number {
  return parseIdParam(raw, 'showId');
}

export function parseSeatId(raw: string | undefined): number {
  return parseIdParam(raw, 'seatId');
}
