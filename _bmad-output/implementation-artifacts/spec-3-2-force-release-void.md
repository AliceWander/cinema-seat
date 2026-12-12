---
title: 'Story 3.2 运营强制释放与作废（含退款登记）'
type: 'feature'
created: '2026-12-12'
status: 'draft' # 草案，待人方批准冻结块（五处待确认决策见 Open Questions）
route: 'dispatch'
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
- 权限沿用 3.1：`X-Operator-Token` 全等比对，缺失与错值同码同文案 403 `OPERATOR_UNAUTHORIZED`；响应 `Cache-Control: no-store`。
- 域边界不变：`src/ops/` 不 import `src/shared/db`，写命令由 `src/app.ts` 注入；`src/seat/` 与 `src/order/` 不得 import `src/ops/`。
- 票的唯一性语义从「一座一票」收敛为「一座一**有效**票」：`UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`，作废后该座位可再次售出。

**Never:**
- 不做真实退款回调、不引入退款状态机流转（PRD §4 FR-13「决定」：v1 只登记「已登记」）。
- 不补 `order.paid_at`（D-054 的本故事答复：`refund_record.created_at` 足够回答时间轴）。
- 不为运营造角色矩阵 / 会话（仍是单静态令牌，同 3.1）。
- 不提供「删除票行」路径：票行一律保留，失效只由 `voided_at` 表达（历史可追）。
- 不对账本做批量修复：本故事只处置**单个**目标，不做「一键清库」。
- 不改 1s 扫描器的周期与判定，也不把本故事并进扫描器。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 强制释放卡死锁 | 座位 `locked`，有已过期未释放的锁 | 200 `{ released: true }`；账本置 `released_at`、座位回 `available`、审计 1 行 | — |
| 强制释放无账本座位 | 座位 `locked`，没有任何有效锁、无未关单订单 | 200 `{ released: true }`（只放座位）；审计 1 行 | — |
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
- `src/app.ts:37-51` `AppDeps` / `defaultDeps`、`:59` `createApp(overrides)`、`:110`/`:121` 两处 `/api/ops` 挂载 —— **本故事顺手把三个 ops router 收成一个**（3.3 评审 deferred D4：`operatorToken` 已注入两次）。
- `src/seat/seat-release.ts:41` `releaseLockedSeat(tx, {seatId, showId})`（`locked → available`，返回是否赢下跃迁）；`src/seat/seat-state.ts:31` `transitionSeat`（`sold → available` 要直接用它，`releaseLockedSeat` 只做 `locked`）。
- `src/seat/show-refs.ts:27` `readShowRefs(showIds)` 已带 `startsAt`（开场判定用它，不再新写查询）。
- `src/seat/seat-status.ts:24` `readSeatStatuses`（订单域读座位状态的唯一入口）；`src/seat/lock.queries.ts:39` `listActiveLocks(now)`。
- `src/order/payment.service.ts` 的 `FOR UPDATE` +「先锁行再判定」骨架（作废事务照抄这一形状）；`src/order/query.service.ts:214` `listTickets` 的 `select` 要加 `voidedAt` 并映射成 `voided: boolean`。
- `prisma/schema.prisma:139-155` `Ticket` 无状态列、`@@unique([seatId, showId])` **全量唯一**（作废后再售会插不进第二张票，必须转偏索引）；`:97-124` `Order` 只有 `pending|paid|closed`；`show.startsAt` 存 UTC。
- `tests/module-boundary.test.ts:153-199` 已钉「ops 不 import `src/shared/db`」「ops 只允许 `import type` 依赖两域」—— 新增写路由必须由组合根注入写命令，否则这条断言会红。
- `tests/reconcile.test.ts` 的规则 2 / 规则 4 夹具与假快照 `Snapshot` 形状（新规则 R5 要接进 `collectMismatches` 与 `Snapshot.openOrderSeats`）。
- `src/shared/errors.ts:5-71` 错误码表（新增 `TICKET_NOT_FOUND` / `ORDER_HOLDS_SEAT`，其余复用 `SEAT_NOT_LOCKED` / `OPERATOR_UNAUTHORIZED`）。

## Open Questions

> 以下五处需要人方点头，答完才置 `ready-for-dev`；`2026-12-12 11:31` 已确认两条（①保留票行+`voided_at`、②加 R5），其余为我按最小改动给出的推荐。

1. **作废时订单要不要转 `closed`？**（推荐：转）不转会留下「`paid` 订单 + 座位 `available`」——正是 R5 要报的形态，等于每次作废都制造一条不一致。转 `closed` + `refund_record` 让「该座生命周期终结」有账可查，且 R5 不再误报。代价：`closed` 的含义从「未支付超时」扩到「已退款作废」，两者靠有没有 `refund_record` 区分。
2. **强制释放的对象是座位还是锁？**（推荐：座位）以锁为键救不了「`locked` 但无账本」的座位（种子库 10 座、1.3 登记的遗留），而那正是 3.3 规则 4 报出的形态；以 `(showId, seatId)` 为键两种都能处置，且天然幂等。
3. **未过期的锁允许强制释放吗？**（推荐：不允许）「卡死」= 已过期仍未回收。未过期时运营应等扫描器或让观众取消；放开会给出「运营能随时抢走活跃持锁」的口子。若现场确需清场，另立「按场次清场」的故事。
4. **审计落地形态？**（推荐：新表 `ops_action_log`，不配读端点）FR-13 要求「留痕、可追溯」，只打日志无法按 `ticketId` 反查。表只写不读，运维查库；造读端点会多一份无消费方的契约（同 D-015 口径）。
5. **验票口径？**（推荐：不新建验票端点）v1 没有检票入口，`GET /api/tickets` 增 `voided` 字段即让「作废票」在观众侧可见；「验票必拒」由「`voided_at IS NULL` 才算有效」这一条判据承载，并由 3.3 的规则 2 排除已作废票反向钉住。

## Tasks & Acceptance

**Execution:**
- [ ] `prisma/migrations/<ts>_add_ticket_void_and_refund/migration.sql` — 加 `ticket.voided_at`（可空）、`refund_record` 表（`ticket_id` 唯一、`amount_cents` 整数、`status` 枚举单值 `registered`、`created_at`）、`ops_action_log` 表；**同一条迁移里**把 `ticket` 的 `UNIQUE (seat_id, show_id)` 换成偏唯一索引 `WHERE voided_at IS NULL`；`prisma/schema.prisma` 同步模型与注释（迁移文件一经应用不可改，注释偏差写 schema，D-044）。
- [ ] `src/seat/force-release.service.ts` — `forceReleaseSeat({ showId, seatId, now })`：事务内 `SELECT seat FOR UPDATE` → 已 `available` 返回幂等、`sold` 抛 `SEAT_NOT_LOCKED` → 有未关单订单抛 `ORDER_HOLDS_SEAT`（查询走注入的 `hasOpenOrderOnSeat`，座位域不碰 `order` 表）→ 置该座位所有 `released_at IS NULL` 的锁（`>= 0` 行）→ `releaseLockedSeat` → 写审计。
- [ ] `src/order/void-ticket.service.ts` — `voidTicket({ ticketId, now })`：事务内 `SELECT ticket FOR UPDATE` → 已 `voided_at` 回读退款记录返回幂等 → 取 `order.amountCents` → 插 `refund_record`（撞 `ticket_id` 唯一 = 并发已作废，回读后按幂等返回）→ 置 `ticket.voided_at` → 订单 `paid → closed`（写 `closed_at`）→ 用注入的 `readShowRefs` 判开场：未开场则经 `transitionSeat` 把座位 `sold → available`，已开场跳过 → 写审计。
- [ ] `src/ops/actions.routes.ts` — `createOpsActionsRouter(deps)`：`POST /shows/:showId/seats/:seatId/force-release` 与 `POST /tickets/:ticketId/void`，先 `no-store` 再过闸；**三个 ops router 合并成一个**（`/locks`、`/reconcile`、两条写入口），`src/app.ts` 只挂一次、`operatorToken` 只注入一次。
- [ ] `src/shared/audit.ts` — `writeOpsAudit(tx, entry)`（唯一写 `ops_action_log` 的地方，供两域事务调用）。
- [ ] `src/shared/errors.ts` — 新增 `TICKET_NOT_FOUND`（404）与 `ORDER_HOLDS_SEAT`（409）及各自的工厂函数；`web/src/api.ts` 的错误码表同步（若前端需要展示文案）。
- [ ] `src/order/query.service.ts` / `query.routes.ts` — `listTickets` 的 `select` 加 `voidedAt`，视图加 `voided: boolean`（不改分页与身份过滤）。
- [ ] `src/ops/reconcile.service.ts` — 规则 2 加「票未失效」判据（`voided` 的票不参与规则 2）；新增规则 5 `ORDER_ON_SELLABLE_SEAT`（未关单订单的座位存在且 `status='available'`）；`Snapshot.openOrderSeats` 已是现成输入。
- [ ] `tests/ops-actions.test.ts` — 新建：矩阵 11 行逐条 + 幂等重放（同 `lock_id` / `ticket_id` 重复调用断言行数与座位状态不变）+ 并发作废同一票恰一次退款（`Promise.all` 两请求，`refund_record` 1 行）+ 开场边界（`startsAt == now` 视为已开场）+ 403 双 body 相同且写命令零调用 + 审计行数与 `outcome` 正确。
- [ ] `tests/reconcile.test.ts` — 规则 2 排除已作废票、R5 检出「`paid` 订单 + 座位 `available`」、作废后整体仍 `consistent` 三条用例。
- [ ] `tests/module-boundary.test.ts` — 补一条：`src/ops/` 不 import 两域的**写**实现（只允许 `import type`）。
- [ ] `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md` — 在 `## Spec Change Log` 写「建议改成」的文本（规则 2 加「有效票」限定、新增 R5），标注待确认；**冻结块原文不动**。人方 2026-12-12 11:31 的「要，纳入 3.2」是授权来源，逐字记进去。
- [ ] `README.md` — 两个新接口段（curl + 响应字段 + 幂等语义 + 开场口径）、架构树与测试树计数同步。
- [ ] **反向验证**：① 去掉偏唯一索引 → 「作废后再售同座」用例红；② 作废不置订单 `closed` → R5 用例红；③ 去掉开场判定 → 「已开场不释放座位」用例红；④ 审计写入移出事务 → 回滚后审计行残留用例红。真跑后逐一回退。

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
- AC11 Given 全量套件，When `npm run typecheck` 与 `npm test`（PowerShell + `npm.cmd`），Then 双双干净且既有 343 项不回归。

## Implementation Notes

## Spec Change Log

（暂无）

## Review Triage Log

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
