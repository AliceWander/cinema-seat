-- Story 2.1（FR-6 / ADR-2）：由持锁座位下单。
-- 两件事：给场次补一个票价（此前全仓没有价格字段），再建订单表。

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('pending', 'paid', 'closed');

-- 单场统一票价（NFR-5：整数分，禁止浮点）。默认 4500 = 45.00 元。
-- 走 DEFAULT 而不是先加可空列再回填：本库已有种子场次，加 NOT NULL 列必须给存量行一个值。
-- 约定仍然要求 seed 显式写价（`prisma/seed.ts`），DEFAULT 只兜存量行与测试夹具。
ALTER TABLE "show" ADD COLUMN "price_cents" INTEGER NOT NULL DEFAULT 4500;

-- CreateTable
-- 表名 "order" 是 SQL 保留字：本文件与任何裸 SQL（含 `tests/order-create.test.ts` 的形状断言）
-- 引用它都必须带双引号，否则解析器会把它当成 ORDER BY 的开头。
-- 与 "lock" 同口径：不建外键 —— 订单是账本，座位状态的唯一真相是 seat.status（ADR-3），
-- 账本对座位没有级联删除语义，删场次也不该静默删掉订单。
CREATE TABLE "order" (
    "id" SERIAL NOT NULL,
    "show_id" INTEGER NOT NULL,
    "seat_id" INTEGER NOT NULL,
    "holder_id" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'pending',
    "amount_cents" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_pkey" PRIMARY KEY ("id")
);

-- 补读「本人该座位是否已有 pending 订单」的形状（下单失败时的判定链第二段），
-- 也是 Story 2.6 按人查订单的等值条件。
CREATE INDEX "order_holder_id_status_idx" ON "order"("holder_id", "status");

-- Story 2.5 关单扫描的等值 + 范围条件：`status = 'pending' AND expires_at <= $1`。
CREATE INDEX "order_status_expires_at_idx" ON "order"("status", "expires_at");

-- 「一个座位至多一条活着的订单」的物理兜底（ADR-4 / NFR-1），与锁定偏唯一索引同构：
-- 活着的订单 = `pending` / `paid`；关单（closed）后座位释放、重新锁座、再下单是合法路径，
-- 所以**不能**写成全表唯一（那会把「历史已关单 + 一条新订单」误拒）。
-- Prisma schema 无法声明偏唯一索引（只能声明普通 @@unique），故此处手写 raw SQL。
-- 维护提醒：`schema.prisma` 里**没有**这条索引，`prisma db push` 会按 schema 重建索引把它丢掉；
-- 改动 order 表时务必手工把它带进新迁移，且不要降级成全量唯一索引。
-- 正常路径下单本不会撞它（同一把锁只有一个请求能影响 1 行），它是库被外部改脏时的最后一道闸；
-- 真被触发时 service 映射为 409 ORDER_ALREADY_EXISTS 并回滚整个事务（锁的 released_at 一并撤销）。
CREATE UNIQUE INDEX "order_seat_active_idx"
  ON "order"("seat_id", "show_id")
  WHERE "status" <> 'closed';
