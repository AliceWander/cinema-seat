---
title: 'Story 2.2 模拟支付网关与统一回调'
type: 'feature'
created: '2026-12-11'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'c04e645'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 2.1 产出 `pending` 订单后，没有任何路径把它推进到 `paid` / `closed`：没有网关、没有回调入口、没有票表。黄金路径「付款 → 拿票」断在最后一步，订单只能停到 300s（而 2.5 的关单扫描还没做）。FR-7 要求可用自写 mock 网关驱动三态，ADR-4 要求回调入口原子且幂等。

**Approach:** 新增 `ticket` 表；加 mock 网关端点（三态，其中 timeout 不投递）与唯一回调入口 `POST /api/payments/callback`（success / fail 共用）。回调事务内 `FOR UPDATE` 订单行 → 见 `pending` 才动 → success 一步改三处（订单 `paid` / 座位 `sold` / 插 1 张票），fail 两处（订单 `closed` / 座位 `available`）；已 `paid` 或已 `closed` 的同类重复回调幂等返回 200，不产生第二次写入。

## Boundaries & Constraints

**Always:**
- 回调入口唯一：`POST /api/payments/callback`，success 与 fail 共用同一入口、同一套幂等判断（2.4 也走这里，不另开入口）。
- 事务骨架固定：`FOR UPDATE` 订单行 → 校验仍为 `pending` → 才改状态。先到者改，后到者读到已变的状态即幂等放弃；禁止 last-write-wins（ADR-4）。
- 幂等键 = `order_id`；`ticket` 表 `UNIQUE (order_id)` 是物理兜底（撞 P2002 视为已出票，按幂等成功返回）。
- 座位跃迁只经 `src/seat/seat-state.ts` 的 `transitionSeat`：success `locked→sold`、fail `locked→available`；影响 0 行即整笔回滚（AGENTS.md 状态机单入口）。
- 「订单已 `closed` 收到 success」与「已 `paid` 收到 fail」一律拒绝（409），不静默成功 —— 前者是钱已付而座位已放走，必须显式失败、可被日志与前端区分。**裁定：只返回 409，并在 `deferred-work.md` 登记一条**；退款记录与告警属 3.2/3.3，本故事不建 `refund_record` 表。
- 金额不动：回调不改 `amount_cents`，票不落金额；全程整数分（NFR-5）。
- timeout 态**不产生任何回调**，不写 timeout 分支（由 2.5 兜底）。
- 网关发起支付必须校验订单归属（`X-Client-Id`）：非本人订单一律 404，不泄漏存在性。
- 新错误码同时加进 `src/shared/errors.ts` 与 `web/src/api.ts`（`tests/error-code-contract.test.ts` 要求键集双向相等）。

**Never:**
- 不做支付页 UI、不做 `mine` 的跨域合并 —— **已裁定拆 story 2.2b**（照 1.4 / 1.4b 先例），本 spec 只交付后端。
- 不做超窗关单扫描（2.5）、订单与票查询（2.6）、退款记录与告警（3.2 / 3.3）。
- 不建 `payment` / `payment_attempt` 表：幂等键是 `order_id`，mock 网关无状态。
- 不改已应用的迁移；新 DDL 一律新建迁移文件。
- 不用 200 包络业务错误。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 正常 success | `pending` 订单，`result: success` | 200 `{ order:{status:'paid'}, ticket:{id} }`；订单 `paid`、座位 `sold`、票 1 张，同一事务 | — |
| 同一 success 重放 N≥3 | 已 `paid` | 每次 200 且响应一致；票数恒 1、座位仍 `sold` | 幂等，不重复出票 |
| 正常 fail | `pending` 订单，`result: fail` | 200 `{ order:{status:'closed'} }`；座位 `available`、票 0 张 | — |
| fail 重放 | 已 `closed` | 200；无任何写入 | 幂等 |
| success 打到已关单 | 订单 `closed` | 409，不出票、座位不动 | `ORDER_NOT_PAYABLE` |
| success 越过 300s 但订单仍 `pending` | 2.5 尚未关单 | 200，正常出票（先到者赢：订单状态是唯一真相，窗口到期由 2.5 兑现） | — |
| fail 打到已支付 | 订单 `paid` | 409，不释放座位 | `ORDER_NOT_PAYABLE` |
| 回调订单不存在 | 无此 `orderId` | 404 | `ORDER_NOT_FOUND` |
| 非法 `result` / 非法 `orderId` | 非 `success`/`fail`、非正整数 | 400，不触达 DB | `INVALID_ARGUMENT` |
| 网关 timeout | `pending` 订单，`result: timeout` | 无回调、订单仍 `pending`、无任何写入 | 由 2.5 兜底 |
| 非本人订单发起支付 | 他人 `orderId` | 404 | `ORDER_NOT_FOUND`，不泄漏 |
| 并发同 order success | 2 个回调并发 | 恰 1 次写入，两个都 200 | 票数 1，座位 `sold` |

</frozen-after-approval>

## Code Map

- `prisma/schema.prisma` — `Order` / `OrderStatus` / `Seat` / `Lock` 已存在；`Ticket` 新表照 `Order` 的注释与 `@@map` 风格。`Lock.releasedAt` 已是接管标记（2.1 下单时置位），故 fail 分支没有「有效锁」可清。
- `prisma/migrations/20261211190000_add_order/migration.sql` — 新建迁移的手写风格范例（含偏唯一索引维护提醒）；票表两条唯一约束在本文件里写全量唯一即可。
- `src/order/order.service.ts:114` — `takenOverAt = new Date()` 与账本条件更新；`expiresAt` 口径（进程时钟）。回调**不改** `expires_at`。
- `src/seat/seat-state.ts:36` `transitionSeat` — 白名单已含 `locked→sold` 与 `locked→available`；订单域可直接调用（订单域可依赖座位域，反向禁止）。
- `src/seat/seat-release.ts` — 只服务「锁账本释放」，**不要**在回调里套用：fail 时锁已被 2.1 接管置位。
- `src/shared/errors.ts` — 新增 `ORDER_NOT_FOUND`(404) / `ORDER_NOT_PAYABLE`(409) 两个工厂；错误体形状不变（不带 `details`）。
- `src/order/order.routes.ts` — 路由 + 三个 400 前置（`parseShowId` / `parseSeatId` / `requireClientId`）的写法范例；新 router 同形状。
- `src/app.ts:29` — 路由装配点。
- `src/shared/identity.ts` — `requireClientId` 用于网关发起支付；回调入口**不**校验身份（网关不认人）。
- `src/seat/seat-map.service.ts:88` `findMineSeatIds` — 只认锁；`mine` 合并不在本故事（2.2b）。
- `tests/order-create.test.ts:24` — `newShow` / `newSeat` / `newHolder` 夹具写法照抄；`afterAll` 清理顺序需变成 ticket → order → lock → seat → show。
- `README.md:86` / `README.md:191` — 接口清单与测试树，需补两个新端点、新测试文件与计数。

## Tasks & Acceptance

**Execution:**
- [ ] `prisma/schema.prisma` -- `Ticket` 模型（`orderId`、`showId`、`seatId`、`holderId`、`createdAt`）+ `@@unique([orderId])` + `@@unique([seatId, showId])` -- ADR-4
- [ ] `prisma/migrations/<ts>_add_ticket/migration.sql` -- 建 `ticket` 表 + `UNIQUE (order_id)` + `UNIQUE (seat_id, show_id)` -- 「一单一票」「一座一票」两道物理闸
- [ ] `src/shared/errors.ts` -- `ORDER_NOT_FOUND` / `ORDER_NOT_PAYABLE` 工厂 -- FR-7
- [ ] `src/order/payment.service.ts` -- `settlePayment({ orderId, result })`：`FOR UPDATE` 订单 → 仅 `pending` 才动 → success 三改 / fail 两改；非 `pending` 按同类幂等或 409 -- ADR-4 / NFR-4
- [ ] `src/order/payment.gateway.ts` -- `chargeMockGateway({ orderId, result })`：success / fail 调 `settlePayment`，timeout 什么都不做 -- FR-7 三态
- [ ] `src/order/payment.routes.ts` -- `POST /api/payments/callback`（无身份头）+ `POST /api/mock-gateway/pay`（`requireClientId` + 归属校验）-- FR-7
- [ ] `src/app.ts` -- 挂 `paymentRouter` -- 装配
- [ ] `web/src/api.ts` -- `API_ERROR_CODES` 加两键 -- 契约测试双向相等
- [ ] `tests/payment-callback.test.ts` -- I/O 矩阵逐行 + N≥3 重放 + 并发重复回调 + 票数与座位终态断言 -- NFR-4
- [ ] `README.md` -- 接口清单、测试树、一段「怎么用 curl 演示三态」 -- 交付文档

**Acceptance Criteria:**
- Given 一个 `pending` 订单，when 投递 success 回调，then 同一事务内订单 `paid`、座位 `sold`、恰好 1 张票，响应 200
- Given 已 `paid` 的订单，when 同一 success 回调连投 3 次，then 每次都 200、票数与座位状态不变（NFR-4）
- Given 一个 `pending` 订单，when 投递 fail 回调，then 订单 `closed`、座位 `available`、票 0 张，且不依赖任何时间推进
- Given 网关以 `timeout` 发起支付，when 请求返回，then 没有任何回调发生，订单仍 `pending`
- Given 已 `closed` 的订单，when 收到 success 回调，then 409 `ORDER_NOT_PAYABLE`，不出票、座位不变
- Given 任意支付路径，when 检查落库金额，then 全部为整数分且等于下单时的 `amount_cents`，无浮点参与（NFR-5）

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Design Notes

**为什么没有 `payment` 表。** 幂等键已是 `order_id`（ADR-4），mock 网关由请求参数决定结果、不自持状态；再加一张支付账本就要回答「`payment` 与 `order` 谁说了算」，而此刻没有第二个支付渠道。将来接真实渠道时那张表才成立（一单多笔尝试），届时以新迁移加入。

**为什么网关端点在同一服务内。** D-007 定的是自写 mock、不对接第三方沙箱。进程内调用省掉网络自调与端口配置，但「回调是独立入口」这一点被保留：幂等与并发用例都直接向 `/api/payments/callback` 投递，与网关无关 —— 网关只是「谁在什么时候触发回调」的模拟器。

**为什么 fail 分支不调 `releaseLockedSeat`。** 2.1 的接管已把 `lock.released_at` 置位，此刻座位域没有「有效锁」可释放；座位这一跳直接 `transitionSeat(locked→available)`。2.4 AC 里的「锁被清除」在 2.1 之后已由接管满足 —— 若这里再动一次锁表，就会把「已由订单接管」的账本改回「被释放」，损坏 ADR-2 的接管语义。

**为什么 closed 收 success 必须 409。** 钱已付、座位已放走，这是必须被人看见的异常，静默 200 会把它埋掉。ADR-4 要求「拒绝出票 + 退款记录 + 告警」，后两项属 3.2/3.3；本故事只保证拒绝，并让错误码可被前端与日志区分（见 Open Questions 第 1 条）。

**票不存金额。** `ticket → order.amount_cents` 是金额唯一来源；票上再冗余一份就有第二个真相，3.3 对账时无法判断该信哪一个。

**越过 300s 的回调照样接。** 判断只认订单状态：`pending` 就付、`closed` 就拒。若在 2.5 的扫描兑现之前回调先到，订单仍是 `pending`，此时拒绝等于「钱收了票不给」；而「窗口已过」这个事实本来就是由 2.5 写进状态的。ADR-4 的「先到者改、后到者见状态已变即放弃」正是这条口径。

## Verification

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm run db:migrate` -- expected: `ticket` 表与两条唯一索引落库，`pg_indexes` 的 `indexdef` 含 `UNIQUE (order_id)` 与 `UNIQUE (seat_id, show_id)`
- `npm test` -- expected: 既有 183 项全绿 + 新增 `tests/payment-callback.test.ts` 全绿

**Manual checks:**
- curl 演示：下单 → `POST /api/mock-gateway/pay {result:'success'}` → 座位图该座位变 `sold`；同一订单再投一次 success 回调，票数仍为 1
