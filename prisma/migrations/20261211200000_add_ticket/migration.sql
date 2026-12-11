-- Story 2.2（FR-7 / ADR-4）：票表。支付成功回调在**同一事务**里插一张，此后不再改。
-- 与 "lock" / "order" 同口径：不建外键 —— 账本对座位没有级联删除语义，
-- 座位状态的唯一真相是 seat.status（ADR-3），删场次也不该静默删票。
-- 不存金额：ticket → order.amount_cents 是金额唯一来源（NFR-5），票上冗余一份就有第二个真相。
CREATE TABLE "ticket" (
    "id" SERIAL NOT NULL,
    "order_id" INTEGER NOT NULL,
    "show_id" INTEGER NOT NULL,
    "seat_id" INTEGER NOT NULL,
    "holder_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_pkey" PRIMARY KEY ("id")
);

-- 一单一票：回调幂等（幂等键 = order_id，ADR-4）的物理兜底。
-- 撞 P2002 说明这张订单已出过票，回调按「幂等成功」返回，不产生第二次写入。
-- 这里是**全量**唯一（不是偏索引）：一张订单一辈子只该有一张票，没有「先作废再补开」的合法路径。
CREATE UNIQUE INDEX "ticket_order_id_key" ON "ticket"("order_id");

-- 一座一票：同一座位在**任何**订单下都只能有一张票（超卖的最终闸）。
-- 与 "order" 的 `order_seat_active_idx` 是偏唯一不同：订单关单后座位释放、可以再下再付，
-- 但已经出过一次票的座位不该再出一张 —— 真撞上说明座位被外部改回 available 又卖了一次，
-- 必须让数据库拒绝（service 会把这类 P2002 暴露出来，而不是静默吞掉）。
CREATE UNIQUE INDEX "ticket_seat_id_show_id_key" ON "ticket"("seat_id", "show_id");
