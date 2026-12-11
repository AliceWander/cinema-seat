---
title: 'Story 3.1 锁座实时监控（持锁列表 + /health 聚合健康）'
type: 'feature'
created: '2026-12-12'
status: 'draft' # 冻结块已由人方批准；本状态仅表示 Tasks & Acceptance / Code Map 待 step-02 补齐
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '8644da4'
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

## Code Map（草案，批准后随实现回填）

- `src/ops/` — 新域：`locks.routes.ts`（工厂 `createOpsRouter({ listActiveLocks })` + 令牌中间件）、`locks.service.ts`（组装视图：remainingSeconds / expired 由这里算）。
- `src/seat/lock.queries.ts` — 新增只读 `listActiveLocks(): Promise<ActiveLockRow[]>`（座位域出查询、ops 出视图；锁的行不跨域裸奔）。
- `src/app.ts` — `/health` 改工厂 `createHealthRouter({ getLockSweeperStats, getOrderSweeperStats, countStaleExpiredLocks })`；`/api/ops` 挂 `createOpsRouter`；组合根绑定全部实现。
- `src/shared/config.ts` — `operatorToken: resolveOperatorToken(process.env.OPERATOR_TOKEN)`（未配置时启动即 fail-fast，与 `DATABASE_URL` 同款处理——令牌缺失等于运营面全开，宁可起不来）。
- `src/shared/errors.ts` — 新增 `OPERATOR_UNAUTHORIZED`（403）；`web/src/api.ts` 的 `API_ERROR_CODES` 同步（契约测试双向守）。
- `tests/ops-locks.test.ts` — 新建：列表 / 403 / expired 标记 / 空表。
- `tests/health.test.ts` — 新建：ok / 三种 degraded 信号 / 混合态 / 匿名可读 / 无 holderId 泄漏。
- `tests/module-boundary.test.ts` — 新增两条：seat / order 不 import ops；ops 不通过 ORM 直接碰表（与既有契约同一手法）。
- **反向验证计划**：① 删掉 health 的 `staleExpiredLocks > 0` 判据 → 对应用例红；② 令牌比对改宽松（前缀匹配）→ 403 用例红；③ 注入 ops 跨域 import → 边界契约红。均真跑后回退。

## Open Questions（两个均已于 2026-12-12 按草案默认关闭）

**裁定：Q1 取 fail-fast；Q2 确认不加演示开关，degraded 演示走测试注入。** 理由与草案一致：静默全 403 会让故障看起来像令牌配错；为演示加开关与 2.2b「不做演示环境变量」同纪律。

1. env `OPERATOR_TOKEN` 未配置时 fail-fast 还是生成随机令牌只打日志？草案按 **fail-fast**（启动即报，与 DATABASE_URL 同款）。若你希望「没配也能起、只是 ops 接口全 403」，改 resolve 逻辑一行的事，但「静默全 403」会让故障看起来像令牌配错，偏向难排查的方向。
2. 演示 degraded 的具体脚本（真机）：目前想定「临时把某锁 `expires_at` 手工改到过去 + 不停 sweeper 观察它 1s 内被回收 → 列表与 health 恢复 ok；停 sweeper 才看到 degraded」。若你想要更顺的演示路径再议。
