import { Router } from 'express';
import { requireClientId } from '../shared/identity';
import { invalidArgument } from '../shared/errors';
import { chargeMockGateway, type MockGatewayResult } from './payment.gateway';
import { settlePayment, type PaymentResult } from './payment.service';

const paymentRouter = Router();

/** PostgreSQL int4 上限：超出即不存在，无需触达 DB。与 `src/seat/params.ts` 同口径。 */
const MAX_INT4 = 2_147_483_647;

/**
 * 请求体里的 `orderId`：必须是 JSON 正整数。字符串、小数、0、负数、超 int4 一律 400。
 * 不做 `Number(...)` 宽容转换 —— 回调是网关投递的机器请求，宽容只会把「传错字段类型」变成一次真实结算。
 */
function parseOrderId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0 || raw > MAX_INT4) {
    throw invalidArgument(`orderId 必须为正整数，收到：${JSON.stringify(raw) ?? '(空)'}`);
  }
  return raw;
}

/** 请求体必须是对象（无 body 时 Express 5 给的是 undefined）。 */
function bodyOf(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalidArgument('请求体必须是 JSON 对象：{ orderId, result }');
  }
  return raw as Record<string, unknown>;
}

/**
 * `result` 的白名单。两个入口的合法集合不同 —— 这不是重复校验，而是两个入口的**契约不同**：
 * 回调只接 `success` / `fail`（`timeout` 不投递回调，2.5 兜底）；网关另接 `timeout`。
 */
function parseResult<T extends string>(raw: unknown, allowed: readonly T[]): T {
  if (typeof raw !== 'string' || !(allowed as readonly string[]).includes(raw)) {
    throw invalidArgument(`result 必须是 ${allowed.join(' / ')} 之一，收到：${JSON.stringify(raw) ?? '(空)'}`);
  }
  return raw as T;
}

const CALLBACK_RESULTS = ['success', 'fail'] as const satisfies readonly PaymentResult[];
const GATEWAY_RESULTS = ['success', 'fail', 'timeout'] as const satisfies readonly MockGatewayResult[];

/**
 * POST /api/payments/callback —— 统一回调入口（Story 2.2 / FR-7 / ADR-4）。
 *
 * success 与 fail **共用**这一条路径、同一套幂等判断（2.4 的支付失败也走这里，不另开入口）。
 * **不校验身份**：网关不认人，回调是机器对机器的投递。判定全在 `settlePayment` 的订单行锁里。
 *
 * 两个 400 前置（`orderId` 非正整数 / `result` 非法）都在触达 DB 之前抛出；
 * Express 5 会把 async 拒绝直接交给错误中间件，所以这里不写 try/catch。
 * 200 的形状：success `{ order: { status: 'paid' }, ticket: { id } }`、fail `{ order: { status: 'closed' } }`。
 */
paymentRouter.post('/api/payments/callback', async (req, res) => {
  const body = bodyOf(req.body);
  const orderId = parseOrderId(body.orderId);
  const result = parseResult(body.result, CALLBACK_RESULTS);

  const settlement = await settlePayment({ orderId, result });
  res.status(200).json(settlement);
});

/**
 * POST /api/mock-gateway/pay —— 自写 mock 网关发起支付（Story 2.2 / FR-7 / D-007）。
 *
 * 请求体 `{ orderId, result }`，`result` 可取 `success` / `fail` / `timeout`；`X-Client-Id` **必需**，
 * 且必须就是这张订单的下单人（否则 404 `ORDER_NOT_FOUND`，与「订单不存在」同码同文案，不泄漏存在性）。
 *
 * `timeout` 什么都不做：没有回调、订单仍 `pending`，由 2.5 的关单扫描兜底。
 * 200 的形状与回调一致（timeout 时是 `{ order: { status: 'pending' } }`）。
 */
paymentRouter.post('/api/mock-gateway/pay', async (req, res) => {
  const body = bodyOf(req.body);
  const orderId = parseOrderId(body.orderId);
  const result = parseResult(body.result, GATEWAY_RESULTS);
  const holderId = requireClientId(req);

  const outcome = await chargeMockGateway({ orderId, holderId, result });
  res.status(200).json(outcome);
});

export { paymentRouter };
