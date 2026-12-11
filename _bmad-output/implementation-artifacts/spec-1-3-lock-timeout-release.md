---
title: 'Story 1.3 锁座超时释放（实验 A · X 组）'
type: 'feature'
created: '2026-12-11'
status: 'done'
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

### Review Findings

> **第 4 轮 · 合并 1.4 后的复核（2026-12-11）**。范围取 `0068ce3..0d64805` 的代码部分（13 文件，diff 2800 行），即 1.3 终态加上合并进来的 1.4 代码；4 路评审并行（盲审 / 边界用例 / 验证缺口 / 验收审计），同一模型。30 条原始发现：13 条归并为 10 条进入裁定（3 条待裁定、5 条 patch、2 条延后），其余 17 条归并为 15 条驳回（见本节末尾 Rejected）。与前三轮不同，本轮每条裁定都由编排者对照代码复核过，其中「事务 timeout 不能中断阻塞语句」是一条实测结论（见下方第 2 条）。

- [x] [Review][Decision] 临时性故障也让到期锁退避 30s [src/seat/lock-sweeper.ts:286,294]（盲审 + 验证缺口 + 验收审计，**medium**）—— 任何单条异常（连接池等待超时 P2024、死锁、事务超时 P2028）都把该锁写入 30s 退避。抢座高峰把连接池占满时，一轮里到期的锁可能全部失败并集体退避，座位要多锁最长 30s，超过 AC1 的「端到端 ≤5s」；文件头注释「退避不改变正常锁的时效」在这类故障下不成立。退避本身是 D-039 为「队首坏行每轮吃光预算」定的，这里的冲突是：临时故障与确定的坏行现在共用同一档退避。
- [x] [Review][Decision] 单条回收在阻塞行上没有时长上限 [src/seat/lock-sweeper.ts:104-146]（边界用例，**medium**）—— 实测：事务 `timeout: 500` 时，被行锁阻塞的语句在 2527ms 才返回，P2028 到下一条语句才抛出。一条被长事务占住的行会让整轮停在这一条上，其余到期锁一起等。Implementation Notes 第 6 条已把它记为已知限制，第 1 轮 #14（语句级超时）标了「延」但没有登记进 `deferred-work.md`。
- [x] [Review][Decision] 事务与关停超时是否收进 `config` [src/seat/lock.service.ts:76-77,179-180] [src/server.ts:14-15]（验收审计，**low**）—— `lockSeat` / `cancelLock` 的 `3_000 / 5_000` 是调用点字面量，`server.ts` 的两个 3s 是文件内常量。`AGENTS.md` 列举的四个魔数不含它们，是否纳入属口径裁定（同 `decision-log.md` D-041 的第 ② 项）。
- [x] [Review][Patch] `config` 注释「最坏一条 1s」与实测不符 [src/shared/config.ts:52-53]（边界用例，**low**）—— 注释写「最坏一条 ≈ 2 × 500ms，短于关停时的 3s 停等上限」。实测阻塞语句不受事务 timeout 中断，该上界只在语句不被阻塞时成立。`decision-log.md` D-039 的依据①沿用了同一说法。
- [x] [Review][Patch] `shutdown` 返回的 Promise 被丢弃，拒绝无人处理 [src/server.ts:111]（边界用例，**low**）—— `void shutdown(signal)`；`prisma.$disconnect()` 一旦拒绝，就是未处理的 Promise 拒绝，进程以非 0 码退出。
- [x] [Review][Patch] 全新空库不再自愈，测试前置直接报错 [tests/global-setup.ts:102-109]（边界用例，**medium**）—— 只要没有 `_prisma_migrations` 就报「该库很可能是 `prisma db push` 建的」。全新空库同样没有迁移表，而 `migrate deploy` 在空库上可以正常执行；README 写的「缺失表时自动补迁移」对空库不再成立。
- [x] [Review][Patch] 轮中预算收手的两条路径没有用例；AC3 的证据只在非默认预算下成立 [src/seat/lock-sweeper.ts:266,305] [tests/concurrency/lock-timeout.test.ts:500,555]（验证缺口 + 验收审计，**low**）—— 预算在轮中耗尽的两处检查（`:266`、`:305`）没有任何用例走到：现有用例要么注入固定时钟，要么用 `budgetMs: 0` 命中取批前的检查，要么显式传 `budgetMs: 6_000`。删掉这两处检查，全部用例仍通过。
- [x] [Review][Patch] HTTP 关闭超时后的强制断开路径没有用例 [src/server.ts:51-60]（验证缺口，**medium**）—— `closeAllConnections()` 只在 `server.close()` 3s 未完成时执行；直接调用 `shutdown()` 的两条用例是经 import 进入的，`server` 为 null，走不到这个分支；唯一的子进程用例没有在途请求。删掉 `closeAllConnections()`，全部用例仍通过。
- [x] [Review][Defer] 请求路径上被阻塞的语句同样不受事务 timeout 中断 [src/seat/lock.service.ts:75-77,179-180]（边界用例，**maybe-false**）—— deferred: 机制与上面第 2 条相同，`lockSeat` 注释里的「最坏 8s」在语句被阻塞时不成立。要触发需要有人持住座位行或锁行超过 8s，评审没有给出应用内的可达路径。若成立为 medium；验证方法：用一个持行锁超过 8s 的事务去挡 `lockSeat` 或 `cancelLock`，观察请求是否超过前端 10s 超时。第 2 条的裁定应一并覆盖这里。
- [x] [Review][Defer] `shutdown` 等待 3s 放弃后仍然 `$disconnect()` [src/server.ts:70-73]（验收审计，**low**）—— deferred: 已登记于 `deferred-work.md`「关停时若在途轮正卡在被长事务占住的行上」一条，本轮不重复处置。

**处置结果（2026-12-11，提交 `e526b69`、`44d3e12`，裁定记录见 `decision-log.md` D-042）**

三条待裁定由人方选择，执行如下：

1. **退避改为递增**：抛错的锁按连续失败次数退避，首次 `config.lockSweepFailureBackoffBaseMs`（1s），之后 1s → 2s → 4s …，封顶 `lockSweepRetryBackoffMs`（30s）；状态机没赢下跃迁而被跳过的锁仍固定退避 30s。连续失败次数跨轮保留，锁被成功处理后清零。用例按注入时钟的 1s / 3s / 7s / 15s / 31s / 61s 时序断言每次失败后的等待时长与封顶。
2. **加语句级超时**：每条回收事务开头执行 `set_config('statement_timeout', '500', true)`，被行锁阻塞的语句由 PostgreSQL 在 500ms 处取消（错误码 57014，用例断言不是 Prisma 的 P2028）。一条被占住的行最多拖住本拍约 500ms，同轮排在后面的锁在默认预算下照常回收。
3. **超时保持现状**：`lockSeat` / `cancelLock` 的事务超时与 `server.ts` 的关停超时不收进 `config`（D-041 第 ② 项据此关闭）。

五条 patch 的结果：

- `config` 注释按实测改写：单条回收的上界是「每条语句至多 500ms、一条事务最多三条语句」，并写明整轮最长约 2.5s 的推算。
- `runShutdown` 里 `prisma.$disconnect()` 的失败被接住并记 warn，`shutdown()` 不再以拒绝收场；用例让 `$disconnect` 拒绝，断言没有未处理的拒绝。
- 测试前置在三张表全部缺失时即使没有迁移历史也执行 `migrate deploy`，只有「有表、无迁移历史」才报错。已在一个临时空库上实测：前置自动应用了全部迁移。
- 轮中预算收手补了两条用例（注入每次读取前进 400ms 的时钟）。**更正原发现**：两处检查里「一批处理完后」的那一处与循环顶部的那一处等价 —— 变异测试把它删掉后，行为与时钟读取次数都没有变化（循环顶部的检查在取批之前判定，不会多发查询）。该处冗余检查已删除，用例改为钉住「回到循环顶部即收手、不多取一批」。
- 「单条回收失败不影响同轮其他锁」改为不注入时钟、不放宽预算运行，使 AC3 的证据在默认预算下成立。
- HTTP 强制断开：`closeServerWithTimeout` 导出，用例在进程内起真实 server，用一条被行锁挡住的锁座请求制造在途连接，断言 3s 后打出「强制断开」且客户端请求失败。没有放进子进程用例，因为 Windows 上子进程收不到真正的 SIGTERM。

语句级超时带来的两处连带修改：

- 「重入保护」用例改为同时占住两条锁的行（单条最多拖 500ms，不足以跨过一个扫描周期）。
- 「停扫描器超过 3s」用例改为用一条永不结束的 `stopLockSweeper()` 代表迟迟不收尾的在途轮。行锁已经拖不住一轮；现实中剩下的触发条件是连接池被占满时扫描查询拿不到连接，这种情况没有做真实注入，已记入 `deferred-work.md`。

变异测试 7 项中 6 项被新用例击杀；未被击杀的一项即上面被删除的冗余检查。

**Rejected（15 条）**

- `lockSeat` 缺少冲突映射，死锁牺牲者可能是它（low）—— 需要先有「座位 available 却挂着未释放锁」的账本分叉，再撞上精确时序；评审未给出应用内可达路径，补映射等于为一个没有演示过的状态加守卫。
- 退避期内的残留锁挡住重新锁座（false，边界用例与盲审各一条）—— 状态机没赢的前提是批量读取时座位为 `locked`；而现有所有把座位从 `locked` 改回 `available` 的写入方（取消接口、扫描器、README 的手工 SQL）都在同一事务里先置 `released_at`，扫描器的条件更新会得到 0 行，不会出现「赢下账本又输掉跃迁」。座位被删是唯一例外，没有用户可见影响。
- 预算等于周期，最坏回收延迟接近两个周期（low，盲审与验收审计各一条）—— 只在卡行的退化路径出现；第 3 轮 #61 已裁定为「拒，写入边界说明」，Implementation Notes 第 6 条有该说明。
- `notIn` 退避列表没有上限（low）—— 需要大量坏行才会膨胀，日常不会遇到。
- `isEntryPoint` 对相对路径不稳（false）—— 实测：在仓库根目录以相对路径 `src/server.ts` 启动，`/health` 返回 200，扫描器与监听两行启动日志都出现。
- 测试依赖 tsx 的内部文件路径（low）—— 版本由 lockfile 锁定，只有主动升级 tsx 时才会遇到。
- 没有校验偏唯一索引（false）—— `tests/lock.test.ts:308` 有行为测试：同一座位的第二条有效锁必须以 P2002 被拒；索引被抹掉时该用例即失败。
- 并发冲突复用 `SEAT_NOT_AVAILABLE`（low）—— 区分两者需要新增对外错误码；界面尚未接入取消接口。
- import 时创建 Express 应用，与自身注释矛盾（low）—— 影响仅限测试多建一个未使用的应用。
- 连接串带非 public schema 时前置判断失真（low）—— README 与 `.env.example` 都用 `schema=public`。
- 迁移用 `IF NOT EXISTS`，同名异构索引会被静默跳过（low）—— 需要有人先建了一个同名但定义不同的索引。
- 读 `pg_stat_activity.query` 需要权限，普通账号跑测试会有 6 条用例失败（low）—— README 的默认连接串是 `postgres`，测试文件头已写明授权命令，失败是显式报错。
- diff 混入 Story 1.4，违反本故事的 Never（false，验收审计）—— 1.4 的代码经合并提交 `3be13ea` 进入，不是 1.3 的实现；合并前的提交 `b77bec3` 上 `main` 不存在 `cancelLock` / `NOT_LOCK_HOLDER`（D-027、D-038 的事后验证）。
- 改了前端（false，验收审计）—— 同上，`web/src/api.ts` 的一行属于 1.4，是错误码契约测试要求的双向同步。
- Verification 写「10 文件 / 91 项」，与 diff 的第 11 个测试文件不符（low，验收审计）—— 该行是 1.3 收尾时（`b77bec3`）的验证记录，只覆盖 1.1–1.3；修正它需要改 spec，按规则驳回。

## Implementation Notes

- **回收判据全在 DB**：每条到期锁一个独立事务 —— 先 `updateMany({ where: { id, releasedAt: null, expiresAt: { lte: now } } })`，影响 1 行才继续；座位 `locked` 时再经 `transitionSeat(tx, locked→available)`，返回 false 就抛内部 `ReleaseAborted` 回滚整条（不提交「账本已置位、座位没放」的半态），本轮记为 `skipped` 而不是错误。
- **座位状态在批量读取时一次取齐**（`lock.findMany` + 一条 `seat.findMany ... id IN`），不逐条查；`null`（座位已删）按孤儿锁处理 —— 1.2 的 `lock` 没有外键，删场次不会级联删锁。
- **到期判定只用注入的 `Date`**：`expires_at` 是 `TIMESTAMP(3)`，Prisma 按列类型绑定 UTC 值，不经 SQL `now()`，规避 deferred-work 第 3 条的 8 小时偏移。
- **重入保护**是一个布尔标志 + `inFlightPromise`：`stopLockSweeper()` 会 await 在途那一轮，避免 `$disconnect()` 之后还有查询。标志只保证「一轮没跑完不起下一轮」，不作为座位互斥依据。
- **可观测面**：`getLockSweeperStats()` 暴露 `rounds / skippedTicks / maxConcurrentRounds / lastRunAt / lastRunDurationMs / running`。`maxConcurrentRounds` 恒为 1 是重入保护的可断言证据（删掉标志会变成 2）；3.1 做监控时可直接接到 `/health`。
- **单条事务预算 500ms，同时落在三处**：等待连接的 `maxWait`、事务 `timeout`、以及事务内由 PostgreSQL 执行的 `statement_timeout`（`set_config(..., true)`，只对本事务生效），比锁座（3s/5s）紧得多：后台任务宁可本拍放弃、下一拍补，不值得为一条被长事务占住的行付整轮代价。第三处是第 4 轮评审补的：实测 Prisma 的 `timeout` 不会取消已发出的查询，被行锁阻塞的更新在 `timeout: 500` 下要等到行锁释放（2527ms）才返回，P2028 到下一条语句才抛出；加上 `statement_timeout` 后，被阻塞的语句在 500ms 被数据库取消（57014）。单条回收的上界因此是「每条语句至多 500ms」，一条被占住的行不会把整轮无限期拖住。整轮到 `lockSweepIntervalMs` 的 1s 总预算即不再启动新的回收。
- **抛错与跳过的锁都进跨轮退避，分两档**（第 4 轮评审起）：`failed` / `skipped` 的行写入进程内 `Map<lockId, { retryAt, failures }>`。抛错的锁按连续失败次数递增，首次等 `config.lockSweepFailureBackoffBaseMs`（1s，即下一拍），之后逐次翻倍，封顶 `config.lockSweepRetryBackoffMs`（30s）—— 临时故障（如连接池瞬时占满）下一拍就恢复；状态机没赢下跃迁而被跳过的锁是确定性的坏行，固定退避 30s。退避只是调度手段（避免队首坏行每轮吃光预算），不参与正确性；ADR-2 的 `expires_at` 仍是唯一真相。退避时刻用注入的扫描时钟，不读墙钟。
- **魔数全部入 config**：`lockSweepIntervalMs` / `lockSweepBatchSize` / `lockSweepReleaseTimeoutMs` / `lockSweepFailureBackoffBaseMs` / `lockSweepRetryBackoffMs`，`tests/config.test.ts` 钉值。
- **时效断言不靠真实等待**：`sweepExpiredLocks({ now })` 注入时间覆盖矩阵前 9 行；只有「1s 周期」「重入」「整轮失败后恢复」三条真跑定时器，等待量级 1.5–4s，且用轮询 + 上下界断言（到期点后 ≤ 1s + 500ms 抖动，端到端 ≤ 5s）。夹具把 `expires_at` 直接摆到 ~1.2s 后，不写 `sleep(120000)`。
- **并发取消的时序不用 `sleep` 猜**：先占住本轮第一条锁的行，再用 `pg_stat_activity`（`wait_event_type='Lock'` 且 `query` 是账本 UPDATE）等到扫描器真的卡在那条语句上，然后取消第二条并放行 —— 「读完到期集合、还没写到这一条」的窗口被钉死。
- **单条失败用真库故障注入**：另一事务 `SELECT ... FOR UPDATE` 占住某条锁的行，该条在语句级超时处失败并整条回滚（57014），同轮另一条在默认预算下照常回收；行锁释放后，首次退避（一个扫描周期）到期即把它补上。
- 未做（spec 明示顺延）：取消锁（1.4）、订单接管判定（Epic 2）、监控界面（3.1）、惰性释放。

## Spec Change Log

## Review Triage Log

> 三轮、每轮三至四路并行（盲审 / 边界用例 / 验证缺口 / 第 3 轮加验收审计），共 70 条原始发现（含跨轮重复）。
> 处置：`patch` 已修；`拒` 判定不修并记录依据；`延` 写入 `deferred-work.md`；`我` 由人方改文档。
> 无 `bad_spec` 回环 —— 三轮均未发现 spec 与需求冲突，发现的都是实现与 spec 的偏差。
> 下表只记前三轮（实验 A 期间，#1–#70）。第 4 轮（合并 1.4 后的复核，2026-12-11）的发现与处置记在上文 `### Review Findings`，不计入实验 A 的度量表。

| # | 轮 | 镜头 | 发现 | 处置 |
|---|---|---|---|---|
| 1 | 1 | 盲审 | 单轮 `take:100` 取完即止，无排空、无 `hasMore`，积压时尾部超时效 | patch |
| 2 | 1 | 盲审 | 种子态「locked 但无账本」的座位扫描器结构上收不到 | 拒 → deferred |
| 3 | 1 | 盲审 | 永久跳过的锁每秒静默重试，无日志无上限 | patch |
| 4 | 1 | 盲审 | `ledger-only` 的 warn 发在事务提交前，回滚会留假日志 | patch |
| 5 | 1 | 盲审 | 正确性依赖 1.2 偏唯一索引，未写进注释 | patch |
| 6 | 1 | 盲审 | stats 缺 `lastRunAt`/耗时，未挂 `/health` | partial（字段补，挂 health 拒 → 3.1） |
| 7 | 1 | 盲审 | 「DB 不可用」用坏时钟顶替，用例名与事实不符 | patch |
| 8 | 1 | 盲审 | `pg_stat_activity` 探测依赖权限，拿不到时整组报错 | patch |
| 9 | 1 | 盲审 | 迁移非 `CONCURRENTLY`，部署时阻塞写入 | 拒（migrate 事务内不允许；单实例小表） |
| 10 | 1 | 边界 | 座位在本轮读取后消失，`moved=false` 永久 skipped | patch |
| 11 | 1 | 边界 | 整轮全 skip 时一条日志都不打 | patch |
| 12 | 1 | 边界 | 100 条 × 2s 事务预算 = 200s，无总预算 | patch |
| 13 | 1 | 边界 | `now` 只在轮首取一次，中途到期的多等一轮 | patch |
| 14 | 1 | 边界 | 两处 `findMany` 无语句级超时 | 延 |
| 15 | 1 | 边界 | `shutdown` 无超时等 `stopLockSweeper()` | patch |
| 16 | 1 | 边界 | `limit` 未校验，负数反向取 | patch |
| 17 | 1 | 边界 | 用例用 `toEqual` 精确计数，残留锁即红 | patch |
| 18 | 1 | 边界 | 阻塞检测到释放之间无预算约束，慢机翻转断言 | patch |
| 19 | 1 | 边界 | claim：「1s 内回收」实际可 200s | patch（随 #12） |
| 20 | 1 | 边界 | claim：矩阵第 6 行「他人重锁」未真跑 | patch |
| 21 | 1 | 验证 | `src/server.ts` 的启动与关停接线无用例，删掉仍全绿 | patch |
| 22 | 1 | 验证 | 偏索引无断言；`global-setup` 只在三表缺失时迁移，新迁移永不应用 | patch |
| 23 | 1 | 验证 | 「座位已删除」分支从未执行 | patch |
| 24 | 2 | 盲审 | `attempted` 无界增长，`notIn` 参数随批数膨胀 | patch |
| 25 | 2 | 盲审 | `scanned` 在处理前累加，超预算未尝试的行也算扫描 | patch |
| 26 | 2 | 盲审 | 最坏轮长 5s，正好顶到 NFR-2 上限且超过关停等待 | patch（压到 500/500） |
| 27 | 2 | 盲审 | `Promise.race` 无 catch，拒绝会跳过后续关闭 | patch |
| 28 | 2 | 盲审 | 3s 停等上限小于最坏轮长，目标场景必然放弃等待 | patch（随 #26） |
| 29 | 2 | 盲审 | `NaN`/`Infinity` 穿透 `limit`/`budgetMs` 钳制 | patch |
| 30 | 2 | 盲审 | 阻塞探测绑死 SQL 字面量且探不到就 skip | patch |
| 31 | 2 | 盲审 | 残余精确断言与本文件自述「≥/差值」口径矛盾 | patch |
| 32 | 2 | 盲审 | 优雅退出断言在 win32 整段跳过，等于关闭路径无覆盖 | patch |
| 33 | 2 | 盲审 | 迁移注释「`migrate dev` 不会抹掉」无证据且自相矛盾 | patch |
| 34 | 2 | 盲审 | 积压时每条失败锁每轮各打一条 warn；stats 无消费者 | partial |
| 35 | 2 | 盲审 | `deferred-work.md` 第 1/3 条已被本故事消除仍标 open | 我 |
| 36 | 2 | 边界 | 失败锁无跨轮退避，队首坏行每轮吃光预算 | patch |
| 37 | 2 | 边界 | `global-setup` 的 catch 吞掉所有错误当作「迁移表不存在」 | patch |
| 38 | 2 | 边界 | 残留他人到期锁让精确计数断言变红 | patch（随 #31） |
| 39 | 2 | 边界 | 卡死行耗尽默认预算，同轮其余锁一条不回收 | patch（注释写清退化路径） |
| 40 | 2 | 验证 | 回滚分支（`moved=false`）无用例，改成 return 仍全绿 | patch |
| 41 | 2 | 验证 | 本轮 `notIn` 去重无用例，删掉仍全绿 | patch |
| 42 | 2 | 验证 | 关停顺序可被换序而测试全绿 | 延 → 第 3 轮补 |
| 43 | 2 | 验证 | 两条核心并发用例可静默转 skip，覆盖随之裸奔 | patch（改失败 + 正向对照） |
| 44 | 2 | 其他 | `now` 每批重取的注释与 `tick` 传值实现不一致 | patch |
| 45 | 3 | 盲审 | `maxWait` 被写成「行锁预算」，实为连接池等待 | patch |
| 46 | 3 | 盲审 | 注释「下一拍重试」与 30s 退避自相矛盾 | patch |
| 47 | 3 | 盲审 | 注释仍写 2s/2s，代码已是 500/500 | patch |
| 48 | 3 | 盲审 | `skipped` 既无日志也无退避 | patch |
| 49 | 3 | 盲审 | 两处 `retryAfterByLockId.delete()` 是死代码 | patch |
| 50 | 3 | 盲审 | `notIn` 随本轮 skipped 无界增长 | patch（只排 failed/skipped） |
| 51 | 3 | 盲审 | 预算判定在取批与查座位之后，空预算仍发两次查询 | patch |
| 52 | 3 | 盲审 | `Date.now()` 与注入 `now` 混用，时钟回拨会让扫描停摆 | patch |
| 53 | 3 | 盲审 | 批大小/事务预算/退避是模块内魔数，与「集中 config」相抵 | patch |
| 54 | 3 | 盲审 | `ledgerOnly` 把孤儿/已售/已删并成一条 warn | patch |
| 55 | 3 | 盲审 | 迁移无 `IF NOT EXISTS`，头注释未讲上线代价 | patch |
| 56 | 3 | 盲审 | 迁移注释与既有迁移的维护提醒互相矛盾 | patch |
| 57 | 3 | 盲审 | `schema.prisma` 的 `Lock` 注释未提新偏索引，`db push` 无提示 | patch |
| 58 | 3 | 盲审 | 三处残余精确相等断言 | patch |
| 59 | 3 | 边界 | `db push` 建的库无迁移表 → P3005；失败迁移被当待应用 → P3009 | patch |
| 60 | 3 | 边界 | 迁移已记录但索引被 `db push` 删掉时判为「无待应用」，索引永不恢复 | patch |
| 61 | 3 | 边界 | claim：满轮 1s + 单条 0.5s 可超「到期点 + 1s」 | 拒（写入边界说明：正常路径 vs 卡行退化路径） |
| 62 | 3 | 盲审 | `server.close` 无超时、重复 SIGINT 无幂等 | patch |
| 63 | 3 | 验证 | 关停顺序（先停扫描器再 `$disconnect`）无任何用例真正执行 | patch（抽出 `shutdown()` + 两条用例） |
| 64 | 3 | 审计 | 「只扫 `released_at IS NULL`」在查询层未钉住 | patch |
| 65 | 3 | 审计 | 缺经真实 `lockSeat` 的端到端（TTL 120s → 注入 now → 收回） | patch |
| 66 | 3 | 审计 | Never 类条款（不做惰性释放、不改前端、不加 HTTP）无测试 | 拒（声明性约束，无运行时可观测面） |
| 67 | 3 | 审计 | 座位已删复用孤儿锁同一文案，测试把文案当契约 | patch |
| 68 | 3 | 盲审 | `/health` 不反映 `lastRunAt`，停摆不可见 | 拒 → 3.1 |
| 69 | 3 | 审计 | spec 的 Implementation Notes 仍写 2s、`deferred-work` 未标已解决 | 我 |
| 70 | 3 | 审计 | EXPLAIN 证明索引被使用 | 拒（小数据集 planner 不选索引，断言不稳定） |

## Design Notes

**与实验 A 对照组的关系（D-027）：** 本故事是实验组 X，Story 1.4（主动取消锁座）是对照组 Y，其实现封存在 `experiment/baseline-Y` 分支（tag `experiment-A-Y-sealed`）。本故事必须独立编码，**禁止 import / 复制该分支的任何模块**；「复用同一个释放函数」是实验结束后的重构，不进入本故事。

## Verification

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate` -- 迁移成功；`SELECT indexdef FROM pg_indexes WHERE tablename='lock'` 含 `(expires_at) WHERE (released_at IS NULL)`
- `npm test` -- 10 文件 / 91 项全绿（1.1–1.2 的 62 项 + 本故事 29 项）
- 第 4 轮评审修复后（`e526b69`、`44d3e12`，1.4 已合入）：`npm run typecheck` 干净，`npm test` 11 文件 / 123 项全绿（本故事 31 项）

**Manual checks:**
- 起 server 后锁一座，等 121s 再 GET 座位图：该座位应为 `available`，且 `select count(*) from "lock" where released_at is null` 减 1
