# Deferred Work

> 评审与实施中确认「不属于当前故事、但真实存在」的事项。每条含来源 spec、一句话摘要、以及为什么它是真的。
> 状态：`open` 未处理 / `resolved` 已在后续故事消除 / `partial` 部分消除。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.3，提交 `2eb39d3`）
  summary: 1.2 交付后锁的 TTL 并不生效：过期锁在 1.3 的回收扫描器落地前会让座位一直 409。
  evidence: `lockSeat` 只判 `seat.status='available'`，没有任何路径比较 `expires_at`；1.2 的 Never 明确不做回收扫描（1.3 的 FR-3）。**已由 1.3 的 1s 扫描器消除**：`tests/concurrency/lock-timeout.test.ts` 断言「到期点 + 一个周期内回到 available」，并有一条经真实 `lockSeat` 的端到端（TTL 120s → 注入 now → 收回）。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: partial（Story 1.3 建了 `expires_at` 偏索引；`holder_id` 计数索引仍未建，属 1.5）
  summary: `lock` 表只有 `(seat_id, released_at)` 索引，1.3 的到期扫描与 1.5 的按人计数都没有索引支撑。
  evidence: 1.3 的扫描条件是 `released_at IS NULL AND expires_at <= ?`，1.2 的索引第二列是 `released_at`，对 `expires_at` 范围过滤无帮助。**已按 1.3 的实际 WHERE 建偏索引** `lock_expires_at_active_idx ON "lock"(expires_at) WHERE released_at IS NULL`（迁移 `20261211160000`，`tests/concurrency/lock-timeout.test.ts` 断言 indexdef 形状）。1.5 要按 `holder_id` 数有效锁，届时另建，不要复用本条。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.3）
  summary: `lock.expires_at` 落的是 `TIMESTAMP(3)`（无时区），1.3 若用 raw `now()`（timestamptz）比较会差 8 小时。
  evidence: `git grep "TIMESTAMP" prisma/migrations` 显示全仓既有时间列同型，Prisma 写入的是 UTC 值；`now()` 返回 timestamptz，比较时按会话时区把 timestamp 视作本地时间，UTC 值会被减掉 8 小时。**1.3 全程用应用进程时间 `new Date()` 比较**（与 1.2 写 `expires_at` 同源），未出现任何 SQL `now()`；spec 的 Always 第 2 条与扫描器注释都钉死了这条。README 里手工释放锁的 SQL 也已改为 `now() AT TIME ZONE 'UTC'`。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: open（1.4 已合入 main，锁座路径仍未改）
  summary: 1.2 的 409 文案不区分「自己已持有」与「他人持有」，1.5 做限购时若需要区分，得在锁座路径上补一次账本查询。
  evidence: FR-5 明文「已有有效锁时再锁返回冲突」，故两者都 409；`seatNotAvailable()` 只按 `seat.status` 拼文案，不带 `holder_id`。前端用 `pendingSeatId` 挡掉了重复点击，日常不可达。1.4 的取消接口（`cancelLock`，合并提交 `3be13ea`）已区分 403/409，但锁座路径未改；1.5 若要求「自己重复锁」给不同提示或幂等返回，需回看本条。

---

以下为实验 A 与 1.3 实施中新登记的遗留。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open
  summary: 种子数据里「`seat.status='locked'` 但没有任何有效锁记录」的 10 个座位，回收扫描器结构上收不到，会永久停在 `locked`。
  evidence: 扫描器以「锁表行」为驱动（`WHERE released_at IS NULL AND expires_at <= now`），没有锁行的座位永远不会被选中；`prisma/seed.ts` 为展示三态直接写了 10 个 `locked` 座位。真实流程下 `locked` 必有账本（1.2 的事务保证），故这不是运行时缺陷，是**演示数据与运行态语义不一致**。处置建议二选一：种子改为「只置 available + sold，locked 由演示脚本真锁」，或 3.1 的监控面板显式标出「无账本的 locked 座位」并允许运营释放。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open
  summary: `getLockSweeperStats()` 没有任何消费者，`/health` 不反映 `lastRunAt`，扫描器停摆对运维不可见。
  evidence: 1.3 只做了 `rounds / skippedTicks / maxConcurrentRounds / lastRunAt / lastRunDurationMs` 五个统计量，没有暴露入口；`src/app.ts` 的 `/health` 仍是静态 200。Story 3.1（锁座监控）应把「扫描器最后一轮时间」纳入健康判定，否则「到期不回收」只能靠人查库发现。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open
  summary: 关停时若在途轮正卡在被长事务占住的行上，只靠 3s 放弃等待兜底，没有端到端用例验证「放弃后不会在断连之后再查询」。
  evidence: `src/server.ts` 的 `shutdown()` 已抽出并可导入，`tests/concurrency/lock-timeout.test.ts` 覆盖了「等到在途轮收尾」与「超时放弃」两条，但都是短事务；真正卡死的场景需要一条持续 >3s 的外部行锁，代价高于收益，故记为遗留。若后续出现 SIGTERM 挂住或「连接已关闭」刷屏，回看本条。

- source_spec: `_bmad-output/experiments/experiment-A/record.md`
  status: resolved（合并提交 `3be13ea`；三项均已处理，结论见 evidence）
  summary: Story 1.4 的实现（主动取消锁座）封存在 `experiment/baseline-Y`，尚未合并进 `main`；合并时需补三项 Y 组不知情的交付要求。
  evidence: 已原样合并（`3be13ea`，分支与 tag `experiment-A-Y-sealed` 未改动）。三项处理结果：① README 已补取消接口一览与测试树（`cancel-lock.test.ts`），计数更新为 11 文件 / 118 项。② `tests/cancel-lock.test.ts` **留在 `tests/`，不移入 `tests/concurrency/`**：27 例是一个接口的 I/O 矩阵（400 / 404 / 403 / 409 判定顺序），只有 3 例是交错断言（取消与锁座并发、同一 holder 并发取消、A 取消后 B 立刻锁）；`tests/concurrency/` 按 AGENTS.md 放的是 NFR-1 / NFR-2 的指标级证据（N=100 抢同座、1s 回收时效），1.4 没有对应的 NFR 指标，与 `tests/lock.test.ts` 留在 `tests/` 同一口径。③ 事务预算不同是有意的：`lockSeat` / `cancelLock` 是同步请求，取 `maxWait 3s + timeout 5s`（最坏 8s），上限来自前端 `REQUEST_TIMEOUT_MS = 10_000`，再长就会出现「页面报超时、锁其实已提交」的假失败；并且请求路径确实会在行锁上排队（`tests/concurrency/lock-mutex.test.ts` 有一条用例让外部事务持住座位行 2.5s，锁座请求必须等到它提交后仍返回 201），预算压到 500ms 会把这种正常排队误判成失败。扫描器是后台任务，只处理到期锁，正常情况下无人与它争行，所以取 `config.lockSweepReleaseTimeoutMs = 500`（最坏 1s）：要装进 1s 的轮预算、满足 NFR-2 的回收时延，并短于关停时对扫描器的 3s 停等上限（D-039）。

以下为 1.4 合并后新登记的遗留。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`（第 1 轮评审 #69）
  status: open
  summary: 旧场次 POST 的 `finally { setLockingSeatId(null) }` 会清掉新场次的在途锁标记；当时写的是「建议并入 1.4」，但 1.4 没有修它。
  evidence: #69 的修复需要给 `web/src/App.tsx` 加请求序号守卫。1.4 的需求原文（`claims-Y.md`）限定「只做后端接口和测试，前端界面这次不动」，所以合并进来的 1.4 没有触碰 `web/src/App.tsx`（只给 `api.ts` 的错误码表加了一行）。这条此前没有登记在本文件里，合并时补登；界面接入取消按钮或重构 `App.tsx` 锁座状态时一并处理。

- source_spec: `decision-log.md` D-027 / `_bmad-output/implementation-artifacts/epic-1-context.md`
  status: open（实验结束后的重构，技术债）
  summary: 「释放一把锁」现在有两份各自独立的实现：`cancelLock`（`src/seat/lock.service.ts`）与 `releaseExpiredLock`（`src/seat/lock-sweeper.ts`）。
  evidence: 两者都是「账本条件更新置 `released_at` → `transitionSeat(locked → available)` → 同一事务」，但 WHERE 条件、成功判据（取消用 `>= 1`，扫描用 `== 1`）、失败后的处理都各写一份。这是 D-027 刻意留下的：实验期间两边必须独立编码、互不引用，所以直到合并提交 `3be13ea` 才第一次出现在同一个代码库里。合并时没有顺手重构，为的是让「实验 A 的原始实现」保持可对照。做 Epic 2（支付失败释放、订单超时关单，还会再写两处释放）之前应先抽出共用的释放函数，并用现有的 27 + 26 例用例守住行为不变。
