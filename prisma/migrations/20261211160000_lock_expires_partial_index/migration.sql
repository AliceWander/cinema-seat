-- 到期扫描的索引支撑（FR-3 / NFR-2 / deferred-work 第 2 条）。
-- 扫描条件是 `released_at IS NULL AND expires_at <= $1`；1.2 的 `(seat_id, released_at)`
-- 对 `expires_at` 的范围过滤帮不上忙，故按 1.3 实际的查询形状补一条偏索引。
-- Prisma schema 无法表达偏索引（与 1.2 的 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 同理），
-- 因此手写 raw SQL；schema.prisma 不声明它，`migrate dev` 也不会抹掉它。
-- 维护提醒：改动 lock 表时手工把它带进新迁移，别退化成全量索引 ——
-- 那会把「历史已释放锁」也纳入索引，既浪费空间，也偏离扫描的 WHERE。
CREATE INDEX "lock_expires_at_active_idx"
  ON "lock"("expires_at")
  WHERE "released_at" IS NULL;
