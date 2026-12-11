---
title: 'Story 2.6 订单与票查询'
type: 'feature'
created: '2026-12-11'
status: 'done'
route: 'dispatch'
review_loop_iteration: 1
baseline_commit: '6f41308'
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 2.1–2.5 把「下单 → 支付 → 出票 / 关单」的写路径全打通了，但一条读路径都没有：观众付完款只能看到座位图变灰，拿不到「票」本身；2.2b 的支付页与「我的票」列表没有数据源；FR-11 要求的「只能查本人 / 分页 / status 过滤」三件事全部无实现。目前唯一的读法是用 psql 直接查库。

**Approach:** 订单域新增两个只读列表接口 —— `GET /api/orders` 与 `GET /api/tickets`。身份只从 `X-Client-Id` 取，`holder_id` 过滤写在 SQL 的 `WHERE` 里（不是查完再筛）；分页解析收进 `src/shared/pagination.ts`，`status` 白名单直接取 `OrderStatus` 枚举。整条路径只读：不开事务写、不碰状态机、不新增表或索引。

## Boundaries & Constraints

**Always:**
- 身份取 `requireClientId`：缺失 / 形状非法 → 400，且在触达 DB 之前抛出。
- `where: { holderId }` 是过滤的唯一落点。禁止「查出全量再在内存里筛」——那既慢又容易在后续重构里漏掉某个分支。
- `total` 与 `items` 必须同源：同一个 `WHERE`、同一快照（`$transaction([count, findMany])`）。两次独立查询会让「翻到第 2 页时总数变了」，表现为重复行或空洞。
- 排序 `createdAt DESC, id DESC`：`createdAt` 同毫秒时按 `id` 兜底，否则分页边界会重复或漏行。
- 响应 `Cache-Control: no-store`：响应随身份变化，任何共享缓存都会把 A 的订单发给 B（与座位图的 `mine` 同理）。
- 金额按 `amountCents` 整数分原样返回，不做除法、不做本地化（NFR-5）。
- 分页严格：`page` / `page_size` 非正整数、`page_size > 100` 一律 400。不静默钳制 —— 钳到 100 会让调用方以为拿全了。
- **越权由过滤实现，本故事没有 403 分支**：只查 `holderId` 名下的行，他人数据根本不进结果集，`total` 同口径。这是 AC 里「仅返回本人数据」那一支，选它是因为它不新增「按 id 取他人订单」的入口 —— 没有入口就没有可被绕过的权限判定（与 1.1 的 `mine`、2.2 的「不泄漏存在性」同源）。
- **订单列表接 `status`，票列表不接**：`status` 白名单取 `OrderStatus` 枚举；`GET /api/tickets?status=...` 一律 400 —— 票没有状态列（票只在 `paid` 之后生成），假装过滤只会给出一个恒空或恒全量的假语义。
- 列表附带场次与座位的最小可读信息（`show.title` / `show.startsAt` / `seat.rowLabel` / `seat.colLabel`），一次 join 取齐：票面自己说得清是「哪场、哪个座位」，2.2b 不必再发一轮请求去拼。

**Never:**
- 不做详情接口、不做 UI（2.2b）、不做运营侧列表（3.1 / 3.3）、不加任何写路径。
- 不新增迁移 / 表 / 索引：`order` 的 `@@index([holderId, status])` 与 `ticket` 的 `ticket_holder_id_idx` 已就位（后者是 2.2 的 CR 为本故事补的）。
- 不回显 `holderId`（调用方已知自己的身份，回显只扩大泄漏面），不返回他人数据的存在性线索。
- 不引入 keyset 分页：本系统单影院单场次量级下属过度设计，offset 足够且更易验证。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 本人三种状态各一张 | `GET /api/orders` | `total=3`，`items` 按 `createdAt` 倒序 | — |
| 他人订单存在 | 我的 `X-Client-Id` | 结果与 `total` 都不含他人行 | 不泄漏 |
| 状态过滤 | `?status=paid` | 只返回 `paid`，`total` 同步收窄 | — |
| 非法 status | `?status=REFUNDED` / `?status=` / `?status=Paid` | 400 `INVALID_ARGUMENT` | 白名单取 `OrderStatus` 枚举，大小写敏感 |
| 缺省分页 | 不带 `page` / `page_size` | `page=1`、`pageSize=20` | — |
| 分页上限 | `page_size=100` | 200，最多 100 条 | — |
| 越界分页参数 | `page_size=101` / `page=0` / `page=-1` / `page=1.5` / `page=abc` | 400，且不触达 DB | 非正整数一律拒 |
| 超出末页 | `page=99`（只有 3 条） | 200，`items=[]`，`total=3` | 不是 404 |
| 缺 / 非法身份头 | 无 `X-Client-Id` | 400 `INVALID_ARGUMENT` | 先于 DB |
| 票列表 | 本人 2 张票 | `total=2`，每条含 `orderId` / show 标题与开场时间 / 座位行列 / `createdAt` | 票无金额、无状态 |
| 票列表带 status | `GET /api/tickets?status=paid` | 400 `INVALID_ARGUMENT`（票没有状态列） | 不静默忽略 |
| 两人并发查 | A、B 同时请求 | 各自只见自己的 | — |

</frozen-after-approval>

## Code Map

- `src/shared/identity.ts` — `requireClientId(req)`：400 的文案与「先于 DB」的顺序照它。
- `src/shared/pagination.ts` — **新建**：页码 / 页大小的唯一解析出处，含默认 20 与上限 100 两个常量。
- `src/order/query.service.ts` — **新建**：`listOrders` / `listTickets` 与两个视图接口（camelCase、时间用 ISO 字符串，与 `OrderView` / `SeatView` 同风格）；场次与座位走座位域的 `readShowRefs` / `readSeatLabels`（各一条 `IN` 查询，不逐条补查）。`count` 与 `findMany` 必须放在**交互式事务 + `RepeatableRead`** 里（数组式 `$transaction([...])` 只是同事务，READ COMMITTED 下每条语句各取快照 —— 同一快照必须由隔离级别给）。
- `src/order/query.routes.ts` — **新建**：两个 GET，`res.set('Cache-Control', 'no-store')` 照 `src/seat/seat-map.routes.ts:20` 的写法。
- `src/app.ts` — 挂 `queryRouter`（放在 `paymentRouter` 之后、404 之前）。
- `prisma/schema.prisma` — `Order` 的 `@@index([holderId, status])`、`Ticket` 的 `@@index([holderId])`；**不要新增索引或迁移**。
- `src/order/order.service.ts` — `OrderView` 的字段命名参考；**不要改它**（写路径已验收）。
- `tests/order-create.test.ts` / `tests/payment-callback.test.ts` — 造 `pending` / `paid` / `closed` 三种订单的现成做法（锁座 → 下单 → 回调）。
- `src/shared/errors.ts` — 只用 `invalidArgument`，不新增错误码（新码要同步 `web/src/api.ts` 的双向契约测试）。

## Tasks & Acceptance

**Execution:**
- [x] `src/shared/pagination.ts` -- `parsePagination(query)` 返回 `{ page, pageSize, skip, take }`，非法即 `invalidArgument` -- FR-11
- [x] `src/order/query.service.ts` -- `listOrders(holderId, opts)` / `listTickets(holderId, opts)`，count 与 findMany 在**同一 `RepeatableRead` 事务**内 -- FR-11 / NFR-5
- [x] `src/order/query.routes.ts` -- `GET /api/orders`、`GET /api/tickets`，no-store -- FR-11
- [x] `src/app.ts` -- 挂载 router -- 装配
- [x] `tests/query.test.ts` -- 矩阵逐行 + 「他人数据不可见」+ 越界分页 -- FR-11
- [x] `README.md` -- 查询接口一段（含 curl）+ 测试树与计数 -- 交付文档

**Acceptance Criteria:**
- Given 本人 `pending` / `paid` / `closed` 各一张，when 不带 status 查订单列表，then `total=3` 且按 `createdAt` 倒序
- Given 另一 holder 也有订单，when 我查列表，then 我的 `items` 与 `total` 都不含他的
- Given 我有 25 张订单，when `page_size=20&page=2`，then 返回 5 条且 `total=25`
- Given 非法 `status` 或 `page_size=101`，when 查询，then 400 `INVALID_ARGUMENT` 且未触达 DB
- Given 票列表，when 我查，then 只含我的票，且票上不出现金额字段（金额只从订单取）

## Implementation Notes

**实现记录（2026-12-11）。**

- **`include` 换成两次批量读。** spec 写的是「一次 `include`」，实际 `order` / `ticket` 没有关系字段
  （2.2 的决定：不建外键），补关系要新迁移。改为 `readShowRefs`（座位域）+ `readSeatLabels`（座位域）
  两条 `IN` 查询：条数与页大小无关，页内不逐条补查，N+1 的禁令仍满足。
- **新增两个座位域出口。** `src/seat/seat-labels.ts`（座号）与 `src/seat/show-refs.ts`（场次标题 /
  开场时间）。不这么做的唯一替代是订单域直接 `prisma.show.findMany` / `prisma.seat.findMany`，
  那正是 `tests/module-boundary.test.ts` 要拦的跨表读 —— 2.5 的 CR 刚为同类问题立过规矩（D-055）。
- **边界测试随之扩了一条。** `show` 归座位域，订单域只允许 `order.service.ts` 的一处
  `tx.show.findUnique`（下单事务内取价，金额要与订单同快照定格，NFR-5），钉成唯一例外；
  反向验证：把 `prisma.show.findMany` 放回 `query.service.ts`，测试以「订单域多了一处 show 表直读」
  变红，移除后复绿。
- **测试数** 244 → 260：`tests/query.test.ts` 15 项（矩阵逐行）、`module-boundary` 3 → 4 项。
- **孤儿行不丢。** 无外键，外部改库可能留下 `show` / `seat` 已不存在的订单行；列表把它渲染成
  `show: null` / `seat: null` 而不是过滤掉 —— 丢掉会让 `total` 与 `items` 口径分叉。

- **第 1 轮评审后追加（loopback）**：`count` / `findMany` 改成交互式事务 + `RepeatableRead`
  （数组式只是同事务，RC 下两条语句各取快照）；订单项补 `closedAt`；`SeatRefView` 改成结构化声明；
  两端校验顺序统一；补三条用例（RR 隔离级别 spy、孤儿行 `null`、`?page_size=` 空串）与一条边界规则
  （`show` 的裸 SQL）。测试数 244 → 263：`query.test.ts` 17 项、`module-boundary` 5 项。

## Spec Change Log

**第 1 轮（review_loop_iteration 0 → 1）· bad_spec · 2026-12-11**

- **触发**：edge-case 与 verification-gap 两层同时指出 —— Code Map 指定的 `$transaction([count, findMany])` 在 READ COMMITTED 下每条语句各取快照，`total` 与 `items` 并非同源，与 frozen 里「同一快照」的要求相反。
- **改了什么**：Code Map 与 Tasks 改为「交互式事务 + `isolationLevel: RepeatableRead`」；Design Notes 那段「同事务即可」的理由改写成「同事务 ≠ 同快照，快照由隔离级别给」。
- **避免的坏状态**：交付一份「注释说同快照、实际不是」的实现 —— 这类承诺写进 README 之后，翻页漂移会被当成玄学。
- **KEEP**（重新推导必须保留）：`holder_id` 进 `WHERE` 是唯一过滤点；`count` 与 `findMany` 同一 `WHERE`；排序 `createdAt DESC, id DESC`；`no-store`；票列表拒收 `status`；分页严格 400 不钳制；场次/座位走座位域出口。

## Review Triage Log

**第 1 轮（2026-12-11）**：三层全开（blind 14 条 / edge-case 4 条 / verification-gap 2 主 + 3 附）。第 1 条判 `bad_spec`，触发一次 loopback（`review_loop_iteration` 0 → 1），其余 13 条为 patch，在重新推导时一并落地。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | edge + verification-gap · `query.service.ts:123,179` | 数组式 `$transaction([count, findMany])` 在 READ COMMITTED 下每条语句各取新快照，`total` 与 `items` 仍可能不同源，与注释 / README 的「同一快照」承诺相反 | `medium` 真实 —— 承诺落空，正是 spec 想防的翻页漂移；且无用例观察该性质 | **bad_spec**（spec 的 Code Map 指定了错误机制：同事务 ≠ 同快照）→ 改成交互式事务 + `RepeatableRead`，并补一条 spy 断言隔离级别 |
| 2 | blind + edge + verification-gap · `README.md:24` | 「17 文件 / 259 项」与实际不符（当时 260） | `low` 真实 —— 交付度量与可复现事实差 1 | patch（终值 263） |
| 3 | blind + verification-gap · `errors.ts:45,233` / `web/src/api.ts:47` | 注释仍称「2.6 的订单查询接口还没做」 | `low` 真实 —— 交付后即错误注释（评分红线：文档与代码不一致） | patch（改述为「2.6 能查，但摘要省掉一次往返」） |
| 4 | blind · `README.md:75,94,106,151` | 只读接口清单缺两个新 GET；三处「未做」仍把 2.6 列为未交付 | `low` 真实 | patch |
| 5 | blind · `deferred-work.md` 订单索引条 | 条目标注「2.6 按实际 WHERE / ORDER BY 建」，本故事按 frozen 的 Never 未建，既无裁定也未更新 | `low` 真实 —— 文档承诺落空 | patch（置 `resolved` 并写明裁定与理由：`(holder_id, status)` 够定位、排序集合小、NFR-3 不覆盖本接口） |
| 6 | blind · `tests/query.test.ts:243` | `not.toContain(String(otherId))` 会被时间戳 / 金额的数字子串误命中 | `low` 真实 —— id 一多必然假红 | patch（改为断言 id 列表不含） |
| 7 | edge · `tests/module-boundary.test.ts` | 只挡了 ORM 读 `show`，未挡 `$queryRaw` 读 `show` | `low` 真实 —— 换裸 SQL 即可绕过静态契约 | patch（补 `SHOW_VIA_RAW_SQL` 规则） |
| 8 | blind · `query.service.ts` 注释 | 声称 `show: null` / `seat: null` 的孤儿行不丢，却无用例 | `low` 真实 | patch（删座位行 + 场次行后断言 `total=1` 且两者为 `null`） |
| 9 | blind · `query.service.ts` 视图 | 订单项缺 `closedAt`（2.5 已落库），`closed` 单无法显示关单时刻 | `low` 真实 | patch（select + 视图 + 断言三种状态的取值） |
| 10 | blind · `query.service.ts` 视图 | `SeatRefView = SeatLabel` 把座位域内部类型当公开契约，改字段会静默改 API | `low` 真实 —— 与 `ShowRefView` 的结构化抄写不一致 | patch（改结构化 `interface`） |
| 11 | blind · `query.routes.ts:31,50` | 两端校验顺序相反（分页 → status vs status → 分页），同一个坏请求报不同字段 | `low` 真实 | patch（统一为 身份 → 分页 → status） |
| 12 | blind · `pagination.ts` | `JSON.stringify(raw) ?? '(空)'` 的兜底不可达；`?page_size=` 空串无用例 | `low` 真实 | patch（删死代码 + 补用例） |
| 13 | blind · `README.md:119` | curl 示例写 `page_size=2` 却只给一条且 JSON 截断；`show` / `seat` 可为 `null` 未写；`page_size` 与 `pageSize` 命名差异无说明 | `low` 真实 | patch |
| 14 | blind · `tests/query.test.ts` | 「不触达 DB」只 spy `$transaction`，把 count 挪出事务直连会漏网 | `low` 真实 | patch（加 `prisma.order.count` 的 spy） |

**被拒（`false`）**：无。三层共 20 条主张，去重后 14 条，全部落 `bad_spec` / `patch`，无 `defer`。

**第 2 轮（2026-12-11，patch 轮，无 loopback）**：三层重跑（blind 13 条 / edge 3 条 / verification-gap 1 条）。8 条 patch、4 条 reject、3 条 false。

| # | 来源 · 位置 | 主张 | 判定 | 处置 |
|---|---|---|---|---|
| 15 | blind · `README.md` 目录树 | 缺 `src/seat/show-refs.ts` | `low` 真实 | patch |
| 16 | blind · `pagination.ts:29` | `?pageSize=2` 被静默忽略，与「不静默」立场矛盾 | `false` —— 未知查询参数一律忽略是 `query.routes.ts` 的显式约定（`?foo=1` 同）；AC 只定义 `page` / `page_size`，大小写敏感是契约本身。README 已写明请求参数用 snake_case | — |
| 17 | blind + verification-gap · `tests/query.test.ts` | 重复参数（`?page=1&page=2`）与 `skip` 溢出两条 400 分支零用例 | `low` 真实 —— 缺口层已实跑确认分支存在（`收到：["1","2"]` / `page 过大`）但无用例 | patch（四条请求补进既有 400 循环） |
| 18 | blind · `tests/query.test.ts` 票侧 | 票列表的 `createdAt DESC, id DESC` 从未被断言 | `low` 真实 —— README 对两端同等承诺 | patch（压成同一毫秒后断言 id DESC） |
| 19 | blind · `tests/query.test.ts:311` | `page_size=100` 只验证回显，未证明真截断 | `low` 真实 | patch（105 单 → 第一页 100 / 第二页 5 / 两页无交集） |
| 20 | blind · 全文件 | 空结果态（新身份 → `total=0`）无用例 | `low` 真实 | patch |
| 21 | blind + edge · `query.service.ts:158,218` | 读事务遇 P2024 / P2028 未映射为可重试 409，返回 500 | `false` —— 400/403/409 的语义是**状态冲突**（AGENTS.md），读路径没有状态可冲突；连接池等待或事务超时是基础设施故障，500 `INTERNAL_ERROR` 才是诚实语义。把读超时映射成 409 会让客户端去重试一个与服务状态无关的失败 | — |
| 22 | edge · `query.routes.ts` | 校验失败 / 事务抛错时 `no-store` 尚未设置，共享缓存可能缓存 400/500 | `false` —— 错误体不含任何随身份变化的数据（`{ error: { code, message } }`），同一 URL 的 400 对谁都一样；真正需要禁缓存的是带数据的 200 | — |
| 23 | edge · `query.service.ts:127-190` | 两次请求之间插入新单会让 offset 分页重复 / 漏行，`id` 兜底不覆盖 | `low` → **reject** —— 这是 offset 分页的固有性质，spec 的 Never 明确排除 keyset；跨请求一致性从未承诺（承诺的是单次请求内 `total` 与 `items` 同快照，已由 #1 修好） | — |
| 24 | blind · `pagination.ts:53` | `page` 无上界，`?page=10000000` 变成十亿级 OFFSET 慢查询 | `low` → **reject** —— `WHERE holder_id = ?` 已经把扫描限定在这一个人的行上，OFFSET 越过时是空结果，代价 O(本人订单数) 而非全表；加上界的修复要新增契约（没有 AC 支撑） | — |
| 25 | blind · `query.routes.ts` / README | `X-Client-Id` 是非秘密值，拿到别人的 id 就能读其订单与票 | 真实，但属系统既有口径（前端 `localStorage` 的 `clientId`，全系统不防伪造） | patch（README 的查询段补「身份口径同全系统」一句，不新增代码） |
| 26 | blind · `README.md` 未做清单 | 「没有详情接口」这条缺席只隐含在注释里 | `low` 真实 | patch（未做清单补：按 id 取单条、按座位 / 场次过滤） |
| 27 | blind · `query.routes.ts:27` | `${JSON.stringify(raw) ?? '(空)'}` 是不可达兜底 | `low` 真实 | patch（`raw` 已排除 undefined，去掉兜底） |
| 28 | blind · `README.md` 测试清单 | 2.6 那一行漏了本轮关键证据（RR 同快照、孤儿行、真截断、空结果） | `low` 真实 | patch |
| 29 | blind · `tests/query.test.ts:164` | 用全局 `showCounter` 重算 `startsAt`，同一用例再建一场即算错 | `low` 真实（当前只有一场，属定时炸弹） | patch（改用 `showStartsAt` 快照，与 `showTitles` 同源） |

**终值**：`npm test` 17 文件 / **266 项全绿**（`query.test.ts` 20 项、`module-boundary` 5 项），`npm run typecheck` 干净。

## Design Notes

**为什么 count 与 findMany 要同事务，而且必须是 `RepeatableRead`。** PostgreSQL 默认 READ COMMITTED 下**每条语句各取一个新快照**：`count` 看到 25、翻页期间别人关了一张单、`findMany` 只剩 24 条，索引就对不齐 —— 前端表现为「第 2 页忽然多出一条重复行」。所以「同事务」不够：数组式 `$transaction([count, findMany])` 虽然在一个事务里，隔离级别仍是 READ COMMITTED，两条语句照样能看见不同状态。要真正的同一快照，只能用交互式事务并显式 `isolationLevel: RepeatableRead`（只读事务在 RR 下不会产生序列化失败，代价只有一次快照）。

**为什么 `page_size` 超限是 400 而不是钳到 100。** 项目已经吃过一次「配置运行时宽容 + CLI 严格」的亏：宽容会让错误静默（`decision-log.md` 的教训）。调用方要 500 条、系统给 100 条且不吭声，分页总数就永远对不上，而它看起来「正常工作」。

**为什么分页常量放 `pagination.ts` 而不是 `config.ts`。** `config.ts` 是**部署可调**的运行参数（TTL、扫描周期、支付窗口）。`20` / `100` 是**接口契约**：跟着部署漂移就成了同一份 API 在不同环境行为不同。改它们等同破坏契约，应当走 PR 而不是改环境变量。

**为什么票列表不带金额。** 票表不存金额是 2.2 的显式决定（NFR-5：`order.amount_cents` 是唯一真相）。查询接口若为了「方便」join 出来一个 `amountCents`，就会在响应里制造第二个真相的读法 —— 前端一旦缓存它，退款对账就有两种口径。

**为什么不做详情接口 / 403。** 越权要能发生，前提是存在「拿别人的 id 来取」的入口。本故事只有列表，`holder_id` 进 `WHERE` 之后他人的行不可能出现在结果里 —— 没有入口，就没有需要 403 拦的那一步。加详情接口会让「别人的订单」这件事第一次变成一个可探测的信号（404 与 403 的差别本身就是存在性线索），而 2.2 已经为此把「非本人订单」压成与「不存在」同码同文案。

**为什么票列表拒收 `status` 而不是忽略。** 忽略与拒收的差别在**调用方能否发现自己搞错了**。票没有状态列，任何过滤都只能是「恒全量」或「恒空」；静默接受会让前端先在 UI 上做出一个「只看有效票」的开关，上线后才发现它什么都没过滤。400 是最短的反馈路径。

## Verification

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm test` -- expected: 既有 244 项全绿 + `tests/query.test.ts` 全绿

**Actual (2026-12-11)：** `npm run typecheck` 无错；`npm test` = **17 文件 / 266 项全绿**（既有 244 + `tests/query.test.ts` 20 + `tests/module-boundary.test.ts` 新增 2）。

**Manual checks:**
- `curl -s "localhost:3000/api/orders?page_size=2" -H "X-Client-Id: demo-holder-001"` → `{ total, page, pageSize, items }`，`items.length <= 2`
- 换一个 `X-Client-Id` 再查同一 URL → 看不到上一个人的任何订单
