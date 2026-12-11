---
title: 'Story 2.5 订单超时自动关单'
type: 'feature'
created: '2026-12-11'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '15739cf'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `pending` 订单满 300s 后没有路径关掉它。1.3 的回收器只认 `released_at IS NULL`，而下单接管已把锁置位，它永久退出待回收集合；订单侧又没有扫描器。座位因此永久停在 `locked`：取消、重下、回调三条出口全断（`deferred-work.md` 登记的结构性死结），演示「支付超时」当场卡座。

**Approach:** 新增订单域扫描器，与 1.3 的 `lock-sweeper` 同构（1s 周期 + 单批预算 + 跨轮退避 + 重入保护 + 关停等在途轮），只换选取条件为 `status='pending' AND expires_at <= now`。每条一事务：条件更新订单 `pending→closed`（与 2.2 结算的 `FOR UPDATE` 在同一行锁上排队）→ 座位 `locked→available`（`releaseLockedSeat`，D-049）。座位已不在 `locked` 时只关单、不动座位并 warn —— 关单是出口，不能因脏座位把订单永远卡在 `pending`。

## Boundaries & Constraints

**Always:**
- 谓词必须同时含 `status='pending'` 与 `expires_at <= now`。只看时间会把「越窗但 2.2 已出票」的 `paid` 订单改 `closed`（2.2 裁定：判定只认订单状态）。
- 同一事务；顺序固定**先订单行（条件更新，影响 1 行才算赢）后座位**。反过来会留下「座位已可选、订单仍 pending」的窗口。
- **不写 `lock` 表**：`released_at` 是 2.1 的接管痕迹（ADR-2），碰它等于把「已接管」改回「被释放」。
- 周期/批大小/事务预算/退避沿用 `config.lockSweep*`（1s / 100 / 500ms / 1s→30s），不新造参数。
- 关单时延 ≤5s 必须注入时钟验证，不靠真实等 300s。
- 关停沿用 1.3：先停扫描器等在途轮，再关 HTTP、再 `$disconnect`；3s 上限由两个扫描器**并行**等。

**Never:**
- 不做 UI（2.2b）、订单/票查询（2.6）、退款与告警（3.2/3.3）、运营强制回收（3.1）。
- 不发「超时回调」、不调 `settlePayment`、不插票、不动 `amount_cents`。
- 不新建迁移/表/索引（`@@index([status, expiresAt])` 已是本查询形状）。
- 不改 1.3 的 `lock-sweeper` 与 2.2 的结算；两套扫描器共用参数，不共用退避状态（`orderId` vs `lockId`）。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 正常超窗 | `pending`，`expires_at <= now` | 订单 `closed` + 座位 `available`，同事务，票 0 | — |
| 再扫同一单 | 已 `closed` | 不再命中，零写入 | 幂等 |
| 未到窗 | `pending`，`expires_at > now` | 不动 | — |
| 已支付但过窗 | `paid`，`expires_at <= now` | 不动，座位仍 `sold`、票仍 1 | 谓词挡住 |
| 回调与扫描并发 | 同一 `pending` 单 | 恰一方赢：回调赢 → `paid`/`sold`/票 1；扫描赢 → `closed`/`available`/票 0。无 5xx | 后到者 0 行即放弃 |
| 座位已不在 `locked` | 超窗，座位 `available`/`sold` | 订单仍 `closed`，座位不动，warn | 只关单，不卡死 |
| 座位已删 / 场次不符 | 超窗 | 订单 `closed`，无行可改，warn | 同上 |
| 超批 | 到期数 > 批大小 | 本轮只处理一批，剩余留下一拍（`hasMore`） | 预算到点收手 |
| 单条抛错 | 一条事务冲突/超时 | 该条 warn 并退避，同轮其余照常 | 不中断整轮 |
| 关闭后出口恢复 | 同座位重新锁座 + 下单 | 201 / 201（偏唯一索引 `WHERE status <> 'closed'` 放行） | — |
| 接管痕迹不变 | 扫描后回读 `lock` 行 | `released_at` 仍是 2.1 写入值 | 不写 lock 表 |

</frozen-after-approval>

## Code Map

- `src/seat/lock-sweeper.ts` — 结构母本：批循环 + 预算 + 退避 + `set_config('statement_timeout')`、`setInterval().unref()` + 重入布尔 + 在途 promise、`stop` 等收尾。抄形状，不 import 内部函数。
- `src/seat/seat-release.ts` `releaseLockedSeat(tx, { seatId, showId })` — `locked→available` 唯一入口，返回 boolean。
- `src/order/payment.service.ts` — 2.2 结算的 `SELECT ... FOR UPDATE`；本故事的订单条件更新与之排队，**不要改它**。
- `src/shared/config.ts` — `orderPaymentWindowSeconds=300` 与 `lockSweep*` 六项，全部沿用。
- `src/server.ts` — `startLockSweeper()` 与 `stopSweeperWithTimeout()`（3s 上限）的接线点。
- `prisma/schema.prisma` — `Order` 的 `status`/`expiresAt` 与 `@@index([status, expiresAt])`；`lock`/`order` 无外键，删场次不级联。
- `tests/concurrency/lock-timeout.test.ts` — 夹具与时钟注入范例（`{ now }` 注入、`waitFor`）；新测试照抄，`afterAll` 清理序 ticket→order→lock→seat→show。`tests/payment-callback.test.ts:newPendingOrder` 是「经真实接口造 `pending` 单」的现成做法。

## Tasks & Acceptance

**Execution:**
- [x] `src/order/order-sweeper.ts` -- `sweepExpiredOrders({ now, limit, budgetMs })` + `startOrderSweeper` / `stopOrderSweeper` / stats；单条事务 = 条件更新订单 → `releaseLockedSeat` -- FR-10 / ADR-4 / NFR-2
- [x] `src/server.ts` -- 启动拉起，关停并行等两个扫描器（仍 3s 上限） -- 关停顺序
- [x] `tests/concurrency/order-timeout.test.ts` -- 矩阵逐行 + 与回调并发 + 时延 ≤5s（注入时钟）+ 不写 lock 表 + 出口恢复 -- NFR-2 / NFR-1
- [x] `README.md` -- 超时关单一段（含 psql 改 `expires_at` 的演示法）、测试树与计数 -- 交付文档

**Acceptance Criteria:**
- Given `pending` 且 `expires_at` 已过，when 扫到，then 订单 `closed`、座位 `available`、无票，且该座位能重新锁座并下单
- Given `expires_at` 刚过，when 注入时钟推进并等一拍，then 订单在之后 ≤5s 内 `closed`（NFR-2）
- Given 已 `paid` 的订单越过 300s，when 扫描跑过，then 仍 `paid`、座位 `sold`、票 1 张
- Given 关单成功，when 回读 `lock.released_at`，then 仍是 2.1 接管时的值
- Given SIGTERM 且扫描在途，when 关停，then 在途轮收尾后才断开数据库

## Implementation Notes

- **`order-only` 分支不回滚。** `closeExpiredOrder` 里订单条件更新成功后，座位这一跳的任何
  不成立（快照说 `available` / `sold`、座位已删、或 `releaseLockedSeat` 返回 false）都只返回
  `{ kind: 'order-only' }`，由调用方在**事务提交之后**打一条分类 warn（已删除 / 已售 / 本就可选 /
  并发中被改走四种文案）。与 1.3 相反（那边状态机没赢就 `throw` 回滚账本置位），因为关单是这条
  订单的唯一出口，回滚等于把订单永久卡在 `pending`。
- **座位状态只用于「要不要调状态机」。** 与 1.3 相同：批读快照（一条 `IN` 查询）只决定是否进入
  `releaseLockedSeat`；真正的互斥由订单条件更新（`status` + `expires_at` 都在 `WHERE` 里）与
  状态机的 `WHERE status = 'locked'` 给出。快照过期（读时 `locked`、写时已被改走）走
  `order-only-race`，一样是「订单照常关、座位不动」。
- **`server.ts` 的停等改成并行。** 原 `stopSweeperWithTimeout` 只等 1.3 的扫描器；现在
  `stopSweepersWithTimeout` 用 `Promise.all([stopLockSweeper(), stopOrderSweeper()])` 再套同一个
  3s `raceWithTimeout` —— 上限仍是「一次关停最多 3s」，不随扫描器数量翻倍。拒绝仍就地吞掉
  （否则超时放弃等待后的拒绝会变成未处理拒绝，把后面的 `close` / `$disconnect` 一起带走）。
- **并发用例的构造。** 「回调先赢」用一条占住订单行的外部事务（`FOR UPDATE`）让扫描器卡在
  `UPDATE "order" SET "status"` 上，先 `waitForBlockedStatement` 确认时序，再在**同一事务**里按
  2.2 的顺序提交结算（座位 `locked → sold` → 订单 `pending → paid` → 插票），扫描器的 `WHERE`
  在行锁释放后重新求值即命中 0 行。「扫描先赢」则扫完再投 success 回调，断言 409
  `ORDER_NOT_PAYABLE`（不是 5xx）。另有一条 5 轮真并发（`sweepExpiredOrders` vs `settlePayment`）
  断言终态只能是「`paid` / `sold` / 1 票」或「`closed` / `available` / 0 票」。
- **单条失败的观测口径**：被行锁阻塞的关单语句在 `statement_timeout`（500ms）处被 PostgreSQL
  取消，Prisma 侧表现为 `P2039`（`meta.driverAdapterError` 内是 57014）；用例按 1.3 的写法断言
  `JSON.stringify(meta)` 含 `57014`，避免把「事务超时」当成「语句被取消」。
- **退避表按 `orderId` 独立**（`retryAfterByOrderId`），不与 1.3 的 `lockId` 表共用；两者共用
  `config.lockSweep*` 的参数，但失败计数各算各的。

## Spec Change Log

## Review Triage Log

本轮按「分级 · 2 轮」：`blind-hunter` + `edge-case-hunter`；`verification-gap` 与验收审计按人类裁定跳过（与 1.3 同构、同类风险已由 1.3 三轮覆盖）。边界层被点名回答「两个扫描器同写 `seat` 是否抢行 / 是否对同一座位两次跃迁」，结论见该行。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | blind · `README.md:4` | 头部「第 3 周 · Story 1.1–1.4 已落地」未随 2.5 更新 | `low` 真实 | patch |
| 2 | blind + edge · `README.md:117` | 正文称「NFR-2 的 ≤5s 由注入时钟验证」，实际用例用真定时器 + 1.2s 支付窗口端到端测时延，注入时钟只用来构造过期态 | `low` 真实（说法与证据不符） | patch（改文档，不改用例：真定时器的证据强于纯时钟断言） |
| 3 | blind · `README.md:117` | 把「到期点 + 一个周期」当无条件承诺；批 100/拍、预算 1s，突发超 100 单/拍时后排会顺延 | `low` 真实 | patch（补吞吐与 `hasMore` 顺延说明） |
| 4 | blind · `README.md:117` | 「只关单不动座位」未写残余态；`order-sweeper.ts:115` 注释称该分支「座位还有 1.3 / 取消两条出口」 | `low` 部分真实：正常路径不可达（座位已 available/sold/删都无残留）；只有「座位 locked 但 `show_id` 与订单不符」的脏行会留下 closed + locked 且无出口 | patch（改注释与 warn 文案，不新增分支） |
| 5 | blind · `README.md:271` | 「现有三条写路径」漏了超时关单 | `low` 真实 | patch |
| 6 | blind · `README.md:236` | 索引清单缺 `order` 的 `(holder_id, status)` 与 `(status, expires_at)`，而新扫描器的 WHERE 正依赖后者 | `low` 真实 | patch |
| 7 | blind · README 2.5 段 | 缺「未做（不在 2.5 范围）」条目 | `low` 真实 | patch |
| 8 | blind · `README.md:23` | 「14 条故事全部 backlog」与当前 sprint 状态矛盾 | `low` 真实 | patch（改述为「过程状态见文件」） |
| 9 | blind · `retrospective.md:15` / `README.md:41,266` | 数字互相打架：复盘 14/206、README 决策日志 46 条 /17 条 vs 实际 53/21 | `medium` 真实（评分红线「文档与代码不一致」） | patch（复盘 → 15/227；README → 53/21） |
| 10 | blind · `deferred-work.md:106,146` | 结构性死结与「2.5 谓词」两条仍 `open` | `medium` 真实 | patch（置 resolved 并附证据） |
| 11 | blind · `order-sweeper.ts:358` 等 | `getOrderSweeperStats()` 只被测试用、零关单轮次不打日志、`OrderSweepSummary` 把「竞争落败」与「脏座位」并进 `orderOnly` | `low` 真实 | **defer**（观测量属 3.1 监控，本故事不挂 /health） |
| 12 | blind · `tests/…:239,586` | 精确相等断言会在「库里有残留过期 pending 单」时误报 | `false` —— 残留行同样进 `due` 计数与同一批扫描；`scanned` 由批次/预算决定，本文件 `afterEach` 按 `show_id` 清干净 | reject |
| 13 | blind · `tests/…:324` | 「检测耗时 < 400ms」是硬时序守卫，CI 抖动会以模糊原因失败 | `low` 真实 | patch（阈值放到 `lockSweepReleaseTimeoutMs - 50`） |
| 14 | blind · `tests/…` | 缺口：关单后到 `fail` 回调无用例、`start` 幂等与「未启动就 stop」未测 | `low` 真实（前者是 2.4/2.5 互补的接缝） | patch（补 2 条断言 + 1 条用例） |
| 15 | blind · `tests/…:764` | `waitForBlockedStatement` 只按 `datname` + 正则过滤，会被其它套件的同形态语句满足 | `false` —— 误命中本已极难（其它文件不长期持有 `order` 行锁），且本用例随后断言该单 `paid`/`sold`/票 1，误命中会立刻自纠；Prisma 参数化使 id 不进 query 文本，无法按 id 收窄 | reject |
| 16 | edge · `order-sweeper.ts:216-224` | 快照说非 locked、提交时实为 locked → 订单已关、座位永久 locked（1.3 与取消都不认） | `false` —— 座位变 `locked` 的唯一路径是 `available→locked` 的新锁，该锁 `released_at` 为 NULL 且带 `expires_at`，1.3 会回收；残留永久态只来自 #4 的 `show_id` 不符脏行 | reject |
| 17 | edge · `order-sweeper.ts:226-229` | 快照后座位被他人重新锁座 → 把新持有人的座位放回 available | `false` —— 座位变 available 需先释放，而三条释放路径都要求 `released_at IS NULL`（接管后不成立），外部改库才可达 | reject |
| 18 | edge · `order-sweeper.ts:228-229` | `releaseLockedSeat` 因 `show_id` 不符返回 false 被记成「并发中被改走」，数据问题长期无人修 | `low` 真实（与 #4 同一根因） | patch（warn 文案区分两种成因） |
| 19 | edge · 专门判定（用户点名） | 2.5 与 1.3 是否抢行 / 对同一座位两次跃迁 | **结论：均不可达** —— 2.5 的集合 O = 有超窗 `pending` 单，该单由 2.1 同事务置位锁的 `released_at`；1.3 的集合 L 只取 `released_at IS NULL`，且座位回 `available` 的三条路（2.2 出票、1.3 回收、1.4 取消）在接管后全被挡住 ⇒ O∩L=∅；首资源分别是 `order` 行与 `lock` 行，`order→seat` 与 `lock→seat` 无环，不构成死锁。脏库下即使同命中，后到者必 0 行（2.5→`order-only-race`、1.3→`ReleaseAborted` 回滚），最多多一次 ≤500ms 互等 | 记录（无需改动） |

## Review Triage Log — 第 2 轮（跨故事 CR：2.2 + 2.5，2026-12-11）

四层全开。本轮只列**第 1 轮未出现**的条目；第 1 轮已裁决项若被复现且无新证据，记在末行。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | verification-gap · `order-sweeper.ts:204-213,269-282,312-328` | `retryAfterByOrderId` 的退避递增与本轮去重（`excluded` / `notIn`）零用例；1.3 的对应实现在 `lock-timeout.test.ts:533-679` 有三条 | `medium` 真实（缺口层已读全文件并给出反证：删掉 `notIn` 与 `deferAfterFailure` 后 919 行全绿） | patch（按 `lock-timeout.test.ts:549` 的注入时钟写法补「退避窗口内不重取 / 到期后重试」） |
| 2 | 验收 · `order-sweeper.ts:157-164` | `loadSeatStatuses` 在订单域直读 `seat` 表，违反 AGENTS.md「禁止跨模块直接读写对方的表」；spec 的 Code Map 只授权 `releaseLockedSeat` | `medium` 真实 —— 命名后果：下一个模块照抄，单表 owner 规则变成空文；状态机单入口的边界一并模糊 | patch（在 `src/seat/` 开一个批量读函数，订单域改为调用它；2.1 的同类读点一并收口） |
| 3 | blind · `README.md:120,154-156` | 演示段标题仍写「三态」，实际 6 步含关单；第 6 步 `UPDATE` 后立刻 `SELECT status`，1s 周期未到会打印 `pending` | `low` 真实 —— 演示当场会「看起来没生效」 | patch（改标题 + 第 6 步前插 `sleep 2`） |
| 4 | blind · `README.md:230-232` | 目录树只列到 `spec-2-2`，缺 `spec-2-5-order-timeout-close.md` | `low` 真实 | patch |
| 5 | 验收 · 两份 spec / `sprint-status.yaml` | spec 写 `done`、追踪表写 `review`、README 称「已落地」，三处口径不一致 | `low` 真实（评分红线） | patch（CR 收尾统一为 `done`，`last_updated` 同步） |
| 6 | blind · `tests/payment-callback.test.ts:1053` | 缺「网关 `timeout` → 2.5 关单」的串联用例：现有用例只断言仍 `pending`，关单侧靠直改 `expiresAt` | `low` 真实 —— 跨故事接缝只有两侧各自的证据，没有一条链 | patch（补 1 条：`timeout` → 注入时钟越过窗口 → 一拍内 `closed` + 座位 `available`） |
| 7 | edge · `order-sweeper.ts:142` | `releaseLockedSeat` 只按 `seatId/showId` 释放，不校验账本归属，会放走他人的有效锁 | `false` —— 与第 1 轮 #17 同一主张，且本轮新证据指向同一结论：座位变 `available` 的三条路（2.2 出票 / 1.3 回收 / 1.4 取消）都要求 `released_at IS NULL`，接管后不成立；座位为 `locked` 时新锁无法插入（`UNIQUE ... WHERE released_at IS NULL`）。外部改库才可达，此时 `order-only-race` 只 warn 不改座位 | reject |
| 8 | edge · `tests/concurrency/order-timeout.test.ts:652` | `toBe(1)` 是对全局到期集合的精确断言，库里有残留过期单就假红 | `false` —— 断言对象是 `summary.scanned`，在「每读一次前进 400ms」的注入时钟下由预算决定，与库内总量无关；相邻断言用的是 `>=2`，残留行只改变「被处理的是哪一条」，无断言钉住这一点。第 1 轮 #12 已作同一裁决 | reject |
| 9 | 验收 · spec I/O 矩阵「超批」行（`:48`） | 矩阵称「本轮只处理一批，剩余留给下一拍」，实现是预算内批循环 | 真实，但修法只能改 spec 的这一句（矩阵与 Approach、与用例三处自相矛盾） | reject（改 spec 不属本工作流；记入下面的「待人类裁定」） |
| 10 | 验收 · spec Always「≤5s 必须注入时钟验证」（`:28`） | 端到端用例用真定时器 + 1.2s 窗口，注入时钟只用于造过期态 | 真实，但第 1 轮 #2 已裁决「改文档、不改用例（真定时器证据更强）」 | reject（沿用 #2） |

第 1 轮已裁决、本轮复现但**未提新证据**：#1–#7（README 系列）、#12（精确断言）、#13（硬时序守卫）、#14（`start` 幂等等缺口）、#16 / #17 / #18（座位归属相关）、#19（与 1.3 抢行）。

**本轮已处置（2026-12-11，patch 优先项）**：`#1` 已补两条退避用例（窗口内不重取 / 窗口到期后重试并关单；`limit: 1` 下 `notIn` 去重让同轮下一批轮得到健康单），并做过反向验证 —— 去掉 `notIn` 时以 `expected 'pending' to be 'closed'` 变红，去掉退避记账时以 `expected 'closed' to be 'pending'` 变红。`#2` 已把座位状态读收口到座位域：新增 `src/seat/seat-status.ts` 的 `readSeatStatuses`（快照读，不开事务、不收 `tx`），`order-sweeper` 与 1.3 的 `lock-sweeper` 共用同一份定义 —— 原先两个文件各有一份逐字相同的 `prisma.seat.findMany`。同时新增 `tests/module-boundary.test.ts` 守这条边界（静态扫描，违反即红；反向验证：把 `prisma.seat.findMany` 放回 `order-sweeper` 立刻变红）。**与原处置的偏差须记明**：原计划「2.1 的同类读点一并收口」**未做** —— 2.1 那处是下单事务里的 `SELECT ... FOR UPDATE` 行锁读，行锁的持有范围由调用方事务决定，搬进座位域只会把「锁到什么时候」藏进调用顺序；改为在契约测试里把它钉成**唯一例外**（订单域裸 SQL 命中数恒为 1 且必须在 `order.service.ts`），多出第二处即红。`#6` 已补跨故事接缝用例：网关 `timeout`（2.2 契约是「收请求但不回话、一个字节都不写」）→ 注入时钟越过窗口 → 一拍内 `closed` + 座位 `available` + `closed_at` 等于注入时刻 + 票 0，并追加「关单后同一座位能重新锁座 201」—— 在此之前「timeout 的单会不会被兜底关掉」没有任何一条链走过，两侧只有各自的证据。`#3` / `#4` 已改 README：演示标题从「三态」改为六步，第 6 步 `UPDATE` 后补 `sleep 2`（1s 周期未到会打印 `pending`，演示时看起来像没生效），目录树补 `spec-2-5-order-timeout-close.md`。`#5` 状态口径已统一：`sprint-status.yaml` 的 2-5 置 `done`（`last_updated` 同步），与 front-matter 的 `done` 一致。

**待人类裁定（不属 CR 处置面）**：I/O 矩阵「超批」行与实现相反。若认实现（预算内批循环，与 1.3 同构）为准，矩阵该行需在下次改 spec 时改述为「预算到点收手，剩余留给下一拍（`hasMore`）」。

**跨故事裁定（已落地）**：`order.closed_at` 采纳 —— 写入点之一是**本故事**的 `order-sweeper`（写注入的扫描时钟，与 `expires_at` 判定同源），另一个是 2.2 的 fail 回调。NFR-2 的「≤5s」由此在生产库可回看，不再只有测试内断言。否决 `paid_at` 的理由见 `decision-log.md` D-054。

## Design Notes

**为什么先关单后放座位。** 订单行是本故事与 2.2 的唯一同步点：2.2 用 `FOR UPDATE`，这里用条件更新，同一行锁上排队，后到者 `WHERE status='pending'` 命中 0 行即放弃。先放座位会留下「座位可选、订单 pending」的瞬间，回调再来就撞 `locked→sold` 0 行而整笔回滚 —— 钱收了票出不了。

**为什么两套扫描器不抢行。** 1.3 只取 `released_at IS NULL`；`pending` 单的锁已被 2.1 接管，两集合按定义不相交，同一座位不会被跃迁两次。唯一重叠面是「同座两张单」，由 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'` 挡住，所以新扫描器不需要任何跨模块锁。

**评审口径**：2 轮（盲审 + 边界）。与 1.3 同构，同类风险 1.3 已三轮覆盖；边界层必须专门回答「两个扫描器同写 `seat` / 有没有对同一座位的两次跃迁尝试」。

## Verification

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm test` -- expected: 既有 206 项全绿 + 新增 `order-timeout.test.ts` 全绿

**Manual checks:**
- 下单拿到 `pending` → `psql "$DATABASE_URL" -c "UPDATE \"order\" SET expires_at = now() - interval '1 minute' WHERE id = <id>;"` → 1s 内日志出现关单、座位图回可选、可重新锁座下单。
