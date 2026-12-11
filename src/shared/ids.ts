/**
 * 数据库主键 id 的有效范围：**一个定义，两个入口共用**。
 *
 * 两个入口的来源完全不同，但「什么值在库里可能存在」只能有一个答案：
 * - 路径参数（`src/seat/params.ts`）：字符串字面量，先按 `/^\d{1,10}$/` 挡掉 `1.5` / `abc`，再转数字；
 * - 请求体（`src/order/payment.routes.ts`）：JSON 数字，不做 `Number(...)` 宽容转换。
 *
 * 上限曾经被抄成两份 `MAX_INT4 = 2_147_483_647`（注释还写着「与 params.ts 同口径」）——
 * 抄一份就有一次分叉的机会，改动只落一边时「超界即 400」会在一个入口静默变成 500
 * （int4 溢出触达 DB 报 P2033 之类）。这里收成唯一出处，两处只保留「怎么得到数字」的差异。
 */
export const MAX_INT4 = 2_147_483_647;

/**
 * 是不是一个「库里可能存在」的主键：正整数、安全整数、不超 int4。
 *
 * `Number.isSafeInteger` 与 int4 上限不是重复：前者挡 `1e21` 这类能通过「是整数」但已在
 * 双精度里失真的值（`2**53` 之后 `+1` 不再变化），后者挡「整数但库里不存在」的溢出值。
 */
export function isInt4Id(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_INT4
  );
}
