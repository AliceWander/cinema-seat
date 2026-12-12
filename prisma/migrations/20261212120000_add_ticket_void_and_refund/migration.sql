-- Story 3.2（FR-13）：运营强制释放与作废（含退款登记）。
-- 三件事：票获得「失效」这一事实（`voided_at`）、一张票至多一条退款记录、每次运营处置留一行审计。
--
-- 票行的历史一律保留：作废只由 `voided_at` 表达，不做「删除票行」（spec 的 Never）。

-- 1. 票的失效标记。可空、additive：历史票（3.2 之前出的）没有作废这件事，不回填伪造值。
ALTER TABLE "ticket" ADD COLUMN "voided_at" TIMESTAMP(3);

-- 2. 票的唯一性语义从「一座一票」收敛为「一座一**有效**票」。
-- 原 `ticket_seat_id_show_id_key` 是 2.2 建的全量唯一索引（超卖的最终闸）：作废后座位可再次售出，
-- 全量唯一会把「历史作废票 + 新售出的票」误拒。改为偏唯一 `WHERE voided_at IS NULL`。
-- 注意：Prisma 的 `@@unique` 在 PostgreSQL 上是**唯一索引**（不是约束），故这里用 DROP INDEX；
-- 若对端库把它建成约束，等价语句是 `ALTER TABLE "ticket" DROP CONSTRAINT ...`。
DROP INDEX IF EXISTS "ticket_seat_id_show_id_key";

CREATE UNIQUE INDEX "ticket_seat_show_voided_key"
  ON "ticket"("seat_id", "show_id")
  WHERE "voided_at" IS NULL;

-- 3. 退款登记（FR-13：v1 只登记「已登记」，不做真实退款回调、不引入退款状态机）。
-- `ticket_id` 唯一：作废幂等的物理兜底（并发作废同一张票时恰一次写入，另一侧按 P2002 回读）。
-- 金额只来自 `order.amount_cents`（整数分，NFR-5），不重算、不读请求体。
-- 不建外键：与 lock / order / ticket 同口径（账本对座位没有级联语义）。
-- `status` 是单值枚举 `registered`：不引入第二态，因为 v1 没有任何「退款完成」的事实来源。
CREATE TYPE "RefundStatus" AS ENUM ('registered');

CREATE TABLE "refund_record" (
    "id" SERIAL NOT NULL,
    "ticket_id" INTEGER NOT NULL,
    "order_id" INTEGER NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'registered',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_record_pkey" PRIMARY KEY ("id")
);

-- 作废幂等键（spec：`refund_record.ticket_id` 唯一约束兜底）。
CREATE UNIQUE INDEX "refund_record_ticket_id_key" ON "refund_record"("ticket_id");

-- 4. 运营处置审计（FR-13：每一步留痕可追溯）。
-- 只有**实际生效**的操作才写行：幂等重放（`alreadyReleased` / `alreadyVoided`）不落行，
-- 否则「重复点两次」会被误读成两次处置（spec Design Note 6）。
-- 目标 id 按域分开存（座位域 / 订单域），而不是压成字符串：查询与对账都还要按它们过滤。
CREATE TABLE "ops_action_log" (
    "id" SERIAL NOT NULL,
    "action" TEXT NOT NULL,
    "show_id" INTEGER,
    "seat_id" INTEGER,
    "ticket_id" INTEGER,
    "outcome" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_action_log_pkey" PRIMARY KEY ("id")
);

-- 「最近处置了什么」的等值 + 范围条件（运营面板 / 复盘按动作查）。
CREATE INDEX "ops_action_log_action_created_at_idx" ON "ops_action_log"("action", "created_at");
