---
title: 'Story 1.3 锁座超时释放（实验 A · X 组）'
type: 'feature'
created: '2026-12-11'
status: 'in-progress'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '0068ce3'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 1.2 给锁写了 `expires_at`，但没有任何路径比较它 —— 锁过期后座位永远停在 `locked`，再锁永远 409（`deferred-work.md` 首条）。FR-3 / NFR-2 要求到期后「一个扫描周期内」回到可选，否则幽灵占座无法自愈。

**Approach:** 进程内 1s 周期扫描器（单实例，ADR-2）：每轮取「`released_at IS NULL` 且 `expires_at <= now`」的锁，逐条在独立事务里「条件更新账本 → 状态机 `locked→available`」，两条都成功才算回收；单条失败只 warn、不中断整轮。

## Boundaries & Constraints

**Always:**
- 回收成功判据由 DB 给：账本条件更新 `WHERE released_at IS NULL AND expires_at <= <now>` 影响 1 行 **且** `transitionSeat(tx, {from:'locked', to:'available'})` 返回 true，两步同一事务；任一不成立整条回滚并跳过。
- 到期判定用应用进程时间 `new Date()`（与 1.2 写 `expires_at` 同源），禁止 SQL `now()`：`expires_at` 是 `TIMESTAMP(3)` 无时区，`now()` 返回 timestamptz，东八区会差 8 小时（`deferred-work.md` 第 3 条）。
- 只扫 `released_at IS NULL` —— ADR-2「只扫未被订单接管的锁」，已释放/已接管的行不得触碰。
- TTL 与扫描周期一律取 `src/shared/config.ts`（新增 `lockSweepIntervalMs = 1000`），禁止散落魔数。
- 一轮未跑完不得启动下一轮（重入保护）；单条异常只 warn，不终止进程、不清空整轮。
- 座位不在 `locked` 时不强改状态：`available` 视为孤儿锁，只清账本；`sold` 只清账本 + warn，不得把已售座位打回可选。

**Never:**
- 不做惰性释放（读座位图时判过期）—— ADR-2 明确否决。
- 不经 `src/seat/seat-state.ts` 改 `seat.status`。
- 不新增 HTTP 接口、不做监控界面（Story 3.1 负责）；本故事只有后台行为。
- 不改前端，不做订单接管判定（Epic 2）——「未被接管」在本故事等价于 `released_at IS NULL`。
- 不用进程内 Map / mutex 作为正确性依据。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 到期且座位 locked | `expires_at <= now`, `released_at NULL`, `seat.status='locked'` | 座位回 `available`，账本 `released_at` 置位；延迟 = 一个扫描周期（1s） | — |
| 未到期 | `expires_at > now` | 座位与账本均不动；连扫 10 轮仍不动 | — |
| 已释放 | `released_at` 非空 | 跳过，不重复置位 | — |
| 孤儿锁 | 到期锁但 `seat.status='available'` | 只置账本 `released_at`，不调状态机 | 记一条 warn |
| 已售座位挂到期锁 | `seat.status='sold'` | 只置账本，`seat.status` 保持 `sold` | 记一条 warn |
| 扫描与取消/锁座并发 | 同一座位同刻被取消或他人重锁 | 账本条件更新影响 0 行 → 本轮跳过该条，不改座位状态 | 不计错误 |
| 数据库不可用 | 查询抛错 | 本轮整体放弃，下一周期重试 | warn，进程不退出 |

</frozen-after-approval>

## Code Map

- `src/shared/config.ts` -- 需新增 `lockSweepIntervalMs`（1000），与 `lockTtlSeconds` 并列
- `src/seat/seat-state.ts` -- `transitionSeat(tx, {from:'locked', to:'available'})` 是回收唯一的状态变更入口
- `src/seat/lock-sweeper.ts` -- 新建：`sweepExpiredLocks({ now, limit })`（可注入时间）+ `startLockSweeper()` / `stopLockSweeper()`
- `src/server.ts` -- 启动时拉起扫描器，`shutdown` 里 clearInterval（现有优雅关闭只有 `server.close` + `prisma.$disconnect`）
- `prisma/migrations/<ts>_lock_expires_partial_index/migration.sql` -- 手写偏索引 `(expires_at) WHERE released_at IS NULL`；Prisma schema 表达不了偏索引，参照 1.2 的 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`
- `tests/concurrency/lock-timeout.test.ts` -- 新建，NFR-2 的验证点按 AGENTS.md 放 `tests/concurrency/`

## Tasks & Acceptance

**Execution:**
- [x] `src/shared/config.ts` -- 新增 `lockSweepIntervalMs = 1000`（注释写明与 TTL 是两件事） -- ADR-2 / NFR-2
- [x] `src/seat/lock-sweeper.ts` -- `sweepExpiredLocks`：取一批到期锁（带 `seat.status`），逐条独立事务「账本条件更新 + 状态机」；`now` 默认 `new Date()` 以便测试注入 -- FR-3
- [x] `src/seat/lock-sweeper.ts` -- `startLockSweeper`：`setInterval(sweep, config.lockSweepIntervalMs)` + 重入标志 + 单条/整轮异常 warn -- NFR-2
- [x] `src/server.ts` -- 启动后拉起扫描器，`shutdown` 时先停扫描器再关连接 -- FR-3
- [x] `prisma/migrations/*_lock_expires_partial_index/migration.sql` -- 偏索引 `(expires_at) WHERE released_at IS NULL` -- FR-3 / NFR-2
- [x] `tests/concurrency/lock-timeout.test.ts` -- 覆盖 I/O 矩阵 7 行 + AC -- FR-3 / NFR-2

**Acceptance Criteria:**
- Given 一把 TTL=120s 且 `expires_at` 已过的锁，when 扫描器跑一轮，then 座位在「到期点 + 一个扫描周期（1s）」内回到 `available`，端到端延迟 ≤5s（NFR-2）
- And 未到期的锁连续扫 10 轮后座位仍 `locked`、账本 `released_at` 仍为空
- And 扫描器连续运行 3 秒内不发生重叠执行，且单条回收失败不影响同轮其他锁
- And 回收不改变其他座位与其他有效锁

## Implementation Notes

- **回收判据全在 DB**：每条到期锁一个独立事务 —— 先 `updateMany({ where: { id, releasedAt: null, expiresAt: { lte: now } } })`，影响 1 行才继续；座位 `locked` 时再经 `transitionSeat(tx, locked→available)`，返回 false 就抛内部 `ReleaseAborted` 回滚整条（不提交「账本已置位、座位没放」的半态），本轮记为 `skipped` 而不是错误。
- **座位状态在批量读取时一次取齐**（`lock.findMany` + 一条 `seat.findMany ... id IN`），不逐条查；`null`（座位已删）按孤儿锁处理 —— 1.2 的 `lock` 没有外键，删场次不会级联删锁。
- **到期判定只用注入的 `Date`**：`expires_at` 是 `TIMESTAMP(3)`，Prisma 按列类型绑定 UTC 值，不经 SQL `now()`，规避 deferred-work 第 3 条的 8 小时偏移。
- **重入保护**是一个布尔标志 + `inFlightPromise`：`stopLockSweeper()` 会 await 在途那一轮，避免 `$disconnect()` 之后还有查询。标志只保证「一轮没跑完不起下一轮」，不作为座位互斥依据。
- **可观测面**：`getLockSweeperStats()` 暴露 `rounds / skippedTicks / maxConcurrentRounds / running`。`maxConcurrentRounds` 恒为 1 是重入保护的可断言证据（删掉标志会变成 2）；3.1 做监控时可复用。
- **单条事务预算 2s（maxWait 2s + timeout 2s）**，比锁座更紧：后台任务宁可本拍放弃、下一拍重试。实测 Prisma 的 `timeout` 不会取消已发出的查询，只会让该事务在查询返回后失败 —— 即一条被长事务占住的行会把本拍拖到行锁释放为止，但不会拖住下一拍（重入保护跳过）。
- **时效断言不靠真实等待**：`sweepExpiredLocks({ now })` 注入时间覆盖矩阵前 9 行；只有「1s 周期」「重入」「整轮失败后恢复」三条真跑定时器，等待量级 1.5–4s，且用轮询 + 上下界断言（到期点后 ≤ 1s + 500ms 抖动，端到端 ≤ 5s）。夹具把 `expires_at` 直接摆到 ~1.2s 后，不写 `sleep(120000)`。
- **并发取消的时序不用 `sleep` 猜**：先占住本轮第一条锁的行，再用 `pg_stat_activity`（`wait_event_type='Lock'` 且 `query` 是账本 UPDATE）等到扫描器真的卡在那条语句上，然后取消第二条并放行 —— 「读完到期集合、还没写到这一条」的窗口被钉死。
- **单条失败用真库故障注入**：另一事务 `SELECT ... FOR UPDATE` 占住某条锁的行 2.5s > 2s 预算，该条以事务超时失败并整条回滚，同轮另一条照常回收；行锁释放后再扫一轮把它补上。
- 未做（spec 明示顺延）：取消锁（1.4）、订单接管判定（Epic 2）、监控界面（3.1）、惰性释放。

## Spec Change Log

## Review Triage Log

## Design Notes

**与实验 A 对照组的关系（D-027）：** 本故事是实验组 X，Story 1.4（主动取消锁座）是对照组 Y，其实现封存在 `experiment/baseline-Y` 分支（tag `experiment-A-Y-sealed`）。本故事必须独立编码，**禁止 import / 复制该分支的任何模块**；「复用同一个释放函数」是实验结束后的重构，不进入本故事。

## Verification

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate` -- 迁移成功；`SELECT indexdef FROM pg_indexes WHERE tablename='lock'` 含 `(expires_at) WHERE (released_at IS NULL)`
- `npm test` -- 现有 62 项全绿 + 新增全绿

**Manual checks:**
- 起 server 后锁一座，等 121s 再 GET 座位图：该座位应为 `available`，且 `select count(*) from "lock" where released_at is null` 减 1
