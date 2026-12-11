import { invalidArgument } from './errors';

/**
 * 分页参数的唯一解析出处（Story 2.6 / FR-11）。
 *
 * **为什么常量放这里而不是 `config.ts`。** `config.ts` 是**部署可调**的运行参数（TTL、扫描周期、
 * 支付窗口）；`20` / `100` 是**接口契约** —— 跟着部署漂移就成了同一份 API 在不同环境行为不同。
 * 改它们等同破坏契约，应当走 PR 而不是改环境变量。
 *
 * **为什么超限是 400 而不是钳到 100。** 调用方要 500 条、系统给 100 条且不吭声，分页总数就永远
 * 对不上，而它看起来「正常工作」；静默钳制会让错误沉进日志里（`decision-log.md` 的教训）。
 */
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export interface Pagination {
  page: number;
  pageSize: number;
  skip: number;
  take: number;
}

/**
 * 正整数**字面量**判定：`Number()` 的宽容转换在这里是危险的 —— `Number('')` 是 0、
 * `Number(' 1')` 是 1、`Number('0x10')` 是 16，全都会把「参数写错」变成一次合法查询。
 * 所以先过正则（只认十进制数字），再转数字做范围判定。`page=1.5` / `page=-1` / `page=abc` /
 * `page=` 在正则这一关就被挡下，`page=0` 落在范围判定。
 */
const DIGITS = /^\d+$/;

function parsePositiveInt(raw: unknown, field: 'page' | 'page_size'): number | undefined {
  if (raw === undefined) return undefined;

  // 重复参数（`?page=1&page=2`）在 Express 里是数组，非字符串一律拒 —— 取第一个等于替调用方猜。
  if (typeof raw !== 'string' || !DIGITS.test(raw)) {
    // raw 是字符串或字符串数组（重复参数），`JSON.stringify` 永远给得出内容，不需要空值兜底。
    throw invalidArgument(`${field} 必须为正整数，收到：${JSON.stringify(raw)}`);
  }

  const value = Number(raw);
  // `Number.isSafeInteger` 同时挡掉位数过长的串（超出双精度精确表示后 +1 不再变化）。
  if (!Number.isSafeInteger(value) || value < 1) {
    throw invalidArgument(`${field} 必须为正整数，收到：${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * `?page` / `?page_size` → `{ page, pageSize, skip, take }`，缺省 1 / 20。
 * 非法即 400（`INVALID_ARGUMENT`），且调用方必须在触达 DB 之前调用（spec 的 I/O 矩阵要求
 * 「越界分页参数不触达 DB」）。
 *
 * 不做 `page` 上界钳制：`page=99`（只有 3 条）是合法查询，返回空列表 + 真实的 `total`——
 * 越界是调用方的事，不是错误。
 */
export function parsePagination(query: Record<string, unknown>): Pagination {
  const page = parsePositiveInt(query.page, 'page') ?? 1;
  const pageSize = parsePositiveInt(query.page_size, 'page_size') ?? DEFAULT_PAGE_SIZE;

  if (pageSize > MAX_PAGE_SIZE) {
    throw invalidArgument(`page_size 不能超过 ${MAX_PAGE_SIZE}，收到：${pageSize}`);
  }

  const skip = (page - 1) * pageSize;
  // 极端的 `page` 会让偏移量超出安全整数范围（Prisma 会拿到一个失真的 offset），提前拒。
  if (!Number.isSafeInteger(skip)) {
    throw invalidArgument(`page 过大，无法计算偏移量，收到：${page}`);
  }

  return { page, pageSize, skip, take: pageSize };
}
