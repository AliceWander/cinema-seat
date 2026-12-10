---
title: '1-1 场次与座位图展示（含冷启动脚手架）'
type: 'feature'
created: '2026-12-10'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'cab1fd27b470d137a4ba1788fdd37bf689996404'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 仓库里只有 BMad 产物，没有任何应用代码。座位图（FR-1）是整个系统的价值证据载体，但现在既启不动、也没有场次与座位的数据结构与展示界面。

**Approach:** 立起可运行骨架（TS 5 / Node 22 / React 19 + Vite / Express / Prisma 7 / PostgreSQL 16），落 `show` / `seat` 两表与确定性种子数据，提供「列场次」「查某场次座位图」两个只读接口，用 React CSS Grid 渲染三态座位图并把状态映射到互斥且视觉可区分的 class。

## Boundaries & Constraints

**Always:**
- 座位状态唯一真相是 `seat.status` 枚举（`available`/`locked`/`sold`）；接口值直接取该字段，禁止用锁/票记录反推。
- 座位图接口单次聚合返回整场座位，禁止逐座位查询。
- `seat` 表建 `(show_id, status)` 索引与 `(show_id, row_label, col_label)` 唯一约束。
- 前端 class 严格为 `seat--available` / `seat--locked` / `seat--sold`，互斥。
- 错误统一 `{ error: { code, message } }`，码值集中在 `src/shared/errors.ts`；400 参数错、404 资源不存在。
- 时间字段存 UTC；金额无关本故事。
- 数据库是本机 PostgreSQL 16，连接串走 `.env` 的 `DATABASE_URL`，默认 `postgresql://postgres:postgres@localhost:5432/cinema_seat?schema=public`；`.env` 不入库，提交 `.env.example`。库不可达时不得用 mock/SQLite 顶替。
- 座位图进入页面拉取一次 + 手动刷新按钮。不做定时轮询、不做 SSE/WebSocket —— 实时推送留给 1.2 之后。

**Never:**
- 不做锁座/下单/支付/取消（1.2–1.5 与 Epic 2）。
- 不做登录鉴权——浏览无需登录。
- 不在本故事做轮询或推送，不做进程内状态缓存。
- 不新增 `is_active` 之类第二真相字段；不把 Prisma 升到 8。
- 不写排片或座位图设计器。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 正常座位图 | 场次存在，座位含三种状态 | 200；每座位含 `status`，严格属三枚举值且与库一致 | — |
| 场次不存在 | 不存在的 showId | — | 404 `SHOW_NOT_FOUND` |
| showId 非整数 | `/api/shows/abc/seats` | — | 400 `INVALID_ARGUMENT`，不触达 DB |
| 场次无座位 | 空座位集 | 200，`seats: []` | 前端显示「暂无座位」 |
| class 互斥 | 前端渲染完成 | 每个座位元素 class 列表恰含一个 `seat--*`，三色视觉可区分 | — |
| 健康检查 | `GET /health` | 200 | — |

</frozen-after-approval>

## Code Map

现有约束（只读，不得改）：`AGENTS.md`、`_bmad-output/planning-artifacts/architecture/.../ARCHITECTURE-SPINE.md`（ADR-3、Stack、Structural Seed）、`epics.md` Story 1.1、`sprint-status.yaml`（key `1-1-seat-map-display`）。应用代码零基础，全部新建。

| 路径 | 角色 |
|---|---|
| `package.json` / `tsconfig.json` | 单仓单包；scripts：`dev`/`dev:api`/`dev:web`/`test`/`typecheck`/`db:migrate`/`db:seed` |
| `.env.example` | `DATABASE_URL`、`PORT` 模板；真实 `.env` 不入库 |
| `prisma/schema.prisma` | `Show` / `Seat` 模型 + `SeatStatus` 枚举 + 索引与唯一约束 |
| `prisma/seed.ts` | 确定性种子：1 场次、8×12=96 座、80/10/6 三态分布 |
| `src/shared/config.ts` | 端口、DB URL 等集中配置（禁散落魔数） |
| `src/shared/db.ts` | PrismaClient 单例 |
| `src/shared/errors.ts` | `SHOW_NOT_FOUND` / `INVALID_ARGUMENT` + 错误体序列化 |
| `src/seat/seat-map.service.ts` | 单次 `findUnique({include:{seats}})` 聚合，无 N+1 |
| `src/seat/seat-map.routes.ts` | `GET /api/shows`、`GET /api/shows/:showId/seats` |
| `src/app.ts` / `src/server.ts` | Express 装配、`GET /health`、错误中间件 |
| `web/index.html` / `web/vite.config.ts` | Vite SPA；`/api` 代理到 Express |
| `web/src/SeatMap.tsx` / `web/src/seat-map.css` | CSS Grid 座位图；三 class 各含可区分颜色 |
| `tests/seat-map.test.ts` | 接口与边界（supertest + Vitest） |

## Tasks & Acceptance

**Execution:**
- [x] `package.json`、`tsconfig.json` -- 初始化 TS/Express/Prisma 7(`@prisma/client` 7.10.1)/React 19/Vite/Vitest 依赖与脚本 -- 组 A 前提
- [x] `.env.example`、`README` 启动段 -- 写明本机 PG 16 建库与 `DATABASE_URL` -- 组 A 迁移前提
- [x] `prisma/schema.prisma` -- 定义 `Show`、`Seat`、`SeatStatus`，加 `@@index([showId, status])`、`@@unique([showId,rowLabel,colLabel])` -- ADR-3
- [x] `prisma/seed.ts` -- 写入确定性场次与 96 座位三态分布 -- 无需 Epic 2 即可验三态
- [x] `src/shared/` 三个文件 -- db 单例、集中配置、错误码与错误体 -- AGENTS.md 约定
- [x] `src/seat/seat-map.service.ts` + `.routes.ts` -- 聚合查询 + 两个只读路由 + 参数校验 -- FR-1/NFR-3
- [x] `src/app.ts`、`src/server.ts` -- 装配 `/health`、错误中间件、启动 -- 组 A
- [x] `web/` -- Vite SPA：场次选择 → 座位图 CSS Grid，三态映射三 class -- FR-1
- [x] `tests/seat-map.test.ts` -- 覆盖 I/O 矩阵六行 -- Edge cases

**Acceptance Criteria:**
- Given 库中某场次座位状态各异，when 请求 `GET /api/shows/:id/seats`，then 返回 200 且每座位 `status` ∈ {available,locked,sold} 并与库一致。
- Given 不存在的场次，when 请求座位图，then 返回 404 且错误体含 `code: SHOW_NOT_FOUND`。
- Given 座位图已渲染，when 检查 DOM，then `seat--available`/`seat--locked`/`seat--sold` 三者 class 互斥且颜色各不相同。
- Given 全新环境，when 执行 `npm install && npm run db:migrate && npm run db:seed && npm run dev`，then 迁移成功、`GET /health` 返回 200、浏览器可见三态座位图。
- Given 服务已起，when 对座位图接口连打 50 次，then P95 ≤ 200 ms。

## Implementation Notes

- Prisma 7 实测：`datasource` 不写 url（连接串改由 `prisma.config.ts` 提供），运行时走 `@prisma/adapter-pg` driver adapter；生成器 `prisma-client` 输出到 `src/generated/prisma`（已 gitignore，`postinstall` 重生成）。
- 种子 `locked` 座位暂无 `lock` 记录（lock 表属 1.2）。1.2 的回收扫描器必须容忍「座位 locked 但无未释放锁记录」这一既有数据态，否则种子数据会被判异常。
- 座位图排序在应用层做（排号字典序 + 座号数值序），因为 `col_label` 是字符串，DB 字典序会得到 1,10,11,12,2。
- 前端 `App.tsx` 用 `AbortController` 丢弃过期的座位图响应，避免快速切场次时旧数据覆盖新数据。
- 测试前置 `tests/global-setup.ts`：库不可达直接失败；缺 `seat` 表则自动 `prisma migrate deploy`。

## Spec Change Log

- **2026-12-11 · 人工补丁（非评审发现）** — 种子 `startsAt` 由 `2026-12-11T11:30:00Z` 改为 `2027-06-01T11:30:00Z`。理由：Story 3.2 的 AC 是「未开场才允许释放座位」，种子日期被时间追上会使该断言在 M3 反转。来源：人方在 Approve 前直接指出，三轮 Risk Spots 与 33 条评审发现均未覆盖。详见 `decision-log.md` D-035。
- **2026-12-11 · walkthrough 深挖后修复（`b9a1ab4`）** — ① `DATABASE_URL` 分叉收敛：运行时删掉默认连接串、缺失即抛（`src/shared/config.ts`），CLI 仅对 `prisma generate` 宽容，不对称写进 `prisma.config.ts` 注释；② 座位状态契约改为枚举驱动（`tests/seat-contract.test.ts`：编译期双向键集相等 + 运行时文案/CSS/图例覆盖），明确**不**抽 `src/shared/dto.ts`（web 不 import `src/`）；③ `tests/seat-map.dom.test.tsx` 的 `as SeatStatus[]` 换成类型标注。
- **2026-12-11 · 未闭合点外移** — 锁座「当前用户」来源、DTO 形状校验触发点，均写入 `spec-1-2-seat-lock-mutex.md` 的 Open Questions，1-1 不实现。

## Review Triage Log

> **补记（2026-12-11，walkthrough 之后）**：上表判定有两处翻转，保留原判定以便追溯 ——
> - **17**（契约手抄 / reject）→ 改为「加契约测试」：`tests/seat-contract.test.ts` 以生成 enum 为唯一发现点守住，仍**不**抽共享 dto（web 不 import `src/` 是既有分层约束）。
> - **19**（`src/shared/config.ts:4` 重复字面量 / reject）→ 该默认连接串已随运行时严格化整段删除，字面量不再存在；`web/src/App.tsx:6` 部分维持 reject。
> - 另有一条**非评审来源**的发现（种子开场时间），见上「Spec Change Log」第 1 条，已记入 `decision-log.md` D-035。

| # | 位置 | 判定 | 证据 |
|---|---|---|---|
| 1 | `prisma/seed.ts:53` | medium | 显式 `create: { id: 1 }` 不推进 `show_id_seq`；全新库 seed 后首个自增 `show.create` 取到 1 撞 `show_pkey`。本机序列已被历史测试推到 19，故本地不复现——正是全新环境会踩。 |
| 2 | `prisma.config.ts:7` + `package.json:10` | high | 实测：移除 `.env` 后 `npx prisma generate` 报 `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`。`postinstall` 依赖它，而 README 的 `npm install` 在 `cp .env` 之前 → 全新环境安装即失败。 |
| 3 | `src/app.ts:22` → `src/shared/errors.ts:55` | medium | `express.json()` 抛的是带 `status=400` 的普通 Error，`serializeError` 只认 `AppError`，其余一律 500。请求体语法错被报成 `500 INTERNAL_ERROR`，违背 400 参数错语义。 |
| 4 | `src/app.ts:24` | low（reject） | `/health` 不探库属实，但修法要在每次健康检查上引入 DB 往返（新行为），且库宕机时所有业务接口都会立刻报错，该信号无额外价值。 |
| 5 | `src/shared/errors.ts:5` | false | 1.1 无 403/409 场景；`epic-1-context` 的 403/409 属 1.2–1.5。现在补 `FORBIDDEN`/`CONFLICT` 是死代码，不是缺失。 |
| 6 | `src/app.ts:30` | low（reject） | `POST /api/shows` → 404 属实，但本故事未要求 405；加方法级语义需全局路由表，非最小修正。 |
| 7 | `src/seat/seat-map.routes.ts:13` | low（reject） | `/api/shows/007/seats` 解析为 7 属合法整数写法；spec 矩阵只约定「非整数 → 400」，未约定前导零。 |
| 8 | `tests/seat-map.test.ts` 全局 setup | low（reject） | 直连开发库属实。修法需新增独立测试库与 CI 配置（新工程表面），且 AC 明确要求 P95 实测。 |
| 9 | `prisma/seed.ts:79` | low（reject） | 分布仅 `console.log` 属实，但 seed 是幂等 upsert、分布由 `statusOf` 纯函数确定；断言收益低于维护成本。 |
| 10 | `tests/seat-map.dom.test.tsx:35` | false | 该行断言三元素 class 顺序严格等于 fixture 的 available→locked→sold 序；任何映射错位都会让 `:29` 或 `:35` 失败。「从未与输入比对」不成立。 |
| 11 | `tests/seat-map.dom.test.tsx:63` | medium | 只断言 `:root` 三值互异 + 规则块含 `background`。把 `.seat--sold` 改成 `var(--seat-locked-bg)` 仍全绿 → FR-1「三色视觉可区分」无真校验。 |
| 12 | `tests/seat-map.test.ts:121` | medium | 全仓无查询次数断言。实测逐座位 96 次查询约 52ms，仍低于 200ms 阈值 → NFR-3/「禁止 N+1」可被静默回归。 |
| 13 | `src/seat/seat-map.service.ts:38` | low | `orderBy` 顺序被测试 `.find()` 抹平，改成 `id asc` 仍全绿；它决定页面默认场次，值得一条断言。 |
| 14 | `src/shared/errors.ts:59` | medium | 500 兜底分支无任何用例覆盖（现有错误用例全是 `AppError`）；改成 `String(error)` 泄漏内部细节仍全绿。 |
| 15 | `web/src/seat-map.css:239` | low（reject） | `.seat--sold` 12px 文字约 3.4:1 属实，但本故事无对比度 AC，改色需重定整套调色板。 |
| 16 | `web/src/seat-map.css:293` | low | `.seat--sold` 有斜纹而图例点没有，图例与实际座位不一致，用户会读错图例。 |
| 17 | `web/src/types.ts` 等三处 | low（reject） | 契约手抄属实；抽出共享契约属跨故事架构决策，1.1 只有两个只读接口。 |
| 18 | `web/src/App.tsx:101` | medium | 刷新失败时 `seatMap`/`refreshedAt` 保留旧值且错误与旧图并列，用户会把过期数据当最新；`showsError ?? seatMapError` 还会互相遮蔽。 |
| 19 | `web/src/App.tsx:6`、`src/shared/config.ts:4` | low（reject） | 重复字面量属实，但属配置文本，抽取收益低于改动面。 |
| 20 | `web/src/SeatMap.tsx:79` | low（reject） | `disabled` 座位不可聚焦属实；改交互模型（`aria-disabled`）需设计决定，本故事无 a11y 契约。 |
| 21 | `web/src/seat-map.css:24` | low（reject） | 固定浅色与无 `prefers-reduced-motion` 属实；深色方案属设计选择，不在本故事。 |
| 22 | `tsconfig.json:4` | low（reject） | 单配置混 Node+DOM 属实；拆双 tsconfig 是新工程表面，`typecheck` 现已通过。 |
| 23 | 工程化 | low（reject） | 无 lint/CI/`.nvmrc`/`db:reset` 属实；工具链选型不属本故事 AC，引入 lint 会改动全仓风格。 |
| 24 | `package-lock.json` | low（reject） | `resolved` 指向 npmmirror 属实；镜像来源属仓库策略，且不影响依赖一致性校验。 |
| 25 | `sprint-status.yaml` / `README.md` §6 | low | sprint status 与 spec 状态不一致属流程中间态（step-05 同步）；README §6 目录结构确实未随 15 个新文件更新。 |
| 26 | `web/src/api.ts:18` | medium | `fetch` 只有外部 `signal`，无超时。服务端接受连接但不响应时「刷新中」永久悬挂，无任何错误。 |
| 27 | `web/src/App.tsx:136` | low（reject） | 初始 `/api/shows` 失败后无重试入口属实；加重试按钮属新 UI 表面，整页刷新可用。 |
| 28 | `web/src/App.tsx:108` | low | `startsAt` 不可解析时 `Intl` 抛 `RangeError` 且无错误边界 → 白屏。库内数据可信，但两行 `Number.isNaN` 守卫成本极低。 |
| 29 | `web/src/SeatMap.tsx:79` | false | `status` 越界到不了：DB 侧是 Postgres enum，客户端由 `prisma-client` 生成的同一枚举约束，`SeatView.status` 是枚举类型。 |
| 30 | `web/src/App.tsx:51` | low | 首屏 `seatMap=null` 且 `seatMapLoading=false`，首帧会闪「暂无座位」，随后才进 loading。 |
| 31 | `src/server.ts:11` | low（reject） | 二次信号与挂起请求属实；本故事无优雅关停 AC，加强制退出计时器属新行为。 |
| 32 | `tests/global-setup.ts:20` | low | 只探 `seat` 表；半迁移态（有 seat 无 show）时不补迁移，测试以「表不存在」失败而非自愈。 |
| 33 | `tests/seat-map.test.ts:52` | low | `beforeAll` 抛错时 id 未赋值，`afterAll` 再抛 Prisma 校验错，掩盖真实失败原因。 |

## Design Notes

- `prisma/migrations/` 相对 schema 同级生成，Prisma 无配置项可将其移到根 `migrations/`；本故事按 Prisma 约定落在 `prisma/migrations/`，视为对架构 seed 目录的等价落地。
- Prisma 7 默认生成器为 `prisma-client` 且需 `prisma.config.ts` 显式声明 schema 与 seed 入口；若 7.10.1 实际行为不同，以 CLI 报错为准调整配置，**不改版本**。
- 座位用 `rowLabel`(A–H) + `colLabel`(1–12)，不用二维数组下标——座号要能直接展示给观众。

## Verification

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate && npm run db:seed` -- 迁移与种子成功（种子场次 `starts_at = 2027-06-01 11:30:00Z`，`> now()` 为真）
- `npm test` -- 21 项全绿：I/O 矩阵六行 + 配置严格性 3 项 + 座位状态契约 2 项
- `curl -s -o /dev/null -w "%{http_code}" localhost:3000/health` -- 200

**Manual checks:**
- 浏览器打开选座页，确认三态颜色可区分、class 列表各只含一个 `seat--*`
