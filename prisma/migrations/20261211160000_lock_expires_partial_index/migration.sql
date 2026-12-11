-- 到期扫描的索引支撑（FR-3 / NFR-2 / deferred-work 第 2 条）。
-- 扫描条件是 `released_at IS NULL AND expires_at <= $1`；1.2 的 `(seat_id, released_at)`
-- 对 `expires_at` 的范围过滤帮不上忙，故按 1.3 实际的查询形状补一条偏索引。
--
-- 建索引的代价：Prisma migrate 在事务内执行迁移，**不能**用 `CREATE INDEX CONCURRENTLY`
-- （它不允许在事务块里跑），因此建索引期间会短暂阻塞 lock 表的写入。单实例、单影院的数据量下
-- 这个代价可接受；真到生产规模再单独走一次在线建索引的手工流程。
-- `IF NOT EXISTS` 让「索引已手工补过」的库重复执行本迁移时不报错。
--
-- Prisma schema 无法表达偏索引（与 1.2 的 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 同理），
-- 因此手写 raw SQL：`schema.prisma` 里**没有**这条索引，Prisma 不知道它的存在。
-- 维护提醒：以 schema 为准的命令（如 `prisma db push`）会把它丢掉，`migrate dev` 在 schema 与迁移
-- 不一致而要求 reset 时同样保不住它。改动 lock 表时必须手工把它带进新迁移，别退化成全量索引 ——
-- 那会把「历史已释放锁」也纳入索引，既浪费空间，也偏离扫描的 WHERE。
CREATE INDEX IF NOT EXISTS "lock_expires_at_active_idx"
  ON "lock"("expires_at")
  WHERE "released_at" IS NULL;
