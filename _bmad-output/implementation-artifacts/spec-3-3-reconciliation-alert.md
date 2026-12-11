---
title: 'Story 3.3 超卖告警与对账（座位 ↔ 锁 ↔ 订单 ↔ 票）'
type: 'feature'
created: '2026-12-12'
status: 'ready-for-dev' # 冻结块 2026-12-12 人方批准（四处裁定全按推荐）；批准后停，待新会话从实现接起
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '5ae01a3'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 座位状态与它的两份账本（`lock` / `ticket`、`order`）一旦脱节——座位卖了没票、票在座位没卖、锁压在没人持有的座位上——观众侧看不出异常，运营也不知道，只有出事时才发现。FR-14 要求这台「比对机器」持续存在，且一致时零误报。

**Approach:** 在 `src/ops/` 加手动触发端点 `POST /api/ops/reconcile`（复用 3.1 的运营令牌闸），一次只读扫描四类数据（座位状态 / 有效锁 / 全部票 / 未关单占位），用四条固定不变式比对，返回分类计数与不一致明细，并对每条打结构化告警日志。**不做定时对账，不自动修复。**

## Boundaries & Constraints

**Always:**
- 座位状态的唯一真相源是 `seat.status`（ADR-3）；`lock` / `ticket` 只作账本被比对，禁止用「有无锁记录 / 票记录」反推座位状态。
- 四条不变式，键统一 `(showId, seatId)`，逐条独立计数、不合并成一句「不一致」：
  1. `SOLD_WITHOUT_TICKET` — `status='sold'` 但无对应票。
  2. `TICKET_WITHOUT_SOLD_SEAT` — 有票但座位存在且 `status≠'sold'`。
  3. `ACTIVE_LOCK_ON_UNLOCKED_SEAT` — 有效锁（`released_at IS NULL`）但其座位存在且 `status≠'locked'`。
  4. `LOCKED_SEAT_WITHOUT_OWNER` — `status='locked'` 但既无有效锁、也无未关单（`pending`/`paid`）占位。
  - `seat` 行缺失（`lock` / `ticket` 指向不存在的座位）归入对应规则并带 `seatMissing: true`。
- 一致即零误报：健康数据（正常锁 / 订单接管 / 已出票）上四条规则全为零，这是核心判据。
- 明细与计数分离：`counts` 恒为全量真值，`mismatches` 可截断（默认 200）并带 `truncated`。
- 报告按 `type`、`showId`、`seatId` 升序，同一 `(type, showId, seatId)` 只出现一次。
- 检出不一致**不改 HTTP 状态**：仍 200 + `status='mismatch'`（报告是数据，不是故障）；403 只用于身份，5xx 只用于读取出错。
- 权限沿用 3.1：`X-Operator-Token` 全等比对，缺失与错值同文案 403 `OPERATOR_UNAUTHORIZED`；响应 `Cache-Control: no-store`。
- 域边界不变：`src/ops/` 不 import `src/shared/db`，只经各域导出的只读查询函数、由 `src/app.ts` 注入。

**Never:**
- 不做定时对账、不加 `RECONCILE_INTERVAL_MS` 之类开关（ADR-5：对账走手动端点，定时会让「注入→检出」在测试里不确定）。
- 不对不一致做自动修复（改座位状态、补票、删锁一律不做）——只报告，处置属 3.2。
- 不加审计表、不改 `prisma/schema.prisma`、不新增迁移、不新增错误码。
- 不把对账并进 1s 扫描器，也不复用它的周期（ADR-5 的两套独立任务）。
- 不纳入「`pending` 订单已过 `expires_at` 仍 `pending`」（关单漏跑）：那是 2.5 `order-sweeper` 的账，`/health` 已监控其 `running`；纳入需容差，关单慢一拍就误报。
- 不在 `src/seat/` / `src/order/` 出现任何 ops 的 import（含 `import type` 反向）。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 一致数据 | 一场 3 座：`available` / `locked`+有效锁 / `sold`+票；另 1 座 `locked` 且被 `pending` 订单接管 | 200 `status='consistent'`、`total=0`、四类 `counts` 全 0、`scanned` 四值正确 | — |
| 注入任一不一致 | 上述基础上人为改一处 | 200 `status='mismatch'`、对应 `counts=1`、明细含该 `(type, showId, seatId)` | — |
| 明细超上限 | 注入 250 条同类 | `counts` 250、`mismatches` 200、`truncated=true` | — |
| 无令牌 / 错令牌 | 无 `X-Operator-Token` 或错值 | 403、body 逐字节相同 | `OPERATOR_UNAUTHORIZED`，`no-store` |
| 扫描途中刚好有提交（半态） | 首扫命中、复扫不再命中 | 最终不报（Design Note 3） | — |
| 读取查询抛错 | DB 故障 | 500 `INTERNAL_ERROR`，绝不伪装成「一致」 | errorHandler |

</frozen-after-approval>

## Code Map

- `src/ops/locks.routes.ts:16-19` `OPERATOR_TOKEN_HEADER` + `requireOperator(req, operatorToken)`（模块私有、非中间件形状）；`:43` `createOpsRouter` 现只 `GET /locks`，`:48` `no-store` 设在闸**之前** —— 对账路由照此顺序。
- `src/ops/locks.service.ts:43` `toActiveLockList(rows, now)` —— 「纯函数组装视图」先例，比对逻辑照此放 `reconcile.service.ts`。
- `src/app.ts:37-51` `AppDeps`/`defaultDeps`；`:59` `createApp(overrides = {})`；`:91-97` `/api/ops` 装配。
- `src/seat/lock.queries.ts:39` `listActiveLocks(now)` —— **已注入给 ops，直接复用**（规则 3/4 的「有效锁」来源）。
- `prisma/schema.prisma:139-155` `Ticket` 无状态列、`@@unique([seatId,showId])`；`:97-124` `Order` 只有 `pending|paid|closed`；模型间**无外键** → 孤儿行可能存在。
- **缺口（只能建在各自域内）**：无「按状态批量取座位」「全量票」「全量未关单占位」。`src/order/query.service.ts:96` `findPendingSeatIds` 限本人、`listOrders`/`listTickets` 强制 `holderId`+分页，均不可复用。
- `tests/module-boundary.test.ts:153-186` 已钉「ops 不 import `src/shared/db`」，按**目录**扫，新文件自动受约。
- `tests/ops-locks.test.ts:15` `createApp()` + `supertest`（不 `listen`）；`:114-118` 清理顺序 `ticket → order → lock → seat → show`。
- 无新错误码 → `web/src/api.ts` 不动；`src/shared/config.ts` 无「可选开关型 env」先例。

## Tasks & Acceptance

**Execution:**
- [ ] `src/seat/seat-reconcile.queries.ts` — 新建 `listSeatStatusRows()`（`select { id, showId, status }`，单查询） — 座位域出真相源，ops 不碰表。
- [ ] `src/order/order-reconcile.queries.ts` — 新建 `listTicketKeys()` 与 `listOpenOrderSeatKeys()`（`status in ('pending','paid')`），均窄列 `select` — 订单域出两份账本。
- [ ] `src/ops/reconcile.service.ts` — 新建纯函数 `reconcile({ seats, activeLocks, tickets, openOrderSeats, limit })`：四规则、按 `(type,showId,seatId)` 去重排序、`counts` 全量 + 明细截断 — 与路由解耦，可用假数据单测。
- [ ] `src/ops/operator-token.ts` — 把 `OPERATOR_TOKEN_HEADER` + `requireOperator` 从 `locks.routes.ts` 提取导出（行为不变，`locks.routes.ts` 改 import） — 两个路由共用一道闸，避免复制分叉。
- [ ] `src/ops/reconcile.routes.ts` — 新建 `createReconcileRouter(deps)`：`POST /reconcile`，先 `no-store` 再令牌闸，读四份数据 → 双扫去抖动 → 不一致时一条摘要 `console.warn`。
- [ ] `src/app.ts` — `AppDeps` 加 3 个 reader + `defaultDeps` 绑定 + `app.use('/api/ops', createReconcileRouter({...}))`。
- [ ] `tests/reconcile.test.ts` — 新建：一致零误报（含 `pending` 接管）/ 四类逐条注入 / 四类同时注入的排序去重 / `seatMissing` 孤儿行 / 250→200 截断 / 403 双 body 相同且 reader 零调用（spy）/ 双扫过滤 / DB 抛错 → 500。
- [ ] `README.md` — 接口段补 `POST /api/ops/reconcile`（curl + 响应字段 + 「只报告不修复」），测试树计数同步。
- [ ] **反向验证**：① 删规则 1 判据 → 注入用例红；② 令牌闸移到取数之后 → reader 零调用断言红；③ 去掉截断 → 250 条用例红；④ 去掉双扫 → 半态用例红。真跑后回退。

**Acceptance Criteria:**
- AC1 Given 健康数据（`available` / `locked`+有效锁 / `sold`+票 / `locked`+`pending` 接管），When 带正确令牌 `POST /api/ops/reconcile`，Then 200 `status='consistent'`、`total=0`、四类 `counts` 全 0。
- AC2 Given 分别注入 R1–R4 任一，When 触发，Then 200 `status='mismatch'`、对应 `counts=1`、明细含该键，其余三类为 0（不串类）。
- AC3 Given 四类各注入 1 条，When 触发，Then `total=4`、明细按 `type/showId/seatId` 升序、无重复行。
- AC4 Given 250 条同类不一致，When 触发，Then `counts=250`、明细 200 条、`truncated=true`。
- AC5 Given 无令牌或错令牌，When 请求，Then 403 `OPERATOR_UNAUTHORIZED`、两 body 逐字节相同、`no-store`，且三个 reader 零调用。
- AC6 Given 不一致只存在于首扫（模拟读之间提交），When 触发，Then 该条不报（双扫取交集）。
- AC7 Given 读取抛错，When 触发，Then 500 `INTERNAL_ERROR`，响应不含 `status='consistent'`。
- AC8 Given 全量套件，When `npm run typecheck` 与 `npm test`（须本机宿主 shell + `npm.cmd`，bash 下 vitest 池断连），Then 双双干净且既有 322 项不回归。

## Implementation Notes

## Spec Change Log

（暂无）

## Review Triage Log

## 决策记录（2026-12-12 人方裁定，四处全按推荐）

- **不一致时的 HTTP 状态 = 200 + `status:'mismatch'`**。否决 409：管道里分不清「对账接口报错」与「报出不一致」；否决 503：会污染 `/health` 的探针语义。
- **不做定时对账、不加 `RECONCILE_INTERVAL_MS`**。ADR-5 明文对账走手动端点；开关没有消费者，多一条 env 与一条关停路径只增加不确定面。
- **不纳入「`pending` 已过 `expires_at` 仍 `pending`」**。属订单域关单账（2.5 的 `order-sweeper`），`/health` 已监控其 `running`；纳入必须带容差，反而给「零误报」引入参数。
- **篇幅保留整份**（1843 tokens，超 1600 建议上限）。四条规则、双扫去抖动与 3.2 耦合都需要在同一处读全；拆分会让实现侧跨文件拼语义。

## Design Notes

1. **读四份快照而非 join**：四份窄列快照在 ops 里做纯集合运算，边界契约自动成立；单影院量级 = 4 条走索引查询、零写入。
2. **双扫去抖动（仅首扫非空时）**：4 条独立语句会读到「座位已 `sold`、票尚未可见」的半提交态。首扫命中后复扫、只留两次都命中的键；健康路径仍单扫。
3. **规则 4 的合法形态**：订单接管锁时置 `released_at` 且座位保持 `locked`，「无有效锁但有未关单」属正常——必须把 `pending`/`paid` 都算占位，否则每次下单都误报。
4. **`seatMissing` 而非内连接**：无外键，孤儿行只能靠 `seatId` 反查集合发现；用标记字段报告，不让 `INNER JOIN` 静默吞掉。
5. **与 3.2 的已知耦合（登记 `deferred-work.md`）**：`ticket` 无失效列；3.2 的作废若「保留票行 + 释放座位」，规则 2 会把作废票报成不一致。3.3 不改 schema，3.2 落地时须给规则 2 加「票未失效」判据（或删票行）。
6. **响应体形状**：`{ status: 'consistent'|'mismatch', checkedAt(ISO), scanned: { seats, activeLocks, tickets, openOrders }, total, counts: { 四类键 }, mismatches: [{ type, showId, seatId, seatMissing? }], truncated }`。`checkedAt` 取进程时间。
7. **不纳入的遗留**：「已 `closed` 订单收 success 回调只 409、不落退款」在库中无痕迹（回滚、无审计表），对账观察不到；靠 3.2 的退款台账解决。

## Verification

**Commands:**
- `npm run typecheck` — expected: 无错误
- `npm test` — expected: 全绿（既有 322 项 + 新增对账用例）

**Manual checks:**
- `curl -s -X POST -H "X-Operator-Token: $OPERATOR_TOKEN" localhost:3000/api/ops/reconcile` — 健康库应回 `status:"consistent"`、`total:0`；不带令牌应 403。
