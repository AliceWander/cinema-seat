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
  status: open（1.4 已实现但封存在实验分支，未合并）
  summary: 1.2 的 409 文案不区分「自己已持有」与「他人持有」，1.5 做限购时若需要区分，得在锁座路径上补一次账本查询。
  evidence: FR-5 明文「已有有效锁时再锁返回冲突」，故两者都 409；`seatNotAvailable()` 只按 `seat.status` 拼文案，不带 `holder_id`。前端用 `pendingSeatId` 挡掉了重复点击，日常不可达。1.4 的取消接口（`experiment/baseline-Y`）已区分 403/409，但锁座路径未改；1.5 若要求「自己重复锁」给不同提示或幂等返回，需回看本条。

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
  status: open
  summary: Story 1.4 的实现（主动取消锁座）封存在 `experiment/baseline-Y`，尚未合并进 `main`；合并时需补三项 Y 组不知情的交付要求。
  evidence: 实验 A 要求对照组独立分支封存（D-034），因此 Y 的实现没有 `README` 接口清单、没有测试计数更新、也没有按 AGENTS.md 的目录约定归类测试文件。合并时须补：① README 的接口一览与测试树；② `deferred-work` 中「重复锁同座 409」口径与取消接口的一致性复核；③ 取消接口与 1.3 扫描器的事务预算不同（Y 用 3s/5s，1.3 用 500ms/500ms），需写明为什么不同。
