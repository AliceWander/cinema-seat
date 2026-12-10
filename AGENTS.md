<!-- bmad:context -->
<!-- Verified 2026-12-10 against 67d6d01346ebd0426d7828d2e59267136dbe8699. Managed by bmad-project-context; edits inside this block are replaced on refresh. Keep anything you want preserved outside the markers. -->

## 电影票选座系统

模块化单体（Modular Monolith），单影院单实例，核心是座位独占的并发正确性。TypeScript 5.x / Node.js 22 LTS / React 19 + Vite / Express / Prisma / PostgreSQL。规划产物在 `_bmad-output/planning-artifacts/`（PRD、架构脊柱 `ARCHITECTURE-SPINE.md`、`epics.md`）；决策日志在 `decision-log.md`。

## Policy

- 锁 Prisma **7.10.1** 与 `@prisma/client` **7.10.1**，禁止安装 8（8 处于 RC，语法与迁移可能不兼容）。Node 用 22 LTS，数据库用 PostgreSQL 16+。
- 并发正确性只由数据库层保证，进程内 `Map`/mutex 锁 seat_id 不作为正确性依据。任何绕过 DB 约束的「应用层先查再判」都会破坏 FR-2/NFR-1。
- 金额全程整数分（Prisma `Int`，字段 `amountCents`），禁止 float/double 参与任何金额运算或存库（NFR-5）。

## Where things are

- 领域模块在 `src/` 下四个子域：`seat/`（状态机、锁、座位图）、`order/`（下单、出票事务、支付回调、关单）、`ops/`（监控、回收/作废、对账）、`shared/`（db 客户端、错误语义、幂等工具、审计）。每张表只有一个 owner 模块，禁止跨模块直接读写对方的表。
- 座位状态机唯一入口是 `src/seat/` 的状态机函数，任何状态变更必须经由它。

## Running and verifying

- 并发集成测试（NFR-1）与超时/关单测试（NFR-2 注入时钟）在 `tests/concurrency/`；端到端与对账（FR-14）在 `tests/e2e/`。

## Conventions that differ from defaults

- 错误响应统一 400/403/409 语义（400 参数错、403 无权限、409 状态冲突），业务错误不用 200 包络。
- 座位状态 `available`/`locked`/`sold`、订单状态 `pending`/`paid`/`closed`，全小写枚举字符串。

## Known pitfalls

- 禁止「先查再改」实现锁座：并发请求会同时通过检查双双落库造成超售。用条件更新 `UPDATE seat SET status='locked' WHERE id=? AND status='available'` 以影响行数==1 判定，锁表用偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`，需要先读后写用 `SELECT ... FOR UPDATE`（ADR-1 / FR-2 / NFR-1）。
- 禁止在 service 层直改 `seat.status` 绕过状态机，非法跃迁必须在事务内被 DB 拒绝（ADR-3 / FR-5）。
- 禁止硬编码魔数：TTL=120s、回收扫描周期=1s、单用户限购=4、订单支付窗口=300s，一律集中在 `src/shared/config.ts`（ADR-2 / FR-5 / NFR-2）。
- 座位图查询必须单次聚合返回，禁止逐座位查询造成 N+1；`seat` 表建 `(show_id, status)` 索引、`lock` 表建 `(seat_id, released_at)` 索引，否则 NFR-3 的 P95 ≤200ms / ≤300ms 无实现指引（FR-1 / FR-2 / NFR-3）。
- 支付回调、作废、强制释放的幂等键 `order_id` / `ticket_id` / `lock_id` 统一在 `src/shared/` 实现，禁止各模块自行判重（FR-8 / FR-13 / NFR-4）。
- 禁止在业务代码里裸写错误字符串或临时新造错误码，集中在 `src/shared/errors.ts`（FR-2 / FR-13）。
- 锁转订单必须在同一事务内原子接管（置 `released_at`），回收扫描器只扫未被订单接管的锁，否则座位域与订单域对「这把锁归谁管」各执一词（ADR-2 / FR-10）。

<!-- /bmad:context -->
