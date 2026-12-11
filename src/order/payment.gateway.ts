import type { OrderStatus } from '../generated/prisma/enums';
import { prisma } from '../shared/db';
import { orderNotFound } from '../shared/errors';
import { settlePayment, type PaymentSettlement } from './payment.service';

/** 网关三态（FR-7）。`timeout` 是「观众付了钱但网关没回话」的模拟：**不产生任何回调**。 */
export type MockGatewayResult = 'success' | 'fail' | 'timeout';

/** 网关端点回给调用方的东西：与回调同形状（`{ order, ticket? }`），timeout 时 `order.status` 原样回读。 */
export type MockGatewayOutcome = PaymentSettlement;

/**
 * 自写 mock 支付网关（Story 2.2 / FR-7 / D-007）：把「谁在什么时候触发回调」这件事模拟出来。
 *
 * 三态：
 * - `success` / `fail`：**直接调用** `settlePayment`（进程内，不走 HTTP 自调）。回调入口仍是独立的
 *   `/api/payments/callback`，幂等与并发用例都向那里投递 —— 网关只是它的一个调用方，
 *   与真实渠道的区别仅在于「由谁、凭什么发起」。
 * - `timeout`：**什么都不做**，不投递回调、不写任何行。订单停在 `pending`，
 *   由 2.5 的关单扫描在支付窗口到期后兜底（本故事刻意不写 timeout 分支）。
 *
 * **归属校验在触达结算之前**：`X-Client-Id` 不是这张订单的 `holder_id` 一律 404 `ORDER_NOT_FOUND`，
 * 与「订单不存在」同码同文案 —— 否则换个 orderId 就能试出谁下了单（spec 的不泄漏存在性）。
 * 校验本身不需要事务：它只决定「能不能发起支付」，真正的判定在 `settlePayment` 的行锁里。
 *
 * `timeout` 也要先过归属校验：网关是「本人对自己的订单发起支付」的动作，
 * 别人拿你的 orderId 去触发 timeout 同样不该被告知这张订单存在。
 */
export async function chargeMockGateway({
  orderId,
  holderId,
  result,
}: {
  orderId: number;
  holderId: string;
  result: MockGatewayResult;
}): Promise<MockGatewayOutcome> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { holderId: true, status: true },
  });
  // 「不存在」与「不是本人」对外完全一致：同一个码、同一句文案。
  if (order === null || order.holderId !== holderId) throw orderNotFound(orderId);

  if (result === 'timeout') {
    // 没有任何回调：订单仍是 pending（若它本来就不是 pending，就原样把状态说回去）。
    const status: OrderStatus = order.status;
    return { order: { status } };
  }

  return settlePayment({ orderId, result });
}
