---
title: 'Story 3.2 运营强制释放与作废（含退款登记）'
type: 'feature'
created: '2026-12-12'
status: 'done' # 2026-12-12 实现 + 三层评审 24 条裁定（6 patch 已修，3 条 defer 已登记），22 文件 / 380 项全绿；待人方真机验收后置 sprint done
route: 'dispatch'
baseline_commit: '14b08725109cdcd6c29fb42b0433d81a7695385e'
review_loop_iteration: 0
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 现场出问题时运营没有任何处置手段：卡死的锁只能等扫描器（扫描器本身停摆就只能改库），异常票无路可退（`ticket` 一行一旦写下就永远有效），座位停在 `locked` 且「无有效锁、无未关单」时连对账也只能报警不能自救（3.3 的规则 4）。FR-13 要求运营能强制回收卡死锁、作废已售票，且每一步留痕可追溯、可幂等重放。

**Approach:** 在 `src/ops/` 加两条运营写入口——`POST /api/ops/shows/:showId/seats/:seatId/force-release`（强制把卡死座位放回可选）与 `POST /api/ops/tickets/:ticketId/void`（作废票 + 登记退款 + 按开场口径决定是否释放座位）。两者复用 3.1 的运营令牌闸，写实现落在各自域（座位域 / 订单域），运营域只做编排；每次操作在同一事务内写一行审计。作废使票失效并改变 3.3 的两处判据：规则 2 排除已作废票，另加第五条规则 `ORDER_ON_SELLABLE_SEAT`。

## Boundaries & Constraints

**Always:**
- 座位状态唯一入口仍是状态机（ADR-3）；本故事只新增两条跃迁路径 `locked → available`（强制释放）与 `sold → available`（作废且未开场），全部经 `transitionSeat` / 现有释放原语，禁止直改 `seat.status`。
- 释放的顺序不可换：先置账本 `lock.released_at`、后放开座位，同一事务（AGENTS.md / D-049）。
- **幂等（NFR-4）**：强制释放以 `(showId, seatId)` 为键，座位已 `available` → 200 `{ alreadyReleased: true }`，不报错、不写第二行审计；作废以 `ticketId` 为键，`refund_record.ticket_id` 唯一约束兜底，重复作废 → 200 `{ alreadyVoided: true }`，不重复退款、不重复释放、不重复审计。
- **开场口径唯一**：`show.startsAt <= 该次操作的进程时钟` 即视为已开场。已开场时作废照常（票失效 + 退款登记），但**座位保持 `sold`**，不得释放为可选（FR-13）。
- 退款金额只取 `order.amountCents`（整数分，NFR-5），不重算价格、不读请求体。
- 每次**实际生效**的操作在同一事务内写一行 `ops_action_log`（action / 目标 id / 结果 / `createdAt`）；幂等重放不写行。
- **强制释放只处置「卡死」**：座位 `locked` 且存**未过期**的有效锁（`expires_at > now`）时拒绝，409 `LOCK_NOT_EXPIRED` —— 未过期不构成卡死，运营应等扫描器或让观众自行取消；只有「无任何有效锁」或「有锁但全部已过期」才放手。已 `sold` 同理不归本入口（409 `SEAT_NOT_LOCKED`）。
- 权限沿用 3.1：`X-Operator-Token` 全等比对，缺失与错值同码同文案 403 `OPERATOR_UNAUTHORIZED`；响应 `Cache-Control: no-store`。
- 域边界不变：`src/ops/` 不 import `src/shared/db`，写命令由 `src/app.ts` 注入；`src/seat/` 与 `src/order/` 不得 import `src/ops/`。
- 票的唯一性语义从「一座一票」收敛为「一座一**有效**票」：`UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`，作废后该座位可再次售出。

**Never:**
- 不做真实退款回调、不引入退款状态机流转（PRD §4 FR-13「决定」：v1 只登记「已登记」）。
- 不补 `order.paid_at`（D-054 的本故事答复：`refund_record.created_at` 足够回答时间轴）。
- 不为运营造角色矩阵 / 会话（仍是单静态令牌，同 3.1）。
- 不提供「删除票行」路径：票行一律保留，失效只由 `voided_at` 表达（历史可追）。
- 不新建验票 / 检票端点：作废态由 `GET /api/tickets` 的 `voided` 字段承载（观众侧可见即可）。
- 不对账本做批量修复：本故事只处置**单个**目标，不做「一键清库」。
- 不改 1s 扫描器的周期与判定，也不把本故事并进扫描器。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 强制释放卡死锁 | 座位 `locked`，有已过期未释放的锁 | 200 `{ released: true }`；账本置 `released_at`、座位回 `available`、审计 1 行 | — |
| 强制释放无账本座位 | 座位 `locked`，没有任何有效锁、无未关单订单 | 200 `{ released: true }`（只放座位）；审计 1 行 | — |
| 座位被未过期的锁持着 | 座位 `locked`，有 `expires_at > now` 的有效锁 | 409 `LOCK_NOT_EXPIRED`，账本与座位都不动、不写审计 | 409 |
| 座位被未关单订单占着 | 座位 `locked`，存在 `pending` / `paid` 订单 | 409 `ORDER_HOLDS_SEAT`，账本与座位都不动、不写审计 | 409 |
| 座位已是可选 | 座位 `available` | 200 `{ alreadyReleased: true }`，幂等，不写第二行审计 | — |
| 座位已售 | 座位 `sold` | 409 `SEAT_NOT_LOCKED`（复用既有码：强制释放只管 `locked`） | 409 |
| 作废未开场票 | `sold` 座位 + 有效票，场次未开场 | 200 `{ voided: true, seatReleased: true, refund }`；票 `voided_at` 置位、`refund_record` 1 行 `amountCents = order.amountCents`、座位回 `available`、订单置 `closed`、审计 1 行 | — |
| 作废已开场票 | 同上但 `startsAt <= now` | 200 `{ voided: true, seatReleased: false, refund }`；座位保持 `sold` | — |
| 重复作废 | 票已 `voided_at` 非空 | 200 `{ alreadyVoided: true, refund }`（回读原退款记录），不新增行、不重复释放 | — |
| 票不存在 | `ticketId` 无对应行 | 404 `TICKET_NOT_FOUND` | 404 |
| 无令牌 / 错令牌 | 缺头或错值 | 403，body 逐字节相同、`no-store`，且写命令零调用 | `OPERATOR_UNAUTHORIZED` |
| 作废后对账 | 未开场作废完再跑 `POST /api/ops/reconcile` | `status='consistent'`（规则 2 排除已作废票；订单已 `closed` 故 R5 不报） | — |

</frozen-after-approval>

## Code Map

- `src/ops/operator-token.ts:16` `requireOperator` + `OPERATOR_TOKEN_HEADER`（3.3 已提取；两条新路由直接复用，`no-store` 仍设在闸**之前**）。
- `src/app.ts:14-15`/`:110`/`:121` 现在 import 两个 ops 工厂、在 `/api/ops` 挂两次、`operatorToken` 注入两次 —— **本故事合成一处**：新建 `src/ops/ops.routes.ts` 的 `createOpsRouter(deps)`（`/locks` + `/reconcile` + 两条写入口），`src/app.ts` 只挂一次；`locks.routes.ts` / `reconcile.routes.ts` 删除。全仓只有 `src/app.ts` 引用这两个工厂（`tests/` 一律走 `createApp`），删改面无测试波及。
- `src/seat/seat-state.ts:22` `ALLOWED_TRANSITIONS` 白名单**只有** `available→locked` / `locked→available` / `locked→sold` —— `sold → available` **必须在本故事里加进白名单**，否则 `transitionSeat` 在触库之前就返回 `false`（静默失败，不是报错）。加后既有两处调用方各自显式传 `from/to`，不会误用新边。
- `src/seat/seat-release.ts:41` `releaseLockedSeat(tx, {seatId, showId})`（`locked → available`，返回是否赢下跃迁）；`sold → available` 直接 `transitionSeat`。
- `src/seat/show-refs.ts:27` `readShowRefs(showIds)` 已带 `startsAt`（开场判定用它，不再新写查询）；它是**座位域**函数，作废事务在订单域里调它 —— 组合根注入，订单域不 import 座位域实现以外的表。
- `src/seat/seat-status.ts:24` `readSeatStatuses`；`src/seat/lock.queries.ts:39` `listActiveLocks(now)`（强制释放判「是否有未过期锁」直接复用该行形状，`ActiveLockRow.expiresAt` 就是判据）。
- `src/order/payment.service.ts:57` 现有 `SELECT ... FOR UPDATE` + `status::text` 骨架**照抄**给作废事务；它同时示范了两件事：事务内先 `SELECT set_config('statement_timeout', ...)`（`config.settleStatementTimeoutMs`），以及 `Prisma.PrismaClientKnownRequestError` + `P2002` 的幂等兜底形状（作废撞 `refund_record.ticket_id` 唯一时按此回读）。
- `src/order/query.service.ts:214` `listTickets` 的 `select` 要加 `voidedAt` 并映射成 `voided: boolean`；它的 `where` 不变（作废票仍属本人，历史可见）。
- `prisma/schema.prisma:97-124` `Order` 已有**偏唯一** `UNIQUE (seat_id, show_id) WHERE status <> 'closed'`（迁移 `20261211190000_add_order`）—— 作废转 `closed` 后同一座位可重新下单，与新的票偏唯一索引配套，不需要动 `order`。
- `prisma/schema.prisma:139-155` `Ticket` 无状态列、`@@unique([seatId, showId])` 是**全量唯一**：迁移里要 `DROP` 它并建 `UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`，**同时把该行从 schema 里删掉**（否则 schema 对库撒谎，`db push` 会把全量唯一建回来）。`@@unique([orderId])` 保持全量。
- `tests/global-setup.ts:14` `REQUIRED_INDEX` 是**单值**，只校验 1.3 的锁偏索引 —— 改为数组并把新的票偏唯一索引名加进去，否则 `db push` 静默删掉偏索引时无人发现。
- `tests/error-code-contract.test.ts:11` 键集双向断言 `ErrorCodes` ↔ `web/src/api.ts` 的 `API_ERROR_CODES` —— 新增错误码必须同提交同步前端副本，否则本文件红。
- `tests/module-boundary.test.ts:153-199` 已钉「ops 不 import `src/shared/db`」「ops 只允许 `import type` 依赖两域」—— 新增写路由必须由组合根注入写命令；**另一个方向的断言也要补**：两域不得 import `src/ops/`，而 `src/shared/audit.ts` 会被两域调用，故它必须落在 `src/shared/`（两域都可 import）而不是 `src/ops/`。
- `tests/reconcile.test.ts` 的 `Snapshot` 形状（`tickets: KeyRow[]`）与「健康夹具」要跟着 `TicketKey` 加 `voided`；规则 2 / 规则 4 夹具已在，R5 接进 `collectMismatches` 与 `Snapshot.openOrderSeats`。
- `src/order/order-reconcile.queries.ts:29` `listTicketKeys` 的 `select` 加 `voidedAt`，`TicketKey` 加 `voided: boolean`（映射 `voidedAt !== null`）；强制释放要的「该座位是否有未关单订单」在此域新增窄列查询 `hasOpenOrderOnSeat(showId, seatId)`（不要复用 `listOpenOrderSeatKeys` 拉全表）。
- `src/shared/errors.ts:5-71` 错误码表：新增 `TICKET_NOT_FOUND`（404）、`ORDER_HOLDS_SEAT`（409）、`LOCK_NOT_EXPIRED`（409），其余复用 `SEAT_NOT_LOCKED` / `OPERATOR_UNAUTHORIZED`。

## Tasks & Acceptance

**Execution:**
- [x] `prisma/migrations/<ts>_add_ticket_void_and_refund/migration.sql` — 加 `ticket.voided_at`（可空）、`refund_record` 表（`ticket_id` 唯一、`amount_cents` 整数、`status` 枚举单值 `registered`、`created_at`）、`ops_action_log` 表；**同一条迁移里** `DROP CONSTRAINT "ticket_seat_id_show_id_key"` + 建偏唯一索引 `ticket_seat_show_voided_key`（`UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`）；`prisma/schema.prisma` 同步：加 `voidedAt`、**删掉 `@@unique([seatId, showId])` 那一行**（改由迁移承载，`@@unique([orderId])` 保留）、补 `RefundRecord` / `OpsActionLog` 模型与注释（迁移一经应用不可改，注释偏差写 schema，D-044）。
- [x] `src/seat/seat-state.ts` — `ALLOWED_TRANSITIONS` 加 `sold→available`（否则作废释放在状态机闸前静默 `false`）；注释补一行「sold→available 仅 3.2 作废未开场使用」。
- [x] `src/seat/force-release.service.ts` — `forceReleaseSeat({ showId, seatId, now })`：事务内 `SELECT seat ... FOR UPDATE` → 已 `available` 返回幂等、`sold` 抛 `SEAT_NOT_LOCKED` → 读该座有效锁（`released_at IS NULL`）：存在任一把 `expires_at > now` 的锁则抛 `LOCK_NOT_EXPIRED` → 有未关单订单抛 `ORDER_HOLDS_SEAT`（查询走注入的 `hasOpenOrderOnSeat`，座位域不碰 `order` 表）→ 置该座位所有 `released_at IS NULL` 的锁（`:53` 的 `cancelLock` 同款 `updateMany`）→ `releaseLockedSeat` → 写审计。
- [x] `src/order/void-ticket.service.ts` — `voidTicket({ ticketId, now, readShowStartsAt })`：事务内 `SELECT ticket ... FOR UPDATE`（同 `payment.service.ts` 的 `status::text` 手法与 `statement_timeout` 设置）→ 已 `voided_at` 回读退款记录返回幂等 → `SELECT order ... FOR UPDATE` 取 `amountCents` → 插 `refund_record`（撞 `ticket_id` 唯一 = 并发已作废，回读后按幂等返回）→ 置 `ticket.voided_at` → 订单 `paid → closed`（写 `closed_at`）→ 用注入的 `readShowRefs` 判开场：未开场则 `transitionSeat(sold → available)`，已开场跳过 → 写审计。
- [x] `src/order/order-reconcile.queries.ts` — `TicketKey` 加 `voided: boolean`、`listTicketKeys` 的 `select` 加 `voidedAt`；新增窄列 `hasOpenOrderOnSeat(showId, seatId)`（`status IN ('pending','paid')` 的 `count`，走 `(seat_id, show_id)` 偏唯一索引）。
- [x] `src/ops/ops.routes.ts`（**新建，合并三个 router**）— `createOpsRouter(deps)`：`GET /locks`、`POST /reconcile`、`POST /shows/:showId/seats/:seatId/force-release`、`POST /tickets/:ticketId/void`；每条先 `res.set('Cache-Control','no-store')` 再 `requireOperator`；写入口只调注入的写命令（运营域不碰表）。删除 `src/ops/locks.routes.ts` 与 `src/ops/reconcile.routes.ts`，`src/app.ts` 改成单次挂载、`operatorToken` 只注入一次。
- [x] `src/shared/audit.ts` — `writeOpsAudit(tx, entry)`（唯一写 `ops_action_log` 的地方，供两域事务调用；落在 `src/shared/` 是因为两域都要用它，放 `src/ops/` 会让两域 import 运营域）。
- [x] `src/shared/errors.ts` — 新增 `TICKET_NOT_FOUND`（404）、`ORDER_HOLDS_SEAT`（409）、`LOCK_NOT_EXPIRED`（409）及各自的工厂函数；`web/src/api.ts` 的 `API_ERROR_CODES` 同步（键集双向断言会红）。
- [x] `src/app.ts` — `AppDeps` 加四条注入：`forceReleaseSeat`、`voidTicket`、`hasOpenOrderOnSeat`、`readShowRefs`（`voidTicket` 要开场时间）；`defaultDeps` 给真实现。
- [x] `src/order/query.service.ts` / `query.routes.ts` — `listTickets` 的 `select` 加 `voidedAt`，视图加 `voided: boolean`（不改分页与身份过滤）。
- [x] `src/ops/reconcile.service.ts` — 规则 2 加「票未失效」判据（`voided` 的票不参与规则 2）；新增规则 5 `ORDER_ON_SELLABLE_SEAT`（未关单订单的座位存在且 `status='available'`）；`Snapshot.openOrderSeats` 已是现成输入。
- [x] `tests/ops-actions.test.ts` — 新建：矩阵 12 行逐条（含 `LOCK_NOT_EXPIRED` 与「已开场作废不释放」）+ 幂等重放（以座位为键重复强制释放、同 `ticketId` 重复作废，断言行数与座位状态不变）+ 并发作废同一票恰一次退款（`Promise.all` 两请求，`refund_record` 1 行）+ 开场边界（`startsAt == now` 视为已开场）+ 403 双 body 相同且写命令零调用 + 审计行数与 `outcome` 正确。
- [x] `tests/global-setup.ts` — `REQUIRED_INDEX` 改数组，加入新的票偏唯一索引名，与 1.3 的锁偏索引一起校验。
- [x] `tests/reconcile.test.ts` — 规则 2 排除已作废票、R5 检出「`paid` 订单 + 座位 `available`」、作废后整体仍 `consistent` 三条用例（`Snapshot.tickets` 跟着加 `voided`）。
- [x] `tests/module-boundary.test.ts` — 补一条：`src/ops/` 不 import 两域的**写**实现（只允许 `import type`）。
- [x] `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md` — 在 `## Spec Change Log` 写「建议改成」的文本（规则 2 加「有效票」限定、新增 R5），标注待确认；**冻结块原文不动**。人方 2026-12-12 11:31 的「要，纳入 3.2」是授权来源，逐字记进去。
- [x] `README.md` — 两个新接口段（curl + 响应字段 + 幂等语义 + 开场口径）、架构树与测试树计数同步。
- [x] **反向验证**：① 去掉偏唯一索引 → 「作废后再售同座」用例红；② 作废不置订单 `closed` → R5 用例红；③ 去掉开场判定 → 「已开场不释放座位」用例红；④ 审计写入移出事务 → 回滚后审计行残留用例红。真跑后逐一回退。

**Acceptance Criteria:**
- AC1 Given 一个 `locked` 座位（有已过期锁 / 或无账本），When 带正确令牌强制释放，Then 200 `{released:true}`、座位 `available`、账本 `released_at` 置位（若有锁）、审计 1 行。
- AC2 Given 座位被 `pending` 或 `paid` 订单占着，When 强制释放，Then 409 `ORDER_HOLDS_SEAT`，账本、座位、审计三者都不变。
- AC3 Given 座位 `available`，When 强制释放，Then 200 `{alreadyReleased:true}`，审计不新增行。
- AC4 Given 未开场场次的一张有效票，When 作废，Then 票 `voided_at` 置位、`refund_record` 1 行且 `amountCents === order.amountCents`、座位回 `available`、订单 `closed`、审计 1 行。
- AC5 Given 已开场场次（`startsAt <= now`），When 作废，Then 票失效、退款登记、**座位仍 `sold`**。
- AC6 Given 同一张票重复作废两次，When 第二次触发，Then 200 `{alreadyVoided:true}`、`refund_record` 仍 1 行、座位状态不变、审计仍 1 行。
- AC7 Given 同一票被并发作废，When 两个请求同时到达，Then 恰一份退款、恰一次座位释放（`refund_record.ticket_id` 唯一兜底）。
- AC8 Given 无令牌或错令牌，When 调任一新端点，Then 403 同码同文案、两 body 逐字节相同、`no-store`、写命令零调用。
- AC9 Given 作废后再售同一座位，When 支付成功出第二张票，Then 插入成功（偏唯一索引生效），两张票中恰一张 `voided_at IS NULL`。
- AC10 Given 未开场作废完成后，When `POST /api/ops/reconcile`，Then `status='consistent'`、`total` 不因本次作废增加。
- AC12 Given 座位 `locked` 且现存一把 `expires_at > now` 的有效锁，When 强制释放，Then 409 `LOCK_NOT_EXPIRED`，账本、座位、审计三者都不变。
- AC11 Given 全量套件，When `npm run typecheck` 与 `npm test`（PowerShell + `npm.cmd`），Then 双双干净且既有 343 项不回归。

## Implementation Notes

**落地与规格的逐条对应**

- **迁移**（`prisma/migrations/20261212120000_add_ticket_void_and_refund`）：`ticket.voided_at`（可空）、`refund_record`（`ticket_id` 唯一、`amount_cents` INTEGER、`status` 枚举单值 `registered`、`created_at`）、`ops_action_log`（action / show_id / seat_id / ticket_id / outcome / created_at + `(action, created_at)` 索引）；同一条迁移里删旧的全量唯一、建 `ticket_seat_show_voided_key`（`UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`）。
  - **实现偏差（机器事实，不是措辞）**：spec 写 `DROP CONSTRAINT "ticket_seat_id_show_id_key"`，而 Prisma 的 `@@unique` 在 PostgreSQL 上落成的是**唯一索引**（`CREATE UNIQUE INDEX`，见迁移 `20261211200000_add_ticket`），所以实际用 `DROP INDEX IF EXISTS`；迁移注释里写明了「若对端库把它建成约束，等价语句是 `ALTER TABLE ... DROP CONSTRAINT`」。
- **状态机**：`sold→available` 已进白名单（`src/seat/seat-state.ts`）；`tests/lock.test.ts` 原本把这条边列为「非法」，本轮改为「非法样例换成 `sold→locked`」并新增一条正向用例（白名单生效 / 座位不在 `sold` 时仍 `false`）。
- **强制释放**（`src/seat/force-release.service.ts`）：`SELECT seat … FOR UPDATE` → `available` 幂等 / `sold` 409 `SEAT_NOT_LOCKED` → 未过期锁 409 `LOCK_NOT_EXPIRED` → 注入的 `hasOpenOrderOnSeat` 为真则 409 `ORDER_HOLDS_SEAT` → `updateMany` 置该座全部未释放锁的 `released_at` → `releaseLockedSeat`（先账本后座位，同一事务）→ 审计。
- **作废**（`src/order/void-ticket.service.ts`）：顺序固定为「退款记录 → 票失效 → 订单 `closed` → （未开场才）座位释放 → 审计」；并发靠票行锁 + `refund_record.ticket_id` 唯一（P2002 时在事务外回读按幂等返回）。
- **对账**（`src/ops/reconcile.service.ts`）：规则 2 跳过 `voided` 票；新增规则 5 `ORDER_ON_SELLABLE_SEAT`（未关单订单的座位存在且 `status='available'`，孤儿订单不归本规则）。`ReconcileInput.tickets` 的类型改为 `readonly TicketKey[]`（`voided` 必填），漏填会被类型检查拦下。
- **路由合成**（`src/ops/ops.routes.ts`）：`/locks` + `/reconcile` + 两条写入口合成一个 `createOpsRouter`，`locks.routes.ts` / `reconcile.routes.ts` 已删；`src/app.ts` 单次挂载、`operatorToken` 单次注入。
- **组合根**（`src/app.ts`）：`AppDeps` 拆成 `AppReadDeps`（十条只读）+ 两条写命令；两条写命令的默认实现**在 createApp 内**用「最终解析后的只读依赖」装配，因此覆盖 `hasOpenOrderOnSeat` / `readShowRefs` 会一并作用到默认写命令，测试也可整体替换写命令（403 零调用用例就这么做）。
- **审计**（`src/shared/audit.ts`）：`writeOpsAudit(tx, entry)` 是唯一写 `ops_action_log` 的地方；`tests/module-boundary.test.ts` 新增三条契约（运营域不得值导入两条写实现 / 两条写实现落在各自域 / 除 `writeOpsAudit` 外任何地方不得出现 `opsActionLog.*` 且两域都真的在调它）。
- **查询**：`GET /api/tickets` 的每一项新增 `voided: boolean`（`voided_at !== null`），`where` 与分页不变（作废票仍属本人，历史可见）；`tests/query.test.ts` 的字段集断言同步。

**冻结块的两处增补（人方批准后才写）**

- 人方 2026-12-12 11:47 批准四处推荐（订单转 `closed` / 以座位为键 / 未过期锁不许强放 / 审计落表 + 不新建验票端点）。其中 ①②④ 草案已写进冻结块，**③ 原本只写在 Open Questions 里**，故按批准把它落成冻结块的一条 `Always` 与一行 I/O 矩阵（「座位被未过期的锁持着 → 409 `LOCK_NOT_EXPIRED`」），并补 AC12。这是**先获批后改**，`## Spec Change Log` 因此仍为「（暂无）」。
- 一处机器事实偏差：草案写 `DROP CONSTRAINT "ticket_seat_id_show_id_key"`，实际 Prisma 的 `@@unique` 在 PostgreSQL 上落成唯一**索引**，故迁移用 `DROP INDEX IF EXISTS`（注释里给了对端约束形态的等价语句）。迁移文件一经应用不可改，偏差记在这里与 `schema.prisma` 注释，不回改迁移。

**规格没写、由实现按既有口径补齐的三处边界**

1. **座位不存在 / 不属于该场次** → 404 `SEAT_NOT_FOUND`（与锁座 / 取消同码同语义）。矩阵未列这一行，但「`showId` 下的这一格」是全仓统一的定位口径。
2. **未开场作废但座位已不在 `sold`**（脏库 / 被外部改过）→ 不回滚整笔：票仍作废、退款仍登记，返回 `seatReleased: false` 并打一条 warn。理由是 FR-13 的首要目的是「票失效 + 退款登记」，回滚会让运营**永远处置不了这张异常票**（本故事要修的问题本身）。座位不归这张票时，放不放都不改变它现在的归属。代价：AC4 的「座位回 `available`」在脏库上不成立，但那种库本来就不满足任何不变式。
3. **场次行缺失**（`readShowStartsAt` 返回 `null`）→ 按「已开场」处理（不释放座位）。拿不到开场时间就不敢把座位放回可选 —— 已放映的座位再卖一次比「漏放一次」严重得多；同时打一条 warn。

**评审 patch 的落地（6 处，均最小改动）**
- 新增 4 条用例（`tests/ops-actions.test.ts` 23 → 27）：`locked` 座位 + `paid` 订单 → 409（VG1）；场次行缺失 → 不释放座位（VG2，HTTP 一条 + 注入 `readShowStartsAt: () => null` 一条）；座位已不在 `sold` → 部分成功（VG3）；同座并发强放恰一次生效（#6）。四条都用「改坏代码即变红」真跑确认（收窄 `status in`、改 `startsAt !== null &&`、改 `throw concurrentConflict()`、去掉 `FOR UPDATE`）。
- `README.md` 两处口径修正：2.5 段的 `closed_at` 写入点由两处改三处（补「已退款作废」来源）；3.2 curl 段 `$SHOW` 占位 + 补 400 `INVALID_ARGUMENT` 一行。

**已知后果（待裁定，已登记）**

- **已开场作废的座位会被 3.3 的规则 1 报出**（`SOLD_WITHOUT_TICKET`）：座位仍 `sold`、票已失效，规则 1 的判据是「`sold` 必须**有**票」。本 spec 只授权改规则 2，故规则 1 原文未动；建议文本与处置选项已写进 `spec-3-3-reconciliation-alert.md` 的 `## Spec Change Log`（标注「待确认」），并由 `tests/ops-actions.test.ts` 的用例把当前口径钉住。

## Spec Change Log

（暂无 —— 冻结块原文未改；本故事对 3.3 的两处判据变更建议登记在 `spec-3-3-reconciliation-alert.md` 的 `## Spec Change Log`，标注「待确认」。）

## Review Triage Log

三层评审（盲审 15 条 / 边界 6 条 / 验证缺口 3 条）= 24 条裁定。#1–#19 为盲审与边界，`VG1`–`VG3` 为验证缺口层（该层自证，按 filed evidence 直接裁定）。

| # | 来源 | 主张 | 裁定 | 证据与处置 |
|---|---|---|---|---|
| 1 | 盲审 | 作废不校验 `order.status`：`pending` 订单也会登记退款、`closed` 可二次退 | `false` | `ticket` 只能由 2.2 的结算事务生成，且同事务把订单置 `paid`（`payment.service.ts` 的 success 分支）——「`pending` + 票」「`closed` + 票」都不能由应用路径产生。应用层再判一次状态只是给不可达状态加分支。 |
| 2 | 盲审 | README 2.5 段仍写 `closed_at` 只有两个写入点，实为三处（含 3.2 作废） | `medium` → **patch** | 真：`README.md:276` 写「2.2 的 fail 回调是第二个写入点，两处都写才不漏统计」。作废也成为写入点后，按该段口径统计会漏一半（退款作废的关单）。改 README。 |
| 3 | 盲审 | 退款无读出口，金额/状态只能看首次响应 | `low` → 驳回 | 修法是新增读端点（公开面），超出「直接改正」；spec 已裁定审计表「只写不读」，退款同理可查库；作废响应本身带回 `refund`。 |
| 4 | 盲审 | `alreadyVoided` 缺 `seatReleased`，与首次形状不对称 | `false` | 幂等重放不改变座位（`void-ticket.service.ts` 的已作废分支零写入），没有「座位被释放与否」的新事实可报；座位现状另有座位图出口。 |
| 5 | 盲审 | 强制释放的幂等只在「座位仍 available」时成立，重试可能误放他人新锁 | `false` | 未过期锁检查排在幂等分支之后第一道：他人刚锁上 → 座位 `locked` 且有未过期锁 → 409 `LOCK_NOT_EXPIRED`，不会碰那把锁。主张描述的「误放新人锁」路径不存在。 |
| 6 | 盲审 | `force-release` 无并发用例，而注释宣称 `FOR UPDATE` 串行化同座并发 | `medium` → **patch** | 真：`tests/ops-actions.test.ts` 全部串行调用。补 `Promise.all` 两条，断言恰一次 `released` + 一次 `alreadyReleased` + 恰 1 行审计。 |
| 7 | 盲审 | `ops_action_log` 无 `actor`/理由列，且无 `seat_id`/`ticket_id` 索引 | `low` → 驳回 | `actor` 需运营角色体系（spec 的 Never 明确不做）；索引修法是**新迁移**（已应用的迁移不可改），审计表只写不读、按 id 反查是人工 SQL，不为此再加一条迁移。 |
| 8 | 盲审 | `action`/`outcome` 是裸 `TEXT` 无 CHECK，与 `RefundStatus` 单值枚举不一致 | `false` | 写入点唯一（`src/shared/audit.ts`），两个字段的类型是 `OpsAction` / `OpsOutcome` 联合类型，编译期即闸；DB CHECK 不增加保护。枚举用于 `RefundStatus` 是因为它有「状态」语义，而 `action` 是动作名。 |
| 9 | 盲审 | 迁移只 `DROP INDEX IF EXISTS`，对端库若落成约束则静默无效 | `false` | Prisma 的 `@@unique` 在 PostgreSQL 上恒为唯一索引（迁移 `20261211200000_add_ticket` 即 `CREATE UNIQUE INDEX`），不存在「落成约束」的分支；即使残留旧全量唯一，AC9 用例的第二张有效票会撞 `P2002` 当场变红，不是静默。 |
| 10 | 盲审 | 测试计数对不上（343+24+6+1=374 ≠ 376；`ops-actions` 实际 23 个 `it`） | `low` → 驳回 | 主张成立（实测 `ops-actions.test.ts` 23 个 `it`、全量 376），但修法是改本 spec 的计数句 —— 按评审规则「修法是编辑本次 spec」一律驳回。 |
| 11 | 盲审 | `## Open Questions` 整段删除，四处裁定的依据无落点 | `low` → 驳回 | 修法同样是编辑 spec。按规则驳回；依据事实上在 `## Design Notes` 1/2/5 与 `## Implementation Notes`，只在「不建读端点」一处偏薄（#3 已单列）。 |
| 12 | 盲审 | AC12 插在 AC11 之前，顺序错位 | `low` → 驳回 | 修法是编辑 spec 的 AC 列表。编号即契约，重排不改变任何判据。 |
| 13 | 盲审 | README 未写两条写入口的 400 `INVALID_ARGUMENT`（已实现且有测试） | `medium` → **patch** | 真：`parseIdParam` 对非正整数路径参数抛 400，`tests/ops-actions.test.ts` 有用例，README 没写。与 2.6 段记录越界 400 的详尽程度不一致。 |
| 14 | 盲审 | README 的 force-release curl 硬编码 `/shows/1/`，同文件别处用 `$SHOW` | `medium` → **patch** | 真：种子库场次 id 不保证为 1，硬编码的示例照抄会 404。改 `$SHOW`。 |
| 15 | 盲审 | `parseIdParam` 复制了座位域的正则，且接受 `007` 却报「必须为正整数」 | `low` → 驳回 | 与 `src/seat/params.ts` 同口径是**有意**的（运营域不得值导入座位域，边界测试要拦）；`007` 在既有两条路径同样被接受，只收紧运营域会造出第二套 id 判定。 |
| 16 | 边界 | 座位 `available` 但仍有有效锁时返回 `alreadyReleased`，不清账本，R3 无法由端点清除 | `low` → 驳回 | 真但轻：该形态属脏库；1.3 的扫描器在锁到期时会清账本（座位非 `locked` 只清账本），会自愈。在此分支加清理会违背冻结块的「幂等不改账本」并要加审计语义。 |
| 17 | 边界 | 座位 `locked` 但已挂有效票时强放 → 座位可再售，出票永远撞偏唯一索引 409 | `low` → 驳回 | 需外部改库才可达（票只能由「座位 `sold` + 支付成功」产生）；加守卫要多一条跨域只读注入，超出最小改动，且该脏态本就不满足任何不变式。 |
| 18 | 边界 | 未过期锁 + 未关单订单同时存在时，先报 `LOCK_NOT_EXPIRED` 会给出无效提示 | `low` → 驳回 | 订单接管必然先置 `lock.released_at`（D-049），二者同真需外部改库；固定顺序是「先锁后订单」这一既有语义的直读。 |
| 19 | 边界 | AC2 的「`paid` 订单占着座位」不可达：已支付座位正常是 `sold`，先落 `SEAT_NOT_LOCKED` | `false` | 代码正确：矩阵行可由「`locked` + `paid` 订单」的脏库形态满足，正常账本下 `paid` 即 `sold`、强放本就不该管。测试缺口由 `VG1` 补。 |
| 20 | 边界 | AC10 用例未断言 `status` 与 `total` | `low` → 驳回 | 对账是全库的，共享种子库自带 16 条不一致，`status` 恒为 `mismatch`；用例改成断言「本场次无明细」是唯一可成立的口径。修法只能是编辑 spec 或写一条恒真的断言。 |
| VG1 | 验证缺口 | `hasOpenOrderOnSeat` 的 `paid` 一半无任何用例（收窄成 `['pending']` 全绿） | `medium` → **patch** | 该层已实跑变异（收窄后套件仍全绿）。补「`locked` 座位 + `paid` 订单（+票）→ 409 `ORDER_HOLDS_SEAT`」并断言账本 / 座位 / 审计三不动。 |
| VG2 | 验证缺口 | 场次行缺失 → 按已开场处理的默认值无用例（改成 `startsAt !== null && …` 仍全绿） | `medium` → **patch** | 补「票所属 `showId` 无场次行 → 200 `{voided:true, seatReleased:false}`、座位仍 `sold`、退款 1 行」。 |
| VG3 | 验证缺口 | 「座位已不在 `sold` 不回滚」的部分成功语义无用例（改成 `throw concurrentConflict()` 仍全绿） | `medium` → **patch** | 补「未开场作废 + 座位 `available` → 200 `{voided:true, seatReleased:false}`、退款 1 行、座位不变」。 |
| 21 | 边界 | 审计表缺 `ticket_id` / `seat_id` 索引（与 #7 同根因） | `low` → 驳回 | 同 #7：已应用迁移不可改，补索引要开新迁移，而审计表只写不读、无读端点。 |

## Design Notes

1. **两条跃迁不同源**：`locked → available` 复用 `releaseLockedSeat`（先账本后座位）；`sold → available` 没有账本可置（票是账本但不能置位），只能直接走 `transitionSeat`。作废事务里顺序是「退款记录 → 票失效 → 订单关闭 → 座位释放」，前两步是判据来源，后两步是状态变更——反序会让「票没失效、座位已放出」对下一个请求可见。
2. **为什么强制释放以座位为键**：锁可能不存在（种子库与 1.3 遗留的「`locked` 无账本」），而运营看到的永远是座位图上的那一格。以座位为键同时天然覆盖「有锁」与「无锁」两种卡死，且幂等键就是人给的参数，不需要先查 `lock_id`。
3. **作废置 `closed` 的连锁**：`Order.status` 只有三态，作废若不动订单就与 R5 对撞。选 `closed` 后，「已退款作废」与「未支付超时」共用终态，靠 `refund_record` 是否存在区分——这是三条约束（不扩枚举、R5 零误报、留退款台账）同时成立的唯一位置。
4. **R5 的判据边界**：只看「未关单订单的座位存在且 `status='available'`」。不检查 `expires_at`（那是 2.5 的账），不检查票（票的一致性归规则 1/2），因此单纯「`pending` 订单 + 座位 `locked`」的接管形态仍然零误报。
5. **偏唯一索引替换全量唯一**：`@@unique([seatId, showId])` 的初衷是「超卖最终闸」，作废后它的语义应变成「一座一**有效**票」。落法是新迁移里 `DROP CONSTRAINT` + `CREATE UNIQUE INDEX ... WHERE voided_at IS NULL`，且 `@@unique([orderId])` 保持全量（一单一票不因作废而放开）。schema 无法表达偏索引，注释与 README 必须写明「`prisma db push` 会丢它」。
6. **审计只在生效时写**：幂等重放不写行，否则「重复点两次」会被误读成两次处置。`outcome` 列只在需要区分处置结果时使用（`applied`），幂等分支直接返回不落行。
7. **并发正确性不靠应用层判重**：作废靠 `refund_record.ticket_id` 唯一约束与 `FOR UPDATE` 行锁；强制释放靠座位行锁 + 状态机跃迁的行数判据。两者都不允许「先查再判」。

## Verification

**Commands:**
- `npm run typecheck` — expected: 无错误
- `npm test` — expected: 全绿（既有 343 项 + 新增，含并发与幂等用例）
- `npx prisma migrate deploy`（或 `db:migrate`）后再跑全量 — expected: 迁移可重放，测试夹具不受影响

**Manual checks:**
- `curl -X POST -H "X-Operator-Token: $OPERATOR_TOKEN" localhost:3000/api/ops/shows/1/seats/<lockedSeatId>/force-release` — 种库里任一 `locked` 座位应 200 并变 `available`，重复调用回 `alreadyReleased`。
- 真锁 → 真下单 → 真支付出票后作废该票：`GET /api/tickets` 应显示 `voided:true`，座位回可选，`POST /api/ops/reconcile` 仍 `consistent`。

**结果（2026-12-12）**
- `npm run typecheck`：干净（0 错误）。
- `npm test`：**22 文件 / 380 项全绿**（既有 343 项不回归；新增 `tests/ops-actions.test.ts` 27 项 + `tests/reconcile.test.ts` 6 项 + `tests/lock.test.ts` 1 项，另有两处既有断言随 schema 变化同步：票表列集、票的唯一索引形状）。主控独立复跑两次确认（评审 patch 前 376、patch 后 380）。
- `npx prisma migrate deploy`：新迁移一次通过、可重放（`prisma migrate status` → up to date）；`tests/global-setup.ts` 现在同时校验两条迁移专属偏索引，缺任一条在测试前置就 fail-fast。
- 手工验收按上面两条真跑（种库 `locked` 座位强放 → `released` / 重复 → `alreadyReleased`；真锁 → 真下单 → 真支付 → 作废 → 票 `voided:true`、座位可选、对账 `consistent`）。
- **反向验证（真跑后逐一回退）**：
  1. 删掉票的偏唯一索引 → `tests/global-setup.ts` 先 fail-fast（明确报出「偏索引不存在」），且 DB 层复验：同一座位可插两张**有效**票（AC9 的 `P2002` 断言随即失去能力）。恢复索引后复验：作废后再售 OK、第二张有效票被拒。
  2. 作废不把订单置 `closed` → 「未开场作废」与「作废后对账」两条用例红（R5 当场报出「座位 available + 订单 paid」）。
  3. 去掉开场判定（`started` 恒 `false`）→ 「已开场作废」「开场边界」「已开场作废后的规则 1」三条用例红。
  4. 审计改用全局 client 写（脱离事务）→ 「审计行随事务回滚一起消失」用例红。

**人方真机验收（2026-12-12 14:15–14:18，`npm run dev:api` + curl，show=1）**

- 强制释放：种子 `locked` 无账本座位 12（A12）→ 200 `{"released":true}`，座位回 `available`；同座再调 → 200 `{"alreadyReleased":true}`。
- 三种拒绝：真锁座位 2（TTL 未过期）→ 409 `LOCK_NOT_EXPIRED`；下单后座位 2 → 409 `ORDER_HOLDS_SEAT`；已售座位 1 → 409 `SEAT_NOT_LOCKED`。
- 鉴权：无 `X-Operator-Token` → 403 `OPERATOR_UNAUTHORIZED`。
- 全流程作废：锁 2 → 下单 11051 → 网关 success 出票 2160 → 作废 → 200 `{voided:true, seatReleased:true, refund.amountCents:4500}`；票 `voided:true`、座位 `available`、订单 `closed`（`closedAt` 与作废同刻）；重复作废 → 200 `{alreadyVoided:true}` 且退款仍 1 行。
- 作废后再售同座（AC9）：`acceptance-holder-002` 锁 2 → 下单 11052 → success 出票 2161 插入成功；此时该座两张票中恰一张 `voided_at IS NULL`。
- 审计：`ops_action_log` 恰 2 行（`force_release` seat 12、`void_ticket` ticket 2160，`outcome=applied`）—— `alreadyReleased` 与三次 409 均未写行。
- **对账口径**：`POST /api/ops/reconcile` 在这台机器上是 `mismatch / total 17`，且两次调用（作废后、再售后）完全不增不减、样本一致；逐条归因为**既有脏数据**：9 条 `LOCKED_SEAT_WITHOUT_OWNER` = 种子写死的 `locked` 座位（无账本，见 `deferred-work.md` 1.3 条目）、6 条 `SOLD_WITHOUT_TICKET` = 种子的 6 个 `sold` 座位、2 条 `VOIDED_WITHOUT_REFUND` = 03:58 两条历史票（规则 6 正确检出，非本故事产生）、`tests` 遗留的两场 `tmp reverse` 场次。故 AC10 的「`consistent`」只能在测试夹具里成立（种子自身就不自洽），本条验收结论取「**本次作废零新增不一致**」，并顺带确认规则 2 已排除作废票（`TICKET_WITHOUT_SOLD_SEAT: 0`，座位 2 作废后已回 `available`）与 R5 不误报（`ORDER_ON_SELLABLE_SEAT: 0`）。
- 未在真机覆盖：AC5（已开场不释放座位）与 AC7（并发同票恰一次退款）—— 库里无已开场场次、手工也构造不出并发；两者由 `tests/ops-actions.test.ts` 的专用用例覆盖（开场边界用例含 `startsAt == now`）。
