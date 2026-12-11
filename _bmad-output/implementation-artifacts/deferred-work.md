# Deferred Work

> 评审与实施中确认「不属于当前故事、但真实存在」的事项。每条含来源 spec、一句话摘要、以及为什么它是真的。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  summary: 1.2 交付后锁的 TTL 并不生效：过期锁在 1.3 的回收扫描器落地前会让座位一直 409。
  evidence: `lockSeat` 只判 `seat.status='available'`，没有任何路径比较 `expires_at`；1.2 的 Never 明确不做回收扫描（1.3 的 FR-3）。因此演示时锁一把座再等 2 分钟，座位仍是 `locked`。1.3 落地即消除，届时需验证「到期点 + 一个扫描周期」内回到可选。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  summary: `lock` 表只有 `(seat_id, released_at)` 索引，1.3 的到期扫描与 1.5 的按人计数都没有索引支撑。
  evidence: 1.3 的扫描条件是 `released_at IS NULL AND expires_at <= ?`，现有索引的第二列是 `released_at`，对 `expires_at` 范围过滤无帮助；1.5 要按 `holder_id` 数有效锁，也无对应索引。两处都应在各自故事里按实际 SQL 建，而非在 1.2 提前猜。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  summary: `lock.expires_at` 落的是 `TIMESTAMP(3)`（无时区），1.3 若用 raw `now()`（timestamptz）比较会差 8 小时。
  evidence: `git grep "TIMESTAMP" prisma/migrations` 显示全仓既有时间列同型，Prisma 写入的是 UTC 值；`now()` 返回 timestamptz，比较时按会话时区把 timestamp 视作本地时间，UTC 值会被减掉 8 小时。1.3 必须用参数化 `Date`（Prisma 按列类型绑定）或统一 `now() AT TIME ZONE 'UTC'`；1.2 本身不做任何时间比较，故不在本故事修。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  summary: 1.2 的 409 文案不区分「自己已持有」与「他人持有」，1.5 做限购时若需要区分，得在锁座路径上补一次账本查询。
  evidence: FR-5 明文「已有有效锁时再锁返回冲突」，故两者都 409；`seatNotAvailable()` 只按 `seat.status` 拼文案，不带 `holder_id`。前端用 `pendingSeatId` 挡掉了重复点击，日常不可达，因此本轮拒绝（见 spec 的 Review Triage Log #9）；1.5 若要求「自己重复锁」给不同提示或幂等返回，需回看本条。
