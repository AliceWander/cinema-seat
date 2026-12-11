---
title: 'Story 3.1 锁座实时监控（持锁列表 + /health 聚合健康）'
type: 'feature'
created: '2026-12-12'
status: 'draft' # 冻结块已由人方批准；本状态仅表示 Tasks & Acceptance / Code Map 待 step-02 补齐
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'd3bd434'
context:
  - '{project-root}/AGENTS.md'
---

> **2026-12-12 人方批准：四处决策全按推荐执行（A 静态令牌 / A 新 `src/ops/` 域 / A `/health` 503 / A 只交付 API），两个 Open Question 采纳草案默认（`OPERATOR_TOKEN` 缺失即 fail-fast、不加演示开关）。**
> 冻结块自此锁定，改动只能按 `AGENTS.md` 的「规格冻结块的处理顺序」与 `decision-log.md` D-057 处理
> —— 在 `## Spec Change Log` 写建议 + 待确认，原文一字不动。

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 1.3 的锁回收扫描器与 2.5 的关单扫描器各自在后台安静地跑，但没有任何入口能看到它们活着：`src/app.ts` 的 `/health` 仍是静态 `{ status: 'ok' }`（Story 1.3 评审 #68 与 2.5 评审 defer #11 都把「挂 /health」顺延到了 3.1）；`getLockSweeperStats()` / `getOrderSweeperStats()` 至今零消费者。后果是「到期不回收」只能靠人查库发现（`deferred-work.md` #38 原话），而 FR-12 要的「运营查看当前所有持锁及剩余时长、过期锁标记异常」完全没有实现面——`src/ops/` 目录还不存在。

**Approach:** 两件事，都只读、不新增写路径：
① **持锁监控列表** `GET /api/ops/locks`（新 `src/ops/` 域）：返回全部未释放锁（`released_at IS NULL`），每把含剩余秒数；`expires_at` 已过的标 `expired=true`（异常标记）——扫描器正常时过期锁 1s 内消失，列表里长期存在即是「卡死」的可见形态。运营身份用静态令牌（决策 1），无令牌 / 错令牌 403。
② **`/health` 从静态改为聚合健康**：`status: ok | degraded`，body 带 `lockSweeper` / `orderSweeper` 两组统计（1.3 / 2.5 的现成 stats 原样透出）与「已过期仍未回收的锁数」；degraded 判据全部来自这些数字（决策 3）。`/health` 保持匿名可读（进程探针用），**不泄漏持锁明细**——明细只在 `/api/ops/locks`。

依赖方向：`src/ops/` 可只读依赖 seat / order 两域的查询函数，由组合根 `src/app.ts` 注入（与 2.2b 的 `findPendingSeatIds` 同款工厂模式）；seat / order 一律不 import ops，补静态契约钉住。

## Boundaries & Constraints

**Always:**
- 运营接口的身份只认 `X-Operator-Token` 请求头，令牌与 `config.operatorToken` 全等比对；缺失或不匹配一律 403 `OPERATOR_UNAUTHORIZED`，响应不区分「没带」与「带错」（不泄漏令牌存在性）。
- 持锁列表只经座位域的查询函数取数（组合根注入），`src/ops/` 禁止直接拿 ORM 碰 `lock` / `seat` / `order` 表；扫描器统计只经 `getLockSweeperStats` / `getOrderSweeperStats` 读，`src/ops/` 不 import 两个 sweeper 的内部状态变量。
- `/health` 是机器探针：不要求运营令牌、响应里**不出现** holder_id / 座位号等明细，只有统计数字、计数与布尔。
- 剩余秒数由服务端按 `expires_at` 与数据库会话时钟算出后下发；过期与否同样由服务端判（`expired` 布尔），客户端不算。
- 列表按 `expires_at` 升序（最先过期 / 最可能卡死的排最前），响应含 `total`；本故事不做分页参数（持锁上限 = `maxLocksPerHolder × 座位数`，课程规模下无界增长不可达，1.2 评审已裁）。
- `/health` 的 degraded 判据只来自三个可观测信号：① 任一扫描器 `running=false`；② `lastRunAt` 距当前时刻超过 3 个扫描周期（3s，周期 1s 的 3 倍容差，NFR-2 的 ≤5s 预算内取整）；③ 存在 `expired` 但 `released_at` 仍为空的锁。命中任一即 degraded，全部正常才是 ok。
- 新错误码 `OPERATOR_UNAUTHORIZED`（403）同步进 `web/src/api.ts` 的 `API_ERROR_CODES`（`tests/error-code-contract.test.ts` 双向守）。

**Never:**
- 不新增写路径、不新增表 / 迁移：3.1 是纯读故事（强制回收属 3.2，对账告警属 3.3）。
- 不改 1.3 / 2.5 扫描器内部的任何判定逻辑——只读它们**已有的** stats 出口；`lock-timeout.test.ts` 的定时器抖动债（deferred-work 顶层）因此不被本故事触碰。
- 不做登录 / 会话 / 角色矩阵：单运营账号 = 一个静态令牌（3.2 的既定口径），不做 bcrypt、不做 session。
- 不做 URL 深链、不引入路由库：若有运营 UI（决策 4），仍是同页 section，不占路由。
- `/health` 不做认证、不限流之外的花活：它是探针，加了令牌反而让部署探活失效。
- 不在 `/health` 或列表里泄漏观众身份之外的敏感信息之外，再**禁止**把 `holder_id` 出现在 `/health`；列表响应里的 `holder_id` 仅运营可见。

## I/O & Edge-Case Matrix

| Scenario | Trigger / State | Expected | Error Handling |
|---|---|---|---|
| 运营带正确令牌查持锁列表 | `GET /api/ops/locks` + `X-Operator-Token` | 200：`{ total, locks: [{ id, showId, seatId, holderId, createdAt, expiresAt, remainingSeconds, expired }] }`，按 `expiresAt` 升序 | — |
| 无令牌访问列表 | 缺 `X-Operator-Token` | 403 `OPERATOR_UNAUTHORIZED` | 措辞不区分缺失与错误 |
| 令牌错误 | 值不匹配 | 403 同上 | 同上 |
| 正常持锁 | `expires_at > now` | `expired=false`，`remainingSeconds > 0` | — |
| 过期未回收（卡死可见形态） | `expires_at ≤ now` 且 `released_at IS NULL` | `expired=true`，`remainingSeconds ≤ 0`（服务端照实给负数或 0） | 扫描器正常时该状态存活 ≤1s |
| 系统无任何持锁 | 空表 | 200 `{ total: 0, locks: [] }` | 不是 404 |
| `/health` 一切正常 | 两扫描器 running、lastRunAt 新鲜、无过期未回收锁 | 200 `{ status: 'ok', lockSweeper, orderSweeper, staleExpiredLocks: 0 }` | — |
| 扫描器停摆（kill 定时器） | `running=false` | 503，`status: 'degraded'`，对应 sweeper 的 `running:false` 可见 | body 仍带全部统计（探针要能看到差在哪） |
| 扫描器卡住不跑（轮在但不出活） | `lastRunAt` 距今 > 3s | 503 degraded | 同上 |
| 到期不回收（回收逻辑静默失效） | `staleExpiredLocks > 0` | 503 degraded | 这是最核心的一条：行为坏了但进程活着 |
| 两个 sweeper 一好一坏 | 混合 | 503 degraded，body 能分辨哪一个是坏的 | 不聚合掩盖 |

</frozen-after-approval>

## 决策记录（四处，2026-12-12 人方已按推荐批准）

> 批准结论：**1=A / 2=A / 3=A / 4=A**。下表保留批准时的选项对比，供实现与评审回看取舍。
> 下一步：进实现，随后跑 1 轮评审（盲审 / 边界 / 验证缺口，按 2-2b 的口径收尾）。

### 决策 1：运营身份怎么做

| | A 静态令牌（**推荐**） | B 复用 `X-Client-Id` | C 登录会话 |
|---|---|---|---|
| 实现 | `config.operatorToken` ← env `OPERATOR_TOKEN`；请求头全等比对 | 监控接口认观众身份头 | 运营账号表 + session |
| 越权面 | 令牌错 = 403；令牌不进库、不落日志 | **不行**：持锁列表含全部 holderId，等于把观众接口变成全量泄漏面 | 最重 |
| 与 3.2 的关系 | 3.2「单运营账号」直接复用同一闸 | 3.2 的强制回收更不能用观众身份 | 3.2 还得再选一次 |
| 代价 | +1 个配置项 +1 个错误码；演示要配 env | 语义错，且 3.2 必返工 | 出范围（Never 明文不做登录） |

**推荐 A**。依据：① 3.2 的 AC 已裁定「单运营账号、无角色矩阵」，静态令牌就是这个裁定的最小实现；② `src/shared/identity.ts` 的口径是「同一浏览器、不防伪造」，观众身份与运营身份必须是两套——混用会让「清 localStorage 换身份」的观众拿到运营视角；③ 令牌走 env 而不是硬编码，与 `DATABASE_URL` 同一装配方式。

### 决策 2：持锁列表的域落点

| | A 新 `src/ops/` 域（**推荐**） | B 挂座位域 | C 挂订单域 |
|---|---|---|---|
| 归属 | 运营观测是独立概念，`ARCHITECTURE-SPINE.md` 明文 `FR-12/FR-13 → ops/` | 监控不是选座概念 | 锁不归订单域 |
| 依赖方向 | ops 只读依赖两域，组合根注入（2.2b 同款） | seat 要长出一个运营读出口 | 更歪 |
| 3.2 / 3.3 | 强制回收、对账端点都落 ops，本故事把域骨架立起来 | 3.2 还要再挪 | 同左 |

**推荐 A**。依据：架构骨架本来就有 `src/ops/`，一直没建是因为 Epic 1/2 没有运营故事；3.1 是第一个，迟到的目录不如按图施工。代价：新域 = 新目录 + 新路由工厂 + 新静态契约（seat/order 不 import ops，ops 不直接碰表），约 20 行骨架成本。

### 决策 3：`/health` 的 degraded 语义

| | A degraded 返回 503（**推荐**） | B 永远 200，body 里带 `degraded` |
|---|---|---|
| 机器可判 | 探针 / 编排按状态码分流，`curl -sf` 直接可用 | 探针必须解析 body，脚本化检查全要走 JSON |
| 演示观感 | 演示「健康」时始终 200；要演示 degraded 得人为制造（停 sweeper / 注入过期锁） | 永远绿灯，坏没坏只差一个字段——演示时说服力弱 |
| 语义纯度 | `/health` 从「我还活着」升级为「我活着且我的关键任务在干活」 | 状态码语义退回静态 |

**推荐 A**。依据：3.1 的价值主张就是「失效可见，不靠人想起」——失效如果只在 body 深处、状态码永远 200，等于把可见性做了一半；`deferred-work` #38 要的正是「探针级别」的可见。制造 degraded 的演示路径：测试里注入；真机演示用「把锁的 `expires_at` 改到过去且临时停 sweeper」——但**不为本故事加任何演示开关**（与 2.2b「不做演示环境变量」同纪律），演示脚本用 `kill` 定时器级别的替代：`/health` 统计是只读注入，测试用假 stats 即可。

### 决策 4：运营 UI 有没有

| | A 只交付 API + curl 演示（**推荐**） | B 观众页加「运营」section | C 独立 `/ops.html` 多页入口 |
|---|---|---|---|
| AC 覆盖 | 「运营打开列表」以 API 响应演示（README 放 curl 脚本） | 字面最贴 | 字面贴 |
| 代价 | 无 UI 成本 | `App.tsx` 已 890 行，再塞运营面板会让观众页与运营页耦合；token 输入放观众页很怪 | vite 多页配置 + 第二套 bootstrap |
| 3.2 | 强制回收反正要有运营界面，届时一起做入口，一次做对 | 3.2 可能推翻 | 同左 |

**推荐 A**。依据：① 本故事的验收核心是「可见性机制」（列表数据 + 健康判定），不是 UI 形态；② 3.2 才是运营界面的大头（回收 / 作废 / 退款登记），现在做 UI 大概率 3.2 返工；③ 演示录屏里 curl + `/health` 输出已经能讲清楚。**若你要求本故事就有界面**，选 C，代价是多页构建配置（约 10 行 vite config）+ 独立 bootstrap。

## Code Map（调研回填，2026-12-12）

**装配现状**
- `src/app.ts:23` `createApp(): express.Express` **零参数**；`src/app.ts:29-31` 静态 `/health` 直接 `res.json({ status: 'ok' })`；router 挂在 `:35`（`createSeatMapRouter({ findPendingSeatIds })`）、`:36` `lockRouter`、`:37` `orderRouter`、`:40` `paymentRouter`、`:43` `queryRouter`，收尾 `:45` `notFoundHandler`、`:46` `errorHandler`（错误走 `serializeError`，`>=500` 打 `[api] 未预期错误`）。
- 全仓**唯一**带注入的 router 工厂是 `src/seat/seat-map.routes.ts:25` `createSeatMapRouter(deps)`；其余 `lockRouter`(`src/seat/lock.routes.ts:6`)、`orderRouter`、`paymentRouter`、`queryRouter` 都是模块级单例。本故事的两个新工厂照 `createSeatMapRouter` 的形状写。

**扫描器统计（现成出口，不改内部）**
- `src/seat/lock-sweeper.ts:372` `getLockSweeperStats(): LockSweeperStats`；类型在 `:79-92`，字段 `rounds` / `skippedTicks` / `maxConcurrentRounds` / `running: boolean` / `lastRunAt: Date | null` / `lastRunDurationMs: number | null`。
- `src/order/order-sweeper.ts:360` `getOrderSweeperStats()`，类型 `:72-85` 与上完全同构。两者在 `src/` 下零消费者（只有两处 concurrency 测试引用）。

**座位域查询面**
- **不存在** `lock.queries.ts`（全仓无 `*queries*`）。`src/seat/` 现有 11 个文件；最接近的现成写法是 `src/seat/seat-map.service.ts:126` **私有** `findMineSeatIds(showId, holderId)`（`prisma.lock.findMany`，`where: { holderId, showId, releasedAt: null, expiresAt: { gt: new Date() } }`，`select: { seatId }`）。
- 跨域只读的范例：`src/order/query.service.ts:96` `findPendingSeatIds(showId, holderId): Promise<Set<number>>`（2.2b 就是经它注入的）。
- `prisma/schema.prisma:63-76` `lock` 模型：`id` / `seatId` / `showId` / `holderId` / `expiresAt: DateTime` / `releasedAt: DateTime?`，`@@map("lock")`。偏索引三件：`lock_seat_id_show_id_active_key`（UNIQUE `(seat_id, show_id) WHERE released_at IS NULL`）、`lock_expires_at_active_idx`（`(expires_at) WHERE released_at IS NULL`，本次 stale 计数直接命中）、`lock_holder_active_idx`。

**配置与错误**
- `src/shared/config.ts:31` `config` 是 `as const` 字面量；必填 env 的既有写法 `:19-28` `resolveDatabaseUrl(raw)`：trim 后空即 `throw new Error('DATABASE_URL 未配置：请先…，再重启服务或测试。')` —— 中文、带可执行命令。新 `resolveOperatorToken` 照抄这个形状。
- `src/shared/errors.ts:5-65` `ErrorCodes` 常量表（非 enum），`:67` `ErrorCode` 由它派生；现有唯一 403 工厂 `:154` `notLockHolder(seatId)`。`AppError` 构造参数 `code / status / message / cause / details`。
- `web/src/api.ts:15-47` `API_ERROR_CODES` 是逐键手抄副本，顺序与后端一致。

**身份**
- `src/shared/identity.ts`：`:13` `CLIENT_ID_HEADER`、`:11` 正则、`:31` `optionalClientId`（不合法即 null）、`:36` `requireClientId`（缺头 400、格式非法 400）。运营令牌闸**不复用**这两个函数（观众身份 ≠ 运营身份），另写。

**测试惯例**
- `tests/module-boundary.test.ts:33-41` `hits(files, pattern)` **逐行正则**扫源码并回 `文件:行号` 列表，断言 `.toEqual([])`；现有正则如 `:51` `/from\s+['"][^'"]*\/order\//`。
- `tests/error-code-contract.test.ts:11-19` 双向：`Object.keys(API_ERROR_CODES).sort()` 等于 `Object.keys(ErrorCodes).sort()`，再逐键比值。
- HTTP 断言统一 `supertest` + `createApp()`（`tests/seat-map.test.ts:298-305`），无 `app.listen`。
- **既有断言会被本故事翻掉**：`tests/seat-map.test.ts:298-305` 的 `/health` 用例 `expect(response.body).toEqual({ status: 'ok' })` —— 新 body 有更多字段，这条必须改（见 Design Notes 第 4 条，属规格要求而非迁就代码）。

**文档**
- README 无「接口一览」标题；接口清单在 `## 5. 启动步骤`（`README.md:51`）下自 `:73` 起的无序列表，格式 `- 名称（Story x，FR-y）：\`METHOD /path\`，需带头 \`X-Client-Id\``，子条两空格缩进列状态码与错误码。

- `src/ops/` 目前不存在。

## Design Notes（实现层裁定，可评审修改）

1. **时钟一律取进程时间。** `remainingSeconds` / `expired` / stale 计数全部用 `new Date()` 算，**禁止** SQL `now()`：`lock.expires_at` 是 `TIMESTAMP(3)` 无时区（`deferred-work.md` 已登记的 8 小时坑，1.3 全程用应用进程时间）。
2. **stale 的定义与扫描器同谓词**：`released_at IS NULL AND expires_at <= now`。用 `count`，不取行；它命中 `lock_expires_at_active_idx`。
3. **令牌比对用普通全等**（`header === config.operatorToken`），不做常量时间比较——单影院内网演示口径；缺头与错值走同一个 `operatorUnauthorized()`，响应体与文案完全一致。
4. **`/health` 的 body 形状**：`{ status, lockSweeper: { running, lastRunAt, rounds, skippedTicks, lastRunDurationMs, maxConcurrentRounds }, orderSweeper: {...}, staleExpiredLocks }`。`lastRunAt` 为 `null` 单独视为 degraded（从未跑过），并按 ISO 字符串下发。`tests/seat-map.test.ts` 的旧断言随此更新。
5. **degraded 判据集中在 `health.routes.ts` 一个纯函数** `evaluateHealth({ lockSweeper, orderSweeper, staleExpiredLocks, now })`，便于用假 stats 直接单测三信号与混合态，不必真启停定时器（真定时器抖动债见 `deferred-work.md`，本故事不碰）。
6. **测试 env 不能依赖开发者本机 `.env`**：`vitest.config.ts` 的 `test.env` 注入固定 `OPERATOR_TOKEN`，否则 `config` 在模块加载期 fail-fast 会让全量套件整体变红。`.env.example` 加该键与生成指引（`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`），本机 `.env` 补一行由人方执行。

## Tasks & Acceptance

**Tasks（按依赖序）**
1. `src/shared/config.ts` — `resolveOperatorToken(raw)` + `config.operatorToken`（未配置即 throw）。
2. `src/shared/errors.ts` — `OPERATOR_UNAUTHORIZED` 进 `ErrorCodes`；工厂 `operatorUnauthorized()`（403）。
3. `web/src/api.ts` — `API_ERROR_CODES` 补同键同值。
4. `src/seat/lock.queries.ts`（新建）— `listActiveLocks(now): Promise<ActiveLockRow[]>`（`releasedAt: null`，按 `expiresAt` 升序，`orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }]` 保稳定）与 `countStaleExpiredLocks(now): Promise<number>`。
5. `src/ops/locks.service.ts`（新建）— 把行组装成视图：`remainingSeconds = Math.floor((expiresAt - now)/1000)`、`expired = expiresAt <= now`；下发 ISO 时间串。
6. `src/ops/locks.routes.ts`（新建）— `createOpsRouter({ listActiveLocks })`：`GET /locks`，先过令牌闸再看数据；403 走 `operatorUnauthorized()`。
7. `src/ops/health.routes.ts`（新建）— `createHealthRouter({ getLockSweeperStats, getOrderSweeperStats, countStaleExpiredLocks })` + 导出的 `evaluateHealth`；`/` 返回 200/503。
8. `src/app.ts` — 删静态 `/health`；挂 `app.use('/api/ops', createOpsRouter({...}))` 与 `app.use('/health', createHealthRouter({...}))`（health 在 json 之前仍可用，保持 `:29` 的位置）；组合根绑定三处实现。
9. `vitest.config.ts` — `test.env.OPERATOR_TOKEN`。
10. 测试：`tests/ops-locks.test.ts`（新建）、`tests/health.test.ts`（新建）、`tests/module-boundary.test.ts` 加两条契约、`tests/seat-map.test.ts` 的 `/health` 断言更新。
11. `.env.example` + `README.md`（接口段补 `/health` 与 `GET /api/ops/locks` 及其 curl，测试树计数同步）。

**Acceptance（Given/When/Then）**
- **AC1** Given 库里存在 3 把未释放锁（2 把未过期、1 把已过期），When 带正确 `X-Operator-Token` 请求 `GET /api/ops/locks`，Then 200 且 `total=3`、按 `expiresAt` 升序、过期那把 `expired=true` 且 `remainingSeconds<=0`、未过期两把 `expired=false` 且 `remainingSeconds>0`。
- **AC2** Given 无令牌或令牌错误，When 请求 `GET /api/ops/locks`，Then 两种情况都 403 `OPERATOR_UNAUTHORIZED`，且两响应 body 逐字节相同（不泄漏令牌存在性）。
- **AC3** Given 库中无任何未释放锁，When 带正确令牌请求列表，Then 200 `{ total: 0, locks: [] }`（不是 404）。
- **AC4** Given 两扫描器 `running=true`、`lastRunAt` 新鲜、`staleExpiredLocks=0`，When 匿名请求 `/health`，Then 200 `status=ok`，body 含两组统计（不含 `holderId` / `seatId` 任何明细）。
- **AC5** Given 三种失效的任一（`running=false` ／ `lastRunAt` 距今 > 3×`lockSweepIntervalMs` ／ `staleExpiredLocks>0`），When 请求 `/health`，Then 503 `status=degraded`，且 body 仍带全部统计、能分辨是哪一个 sweeper 坏了；两扫描器一好一坏时不聚合掩盖。
- **AC6** Given `OPERATOR_TOKEN` 未配置，When 进程启动（导入 `config`），Then 立即抛错且文案含可执行的配置指引（不会以「全部 403」的形式静默降级）。
- **AC7** Given 实现落地，When 跑 `tests/module-boundary.test.ts`，Then 新增两条契约生效：`src/seat/` 与 `src/order/` 不 import `src/ops/`；`src/ops/` 不 import `src/shared/db`（不得直接碰表）。
- **AC8** Given 全量套件，When `npm test`（PowerShell 工具、默认 forks 池），Then 全绿且 `/health` 两条时序用例不依赖真定时器。

## Spec Change Log

（暂无）


### 决策 5（原 Open Questions 1）：`OPERATOR_TOKEN` 未配置时

**2026-12-12 裁定：fail-fast。** 与 `DATABASE_URL` 同款（`src/shared/config.ts:19-28` 的形状）：导入 `config` 即抛错、文案带可执行指引。否决「生成随机令牌只打日志」：静默全 403 会让令牌配错看起来像代码故障，偏难排查。

### 决策 6（原 Open Questions 2）：演示 degraded 的路径

**2026-12-12 裁定：不加演示开关。** 与 2.2b「不做演示环境变量」同纪律；测试直接注入假 stats 覆盖三信号，真机演示按「停 sweeper / 手工把 `expires_at` 改到过去」两种既有手段。

