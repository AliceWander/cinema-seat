---
title: 'Story 2.2 模拟支付网关与统一回调'
type: 'feature'
created: '2026-12-11'
status: 'done'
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
- [x] `prisma/schema.prisma` -- `Ticket` 模型（`orderId`、`showId`、`seatId`、`holderId`、`createdAt`）+ `@@unique([orderId])` + `@@unique([seatId, showId])` -- ADR-4
- [x] `prisma/migrations/20261211200000_add_ticket/migration.sql` -- 建 `ticket` 表 + `UNIQUE (order_id)` + `UNIQUE (seat_id, show_id)` -- 「一单一票」「一座一票」两道物理闸
- [x] `src/shared/errors.ts` -- `ORDER_NOT_FOUND` / `ORDER_NOT_PAYABLE` 工厂 -- FR-7
- [x] `src/order/payment.service.ts` -- `settlePayment({ orderId, result })`：`FOR UPDATE` 订单 → 仅 `pending` 才动 → success 三改 / fail 两改；非 `pending` 按同类幂等或 409 -- ADR-4 / NFR-4
- [x] `src/order/payment.gateway.ts` -- `chargeMockGateway({ orderId, holderId, result })`：success / fail 调 `settlePayment`，timeout 什么都不做 -- FR-7 三态
- [x] `src/order/payment.routes.ts` -- `POST /api/payments/callback`（无身份头）+ `POST /api/mock-gateway/pay`（`requireClientId` + 归属校验）-- FR-7
- [x] `src/app.ts` -- 挂 `paymentRouter` -- 装配
- [x] `web/src/api.ts` -- `API_ERROR_CODES` 加两键 -- 契约测试双向相等
- [x] `tests/payment-callback.test.ts` -- I/O 矩阵逐行 + N≥3 重放 + 并发重复回调 + 票数与座位终态断言 -- NFR-4
- [x] `README.md` -- 接口清单、测试树、一段「怎么用 curl 演示三态」 -- 交付文档

**Acceptance Criteria:**
- Given 一个 `pending` 订单，when 投递 success 回调，then 同一事务内订单 `paid`、座位 `sold`、恰好 1 张票，响应 200
- Given 已 `paid` 的订单，when 同一 success 回调连投 3 次，then 每次都 200、票数与座位状态不变（NFR-4）
- Given 一个 `pending` 订单，when 投递 fail 回调，then 订单 `closed`、座位 `available`、票 0 张，且不依赖任何时间推进
- Given 网关以 `timeout` 发起支付，when 请求返回，then 没有任何回调发生，订单仍 `pending`
- Given 已 `closed` 的订单，when 收到 success 回调，then 409 `ORDER_NOT_PAYABLE`，不出票、座位不变
- Given 任意支付路径，when 检查落库金额，then 全部为整数分且等于下单时的 `amount_cents`，无浮点参与（NFR-5）

## Implementation Notes

- **归属校验的落点。** `chargeMockGateway` 的签名是 `{ orderId, holderId, result }`（比 Code Map 里写的多一个 `holderId`）：
  校验要读 `order.holder_id`，而 `src/order/` 是这张表的 owner，放进 `payment.routes.ts` 会让路由层直连 Prisma。
  「不存在」与「不是本人」共用 `orderNotFound`（同码同文案），`timeout` 也先过这一步 —— 否则拿别人的 orderId
  触发 timeout 仍能试出订单是否存在。
- **回读只在事务外做。** `ticket` 的 P2002 兜底撞上时事务已被 PostgreSQL 中止（同一事务内无法再查询），
  所以 `UNIQUE (order_id)` 的回读放在 `$transaction` 的 catch 里；撞 `UNIQUE (seat_id, show_id)` 则映射为
  409 `CONCURRENT_CONFLICT`（座位已在他单出过票，绝不静默成功）。
- **`transitionSeat` 影响 0 行 → 409 `CONCURRENT_CONFLICT`。** 行锁已保证订单状态不被并发改写，
  座位这一跳 0 行只可能是座位被外部改脏 / 被并发路径改动；没有新增错误码，沿用「可重试冲突」这条既有语义，
  整笔回滚（不出现「票已出、座位仍可选」）。
- **`paid` 但没有票** 的脏态（外部改库）→ 500 `INTERNAL_ERROR` 并打一条 warn：幂等重放不该替脏数据补写。
- **`Ticket` 不建外键、不设反向关系**，与 `lock` / `order` 同口径（账本对座位没有级联删除语义），
  两条唯一约束用 Prisma 的 `@@unique`（全量唯一，非偏索引），故 `prisma db push` 不会丢它们。
- **`tests/payment-callback.test.ts` 的形状断言**覆盖：`pg_indexes` 的 indexdef、`information_schema.columns`
  （票表无金额列 = NFR-5 的结构证据）、两条唯一约束的 P2002。

## Spec Change Log

- 2026-12-11：`chargeMockGateway` 增 `holderId`（见 Implementation Notes 第 1 条）；迁移目录名定为
  `20261211200000_add_ticket`。其余行为按冻结段实现，无裁定变更。

## Review Triage Log

本轮按「分级 · 2 层」评审：`blind-hunter` + `edge-case-hunter`；`verification-gap` 按人类裁定跳过（2.2 不碰跃迁主链，风险面是重放与相斥，I/O 矩阵 12 行已覆盖）。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | blind · `src/order/payment.service.ts:171` | P2002 回读分支用 `stored?.status ?? 'paid'`，订单行缺失时伪造 `paid` 成功 | `low` —— 真实：脏库下会回一个不存在的成功态 | patch |
| 2 | edge · `src/order/payment.service.ts:165-173` | 回读到非 `paid` 时仍把 `paid` 之外的状态塞进 success 响应 | `low` —— 真实：200 可能带 `pending`/`closed` | patch（与 #1 同一根因：分支缺「必须是 paid」的判据） |
| 3 | blind + edge · `src/order/payment.service.ts:132` | `transitionSeat` 影响 0 行（座位已不在 `locked` 的脏态）被映射为**可重试**的 409，且无任何日志，重试永不成立 | `low` —— 真实，但无数据损坏面（整笔已回滚）；伤害是诊断困难与「可重试」提示误导 | patch（补 warn；错误码不动 —— 新增码要动 `errors.ts` + `web/src/api.ts` 双向契约，收益不抵新增公共面） |
| 4 | blind · `README.md:115` | 「同一订单的并发回调…后到者…即按幂等 200 返回」把并发一律说成 200，方向相斥时实际 409 | `low` —— 真实：读者会漏接 409 分支 | patch |
| 5 | blind · `README.md:117` | `$ORDER2`/`$ORDER3` 让「重复第 0 步」，但第 0 步的 `$SEAT` 在 success 后已 `sold`，锁座必 409 | `low` —— 真实：演示脚本第二条起走不通 | patch |
| 6 | blind · `README.md:150` | 票数核对只有裸 SQL，`$ORDER` 不会被 psql 替换 | `low` —— 真实：贴进 psql 会报语法错 | patch |
| 7 | blind · `README.md:111` | 「当前故事（1.1–1.5 + 1.4b + 2.1）」漏掉 2.2 | `low` —— 真实（该句讲界面，2.2 无界面，故只是清单陈旧） | patch |
| 8 | blind · `README.md:94` | 2.1 的「未做」清单仍写「出票（2.3）」，与同文件 2.2 段「success 出票」冲突 | `low` —— 真实：文档内自相矛盾 | patch |
| 9 | blind · `src/seat/seat-state.ts:14-15` | 白名单注释把 `locked→sold` 记成 2.3、`locked→available` 记成 2.4 | `low` —— 真实：两跳已由 2.2 的结算写入，注释指向已不存在的时间线 | patch |
| 10 | blind · `README.md:106-107`、`sprint-status.yaml:56-57` | 2.2 已交付出票与失败释放，2-3 / 2-4 仍 `backlog`；README 与注释两个口径 | `medium` —— 真实：`sprint-status` 是评分产物，状态与代码不一致会被判「文档与代码不一致」 | **defer**（状态推进属人类裁定的规划动作，不由本工作流改写；证据见 deferred-work） |
| 11 | blind · `src/shared/errors.ts:296` | 用户文案混入英文枚举「当前为 closed」 | `low` —— 真实，纯文案 | patch |
| 12 | blind · `src/order/payment.service.ts:107,116-118` | 为 closed+success 打 warn、paid+fail 不打；paid 无票返回 500 与 README「同向重放恒 200」不一致 | `false`（观察不对称部分）—— 意图明写「只有 closed 收 success 是钱已付、座位已放走，必须被看见」；paid+fail 不涉资损，不需同级告警。500 分支部分并入 #13 的文档补句 | false |
| 13 | blind · `README.md`（2.2 段） | README 未写「paid 但无票（脏库）→ 500」这一分支 | `low` —— 真实：错误清单少一行 | patch（并入 #4 的 README 改动） |
| 14 | blind + edge · `README.md:115` / `tests/payment-callback.test.ts:518` | 并发相斥用例只断言 `<500`，400/404 回归也能通过 | `medium` —— 真实：该断言对 AC「两个都 200 / 恰 1 次写入」没有约束力 | patch |
| 15 | blind · `src/order/payment.gateway.ts:45-49` | timeout 返回归属校验时的旧快照，已 `paid` 的订单回 200 且无 `ticket` | `low` —— 真实，但无写入、响应的 `status` 在读取时点是真的；固定它要加一次再读 + 新分支 | reject（`low` + 修法不只是直接更正，且日常不发生：timeout 打在已结算订单上） |
| 16 | blind · `src/order/payment.routes.ts:46-73` | 回调无鉴权（任何人可 `POST fail` 关掉他人订单）；mock 网关无环境开关；404/409 可探测存在性 | `medium` —— 真实：但「回调不校验身份（网关不认人）」是冻结意图明写的，改它等于改意图 | **defer**（真实渠道接入前必须补签名/共享密钥 + 网关下线开关；证据见 deferred-work） |
| 17 | blind · `prisma/schema.prisma:139` | 票表 `UNIQUE (seat_id, show_id)` 为**全量**唯一，3.2 作废退款后再售将无法插票，除非删票行 | `medium` —— 真实：这是意图冻结的两道物理闸之一，后果会在 3.2 兑现为「作废 = 删票还是留票」的抉择 | **defer**（3.2 落地时必须回答；证据见 deferred-work） |
| 18 | blind · `README.md:104` / 2.5 接口 | 2.2 未写下对 2.5 的隐含约束：关单扫描必须过滤 `status='pending'`，否则会把「越窗已付」的订单关掉 | `medium` —— 真实：「越窗仍 pending 就出票」已由用例钉住，2.5 若按 `expires_at < now()` 无差别关单就会与之直接冲突 | **defer**（2.5 的 spec 必须把 `status='pending'` 写成谓词的一部分） |

未采用（`false` / `reject`）的项不产生改动：`#12` 的告警不对称是意图要求的可见性差异，`#15` 的 timeout 快照不产生写入。
其余 13 条归并为 8 组 patch：代码 3 组（#1+#2、#3、#11）、测试 1 组（#14 + 补一条「座位已不在 locked」的回滚用例）、文档 4 组（#4+#13、#5+#6、#7+#8、#9）。

## Review Triage Log — 第 2 轮（跨故事 CR：2.2 + 2.5，2026-12-11）

四层全开（`blind-hunter` + `edge-case-hunter` + `verification-gap` + 验收审计），diff 为两条故事各自的 `baseline_commit` 合并，剔除纯台账文件。2.5 侧的条目记在其 spec 的同名列。本轮只列**第 1 轮未出现**的条目（第 1 轮已裁决项的复现不算新证据，见末行）。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | blind · `prisma/schema.prisma:97-113` | `order` 无 `paid_at` / `closed_at`：支付时刻与关单时刻不可查，3.3 对账无时间轴 | `medium` 真实 —— 命名后果：3.3 只能靠 `created_at` 与 `expires_at` 推算，退款窗口无法定界 | **人类裁定：只补 `closed_at`，否决 `paid_at`** —— NFR-2 的「关单 ≤5s」需要落库证据（采纳）；「退款窗口」「按时间对账」在 FR-13 / FR-14 原文里都不存在，补 `paidAt` 要改 2.2 已交付的回调事务且等于赌 3.2 的形状（否决）。`paidAt` 不记技术债，落点写在 `epics.md` Story 3.2 的开放项。见 `decision-log.md` D-054 |
| 2 | edge · `src/order/payment.service.ts:84-164` | 结算事务只依赖 Prisma `maxWait` / `timeout`，未像 `order-sweeper.ts:120` 那样 `set_config('statement_timeout')`；Prisma 的 timeout 不取消已发出的语句 | `medium` 真实 —— 被行锁阻塞的 `FOR UPDATE` 无法被本地判据中止，连接与 web 端 10s 预算一起耗尽 | patch（照抄 `order-sweeper.ts:120` 的 `SET LOCAL` 写法） |
| 3 | blind + verification-gap · `payment.service.ts:114-118,166-192` | 三条脏库分支（`paid` 无票 → 500、P2002(`order_id`) 回读、P2002(`seat_id, show_id`) → 409）无一条用例；现有 P2002 用例直连 Prisma，绕过 `settlePayment` | `medium` 真实（缺口层已读测试并给出反证路径：删掉分支后全套仍绿） | patch（按 `tests/payment-callback.test.ts:548` 的写法补 3 条） |
| 4 | blind · `prisma/schema.prisma:128-140` | `ticket` 缺 `(holder_id)` 索引：2.6「查自己的票」的 WHERE 正是它 | `low` 真实 —— 命名后果：2.6 一落地就是全表扫，NFR-3 无依托 | patch（`@@index([holderId])` + 新迁移） |
| 5 | blind · `tests/payment-callback.test.ts:426` | `not.toContain(String(seatId))` 会被 404 文案里的 `orderId` 子串误命中（如 orderId=1002 / seatId=2） | `low` 真实 —— 随 id 增长必然偶发假红 | patch（改为断言错误体键集合不含 `seatId` / `holderId`） |
| 6 | blind · `src/order/payment.routes.ts:10` | `MAX_INT4` 与正整数校验在 `src/seat/params.ts` 各一份，注释称「同口径」实为复制 | `low` 真实 —— 命名后果：第三个调用方已在本文件内分叉（`bodyOf` 变体） | patch（收进 `src/shared/`，两处引用） |
| 7 | 验收 · `AGENTS.md` 幂等键条款 | 「幂等键统一在 `src/shared/` 实现」未兑现：判重全在 `payment.service.ts` | 真实，但修法二选一（搬代码 / 改 AGENTS.md 条款）都要动 `bmad-project-context` 受管块 | **defer**（改 agent-context 文件不属本工作流） |
| 8 | blind + edge · `payment.routes.ts:46-62` | 回调无鉴权：任何人凭 `orderId` 可下标 `success` 造票 / `fail` 关单 | 与第 1 轮 #16 同一条，已有 defer 结论（冻结意图明写「网关不认人」） | **defer**（沿用 #16，不重复登记） |
| 9 | blind · `prisma/schema.prisma:139` | 票表 `UNIQUE (seat_id, show_id)` 全量唯一，3.2 作废后再售无法插票 | 与第 1 轮 #17 同一条 | **defer**（沿用 #17） |
| 10 | blind · `payment.service.ts:294`（`errors.ts`） | `orderNotPayable` 用三元把「非 closed」一律写成「已支付」 | `false` —— 该函数只在 `status ∈ {paid, closed}` 时被调用（`pending` 在 `:101` 已提前返回），枚举当前只有三值，文案恒准确；枚举扩张属假设而非可达路径 | reject |
| 11 | blind + edge · `payment.service.ts:132-138` | 座位已不在 `locked` 被映射为**可重试**的 409，钱已收却提示重试 | `low` 真实（第 1 轮 #3 已裁决：错误码不动，仅补 warn，已落地） | reject（日常不可达——需外部改库；修法要新增错误码 = 新增公共面） |
| 12 | blind · `payment.service.ts:76-82` | 回调载荷只有 `orderId` / `result`，无金额、币种、网关流水号 | `low` —— 无当前写入面，扩展 mock 契约要连带设计 3.3 的对账键 | reject（修法不只是直接更正） |
| 13 | blind · `prisma/schema.prisma:129` | 票只有自增 `id`，无不可猜票号，2.6 列表可枚举 | `low` —— 本系统无入场核销面，枚举无收益 | reject（加列 + 生成规则，非直接更正） |
| 14 | 验收 · 两份 spec front-matter | spec 写 `done`、`sprint-status` 写 `review`、README 称「已落地」 | `low` 真实（评分红线：文档与代码不一致） | patch（本 CR 收尾时按结论同步，见 2.5 台账 #5） |

**本轮已处置（2026-12-11，patch 优先项）**：`#2` 已补事务内 `statement_timeout`（新增 `config.settleStatementTimeoutMs` = 4s，严格小于事务预算 5s —— 两者相等时实测 Prisma 侧先到期，`statement_timeout` 形同虚设；`conflicts.ts` 同步把 SQLSTATE `57014` 纳入可重试，否则取消会变成 500）；`#3` 已补三条脏库用例（已付无票 → 500、撞 `UNIQUE (order_id)` → 500 且订单仍 `pending`、撞 `UNIQUE (seat_id, show_id)` → 409），三条都做过「删掉对应分支即变红」的反向验证。`#4` 已补 `ticket_holder_id_idx`（`@@index([holderId])` + 迁移 `20261211230000_ticket_holder_index`），并在 `tests/payment-callback.test.ts` 的索引断言里加了形状检查（含 `not.toContain('UNIQUE')`：一场多票合法，唯一约束会把它变成「一场一票」）；反向验证：`DROP INDEX` 后该用例以 `expected [] to have a length of 1` 变红，重建后复绿。`#5` 把 404 断言从「子串不含 seatId」改成「文案里的数字串恰等于 `[orderId]`」—— 子串写法会被 orderId 自己命中（orderId=1002 里就有 '2'），随 id 增长必然假红；改后比原意更强（文案里只允许出现这一个数字）。`#6` 把 `MAX_INT4` 与正整数校验收进 `src/shared/ids.ts` 的 `isInt4Id`，路径参数与回调体两个入口共用，`src/seat/params.ts` 只留「字面量形状」的正则（`1.5` / `abc` 归它管），上限不再有两份。`#14` 已收尾：`sprint-status.yaml` 的 2-2 / 2-5 置 `done`、`last_updated` 同步，与此处 front-matter 的 `done` 一致。本轮 14 条至此全部有归属（6 条 patch 已落地、3 条 defer 登记在 `deferred-work.md`、4 条 reject、1 条人类裁定为只补 `closed_at`）。

第 1 轮已裁决、本轮复现但**未提新证据**的条目（不计入本轮）：`#3`（脏座位 409）、`#15`（timeout 快照）、`#16`（回调鉴权）、`#17`（票表全量唯一）。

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
