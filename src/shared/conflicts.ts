import { Prisma } from '../generated/prisma/client';

/**
 * 事务级并发 / 容量冲突的识别（跨域共用：座位域的锁座 / 取消，订单域的下单）。
 *
 * 三个结构化码：P2034（写冲突 / 死锁）、P2028（事务超时）、P2024（连接池等待超时）。
 * 另加两条非结构化识别：SQLSTATE `57014`（被 `statement_timeout` 取消，驱动包成 P2039；
 * 走裸 SQL 时是 P2010，SQLSTATE 落在 `meta` 里），与 `40P01`（死锁，驱动包成 P2010）。
 * 结构化码没命中时**不直接否定**，退回文案匹配 —— 驱动把 SQLSTATE 塞在 message / meta 里时仍能识别。
 *
 * 只做识别，不做映射：调用方各自把命中的错误翻成 409 `CONCURRENT_CONFLICT` 并打一条带函数名的
 * warn（`concurrentConflict` 在 `errors.ts`）。这样日志里能看出是哪条路径撞的，
 * 而「哪些码算可重试」只有一份口径。
 */
const RETRYABLE_CONFLICT_CODES = new Set(['P2034', 'P2028', 'P2024']);

/**
 * 语句被 `statement_timeout` 取消（SQLSTATE `57014`）：事务已中止，但**重试是安全动作**
 * （与事务超时同一性质）。只有真正把 `statement_timeout` 写进事务的路径才会产生它
 * （`order-sweeper`、`settlePayment`）。驱动把 SQLSTATE 放在 `meta` 里（裸查询是 P2010，
 * 引擎错误是 P2039），故按 `meta` 的 JSON 文本匹配 —— 结构化码拦不住这一层。
 */
function isStatementCancelled(error: unknown): boolean {
  const meta =
    error instanceof Prisma.PrismaClientKnownRequestError ? JSON.stringify(error.meta ?? {}) : '';
  return meta.includes('57014');
}

export function isRetryableConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && RETRYABLE_CONFLICT_CODES.has(error.code)) {
    return true;
  }
  if (isStatementCancelled(error)) return true;
  const message = error instanceof Error ? error.message : '';
  return message.includes('40P01') || message.includes('deadlock detected');
}
