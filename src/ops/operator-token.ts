import type { Request } from 'express';
import { operatorUnauthorized } from '../shared/errors';

/**
 * 运营身份的唯一闸口（Story 3.1 决策 1 / 3.2 / 3.3 复用）。
 *
 * 与观众身份（`X-Client-Id`）是**两套**：观众身份是「同一浏览器、不防伪造」，而运营接口的返回
 * 含全量 `holderId`、全库对账明细，拿它当运营闸等于把观众接口变成全量泄漏面。所以这里不复用
 * `src/shared/identity.ts` 的任何函数，令牌只从请求头取、与 `config.operatorToken` 全等比对。
 *
 * 无令牌与错令牌走同一个 `operatorUnauthorized()`：响应体与文案逐字节一致，不泄漏「令牌存在性」。
 * 用普通全等而不是常量时间比较：单影院内网演示口径（3.1 决策 3 的裁定），不为此引入时序防护的复杂度。
 *
 * Story 3.3 把它从 `locks.routes.ts` 提出来：两个运营路由共用同一道闸，避免「改了一处忘了另一处」
 * 让两者对「什么算运营」产生分歧。行为不变。
 *
 * Story 3.2 起四条运营路由（`/locks`、`/reconcile`、强制释放、作废）统一挂在
 * `src/ops/ops.routes.ts` 的同一个 `createOpsRouter` 上，闸只有一个调用点。
 */
export const OPERATOR_TOKEN_HEADER = 'X-Operator-Token';

export function requireOperator(req: Request, operatorToken: string): void {
  if (req.get(OPERATOR_TOKEN_HEADER) !== operatorToken) throw operatorUnauthorized();
}
