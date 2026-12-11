-- 1.5 按人限购的索引支撑（FR-5 / NFR-3）。
-- 计数查询是 `WHERE holder_id = $1 AND released_at IS NULL AND expires_at > $2`；
-- 1.2 建的 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 是座位/场次轴上的偏唯一索引
-- （`(seat_id, released_at)` 只是 schema.prisma 里那条普通非唯一索引，两回事），1.3 建的是
-- `(expires_at) WHERE released_at IS NULL`；三者都以座位或到期时间为轴，对「按 holder 数有效锁」
-- 帮不上忙（1.3 那条条件列不同，不能复用），故另建一条。
--
-- 为什么是偏索引而不是 `(holder_id, expires_at)` 全量索引：已释放的锁是历史账本，只会越积越多、
-- 永远不参与计数；把 `released_at IS NULL` 放进索引条件后，索引里只有「当前可能有效」的那一小撮行，
-- 一次 count 命中的行数直接受 `config.maxLocksPerHolder`（4）约束，与历史体量无关。
-- `expires_at` 的过滤留在索引之外作残差判断：单个 holder 的有效锁至多几条，回表看 expires_at 不值得
-- 再加一列（加了反而要按 expires_at 排序 / 维护更大的索引）。
--
-- 建索引的代价与 1.3 同：Prisma migrate 在事务内执行迁移，**不能**用 `CREATE INDEX CONCURRENTLY`
-- （它不允许在事务块里跑），建索引期间会短暂阻塞 lock 表的写入。单实例、单影院的数据量下可接受。
-- `IF NOT EXISTS` 让「索引已手工补过」的库重复执行本迁移时不报错。
--
-- Prisma schema 无法表达偏索引（与 1.2 的 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`、
-- 1.3 的 `(expires_at) WHERE released_at IS NULL` 同理），因此手写 raw SQL：`schema.prisma` 里
-- **没有**这条索引，Prisma 不知道它的存在。维护提醒：以 schema 为准的命令（如 `prisma db push`）
-- 会把它丢掉；改动 lock 表时必须手工把它带进新迁移，且别退化成 `holder_id` 的全量索引 ——
-- 那会把所有历史已释放锁都纳入索引，既浪费空间，也偏离计数的 WHERE。
CREATE INDEX IF NOT EXISTS "lock_holder_active_idx"
  ON "lock"("holder_id")
  WHERE "released_at" IS NULL;
