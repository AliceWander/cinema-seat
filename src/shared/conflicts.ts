import { Prisma } from '../generated/prisma/client';

/**
 * 事务级并发 / 容量冲突的识别（跨域共用：座位域的锁座 / 取消，订单域的下单）。
 *
 * 三个结构化码：P2034（写冲突 / 死锁）、P2028（事务超时）、P2024（连接池等待超时）。
 * 结构化码没命中时**不直接否定**，退回文案匹配 —— 驱动把 SQLSTATE 塞在 message 里
 * （如 `P2010` 包裹的 `40P01 deadlock detected`）时仍能识别。
 *
 * 只做识别，不做映射：调用方各自把命中的错误翻成 409 `CONCURRENT_CONFLICT` 并打一条带函数名的
 * warn（`concurrentConflict` 在 `errors.ts`）。这样日志里能看出是哪条路径撞的，
 * 而「哪些码算可重试」只有一份口径。
 */
const RETRYABLE_CONFLICT_CODES = new Set(['P2034', 'P2028', 'P2024']);

export function isRetryableConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && RETRYABLE_CONFLICT_CODES.has(error.code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : '';
  return message.includes('40P01') || message.includes('deadlock detected');
}
