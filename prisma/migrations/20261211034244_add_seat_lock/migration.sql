-- CreateTable
CREATE TABLE "lock" (
    "id" SERIAL NOT NULL,
    "seat_id" INTEGER NOT NULL,
    "show_id" INTEGER NOT NULL,
    "holder_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "released_at" TIMESTAMP(3),

    CONSTRAINT "lock_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lock_seat_id_released_at_idx" ON "lock"("seat_id", "released_at");

-- 有效持锁的唯一性物理兜底（ADR-1 / NFR-1）：同一座位同一场次至多一条未释放的锁。
-- Prisma schema 无法声明偏唯一索引（只能声明普通 @@unique），故此处手写 raw SQL。
-- 维护提醒：Prisma 不会在 schema.prisma 里知道它，也不会把它抹掉（drift 比对的是迁移历史与库）；
-- 但改动 lock 表时务必手工把它带进新迁移，且**不要**降级成全量唯一索引 ——
-- 否则「历史已释放锁 + 一条有效锁」会被误拒。
CREATE UNIQUE INDEX "lock_seat_id_show_id_active_key"
  ON "lock"("seat_id", "show_id")
  WHERE "released_at" IS NULL;
