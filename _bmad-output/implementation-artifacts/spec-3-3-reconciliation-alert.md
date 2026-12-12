---
title: 'Story 3.3 超卖告警与对账（座位 ↔ 锁 ↔ 订单 ↔ 票）'
type: 'feature'
created: '2026-12-12'
status: 'done' # 2026-12-12 实现 + 三层评审收官（21/343 全绿）+ 同日 14:00 人方裁定规则 1 口径与新增规则 6（22/389 全绿）
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '5ae01a3'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 座位状态与它的两份账本（`lock` / `ticket`、`order`）一旦脱节——座位卖了没票、票在座位没卖、锁压在没人持有的座位上——观众侧看不出异常，运营也不知道，只有出事时才发现。FR-14 要求这台「比对机器」持续存在，且一致时零误报。

**Approach:** 在 `src/ops/` 加手动触发端点 `POST /api/ops/reconcile`（复用 3.1 的运营令牌闸），一次只读扫描四类数据（座位状态 / 有效锁 / 全部票 / 未关单占位），用**六条**固定不变式比对，返回分类计数与不一致明细；检出不一致时打**一条**结构化告警日志（带分类计数与少量样本，不逐条刷屏）。**不做定时对账，不自动修复。**

## Boundaries & Constraints

**Always:**
- 座位状态的唯一真相源是 `seat.status`（ADR-3）；`lock` / `ticket` 只作账本被比对，禁止用「有无锁记录 / 票记录」反推座位状态。
- **六条**不变式，键统一 `(showId, seatId)`，逐条独立计数、不合并成一句「不一致」：
  1. `SOLD_WITHOUT_TICKET` — `status='sold'` 但**一行票都没有**（存在任意票行、含已作废的票，即视为一致；判据不看 `starts_at`、不读时钟，结论与扫描时刻无关）。
  2. `TICKET_WITHOUT_SOLD_SEAT` — 存在一张**有效票**（`voided_at IS NULL`）而座位存在且 `status≠'sold'`；已作废的票不参与本规则。
  3. `ACTIVE_LOCK_ON_UNLOCKED_SEAT` — 有效锁（`released_at IS NULL`）但其座位存在且 `status≠'locked'`。
  4. `LOCKED_SEAT_WITHOUT_OWNER` — `status='locked'` 但既无有效锁、也无未关单（`pending`/`paid`）占位。
  5. `ORDER_ON_SELLABLE_SEAT` — `pending`/`paid` 订单的座位存在且 `status='available'`（判据不检查 `expires_at`、不检查票；座位行缺失不计入）。
  6. `VOIDED_WITHOUT_REFUND` — 票 `voided_at IS NOT NULL` 且无对应 `refund_record`（只看这两个字段：不看金额、不看订单、不读时钟）。
  - `seat` 行缺失（`lock` / `ticket` 指向不存在的座位）归入对应规则并带 `seatMissing: true`。
- 一致即零误报：健康数据（正常锁 / 订单接管 / 已出票 / 作废已退款）上六条规则全为零，这是核心判据。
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
| 一致数据 | 一场 3 座：`available` / `locked`+有效锁 / `sold`+票；另 1 座 `locked` 且被 `pending` 订单接管（作废已退款的历史票不改结论） | 200 `status='consistent'`、`total=0`、六类 `counts` 全 0、`scanned` 四值正确 | — |
| 注入任一不一致 | 上述基础上人为改一处 | 200 `status='mismatch'`、对应 `counts=1`、明细含该 `(type, showId, seatId)` | — |
| 作废票缺退款账 | 某票 `voided_at IS NOT NULL`、`refund_record` 里没有对应 `ticket_id` 的行（座位 `sold` 或 `available` 均可） | 200 `status='mismatch'`、`counts.VOIDED_WITHOUT_REFUND ≥ 1`、明细含该 `(showId, seatId)`；与规则 2 各判各的，不互相吞并 | — |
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
- [x] `src/seat/seat-reconcile.queries.ts` — 新建 `listSeatStatusRows()`（`select { id, showId, status }`，单查询） — 座位域出真相源，ops 不碰表。
- [x] `src/order/order-reconcile.queries.ts` — 新建 `listTicketKeys()` 与 `listOpenOrderSeatKeys()`（`status in ('pending','paid')`），均窄列 `select` — 订单域出两份账本。
- [x] `src/ops/reconcile.service.ts` — 新建纯函数 `reconcile({ seats, activeLocks, tickets, openOrderSeats, limit })`：四规则、按 `(type,showId,seatId)` 去重排序、`counts` 全量 + 明细截断 — 与路由解耦，可用假数据单测。
- [x] `src/ops/operator-token.ts` — 把 `OPERATOR_TOKEN_HEADER` + `requireOperator` 从 `locks.routes.ts` 提取导出（行为不变，`locks.routes.ts` 改 import） — 两个路由共用一道闸，避免复制分叉。
- [x] `src/ops/reconcile.routes.ts` — 新建 `createReconcileRouter(deps)`：`POST /reconcile`，先 `no-store` 再令牌闸，读四份数据 → 双扫去抖动 → 不一致时一条摘要 `console.warn`。
- [x] `src/app.ts` — `AppDeps` 加 3 个 reader + `defaultDeps` 绑定 + `app.use('/api/ops', createReconcileRouter({...}))`。
- [x] `tests/reconcile.test.ts` — 新建：一致零误报（含 `pending` 接管）/ 四类逐条注入 / 四类同时注入的排序去重 / `seatMissing` 孤儿行 / 250→200 截断 / 403 双 body 相同且 reader 零调用（spy）/ 双扫过滤 / DB 抛错 → 500。
- [x] `README.md` — 接口段补 `POST /api/ops/reconcile`（curl + 响应字段 + 「只报告不修复」），测试树计数同步。
- [x] **反向验证**：① 删规则 1 判据 → 注入用例红；② 令牌闸移到取数之后 → reader 零调用断言红；③ 去掉截断 → 250 条用例红；④ 去掉双扫 → 半态用例红。真跑后回退。
- [x] **规则修订（2026-12-12 人方裁定）**：规则 1 改「`sold` 只要存在任意票行（含已作废）即一致」，新增规则 6 `VOIDED_WITHOUT_REFUND`（`TicketKey` 加 `refunded`，`listTicketKeys` 同函数内多读一次 `refund_record.ticket_id`，reader 契约不变）；冻结块与 `README` 同步；`tests/ops-actions.test.ts` 的已开场作废用例**故意翻转**为「不再报出」。四项新判据各做一次反向验证。

**Acceptance Criteria:**
- AC1 Given 健康数据（`available` / `locked`+有效锁 / `sold`+票 / `locked`+`pending` 接管），When 带正确令牌 `POST /api/ops/reconcile`，Then 200 `status='consistent'`、`total=0`、六类 `counts` 全 0。
- AC2 Given 分别注入 R1–R6 任一，When 触发，Then 200 `status='mismatch'`、对应 `counts=1`、明细含该键，其余五类为 0（不串类）。
- AC3 Given 四类各注入 1 条，When 触发，Then `total=4`、明细按 `type/showId/seatId` 升序、无重复行。
- AC4 Given 250 条同类不一致，When 触发，Then `counts=250`、明细 200 条、`truncated=true`。
- AC5 Given 无令牌或错令牌，When 请求，Then 403 `OPERATOR_UNAUTHORIZED`、两 body 逐字节相同、`no-store`，且三个 reader 零调用。
- AC6 Given 不一致只存在于首扫（模拟读之间提交），When 触发，Then 该条不报（双扫取交集）。
- AC7 Given 读取抛错，When 触发，Then 500 `INTERNAL_ERROR`，响应不含 `status='consistent'`。
- AC8 Given 全量套件，When `npm run typecheck` 与 `npm test`（须本机宿主 shell + `npm.cmd`，bash 下 vitest 池断连），Then 双双干净且既有 380 项不回归。

## Implementation Notes

- **实现与规格一致的三处判据**：① 路由顺序 `no-store` → 令牌闸 → 取数，403 的四个 reader 零调用由 spy 钉住；② 首扫非空才复扫、交集按 `(type, showId, seatId)`，健康路径单扫；③ `counts` 全量、`mismatches` 默认 200 条 + `truncated`。
- **`type` 的「升序」取字符串字典序**（不是规则编号序）：与 JSON 消费者对 `type` 直接排序的结果一致，比较器用 `<` 而非 `localeCompare`（不受 locale 影响）。同一 `type` 内按 `showId`、`seatId` 数值升序。
- **路由上没有 limit 开关**：`reconcile({ ..., limit })` 是纯函数的入参（默认 200，单测覆盖 limit=1），`POST /api/ops/reconcile` 恒用默认值 —— 规格只要求「可截断、默认 200」，多一个没人设的依赖参数只会变成第二个口径。
- **告警是一条摘要 `console.warn`**（checkedAt / scanned / total / truncated / counts / 最多 10 条样本），不逐条打。冻结块 Approach 原写「对每条打结构化告警日志」、Tasks 写「一条摘要」；**人方 2026-12-12 11:25 裁定「改原文、Tasks 按日志走、不动 Spec Change Log」**，Approach 已按裁定改为「一条摘要 + 少量样本」，两处文本现已一致，代码无需变动。
- **种子数据不是健康数据**：`prisma/seed.ts` 直接写 80/10/6 的 `seat.status` 而没有锁 / 票账本（1.3 登记遗留），所以刚种完库对账会报 10 条 `LOCKED_SEAT_WITHOUT_OWNER` + 6 条 `SOLD_WITHOUT_TICKET`。这不是误报，README 已写明「先真锁几把 / 真下单再验 consistent」。
- **验证**：`npm run typecheck` 干净；`npm test` 21 文件 / 343 项全绿（既有 322 + 新增 21，评审 patch 补 4 例）。反向验证四条按 AC 列表真跑后回退（① 8 红、② 1 红、③ 2 红、④ 2 红），确认每条用例都有反例能力；评审后另由实现侧对 `closed` 不占位与规则 2/3 状态分支各做一次变异验证（放宽 `where` / 收窄判据 → 对应用例变红）。
- **主控复核（2026-12-12）**：独立重跑 `npm run typecheck` 干净、`npm test` 21/343 全绿；并自行抽验反向验证③（把 `DEFAULT_MISMATCH_LIMIT` 临时改成 `Infinity`）→ `tests/reconcile.test.ts` 1 红（250 条用例），回退后复绿，"截断"这条判据确有反例能力。
- **规格内部措辞偏差（不改 AC 原文）**：AC5 写"三个 reader 零调用"，实际注入的是**四个** reader（座位 / 有效锁 / 票 / 未关单占位）。用例按"四个全零调用"断言 —— 对 AC5 的语义是更强的超集，不视为不满足。原文留给人方决定是否修订。
- **2026-12-12 规则修订（人方裁定）**：① 规则 1 改「`sold` 只要存在**任意票行**（含已作废）即一致，一行都没有才报」—— 判据只读票行存在性，**不引入 `starts_at` / 时钟**，结论与扫描时刻无关；② 新增规则 6 `VOIDED_WITHOUT_REFUND`（`voided_at IS NOT NULL` 且 `refund_record` 无对应行）。实现侧：`TicketKey` 加 `refunded`，`listTicketKeys` 在**同一 reader 内**并发读 `refund_record.ticket_id`（组合根注入缝与 403 的「四个 reader 零调用」断言因此不变）；`MISMATCH_TYPES` 与 `counts` 字面量各加一项，由 `Record<MismatchType, number>` 强制对齐。`tests/ops-actions.test.ts` 的「已开场作废被规则 1 报出」用例按裁定**故意翻转**为「不再报出」。
- **本轮反向验证（实跑后回退，各记失败数）**：① 规则 1 改回「只认有效票」→ 4 红（含翻转用例）；② 规则 1 置为永不报 → 10 红；③ 规则 6 删掉 `!refunded`（只看作废）→ 4 红；④ 规则 6 删掉 `voided &&`（只看无退款）→ 18 红。四条判据都确有反例能力。
- **本轮验证**：`npm run typecheck` 干净；`npm test` **22 文件 / 389 项全绿**（原 380 + 新增 9：R5/R6 注入各 1、规则修订纯函数 4、`sold→available` 静态断言 3）。

## Spec Change Log

> 依赖方向说明：本 spec 的冻结块归人方所有。以下条目前三条**只在 3.2 的落地过程中**产生，由 3.2 的实现侧登记，
> 原文一个字未动（AGENTS.md「冻结块可以提议，不能直接改」）；2026-12-12 14:00 人方逐条裁定「已采纳」后，
> 第 1–3 条按裁定原文落进冻结块，第 4 条（规则 6）为同日裁定的新增项。顺序遵守 D-057：先记裁定、后改原文。

- **（人方裁定已采纳，2026-12-12）规则 2 加「有效票」限定 —— 建议改成的文本**（授权来源：人方 2026-12-12 11:31「要，纳入 3.2」，逐字记入）：
  冻结块「## Intent」/「## Boundaries」中关于规则 2 的表述，建议改为：

  > **规则 2（`TICKET_WITHOUT_SOLD_SEAT`）只对有效票说话。** 判据是「存在一张 `voided_at IS NULL` 的票，
  > 而其座位存在且 `status <> 'sold'`」。已作废的票（Story 3.2）不参与本规则：未开场作废会把座位放回
  > `available`、已开场作废会让座位停在 `sold` 而票失效 —— 两种终态都不是「票与非 `sold` 座位不一致」，
  > 把作废票算进来会让每一次退票都报一条假阳性。

- **（人方裁定已采纳，2026-12-12）新增第五条不变式 `ORDER_ON_SELLABLE_SEAT` —— 建议改成的文本**：

  > **规则 5：未关单订单不得占着一个可售座位。** 若某个 `pending` / `paid` 订单的座位存在且
  > `status = 'available'`，记一条 `ORDER_ON_SELLABLE_SEAT`。判据只此两条：不检查 `expires_at`
  > （那是 2.5 的账），不检查票（票的一致性归规则 1 / 2），因此「`pending` 订单 + 座位 `locked`」的
  > 接管形态仍然零误报。座位行缺失（孤儿订单）不归本规则。

  来源：本 spec 的 Triage #1（「四条不变式没有『订单 ↔ 座位』这条边」）与 `deferred-work.md` 的
  「3.2 定作废口径时必须同时回答『要不要一条 `ORDER_ON_SELLABLE_SEAT`』」。人方 2026-12-12 11:31
  批准「要，纳入 3.2」，故 3.2 在 `src/ops/reconcile.service.ts` 里实现，**未擅自改本 spec 的冻结块**：
  上述文本先以建议稿形式留痕，2026-12-12 14:00 人方裁定「已采纳」，现已按原文落进冻结块。

- **（人方裁定已采纳，2026-12-12）已知后果：已开场作废的座位会被规则 1 报出。** 3.2 只授权改规则 2，规则 1
  （`SOLD_WITHOUT_TICKET`：`sold` 但无票）原文未动。已开场作废后座位仍 `sold` 而票已失效，于是规则 1
  会把它报成不一致 —— 这是当前口径的直接后果，已由 `tests/ops-actions.test.ts` 的
  「已开场作废的座位会被规则 1 报出（当前口径，待裁定）」用例钉住。可选处置：让规则 1 接受「已作废票」
  作为 `sold` 的解释（建议文本：`sold` 座位若存在任意一张票（含已作废）即视为一致）。
  **人方 2026-12-12 14:00 裁定：采纳该建议文本**；判据只认「有没有票行」，**不得引入 `starts_at` /
  当前时间**（对账结论必须与扫描时刻无关）。对应用例已按裁定**故意翻转**为「不再报出」。

- **（人方裁定已采纳，2026-12-12）新增第六条不变式 `VOIDED_WITHOUT_REFUND` —— 建议改成的文本**：

  > **规则 6：作废必须落退款账。** 若某张票 `voided_at IS NOT NULL` 且不存在对应的 `refund_record`
  > （`refund_record.ticket_id` 无行），记一条 `VOIDED_WITHOUT_REFUND`。判据只有这两个字段：
  > 不看金额、不看订单、不看 `starts_at`、不读时钟。它抓的是「作废只写了一半」——
  > 票失效了却没登记退款（事务中途失败、或有人手工改库），这正是 FR-13 要求留痕而 FR-14 要求可发现的那一面。

  来源：人方 2026-12-12 14:00 裁定（原话：「新增规则 6 `VOIDED_WITHOUT_REFUND`：`ticket.voided_at IS NOT NULL`
  且无 `refund_record`」），由本 spec 的实现侧按裁定落进冻结块。

## Review Triage Log

三轮评审（盲审 / 边界 / 验证缺口）合并去重后，逐条裁定如下。`action` 列：`patch` 已在实现内修、
`defer` 已登记 `deferred-work.md`、`false` 与「按规则驳回」不修。

| # | 来源 | 主张（压缩） | 裁定 | 依据 |
|---|---|---|---|---|
| 1 | 盲审 #1 / 边界 #1 / 盲审 #8 | 四条不变式没有「订单 ↔ 座位」这条边：`paid` 订单 + 座位 `available` + 无票 → 四类全 0；3.2 作废若「删票 + 放座 + 订单仍 `paid`」同样全 0 | `low` · **defer** | 事实成立：`reconcile.service.ts` 只在 `sold`/`locked` 两个座位状态上判，`openOrderSeats` 仅供规则 4 用（`seat.status === 'locked'` 分支）。但四条规则是冻结块逐条列出的、人方 2026-12-12 批准的范围，第五条规则属意图变更，本故事不擅自加。已登记为 3.2 落地前必须回答的债 |
| 2 | 盲审 #2 | `counts` 标称「全量真值」实为两扫交集计数，被去抖动滤掉的条数无出口 | `false` | 「全量真值」在 spec 与 README 的上下文里对照的是**截断**（`counts` 不受 `limit` 影响），不是对照去抖动；被滤掉的行按定义是「两次扫描不都成立」的未确认态，计入即是误报。README:137 与 `toReport` 注释都写明了这层 |
| 3 | 盲审 #3 / 边界 #6 | 冻结块 Approach 写「对每条打结构化告警日志」，实现只打一条摘要 + 10 条样本；且 `## Spec Change Log` 仍为「（暂无）」 | `low` · **按规则驳回** | 事实成立，且 `## Tasks` 明写「一条摘要 `console.warn`」，spec 内部本就两说，实现按更具体的一条。修法是改冻结块文本（人方所有），按评审规则「fix 是编辑本 spec」不修 —— 已在 Summary 里提交人方定夺，不自行改原文。**人方 2026-12-12 11:25 裁定「改原文」**：Approach 已改为「一条摘要 + 少量样本」，Tasks 不动，Spec Change Log 按人方指示不加条目 |
| 4 | 盲审 #4 | ADR-5 写「定时对账默认关闭、e2e/demo 可开」，spec 直接「不加开关」，偏离未登记 | `false` | 偏离**已登记**：spec 的「决策记录」第二条即人方裁定「不做定时对账、不加 `RECONCILE_INTERVAL_MS`」。ADR-5 的「默认关闭」在本故事的口径下等价于「不实现定时器」，无 e2e 消费者，故不构成未登记偏离 |
| 5 | 盲审 #5 | README 基线 317 + 新增 17 ≠ 339，spec 却称既有 322，计数自相矛盾 | `false` | 317 是 3.1 评审加 5 例后残留的旧数（`sprint-status.yaml` 的 3.1 注释记的是 322）。实跑 `npm test` = 21 文件 / 339 项，`tests/reconcile.test.ts` 17 项，322 + 17 = 339 自洽；本 diff 把 README 从旧值 317 改正为 339 |
| 6 | 盲审 #6 / 验证缺口 other | `sprint-status.yaml` 仍 `in-progress`，spec 已 `in-review` | `low` · **patch**（主控自改） | 事实成立，属工作流记账滞后；评审收尾时把 `3-3` 置 `review` 并更新 `last_updated` |
| 7 | 盲审 #7 | `deferred-work.md:210` 承诺「3.3 对账时一并回答」的占用视图（`total` 口径偏低），3.3 未答 | `low` · **defer** | 事实成立：对账报告只给 `scanned` 行数，不构成「当前占用视图」。但该视图不属本故事意图（FR-14 是四类不变式），另登记一条把承诺转交 3.2 |
| 8 | 盲审 #9 | README:227/229 仍写「不做对账告警（3.3）」，与 133/393 冲突 | `low` · **patch** | 事实成立（3.1 / 2.5 段的历史范围句在 3.3 落地后读起来像「还没做」）。最小修法：补「（3.3 已交付）」括注，不改历史叙述 |
| 9 | 盲审 #10 | README 的 `consistent` 示例在种子库不可复现 | `false` | 同一次 diff 已在 README:61 写明「种子直接写 `seat.status`、刚种完会报 10 + 6 条，要看 `consistent` 先真锁 / 真下单」。示例与前置条件在同一节相邻，claim 被 disprove |
| 10 | 盲审 #11 | 未说明「过期但未释放的锁算有效锁」（`listActiveLocks(now)` 的 `now` 不参与过滤） | `false` | 冻结块定义即「有效锁（`released_at IS NULL`）」，`now` 不过滤是遵意。`reconcile.routes.ts:65` 的注释也已写明「对账的锁侧不判过期，`now` 仅为出口签名一致」 |
| 11 | 盲审 #12 / 边界 #5 | `express.json()` 在令牌闸前：匿名 + 坏 JSON → 400（非 403）且无 `no-store` | `low` · **defer** | 事实成立（`src/app.ts:82` 全局装 body parser，路由内才过闸）。但这是**全仓 POST 端点的既有性质**（下单 / 支付同样如此），非本故事引入；对账端点本不接受任何 body，泄漏面为零。合并进「body parser 与身份闸的顺序」一条债 |
| 12 | 盲审 #13 / 边界 #3 | 四份全表读取无语句级超时、无单飞；慢库挂住请求与连接池，并发 POST 成倍放大 | `low` · **defer** | 事实成立，属**已在案的同类债**：1.3 第 1 轮评审 #14「扫描器的两处批量查询没有语句级超时」仍是 open。单影院手动端点的量级由 Design Note 1 明确接受。按同一口径合并登记，不在此故事内单独开阈值 |
| 13 | 盲审 #14 | 告警仅一行 `console.warn`，不含 `checkedAt` / 耗时 / `scanned`，且故事名「告警」却无通知通道 | `low` · **patch**（通知通道部分 `false`） | 通知通道确实不存在于仓库、也非本故事范围（Approach 只要求「结构化告警日志」）。但收包缺 `checkedAt` / `scanned` 属实：运维拿到一条摘要无法判断新鲜度与扫描规模，补两个字段 |
| 14 | 盲审 #15 | 排序口径只在 Implementation Notes，README 未写，消费者易排出另一种序 | `false` | README:138（本次新增）原文即「明细按 `type`/`showId`/`seatId` 升序、同一键只出现一次」，claim 被 disprove |
| 15 | 盲审 #16 / 验证缺口 #1 #2 | 用例矩阵未钉住若干判据分支：`closed` 订单不算占位、规则 2/3 的另一种非法座位状态、`intersectMismatches` 的「第二扫优先」、跨类截断取哪 200 条 | `medium` · **patch** | 验证缺口层已实跑证伪：把 `listOpenOrderSeatKeys` 的 `where` 改成 `{}`（`closed` 也算占位）、把规则 2/3 收窄成只认单一状态，**两轮都 21/339 全绿** —— 判据被改坏而无保护。这类脏数据（关单未放座 / 作废票 / 竞态锁）恰是 FR-14 存在的理由，属真缺口 |
| 16 | 盲审 #17 | `## Review Triage Log` 为空、`review_loop_iteration: 0`，与「进入三层评审」不符 | `false` | 评审尚未开始时的初始状态，本表即其结果 |
| 17 | 盲审 #18 | 同一 `/api/ops` 前缀挂两个 router，`operatorToken` 注入两次，未来前缀级中间件要加两遍 | `low` · **defer** | 事实成立（`app.ts:110` 与 `:121`）。`/locks` 与 `/reconcile` 路径不重叠，当前无行为影响；合并成一个 ops 路由要动 3.1 的装配，留给 3.2 一起做更省 |
| 18 | 边界 #2 | `toReport` 未归一化 `limit`（负数 / 0 / NaN / 小数） | `false` | 不可达：唯一生产调用方是路由（恒用默认 200），另一处是单测（传 1）。spec 明确「路由上没有 limit 开关」，不引入无人能设的参数校验 |
| 19 | 边界 #4 | 复扫抛错时首扫已命中的不一致随 500 一起丢弃 | `low` · **按规则驳回** | 事实成立，但 500 本身是响亮失败（AC7 明写「绝不伪装成一致」），运维重试即可；为罕见路径先打一次 warn 会造出「同一请求两次告警」的新歧义，修法不是直接纠正 |
| 20 | 验证缺口 other | `reconcile()` 在生产路径无消费者，路由自己拼三段，同一语义两份编排 | `false` | 三段（`collectMismatches` / `intersectMismatches` / `toReport`）是路由的真实编排，`reconcile()` 是它们的纯函数包装、且是 `## Tasks` 点名要的「可用假数据单测」的入口。加规则只改 `collectMismatches` 一处，不存在两份实现 |
| 21 | 验证缺口 other | `.env.example:5` 与 `src/shared/config.ts:68` 仍写运营令牌只服务 `GET /api/ops/locks` | `low` · **patch** | 事实成立，本 diff 只扩了 README。两处注释改成「运营接口（`/api/ops/*`）」 |

**本次 patch 汇总**：① 测试补四组判据（`closed` 订单不占位、规则 2/3 各补另一种非法状态、`intersectMismatches` 第二扫优先、跨类截断取法）；② 告警摘要补 `checkedAt` / `scanned`；③ `.env.example` 与 `config.ts` 注释改「运营接口」；④ README 两处历史范围句补「（3.3 已交付）」；⑤ `sprint-status.yaml` 置 `review`。

**defer 汇总**：见 `deferred-work.md` 的「Deferred from: 3.3 评审（2026-12-12）」。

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
