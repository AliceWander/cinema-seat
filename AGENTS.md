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

## 迁移文件与释放顺序（受管块之外的补充规则，`bmad-project-context` 刷新不会覆盖）

**已应用的迁移不可修改，注释也算在内。** `prisma/migrations/**/migration.sql` 一经应用就是历史记录，元数据只能由 `prisma migrate deploy` 写；禁止 `UPDATE _prisma_migrations`（含只动 `checksum`）—— 那会让本地自洽、他人机器报 `migration ... was modified after it was applied`，把真实漂移掩盖成假一致。

**注释偏差写进 `schema.prisma` 或 `README`，不回改迁移。** 评审发现「迁移头注释与实际索引形状不符」时，正确处置是改 `prisma/schema.prisma` 的模型注释与 `README` 迁移段；迁移文件一个字都不动。要求「注释必须与实际行为对齐」与「迁移不可改」不再冲突，因为对齐的落点不在迁移文件里（根因与处置见 `decision-log.md` D-044）。

**确需改已应用的 DDL**：新建一条迁移（`IF NOT EXISTS` 幂等），或按「`DROP` 对象 → 删除迁移记录 → `migrate deploy` 重建」处理，让记录由官方路径产生。

**释放锁的顺序：先账本后座位，同一事务。** 置 `lock.released_at` 与 `seat locked → available` 必须在同一事务里，且先置账本；反过来会让「座位已可选、锁仍有效」的半态对下一个请求可见，同一座位出现两个持有者（FR-2 / NFR-1）。座位这一跳统一走 `src/seat/seat-release.ts` 的 `releaseLockedSeat`；账本置位的 WHERE、成功判据与失败处置按各自契约写在调用方，不要参数化成通用释放函数（`decision-log.md` D-049）。

## 规格冻结块的处理顺序（受管块之外的补充规则，`bmad-project-context` 刷新不会覆盖）

**冻结块可以提议，不能直接改。** `_bmad-output/implementation-artifacts/spec-*.md` 里 `<frozen-after-approval>` 内的任何文本（Intent / Boundaries & Constraints / I-O & Edge-Case Matrix）归人方所有。发现描述与实现不符、或应当换一种做法时，正确动作是：在该 spec 的 `## Spec Change Log` 写出**建议改成的文本**（可整段引用）+ 标注「待确认」，**原文一个字都不动**；由人方改，或人方明示授权后再改。

**评审判据可机械执行：** `git diff` 命中冻结块，而同一提交的 `Spec Change Log` 里找不到「建议 + 待确认」→ 按 `high` 处理并回退，不讨论措辞好坏。理由是硬边界（`Never` 里的「不做 X」）一旦先改后问，实现早已按新边界写完，人方说「不同意」只能推倒重来 —— 内容对不等于程序对（为什么立这条见 `decision-log.md` D-057）。

## 座位状态机的 `sold → available` 只服务作废（受管块之外的补充规则，`bmad-project-context` 刷新不会覆盖）

**`sold → available` 不是通用回滚边。** 白名单在 3.2 放开它，唯一目的是「未开场的票被作废后，座位回到可选再售」；调用点唯一，在 `src/order/void-ticket.service.ts`，且必须在「票 `voided_at` 已置位 + `refund_record` 已登记 + 订单已 `closed`」之后。已开场的作废只让票失效、座位保持 `sold` —— 否则同一座位会被卖第二次（超卖）。

**判据可机械执行：** `src/` 里 `from: 'sold'` 只能出现一处（`tests/module-boundary.test.ts` 的「`sold → available` 只有作废路径」三条断言：白名单正向锚点 / 全 `src/` 唯一命中且路径正确 / 假样本反向自检）。多出一处即红；要新增第二条出口，必须先在这里论证「为什么它不会把已售座位退回可选」，并在同一提交里改该测试（为什么立这条见 `decision-log.md` D-061）。

## 前端身份与支付页的归属（受管块之外的补充规则，`bmad-project-context` 刷新不会覆盖）

**观众身份只有一份实现：`web/src/client-id.ts` 的 `getClientId()`。** 所有带身份的前端请求（锁座 / 取消 / 下单 / 支付 / 订单与票查询）一律从它取 `X-Client-Id`，禁止在组件里另存 `clientId`、另生成 UUID 或读第二个 storage key —— 两套身份会让「同一浏览器」的限购、`mine`、我的订单各自算一个 holder。后端侧对应 `src/shared/identity.ts` 的 `requireClientId` / `optionalClientId`，形状由 `tests/client-id.test.ts` 双向钉住。

**跨域合并只能在组合根做。** 需要同时用座位域与订单域的数据（如「本人待支付」）时，落点是 `src/app.ts` 的装配处（路由工厂注入实现，或组合根先取再拼）；`src/seat/` 禁止 import `src/order/`，反之允许（`epic-2-context.md` 的依赖方向）。理由：一张表只有一个 owner 模块，方向的单向性一旦破例，两个域会各自长出对方的读取逻辑。
