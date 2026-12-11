import { invalidArgument } from '../shared/errors';

/** PostgreSQL int4 上限：超出即不存在，无需触达 DB。 */
const MAX_INT4 = 2_147_483_647;
const INT4_PATTERN = /^\d{1,10}$/;

/**
 * 路径参数里的整数 id（showId / seatId 同构）：非整数字面量直接 400，不触达 DB。
 * 1.1 的 GET 与 1.2 的 POST 共用，避免两处各自解析出不一致的口径。
 */
function parseIdParam(raw: string | undefined, field: 'showId' | 'seatId'): number {
  if (raw === undefined || !INT4_PATTERN.test(raw)) {
    throw invalidArgument(`${field} 必须为正整数，收到：${raw ?? '(空)'}`);
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_INT4) {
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
