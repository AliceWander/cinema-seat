-- Story 2.6（FR-11）：票表按持票人查的索引。
-- 2.2 建表时只有两道唯一索引（order_id、seat_id+show_id），都按「这一单 / 这一座」定位；
-- 「我的票」走的是 `WHERE holder_id = ?`，没有索引就是全表扫 —— 越到后期越疼。
-- 普通索引而非唯一：一个人在同一场次可以持有多张票（不同座位）。
CREATE INDEX "ticket_holder_id_idx" ON "ticket"("holder_id");
