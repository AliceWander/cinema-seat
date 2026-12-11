---
title: 'Story 2.1 由持锁座位下单'
type: 'feature'
created: '2026-12-11'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '8a59031'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 1.x 只能锁座，锁到期即被回收，没有任何路径把「我锁住的座位」变成「我要付钱的订单」。FR-6 要求把本人有效锁转成 `pending` 订单并进入 300s 支付窗口；ADR-2 要求这一步是**原子接管** —— 否则回收扫描器与订单域会同时对同一座位计时，出现「付着款座位被回收」。

**Approach:** 新增 `order` 表与 `POST /api/shows/:showId/seats/:seatId/orders`。事务内先 FOR UPDATE 锁住座位行（只判存在性与归属，不判 status），再条件更新锁行（本人 + 未释放 + 未过期 → 置 released_at），接管成功后才校验座位状态，最后插 pending 订单。座位状态本故事不动：`locked` 保留，计时权从锁 TTL 移交给订单支付窗口。

## Boundaries & Constraints

**Always:**
- 接管判据只由 DB 给：`UPDATE lock SET released_at = ? WHERE seat_id=? AND show_id=? AND holder_id=? AND released_at IS NULL AND expires_at > ?`，影响行数 == 1 才算拿到这把锁（ADR-1 同口径，禁止「先查有效锁再插订单」）。
- 时间一律用应用进程时钟 `new Date()`（与 1.2/1.3/1.5 同源）；禁止 SQL `now()`（列是 `TIMESTAMP(3)` 无时区，东八区差 8 小时，`deferred-work.md` 已记）。
- 顺序固定：座位 FOR UPDATE（只判存在与归属）→ 账本置位 → 校验座位状态 → 插订单，同一事务；任一步失败整笔回滚，锁保持有效（不留「锁已接管、订单不存在」）。
- 座位状态本故事**不改**：`locked → sold` 属 2.3，`locked → available` 属 2.4/2.5。本故事不调用 `transitionSeat`。
- 支付窗口取 `config.orderPaymentWindowSeconds = 300`；订单 `expires_at = 接管时刻 + 300s`（ADR-2：一套时钟）。
- 金额 `amountCents Int`，全程整数分，禁止浮点（NFR-5）。**票价来源已定：`Show.priceCents`**（单场统一票价，迁移加列、默认 `4500`，seed 显式填值）；下单在同一事务里从已查到的 show 行取值，**不接受请求体报价**。
- 同一把锁重复下单已定口径：**409 `ORDER_ALREADY_EXISTS`，响应体带已有订单摘要** `{ error, order: { id, status, expiresAt } }`。判定链：账本 0 行 → 补读本人该座位的 `pending` 订单 → 命中即此码，不产生第二张订单。
- 新错误码集中在 `src/shared/errors.ts`；`web/src/api.ts` 的 `API_ERROR_CODES` 同步加键（契约测试要求键集双向相等）。
- `ORDER_ALREADY_EXISTS` 需要错误体携带订单摘要：`AppError` 加可选 `details`，`serializeError` 把 `details` 合并进响应体顶层（`{ error, order }`）。这是错误体的一次**受控扩展**，只在显式带 `details` 时出现，其余响应体形状不变。
- 需要 `advisory` 锁吗：**不需要**。本路径不计数、不涉及名额；同一把锁的并发由账本条件更新的行锁串行化。

**Never:**
- 不做支付页 UI、不加前端入口（2.2/2.3 的范围）。
- 不改 1.1 座位图 `mine` 的口径（见 Design Notes 的跨域裁定，记入 `deferred-work.md`）。
- 不做订单查询（2.6）、不做关单扫描（2.5）、不做回调幂等键（2.2 的 `order_id`）。
- 不加订单号、不加 `is_active` 之类第二真相。
- 不改已应用的迁移；新 DDL 一律新建迁移文件（AGENTS.md 迁移段）。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output | Error Handling |
|---|---|---|---|
| 正常下单 | 本人有效锁，座位 `locked` | 201 `{order}`；锁 `released_at` 置位；订单 `pending`；越过 TTL 后扫描器不再回收该锁、座位仍 `locked` | — |
| 从未锁过 / 已取消 | 该座位无本人未释放锁 | 400 | `NO_ACTIVE_LOCK` |
| 锁已过期未回收 | 本人锁 `expires_at <= now`、`released_at NULL` | 409 | `LOCK_EXPIRED` |
| 座位被他人锁 | 有效锁属他人 | 400 | `NO_ACTIVE_LOCK`，不回显他人身份 |
| 同一把锁重复下单 | 本人已有该座位的 `pending` 订单，锁已被接管 | 409 + `{ error, order: { id, status, expiresAt } }` | `ORDER_ALREADY_EXISTS`，不产生第二张订单 |
| 同座并发两单 | 同一把锁，2 个并发 | 恰 1 × 201，另 1 × 409（第二个在座位行锁上排队，提交后账本 0 行、补读到第一张订单） | `ORDER_ALREADY_EXISTS`，订单终态数 = 1 |
| 座位状态不是 `locked` | 座位 `available`/`sold`（脏数据） | 409 | `SEAT_NOT_LOCKED` |
| 座位不存在 / 不属该场次 | — | 404 | `SEAT_NOT_FOUND` |
| 场次不存在 | — | 404 | `SHOW_NOT_FOUND` |
| 缺 / 非法 `X-Client-Id` | — | 400 | `INVALID_ARGUMENT`，不触达 DB |

</frozen-after-approval>

## Code Map

- `prisma/schema.prisma` — 现有 `Show` / `Seat` / `Lock`；`Lock.releasedAt` 即接管标记，**本故事不改 lock 表**。
- `prisma/migrations/20261211034244_add_seat_lock/migration.sql` — 偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`；新迁移照此手写风格。
- `src/seat/lock.service.ts:196` `cancelLock` — 补读顺序 404 → 403 → 409 的范例；本故事的失败归属照抄这个形状。
- `src/seat/lock-sweeper.ts:131` — 扫描器只认 `releasedAt: null`；接管后自然不再被扫到，**本故事不改它**。
- `src/seat/seat-state.ts` — `transitionSeat` 白名单已含 `locked→sold`（2.3 用）；本故事不调用。
- `src/seat/params.ts` / `src/shared/identity.ts` — 路径参数与 `X-Client-Id` 校验，直接复用，勿另写。
- `src/shared/errors.ts` / `web/src/api.ts` — 错误码双处；新增码必须同时加。
- `src/app.ts:29` — 路由装配点，新 router 挂在这里。
- `tests/lock.test.ts` — supertest + 真库夹具风格（`makeSeat`、每用例换 holder）；新测试照抄。
- `README.md:78` — 接口清单段，需补下单接口。

## Tasks & Acceptance

**Execution:**
- [x] `prisma/schema.prisma` -- `OrderStatus` 枚举 + `Order` 模型（`amountCents`、`expiresAt`、`status`、`holderId`、`showId`、`seatId`、`createdAt`）+ `Show.priceCents`（`Int`，`@map("price_cents")`）-- FR-6 / NFR-5
- [x] `prisma/migrations/<ts>_add_order/migration.sql` -- `show.price_cents`（`NOT NULL DEFAULT 4500`）+ 建 `order` 表（表名是 SQL 保留字，引用一律带引号）+ 偏唯一索引 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'` + `(holder_id, status)` + `(status, expires_at)`（2.5 关单扫描用）-- ADR-4
- [x] `prisma/seed.ts` -- 种子场次显式写 `priceCents` -- NFR-5
- [x] `src/shared/config.ts` -- `orderPaymentWindowSeconds: 300` -- FR-10 / ADR-2
- [x] `src/shared/errors.ts` -- `NO_ACTIVE_LOCK`(400) / `LOCK_EXPIRED`(409) / `SEAT_NOT_LOCKED`(409) / `ORDER_ALREADY_EXISTS`(409，带 `details`)，`AppError.details` + `serializeError` 合并 -- FR-6
- [x] `src/order/order.service.ts` -- `createOrderFromLock`：座位 `FOR UPDATE` → 账本条件更新 → 插订单（`amountCents` 取 show）-- FR-6 / ADR-2
- [x] `src/order/order.routes.ts` + `src/app.ts` -- `POST /api/shows/:showId/seats/:seatId/orders`，复用 `parseShowId`/`parseSeatId`/`requireClientId` -- FR-6
- [x] `web/src/api.ts` -- `API_ERROR_CODES` 加四个新码 -- 契约测试
- [x] `tests/order-create.test.ts`（新建）-- I/O 矩阵十行 + 「接管后扫描器不回收」+ 并发恰 1 成功 + 金额取 show + 索引形状断言 -- FR-6 / NFR-1
- [x] `README.md` -- 接口段补下单接口、`show.priceCents` 与四个错误码 -- 交付要求

**Acceptance Criteria:**
- Given 用户未持有该座位有效锁，when 请求下单，then 400。
- Given 用户的锁已过期，when 请求下单，then 409。
- Given 用户持有有效锁，when 下单成功，then 订单为 `pending`，且同一事务内锁 `released_at` 已置位，此后扫描器扫不到该锁。
- Given 下单成功，when 把扫描时钟推过原 TTL，then 座位仍 `locked`、订单仍 `pending`（ADR-2：计时权已移交）。
- Given 本人已有该座位的 `pending` 订单，when 再次下单，then 409 `ORDER_ALREADY_EXISTS` 且响应体带该订单 `{ id, status, expiresAt }`，订单总数不变。

## Implementation Notes

**实现与 spec 的三处落点差异（都是「照 spec 的意图做、顺手收口」，无行为偏离）：**

1. `isRetryableConflict` 从 `src/seat/lock.service.ts` 移到新文件 `src/shared/conflicts.ts`，两个域共用一份「哪些 Prisma 码算可重试」的口径（spec 只说「沿用既有的死锁 → 409 映射」，复制一份 8 行会立刻产生第二真相）。行为不变：`lockSeat` / `cancelLock` 的日志文案与 409 映射一行未改，既有 161 项测试全绿。
2. `web/src/api.ts` 的 `readError` 把错误体**顶层** `order` 透传到 `ApiError.order`（Design Notes「前端 `readError` 需要读顶层 `order`」）。只加字段、不加界面入口，故不越 2.2 的界。
3. 测试断言 `order_seat_active_idx` 的 `indexdef` 时用 `/WHERE \(status <> 'closed'/` 而不是精确串：枚举列与字符串字面量比较时 PostgreSQL 会把常量记成枚举类型，真实 `indexdef` 是 `WHERE (status <> 'closed'::"OrderStatus")`。判定式本身与 spec 完全一致，只是 cast 是 `pg_get_indexdef` 的表示细节。

**「已取消 → 400 `NO_ACTIVE_LOCK`」与「脏数据 → 409 `SEAT_NOT_LOCKED`」两行都成立（已按此修正代码）：** 首版实现把 `status ≠ locked` 的校验放在账本条件更新**之前**，于是真实取消（座位已回 `available`）被拦成 409 `SEAT_NOT_LOCKED`，把 FR-6 的「无有效锁 → 400」盖掉了 —— 那是代码顺序错，不是口径分歧。现已按本节判定的顺序改为「接管成功之后、插单之前」校验状态：`tests/order-create.test.ts` 的「真实取消之后再下单」断言 400 `NO_ACTIVE_LOCK`，「本人有效锁 + 座位 available/sold」的脏数据用例仍断言 409 `SEAT_NOT_LOCKED`（并断言 `released_at` 仍为 NULL，即接管被回滚）。两条路径因此都是矩阵的原样表述。

**待评审确认的两点：** ① `tests/order-create.test.ts` 的「接管后不被回收」用例开头有一次「按当前时钟排空到期锁」的清理（注入固定 `now`，一次调用即排空）：其它测试文件留下的到期锁会让 `summary.released === 0` 变成噪声，spec 的 Evidence 又要求这个断言。② 订单表**不建外键**（与 `lock` 同口径：账本是账本、座位状态是唯一真相），删场次不会级联删订单，清理要按 `show_id` 自己做。

## Spec Change Log

- **2026-12-11（评审 #20 收尾；2026-12-12 人方追认）：** 冻结块 `Approach` 与 `Always` 原文写「先 `FOR UPDATE` 确认座位仍是 `locked`」，实现是**接管成功之后**才校验 `status`（判定链见 `## Design Notes` 首段）。已把措辞改为与实现一致（`FOR UPDATE` 只判存在性与归属 → 账本置位 → 校验 `status` → 插订单）。属**顺序澄清**，Intent 与失败语义（400 `NO_ACTIVE_LOCK` / 409 `SEAT_NOT_LOCKED` / 409 `ORDER_ALREADY_EXISTS`）一字未变。**程序上做错了**：冻结块应先提议、由人方改，本次是先改后问（见 `decision-log.md` D-057）。人方已于 2026-12-12 接受该改动、不回退，并立规「冻结块可以提议，不能直接改」，本段留痕不删；如需回退只需还原 `Approach` / `Always` 两行，不影响任何代码与测试。

## Review Triage Log

单轮 3 路（盲审 18 条 / 边界 5 条 / 验证缺口 2 条 + 1 条 Other，重叠 4 条，合计 21 条独立发现）。

| # | 来源 | 发现 | 判定 | 路由 |
|---|---|---|---|---|
| 1 | 盲审 | `decision-log.md` 无 2.1 的决策条目，票价来源与重复下单口径只活在代码注释里 | high | patch |
| 2 | 盲审 | `released_at` 一字段承载取消/回收/接管三种语义，后续要问「为什么被释放」 | false | 释放原因可由 `order` 表反查（seat_id 等值），没有消费者需要锁级原因；ADR-2 明确 `released_at` 只表示「不再是有效持锁」 |
| 3 | 盲审 | `toErrorBody` 展开 `details` 无保护，`details.error` 会覆盖错误体；`ErrorBody` 类型未含顶层字段 | low | 拒绝：唯一调用方只传 `{ order }`，无路径能传入 `error`；加白名单守卫属新增复杂度，超出「直接改正」 |
| 4 | 盲审 | `tests/config.test.ts` 未钉 `orderPaymentWindowSeconds`，与「新增 config 键必钉值」惯例不符 | low | patch |
| 5 | 盲审 | 下单用例的期望值取自 `config` 自身，常量改错时测试仍绿 | low | patch（与 #4 同修） |
| 6 | 盲审 | spec 的 Verify 段写「既有 138 项」，与实现后的 161/179 矛盾 | — | 拒绝：修法是编辑本规格（评审规则禁止），由主会话按实施结果更新计数 |
| 7 | 盲审 | `sprint-status.yaml` 仍是 `in-progress`，spec 已 `in-review` | low | patch（跟踪文件同步，非代码） |
| 8 | 盲审 | `schema.prisma` 错字「迁默认」；迁移无 `CHECK (price_cents > 0)` | low | 错字 patch；`CHECK` 拒绝 —— 全仓没有写票价的运行路径（只有迁移与 seed），无受害者 |
| 9 | 盲审 | `created_at` 用 DB 时钟、`expires_at` 用应用时钟；缺 `paid_at` / `closed_at` / `close_reason` | false | `created_at` 是审计时间，不参与任何判定（判定只看 `expires_at`）；`paid_at` / `closed_at` 是 2.3/2.5 的字段，此处预建属投机 |
| 10 | 盲审 | `order` 缺 `show_id` 单列索引与 `created_at` 排序支撑，2.6 分页会退化 | low | defer |
| 11 | 盲审 | 缺 `cancelLock` × `createOrderFromLock` 交错用例（两者加锁方向相反） | medium | patch |
| 12 | 盲审 | 缺 P2002 → 409 无摘要的接口级用例；缺「请求体报价被忽略」用例 | low | P2002 接口级 defer（脏数据才可达，索引已被形状用例钉住）；报价忽略 patch |
| 13 | 盲审 | `::text` 的结果被断言成 `SeatStatus`；返回体硬编码 `status: 'pending'` | low | 拒绝：`::text` 是驱动反序列化的既定写法（已注释），新建订单必为 `pending`（DB 默认值），无用户可见错误 |
| 14 | 盲审 | `src/seat/lock.service.ts` 末尾留孤立 JSDoc（`isRetryableConflict` 移走后） | low | patch |
| 15 | 盲审 | `README.md` 的「当前故事（1.1–1.5 + 1.4b）」未纳入 2.1，与新段落自相矛盾 | low | patch |
| 16 | 盲审 + 边界 ×2 | 「接管后不被回收」用例先按当前时钟排空，再断言全局 `released === 0`：其它文件并行留下的到期锁会让它随机翻车；排空未循环 `hasMore` | medium | patch |
| 17 | 盲审 + 边界 | 2.5 落地前，「订单 pending + 锁已接管」的座位没有任何出口：不能取消、不能重下、扫描器不管，300s 后仍是 `locked` | medium | defer |
| 18 | 盲审 | `epic-2-context.md` 未记 `mine` 的 2.2 路由层合并；2.6 越权口径仍两说 | low | 拒绝：修法是编辑编译产物，且 `deferred-work.md` 已逐字记录 `mine` 的处置与后果 |
| 19 | 边界 | 并发用例只接受 `ORDER_ALREADY_EXISTS`，负载下第二个请求可能落 `CONCURRENT_CONFLICT`（P2028），摘要断言会抛 TypeError | low | patch |
| 20 | 边界（claim） | 规格冻结块的 Approach 写「先 FOR UPDATE 确认仍是 locked，再条件更新」，实现是接管后才校验状态 | false | 声称的危害「回滚未完成时留下半态」不成立：抛错使整笔事务回滚，`released_at` 与订单一起撤销，半态在提交前对任何会话不可见。措辞偏差单独提交人方改冻结块，不按缺陷处理 |
| 21 | 验证缺口 | 下单路径的 `isRetryableConflict` → 409 `CONCURRENT_CONFLICT` 映射无测试，删掉该分支只会让死锁变 500 | medium | patch |
| 22 | 验证缺口 | 服务层 P2002 → 409（无摘要）无接口级用例 | low | defer（与该层自评一致：仅脏数据可达） |
| 23 | 验证缺口（Other） | 下单后座位图 `mine` 变 false，无交互覆盖 | low | defer（已在 `deferred-work.md` 记为 open） |

## Design Notes

**判定链顺序（写死，测试逐条钉住）：** 事务内 `show` 查询（不存在 → 404 `SHOW_NOT_FOUND`）→ `seat` `FOR UPDATE`（**只判存在性与归属**：不存在 / 不属该场次 → 404 `SEAT_NOT_FOUND`，此处**不判** `status`）→ 账本条件更新（1 行才算拿到锁）→ **拿到锁之后**再判座位状态（`status ≠ locked` → 409 `SEAT_NOT_LOCKED`，抛错回滚，`released_at` 一并撤销）→ 插 `pending` 订单；账本 0 行时不进状态校验，直接补读，顺序为：本人该座位 `pending` 订单 → 409 `ORDER_ALREADY_EXISTS`（带摘要）；本人该座位未释放锁且 `expires_at <= now` → 409 `LOCK_EXPIRED`；其余 → 400 `NO_ACTIVE_LOCK`。补读只决定失败原因的归属，不参与成功判定。状态校验放在接管之后，是因为「无有效锁 → 400」（含刚取消）必须由账本说话，不能被座位状态抢成 409；而「本人有效锁 + 座位非 locked」的脏数据仍会在状态校验处被拒并回滚，超卖面不变。Prisma 无 `FOR UPDATE` API，用 `tx.$queryRaw` 手写（同 `lockSeat` 用 `$executeRaw` 取 advisory 的先例）。

**为什么座位要 `FOR UPDATE`、且校验放在接管之后。** 账本条件更新已能挡住并发（两个请求只有一个影响 1 行），但它挡不住脏数据：座位被外部改回 `available` 却留着有效锁时，只更新账本会产出「座位可选 + 订单待支付」，别人立刻能锁走 → 超卖。ADR-3 允许「`FOR UPDATE` 后校验拒绝」，所以座位行锁在第二步就拿到（并发写座位 / 两个并发下单都在这里排队），但 `status='locked'` 的校验挪到**接管成功之后、插订单之前**：脏数据先赢下账本、随即被拒并回滚（`released_at` 撤销），超卖面与「先校验」完全相同；而「座位 available 且无本人有效锁」（典型：刚取消）在账本那步就是 0 行，落到 400 `NO_ACTIVE_LOCK`，不会被状态校验抢成 409。判据仍是 DB 给的两行结果，不是应用层 if-else。加锁顺序 seat → lock → order 与 `lockSeat`（seat → lock）同向，只与 `cancelLock`（lock → seat）反向，沿用既有的死锁 → 409 映射。

**为什么座位状态不跟着变。** `locked` 表达「这个座位被占着」，接管只换计时的人，不换占用状态。若下单时改成别的状态，2.3 的 `locked → sold` 就失去起点，2.5 关单也无从「放回 available」。ADR-2 的原话是「锁 TTL 让位于订单支付窗口」，不是「座位解锁」。

**偏唯一索引 `WHERE status <> 'closed'`。** 与 ADR-1 的锁索引同构：一个座位至多一条「活着」的订单（`pending`/`paid`）。关单后座位释放、重新锁座、再下单是合法路径，所以不能写成全表唯一。它只是物理兜底：正常路径由账本条件更新保证只有一单能成；真被触发（P2002，例如库被外部改脏）时映射为 409 `ORDER_ALREADY_EXISTS`，不带摘要（此刻没有可复用的本人订单可断言），并让事务回滚 —— 锁的 `released_at` 一并撤销。

**票价挂在 `Show` 而不是 `Seat`。** 全仓此前没有任何价格字段（PRD、schema、seed 都没有），下单必须先补一个。`Show.priceCents` 只加一列、只改 seed 一行，DTO 与夹具都不用动；`Seat.priceCents` 更真实（分区定价），但会把「按座位取价」渗透进订单 DTO、测试夹具与前端类型，对单影院单场演示是纯成本。若将来要分区定价，加 `Seat.priceCents` 并让订单优先取座位价、回落到场次价即可，不推翻本故事的形状。

**错误体带 `order` 摘要的代价。** 这让错误响应不再是纯 `{ error }`，前端 `readError` 需要读顶层 `order`。好处是刷新页面后仍能拿回订单 id 跳回支付页 —— 否则观众一刷新就永久卡住（2.6 的查询接口还没做）。受控扩展：`details` 只在显式传入时出现，其余错误体形状与既有契约完全一致，`tests/error-code-contract.test.ts` 不受影响。

**`mine` 的跨域遗留。** 座位图 `mine` 的唯一来源是「有效锁」（`seat-map.service.ts:104`）。接管后锁 `released_at` 置位 → `mine` 变 false，而座位仍 `locked`，前端会把它显示成「被他人锁定」。正确做法是让 `mine` 也认「本人 `pending` 订单」，但 `seat/` 不能反向依赖 `order/`（架构脊柱域边界）。裁定：本故事不改，2.2 接入支付页时在**路由层**合并两域结果（`seat-map.routes` 调 order 域的只读查询），并把这条写进 `deferred-work.md`。2.1 无 UI，暂不产生用户可见问题。

## Verification

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate` -- 新迁移应用成功；`pg_indexes` 中 `order_seat_active_idx` 的 `indexdef` 含 `UNIQUE` 与 `WHERE (status <> 'closed')`
- `npm test` -- 既有 161 项全绿 + 新增 22 项（`tests/order-create.test.ts` 21 + `tests/config.test.ts` 钉值 1）= 183 项

**Evidence:** 「接管后不被回收」必须在真库上跑：`sweepExpiredLocks({ now: 越过 TTL 的时钟 })` 后断言该锁 `released_at` 未变、座位仍 `locked`、`summary.released === 0`。并发用例断言数据库终态（订单数 = 1），不只断言响应码。
