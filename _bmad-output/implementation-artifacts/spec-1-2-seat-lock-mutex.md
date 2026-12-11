---
title: '1-2 并发锁座互斥（含状态机不变量）'
type: 'feature'
created: '2026-12-11'
status: 'done'
route: 'dispatch'
review_loop_iteration: 1
baseline_commit: '0ca845f80dd30f2c6311f16f7d625d649d40a0b4'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 座位图能看不能锁——1.1 的可选座位是一颗死按钮，FR-2 的「并发恰好一人成功」与 FR-5 的状态机不变量没有写入路径；1.3 / 1.4 / 1.5 都挂在这条路径上。

**Approach:** 新增 `lock` 表作持锁账本；锁座在单事务内先做条件更新 `UPDATE seat SET status='locked' WHERE id=? AND show_id=? AND status='available'`，以影响行数 == 1 判定唯一赢家，再插锁记录（`expires_at = now() + TTL`）；偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 在迁移里用 raw SQL 建，作物理兜底。前端可选座位可点（成功刷新、409 显示「已被选择」），并在页面可见时每秒轮询座位图。

## Boundaries & Constraints

**Always:**
- 互斥只由 DB 判定：影响行数 == 1 是唯一成功判据；禁止先查后改、禁止进程内 `Map`/mutex（ADR-1）。
- `seat.status` 是唯一真相，`lock` 只是账本，禁止反推状态（ADR-3）。1.1 种子「locked 但无锁记录」的座位照旧不可选，不修数据。
- 身份 = 前端 `localStorage` 的 `clientId`，随 `X-Client-Id` 上送，锁表落 `holder_id`。**不防伪造**，1.5 的限购只承诺「同一浏览器」口径，AC 必须照此措辞。
- TTL=120s 只在 `src/shared/config.ts` 定义（ADR-2）。错误语义：座位/场次不存在 404、非 `available` 409、缺或非法 `X-Client-Id` 400，全部经 `src/shared/errors.ts`。锁座 P95 ≤ 300 ms（NFR-3）。
- 轮询走与手动刷新同一个读接口，仅 `visibilityState === 'visible'` 时触发；后台轮询失败只标「数据已过期」，不弹错误条、不置 loading。

**Never:**
- 不做取消锁（1.4）、不做回收扫描（1.3）、不做上限 4（1.5）、不做下单。
- 不给座位图 DTO 加字段（不加 `lockedUntil`、不做倒计时），`web/src/types.ts` 形状不变 —— 因此 1-1 预置的 DTO 形状校验触发条件不成立，顺延。
- 不加 DB 触发器：seed 与测试 fixture 都要直接写 `locked`/`sold`，会误伤；跃迁守卫用条件更新（epics 许可的第二种方式）。
- 不做登录鉴权、不做会话 Cookie，不校验 clientId 真实性。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 锁可选座位 | available，无有效锁 | 201，返回 `lock.id/seatId/expiresAt`；座位转 `locked`，新增 1 条有效锁 | — |
| 并发抢同座 | N=100 同时请求 | 恰 1 个 201，其余 409；有效锁记录数 == 1 | 409 `SEAT_NOT_AVAILABLE` |
| 座位已锁 | locked（含种子无锁记录），含同一 holder 重复锁 | 不写锁，状态不变 | 409，文案区分「已被他人锁」/「已售」 |
| 座位已售 | sold | 不写锁，状态不变 | 409 `SEAT_NOT_AVAILABLE` |
| 座位不属于该场次 | `show_id` 不符 | 不写任何行 | 404 `SEAT_NOT_FOUND` |
| 缺身份头 / seatId 非整数 | 无 `X-Client-Id`；`/seats/abc/lock` | 不触达 DB | 400 `INVALID_ARGUMENT` |

</frozen-after-approval>

## Code Map

已有（只读）：`AGENTS.md`、`ARCHITECTURE-SPINE.md` ADR-1/2/3、`epic-1-context.md`、`spec-1-1`。

| 路径 | 要点 |
|---|---|
| `prisma/schema.prisma:34` | `Seat` 无反向关系；新增 `Lock`（`@@map("lock")`：`seatId`/`showId`/`holderId`/`expiresAt`/`releasedAt?`）+ `@@index([seatId, releasedAt])` |
| `src/seat/seat-map.routes.ts:12` | `parseShowId` 的 `MAX_INT4` 与正则可复用，`parseSeatId` 同构 |
| `src/seat/seat-state.ts`（**新增**） | AGENTS.md 要求「座位状态机唯一入口是 `src/seat/` 的状态机函数，任何状态变更必须经由它」。当前仓内不存在该模块，1.2 必须建它：`transitionSeat(tx, { seatId, showId, from, to })` 内部做条件更新并按影响行数返回成功/失败，service 不得再直写 `seat.status` |
| `src/app.ts:28` | 唯一 router 挂载点 |
| `web/src/SeatMap.tsx:76` | 座位是 `button disabled={status!=='available'}`；加点击须保三态 class 互斥与 `data-seat-status` |
| `web/src/App.tsx:81` | 现在刷新靠 `refreshToken`；轮询若沿用会让 loading/错误条每秒闪，须抽 `loadSeatMap(showId, {background})` |
| `tests/global-setup.ts:20` | 只探 `seat`/`show`，须补 `to_regclass('public.lock')` |

## Tasks & Acceptance

**Execution:**
- [x] `prisma/schema.prisma` + `prisma/migrations/*_add_seat_lock/` -- `Lock` 模型与关系；`migrate dev --create-only` 后手补偏唯一索引 `WHERE released_at IS NULL` -- ADR-1/NFR-1
- [x] `src/shared/config.ts` -- `lockTtlSeconds: 120` -- ADR-2
- [x] `src/shared/identity.ts` -- `requireClientId(req)`：`X-Client-Id` 长 8–64、`[A-Za-z0-9_-]`，否则 400 -- 1.4/1.5 复用
- [x] `src/shared/errors.ts` -- 补 `SEAT_NOT_FOUND` / `SEAT_NOT_AVAILABLE` 与工厂 -- 禁裸写错误码
- [x] `src/seat/seat-state.ts` -- 状态机唯一入口：`transitionSeat(tx, { seatId, showId, from, to })` 做条件更新、影响行数 0 即返回失败（非法跃迁/并发败者）；`lock.service.ts` 改为调用它，禁止直接 `tx.seat.updateMany({data:{status}})` -- AGENTS.md / ADR-3
- [x] `src/seat/lock.service.ts` -- `lockSeat()`：事务内条件更新 → 判行数 → 插锁；0 行时读状态定 404/409 -- FR-2
- [x] `src/seat/lock.routes.ts` + `src/app.ts` -- `POST /api/shows/:showId/seats/:seatId/lock` 返回 201 -- FR-2
- [x] `web/src/client-id.ts`、`api.ts`（POST + `ApiError.code`）、`SeatMap.tsx`（`onSelect`）、`App.tsx`（抽 `loadSeatMap`、1s 轮询、锁座反馈）-- 前端闭环
- [x] `tests/concurrency/lock-mutex.test.ts` + `tests/lock.test.ts` -- 100 并发、有效锁数、非法跃迁不改状态、矩阵其余行、P95 -- NFR-1/FR-5/NFR-3
- [x] `tests/global-setup.ts` -- 补 `lock` 表探活 -- 半迁移态自愈

**Acceptance Criteria:**
- Given 一个 available 且无有效锁的座位，when 100 个请求并发锁座，then 成功恰 1 个（201）、其余 99 个 409，且该座位有效锁记录数 == 1、`seat.status='locked'`。
- Given 座位为 `sold` 或 `locked`，when 锁座，then 409，且座位状态与锁表均无变化（条件更新影响 0 行）。
- Given 属于另一场次的 seatId，when 用错误 showId 锁座，then 404 且不写行；Given 无 `X-Client-Id`，then 400 且不触达 DB。
- Given 50 个不同可选座位，when 顺序各锁一次，then P95 ≤ 300 ms。
- Given 浏览器点一个可选座位，when 成功，then 该座位变灰（`seat--locked`）；when 已被抢，then 出现「已被选择」而非静默。
- Given 页面停在该场次、另一浏览器锁了 A3，when 轮询跑过一轮（≈1s），then 未手动刷新即见 A3 变灰，且不出现错误条或 loading 闪烁。

### Review Findings

> 第 3 轮（四路并行：盲审 / 边界用例 / 验证缺口 / 验收审计），审查提交 `bfac1ba`（基线 `0ca845f` = frontmatter `baseline_commit`）。编号接 Review Triage Log（#59 之后）。本轮无 `bad_spec`、无 `decision_needed`。

- [x] [Review][Patch] #60 `transitionSeat` 跃迁白名单无任何用例：删掉 `isAllowed` 全绿；README:146 与任务行声称的「非法跃迁」覆盖并不存在（#34 的修复无断言）[src/seat/seat-state.ts:20]
- [x] [Review][Patch] #61 「TTL 在赢下跃迁后才计算」的断言观察不到回归：赢家是最先拿到连接的请求，事务内/外计算只差毫秒，`[115s, 120s]` 恒过（#57 的修复无断言）[tests/concurrency/lock-mutex.test.ts:84]
- [x] [Review][Patch] #62 README 测试数与目录树不符：写「49 项」，实际 `it(` 计数 55（9 文件）；`tests/` 树缺 `config.test.ts`、`error-code-contract.test.ts` [README.md:24]
- [x] [Review][Patch] #63 `decision-log` 检查清单勾了「每条依据指向 FR / NFR / ADR 编号」，同文件统计行写「余 11 条未指向」——自相矛盾 [decision-log.md:361]
- [x] [Review][Patch] #64 锁座非 409 失败路径（网络错误 / 500 → 「锁座失败」提示）无用例，删掉 `else` 分支全绿 [web/src/App.tsx:245]
- [x] [Review][Patch] #65 在途锁座以失败结束后，提示条仍显示「正在锁定上一个座位，请稍候…」（`catch` 未清 `lockNotice`）[web/src/App.tsx:239]
- [x] [Review][Patch] #66 README 手工释放 SQL：`released_at = now()` 按会话时区写入 `TIMESTAMP(3)`，与 Prisma 的 UTC 值差 8 小时；正文说「按锁号」，SQL 却按 `seat_id` 过滤 [README.md:78]
- [x] [Review][Patch] #67 `tests/app-lock.dom.test.tsx` 无 `cleanup()`：vitest 未开 `globals`，RTL 不会自动卸载，9 个用例的组件全部残留 [tests/app-lock.dom.test.tsx:167]
- [x] [Review][Patch] #68 `clientId` 写后回读无用例（改回 `cached = created` 五条全过）；且回读只让「后写的标签页」采用存储值，先加载的标签页仍保留内存旧 id，注释与 Implementation Notes 把保证范围说大了 [web/src/client-id.ts:58]

> **处置（2026-12-11，9 条全部已修）**：
> - #60 → `tests/lock.test.ts` 新增 2 项直调 `transitionSeat`：假事务客户端证明白名单在触库前拒绝（`updateMany` 零调用）；白名单内由 DB 按影响行数判定。
> - #61 → `lock-mutex.test.ts` 新增「另一事务 `FOR UPDATE` 持锁 2.5s」用例，断言赢家剩余窗口 ≥ 119s；原断言保留为粗筛并改正注释。
> - #62 → README 改为 62 项，目录树补 `config.test.ts`、`error-code-contract.test.ts`。
> - #63 → `decision-log` 检查清单该项改为未勾选（26 / 37）；回补 11 条依据属人工判断，留给团队。
> - #64 → DOM 用例补「网络出错」「500」两条，断言出现 `锁座失败` 提示。
> - #65 → `catch` 内 `setLockNotice(null)`，补 1 条用例。
> - #66 → `now() AT TIME ZONE 'UTC'`，正文改「按座位释放」。
> - #67 → `afterEach(cleanup())`。
> - #68 → `client-id.test.ts` 补回读用例；代码注释改写为保证的真实范围。**遗留给 1.5**：已加载的标签页不会随另一标签页的写入更新内存里的 clientId（需 `storage` 事件），做限购前必须处理。
>
> 验证：`npm run typecheck` 无错；`npm test` 9 文件 / 62 项全绿。变异验证 4/4 击杀（#60 / #61 / #65 / #68）。

#### Rejected

- #69 **low** — 旧场次 POST 的 `finally { setLockingSeatId(null) }` 会清掉新场次的在途锁标记 [web/src/App.tsx:251]。属实；但触发需要「POST 在途时切场次、并在旧请求返回前再点座」，窗口只在重并发下可达；后果是重复 POST 与对自己的锁显示「已被选择」，服务端无损。修复需新增请求序号守卫，按规则拒绝；建议并入 1.4（取消锁会重构同一段）。
- #70 **false** — 「POST 超时被当失败」：服务端最坏 3s + 5s = 8s [src/seat/lock.service.ts:69]，小于 web 端 10s [web/src/api.ts:52]；且失败路径会补拉座位图按库事实显示 [web/src/App.tsx:249]。
- #71 **low** — `global-setup` 只探表不探偏唯一索引：索引缺失时 `lock.test.ts:307`（断言 P2002）会红，不是静默；且仅在偏离 README 的 `db push` 路径下出现。
- #72 **low** — spec `status: done` / `sprint-status` `review` / README「已落地」不一致：流程中间态，本轮评审第 6 步同步 sprint-status；修法即改 spec。
- #73 **low** — pending 座位无独立视觉态 / `aria-busy`：POST 通常毫秒级完成，无 AC 要求；需加 class 与属性。
- #74 **low** — 切回标签页不立即刷新：下一拍（≤1s）即刷新，符合 spec「仅 `visible` 时轮询」；需加 `visibilitychange` 监听。
- #75 **low** — `parseIdParam` 边界值（`0` / `2147483648` / `0000000001` / `1.0` / `-1`）无用例：只有手工拼 URL 才触达；逐一核对均落 400 [src/seat/params.ts:12]。
- #76 **low** — `transitionSeat` 把「非法跃迁」与「并发败者」都返回 false：唯一调用方写死 `available→locked`，不可达；区分需新增错误类型。
- #77 **low** — P2002 不区分约束来源：`lock` 表只有主键与偏唯一索引，主键冲突仅在序列失步时出现；需加 `meta.target` 判断。

## Implementation Notes

- **`Lock` 不设 Prisma 关系**（`Seat` 不反向）：账本对座位没有级联语义，`seat_id`/`show_id` 只是普通列，索引由 `@@index([seatId, releasedAt])` + 迁移里的偏唯一索引承担。**代价**：删场次不会级联删锁（`prisma.seat.deleteMany` 也带不走锁），`tests/lock.test.ts` / `tests/concurrency/lock-mutex.test.ts` 的 `afterAll` 都是「先删锁再删座」；1.3 的扫描器要能容忍这类孤儿锁（或届时补外键，需人工决定）。
- 状态跃迁收敛在 `src/seat/seat-state.ts` 的 `transitionSeat(tx, { seatId, showId, from, to })`：先过跃迁白名单（`available→locked`、`locked→available`、`locked→sold`；`from === to` 与其它组合在**触达 DB 前**返回 false），再用 `tx.seat.updateMany({ where: { id, showId, status: from } })` 做条件更新（生成的正是 spec 那条 `UPDATE ... WHERE ...`，保留 `SeatStatus` 类型约束，不用 raw SQL），以 `count === 1` 返回成功/失败；`lock.service.ts` 只经它改状态，不再出现 `data: { status }`。
- `expiresAt` 在**赢得跃迁之后**（仍在事务回调内）才计算：挂在 `$transaction` 之外会把排队等行锁的时间算进这 120s，赢家的窗口被侵蚀。仍用应用侧时钟（`Date.now() + lockTtlSeconds * 1000`）后落库，不用库内 `now()`：1.3 的扫描器需要能注入时钟（NFR-2 时间推进测试），同一时钟比较才能保证「到期点 + 一个扫描周期」口径。单实例同机，不存在跨机时钟漂移问题。
- 事务用 `maxWait 3s + timeout 5s`（最坏 8s）+ 显式 `ReadCommitted`：100 并发抢同一座位时，未抢到的请求会排在行锁后，默认 `maxWait=2s` 会把它们变成 P2028（500）；但也不能无限放宽 —— 服务端最坏等待必须小于 web 端 10s 请求超时，否则会出现「页面报超时、锁其实已提交」的假失败。
- 插锁撞偏唯一索引（P2002）→ 409 并整事务回滚，有专门用例（造「座位 available + 已有一条有效锁」的不一致夹具），断言座位状态仍为 `available`。
- 前端 `App.tsx` 的 `loadSeatMap(showId, { background })` 是唯一读入口：`requestSeq` 守卫「只应用最新一次响应」，`background` 时既不置 loading 也不写错误条。轮询**让路而非抢占**：前台请求在途、或上一拍轮询没回，本拍直接跳过（不 abort）—— 否则服务端响应 ≥1s 时每拍都取消上一拍，座位图永不更新，且被取消的那次连「已过期」都不会标。
- 锁座成功后先**作废在途读请求**（递增 `requestSeq` + abort）再乐观置灰，随后补一拍后台刷新：早于 POST 发出的轮询响应若落在置灰之后，会把座位覆盖回 `available`（座位重新可点）。锁座的响应落地前比对当前场次（`selectedShowIdRef`），场次已切换就丢弃，不把旧场次的提示写进新页面；切场次时同时清掉 `seatMapStale`/`refreshedAt`/`lockingSeatId`，页脚不显示上一场次的数据时间、新场次的首个点击也不被上一把在途锁挡住。
- `web/src/client-id.ts` 写完 `localStorage` 后**回读一次**并采用回读值：两个标签页同时首载会各自读到空存储、各生成一个 id 并互相覆盖，不收敛就会让同一浏览器并存两个 clientId，1.5 的「同一浏览器限购 4」被绕过。
- 锁座成功后先做乐观置灰（`status: 'locked'`），再靠下一拍轮询对齐库；409 显示「已被选择」并立即拉一次后台刷新，让座位按库里的事实显示。
- 前端多出的两个测试文件不在 spec 的任务清单里，但补的是同一批 AC：`tests/app-lock.dom.test.tsx`（1s 轮询看到变灰 / 后台失败只标已过期 / 409 文案 / 不可见不轮询）与 `tests/client-id.test.ts`（生成 id 必须能被 `requireClientId` 接受，防止两份手抄漂移导致浏览器端全 400）。
- **未做（spec 明示顺延）**：DTO 形状校验（`lockedUntil` 触发条件未成立）、取消锁、回收扫描、上限 4、下单、登录鉴权。
- **实现后修正（Task 验证阶段）**：`tests/lock.test.ts` 两处「不触达 DB」原本 `vi.spyOn(prisma.seat, 'updateMany')`，而 service 走的是 `prisma.$transaction(tx => tx.seat...)` 的事务客户端 —— 监视外层 `prisma.seat` 永远不被调用，断言恒真。改为监视 `prisma.$transaction`（mock 直接抛错：若真触达则 500，断言会红）。

## Spec Change Log

- **2026-12-11 · 第 1 轮评审 bad_spec 回环（`review_loop_iteration` 0→1）** — **触发**：盲审与边界审各自独立指出「`src/seat/lock.service.ts` 直接 `tx.seat.updateMany({ data: { status: 'locked' } })`，而全仓不存在 `src/seat/` 的状态机函数」，违反 `AGENTS.md`「座位状态机唯一入口是 `src/seat/` 的状态机函数，任何状态变更必须经由它」，也正是 `decision-log` 待拦靶子清单里的「在 service 层直改 `seat.status`」。**修订**：Code Map 增 `src/seat/seat-state.ts` 一行，Tasks 增 `transitionSeat(tx, { seatId, showId, from, to })` 任务；service 只允许经由它改状态。**避免的坏态**：状态变更散落到各 service（1.4 取消、Epic 2 出票各写一份条件更新），非法跃迁没有统一拦截点，FR-5 的「数据库层拒绝」只剩口头承诺。**KEEP**：`lockSeat` 的事务边界、「影响行数 == 1」判据、偏唯一索引兜底、404/409 语义、前端 `loadSeatMap` 单读入口与 1s 轮询口径均不变；已验证的 45 项用例全部保留（本轮未整体回滚代码，按差值实现——root cause 在 spec 缺漏，不在实现方向）。

## Review Triage Log

> 第 1 轮（三路并行：盲审 / 边界用例 / 验证缺口）。`patch` 项与 bad_spec 回环一并下发，未单独回滚。

| # | 来源 | 判定 | 证据与处置 |
|---|---|---|---|
| 1 | 盲审 | low（拒绝） | spec 的 Code Map/Tasks 文件清单未含 `src/seat/params.ts`、部分行号失效：事实成立，但修法即改本篇 spec（评审规则禁）；本轮 bad_spec 修订已顺带补行。 |
| 2 | 盲审 | medium（defer） | 1.2 单独交付时 TTL 不生效，过期锁恒 409：属实且为意图内取舍（Never 明写不做回收扫描），1.3 落地前属已知降级，记入 `deferred-work.md`。 |
| 3 | 盲审 | low（defer） | 缺 1.3 扫描 `expires_at`、1.5 按 `holder_id` 计数的索引：索引服务的是后续故事自己的查询形状，按届时 SQL 建，不提前猜。 |
| 4 | 盲审 | low（拒绝） | `lock` 无 `created_at`、无清理策略：课程规模下无界增长不可达；3.1 若需展示持锁时间再加列，成本低于现在重做迁移。 |
| 5 | 盲审 | low（defer） | `expires_at` 是 `TIMESTAMP(3)`（全仓既有时间列同型），1.3 若用 raw `now()`（timestamptz）比较会踩时区：1.2 不做时间比较，1.3 必须用参数化 Date 或统一 UTC 口径，记入 `deferred-work.md`。 |
| 6 | 盲审 | low | `expiresAt` 在 `$transaction` 之前计算，排队时间会侵蚀赢家的 TTL → patch：移进事务回调、条件更新之后。 |
| 7 | 盲审 | medium | OQ 落定没有归档到 `decision-log.md`（D-035 之后为空），直接压在交付红线上 → patch：补 D-036 / D-037。 |
| 8 | 盲审 | medium | 无状态机唯一入口、service 直写 `seat.status`（AGENTS.md 与 decision-log 待拦靶子）→ **bad_spec**，见 Spec Change Log。 |
| 9 | 盲审 | low（拒绝） | 同一 holder 重复锁被报成「已被他人锁定」：无身份区分时这是唯一措辞，改法要加一次账本查询（多于直接改正），且前端 pending 态已挡掉重复点击。 |
| 10 | 盲审 | low | `showNotFound` 未用于锁座、POST 未测 showId 非整数：404 `SEAT_NOT_FOUND` 语义正确（路径资源是座位）；测试缺口 → patch 补一条。 |
| 11 | 盲审 | low | 切场次后仍写旧场次的 `lockNotice`/`lockError` → patch：响应落地前比对当前场次。 |
| 12 | 盲审 | medium | 早于 POST 发出的轮询响应可把乐观置灰覆盖回 `available`（并重新可点）→ patch：POST 成功时先作废在途读请求再置灰。 |
| 13 | 盲审 | false | 前端把「已售」与「已锁」统一成「已被选择」：AC 只要求「已被选择」，后端区分文案供日志与运营，不构成缺陷。 |
| 14 | 盲审 | low | 并发用例的 `filter(status==='locked')` 只有 1 个座位，断言近乎恒真 → patch：加旁证座位。 |
| 15 | 盲审 | low（拒绝） | `client-id` 的 `persist` catch 无覆盖：`getItem` 抛错已覆盖隐私模式；`setItem` 失败只影响持久化，进程内 id 仍稳定。 |
| 16 | 盲审 | low | vitest 文件级并行会让 P95≤300ms 用例与 100 并发用例互抢同一库 → patch：`fileParallelism: false`。 |
| 17 | 盲审 | low（拒绝） | 轮询无退避/抖动/失败上限：1s 定频是 spec 与 D-024 的口径，退避属演示期不需要的复杂度。 |
| 18 | 边界 | medium | 后台轮询在响应 ≥1s 时被下一拍 `abort()` 掉，且后台失败不置任何标记 → 座位图永不更新且无提示 → patch：在途后台请求未回时跳过本拍。 |
| 19 | 边界 | medium | 与 #12 同源（旧读响应覆盖乐观置灰），随 #12 一并修。 |
| 20 | 边界 | low | 锁座在途时点其它可选座位被静默 return（`SeatMap` 只禁用 pending 座）→ patch：给出「正在锁定…」提示。 |
| 21 | 边界 | low | 与 #11 同源（跨场次写旧提示），随 #11 修。 |
| 22 | 边界 | low（拒绝） | `failedStatus==='available'` 的文案分支：当前无可达路径（1.4 未实现，锁不会被释放回 available），属推测性分支。 |
| 23 | 边界 | low（拒绝） | P2028/P2034 以 500 返回：10s 排队预算下 N=100 不可达；把基础设施故障伪装成 409 反而更难排查。 |
| 24 | 边界 | medium | spec 声称 P2002 有接口级用例，实际只是直接调 `prisma.lock.create`（不经 service）→ patch：补「座位 available + 已有有效锁」的接口用例。 |
| 25 | 验证缺口 | medium | P2002 兜底分支无验证（删掉该 catch 全绿）→ 与 #24 同源，随其补测。 |
| 26 | 验证缺口 | low | 锁座 URL 与 `X-Client-Id` 无人观察（DOM 用例对任意 POST 都回 201）→ patch：断言 URL 与请求头。 |
| 27 | 验证缺口 | low | 「前台请求在途时轮询让路」无测试 → patch 补用例。 |
| 28 | 验证缺口 | medium | TTL=120 未钉住（用例拿 `config.lockTtlSeconds` 与自身比较，恒真）→ patch：`config.test.ts` 断言 120。 |
| 29 | 验证缺口 | low | SeatMap「其余可选座位仍可点」与 App 静默 return 冲突 → 与 #20 同源，随其修。 |

> 第 2 轮（bad_spec 回环后重跑三路）。无新增 intent_gap / bad_spec，本轮全部走 patch / 拒绝 / defer。

| # | 来源 | 判定 | 证据与处置 |
|---|---|---|---|
| 30 | 盲审 | false | 指控「冻结块被整体重写」：该块是 step-02 计划期填写的，基线提交早于 spec 成文，diff 里自然呈现为新增；批准后未再改动，`Spec Change Log` 记录的增行也只在 Code Map / Tasks。 |
| 31 | 盲审 | medium | `decision-log` 统计写「27 条否决」但只枚举 26 条，D-002 不在任一分桶（26+10≠37）→ 修正为「否决 26 / 采纳·调整 11」，README 同步。 |
| 32 | 盲审 | low（拒绝） | spec `in-review`、`sprint-status` `in-progress`、README 写「已落地」三者不一致：属 step-04/05 之间的流程中间态，收尾时由 step-05 一次同步。 |
| 33 | 盲审 | medium | `'SEAT_NOT_AVAILABLE'` 在 `web/src/App.tsx` 与 4 处测试手抄，无同源护栏（1.1 已被同类问题咬过）→ patch：`web/src/api.ts` 导出 `API_ERROR_CODES`，App 改用常量；新增 `tests/error-code-contract.test.ts` 断言键集双向相等。 |
| 34 | 盲审 | medium | `transitionSeat` 只是通用条件更新：`from === to` 命中 1 行会返回成功，且 available→sold 这类非法跃迁也能过 → patch：加跃迁白名单 + `from === to` 直接 false。 |
| 35 | 盲审 | low | README 目录树漏 `deferred-work.md`（正文已引用）→ patch：补进树。 |
| 36 | 盲审 | low | `config.lockTtlSeconds` 注释把「锁活多久」与「到期后回收时延」混成一句，且无测试期缩短手段 → 注释拆开；缩短手段随 1.3 的可注入时钟一并做（已记 `deferred-work.md`）。 |
| 37 | 盲审 | low | 「正在锁定上一个座位」的提示无任何用例（triage #20 的修复无断言）→ patch：DOM 用例挂住 POST，断言提示出现且没有第二个 POST。 |
| 38 | 盲审 | medium | 跨请求守卫（作废在途读、切场次丢弃）无用例，删掉守卫仍全绿 → patch：mock fetch 响应 abort，补三条用例；实现方另做了删守卫的变异验证，确认会红。 |
| 39 | 盲审 | low | 偏索引用例 `.rejects.toThrow()` 对任何错误都通过 → patch：断言 `PrismaClientKnownRequestError` 且 `code === 'P2002'`。 |
| 40 | 盲审 | low（拒绝） | `seatIds` 是 `Record<string, number>` 却写 `=== null` 判断：纯冗余，删与不删都不改变行为，不值得为此动测试。 |
| 41 | 盲审 | low | 两个「400 不触达 DB」用例复用了已被前面用例锁掉的座位，失去「可选座位」语义 → patch：改用现场新建的座位。 |
| 42 | 盲审 | low（拒绝） | `concurrency` 第二个 `it` 依赖第一个的执行结果：同文件内 vitest 顺序执行，且两条断言的是同一不变量，拆开反而要重复造 100 并发。 |
| 43 | 盲审 | low | 切场次未清 `seatMapStale`/`refreshedAt`/`lockingSeatId`，页脚会显示上一场次的数据时间、新场次首个点击被挡 → patch。 |
| 44 | 盲审 | low（拒绝） | 「已锁定 A3」永不自动消失：它是对刚完成动作的确认，不是持续状态声明；1.3 之前也没有「剩余时长」口径可用来刷新它。 |
| 45 | 盲审 | low（defer） | `lock` 表缺 `holder_id` CHECK、`seat_id` 外键、`show_id` 索引：外键与索引已在 `deferred-work.md` 记录（1.3 / 3.x 按实际查询补）；CHECK 会在迁移里叠加一层与应用校验重复的约束。 |
| 46 | 盲审 | low | README 接口段缺 400 语义与「1.3 前手工释放」办法 → patch：补 400 说明与 psql 释放 SQL（演示自救需要）。 |
| 47 | 盲审 | low | spec 的 Verification 只有「全绿」，无实测数字 → patch：补用例总数、文件数与 P95 断言口径。 |
| 48 | 边界 | low（拒绝） | POST 在途切场次时锁仍会写库：abort 只能取消响应，服务端事务已提交，加 signal 不改变结果；锁有 TTL、1.3 会回收，且结果已被 `isCurrentShow()` 丢弃。 |
| 49 | 边界 | medium | 两个标签页同时首载各生成一个 clientId 并互相覆盖，同一浏览器并存两个 id（1.5 限购被绕过）→ patch：`persist` 后回读并采用回读值。 |
| 50 | 边界 | medium | 服务端 `maxWait 10s + timeout 10s` 最坏 20s，超过前端 10s 超时，会出现「页面报超时、锁其实已提交」→ patch：收紧为 3s / 5s。 |
| 51 | 边界 | medium | DOM 用例的 fetch mock 不响应 `init.signal`，abort 永不 reject → 与 #38 同源，随其修。 |
| 52 | 边界 | medium | `from === to` 返回成功 → 与 #34 同源，随其修。 |
| 53 | 验证缺口 | medium | 乐观置灰的「作废在途读请求」无断言（删掉全绿）→ patch，见 #38。 |
| 54 | 验证缺口 | medium | 切场次丢弃旧场次结果无断言 → patch，见 #38。 |
| 55 | 验证缺口 | low | 「正在锁定」提示只在 SeatMap 层被测，App 层无 → patch，见 #37。 |
| 56 | 验证缺口 | low | 「点座立刻变灰」用例无法区分乐观置灰与随后的后台补拉 → patch：挂住补拉 GET 后再断言 `seat--locked`。 |
| 57 | 验证缺口 | medium | 「TTL 在赢下跃迁后才算」无观察（把计算提前到事务外仍全绿）→ patch：并发用例断言唯一 201 的剩余窗口 ∈ [115s, 120s]。 |
| 58 | 验证缺口 | low | `crypto.randomUUID` 不可用的兜底分支从未执行（局域网 http 演示会走它）→ patch：stub 掉 `randomUUID` 后断言兜底 id 仍合法。 |
| 59 | 验证缺口 | low | 切场次未清 `lockingSeatId`，新场次首个点击被旧请求挡住 → 与 #43 同源，随其修。 |

## Design Notes

- 互斥时序：事务内先条件更新；并发第二个请求在该行锁上等待，前一个提交后 READ COMMITTED 重新求值 WHERE → 0 行 → 409。插锁在更新之后，唯一索引撞车则整事务回滚，不留「座位已锁、无锁记录」。
- 0 行后再 `SELECT status, show_id`（不加 `FOR UPDATE`）只用于拼文案，不参与判定。
- 不做幂等返回：FR-5 明文「已有有效锁时再锁返回冲突」，同一 holder 重复锁同座同样 409。
- 偏唯一索引只存在于迁移 SQL，`schema.prisma` 不声明它（Prisma 无此语法）。后续 `migrate dev` 不会抹掉它（drift 比对迁移历史与库，不比 schema），但改动 `lock` 表时要手工把它带进新迁移，别重建成全量唯一索引——否则「历史锁记录 + 一条有效锁」会被误拒。

## Verification

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate && npm run db:seed` -- 迁移成功；`SELECT indexdef FROM pg_indexes WHERE tablename='lock'` 返回 3 条，其中 `lock_seat_id_show_id_active_key ... WHERE (released_at IS NULL)`
- `npm test` -- 9 个测试文件 / **62 项全绿**（1.1 的 21 项 + 本故事 41 项，其中第 3 轮评审补入 7 项），含 N=100 并发、锁座 P95≤300ms、座位图 P95≤200ms 两条性能断言；第 3 轮补测共 7 项，其中 4 项已做变异验证（撤掉 `isAllowed` / 把 `expiresAt` 挪回事务外 / 删 `catch` 里的 `setLockNotice(null)` / 改回 `cached = created`，对应用例逐一变红；变异 2 下旧的 `[115s, 120s]` 断言仍绿，坐实 #61）

**Manual checks:**
- 两个浏览器（独立 localStorage）同点一座位：一方变灰，另一方 1s 内看到并收到「已被选择」
