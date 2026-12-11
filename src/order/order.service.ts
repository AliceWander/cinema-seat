import { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';
import { config } from '../shared/config';
import { isRetryableConflict } from '../shared/conflicts';
import { prisma } from '../shared/db';
import {
  concurrentConflict,
  lockExpired,
  noActiveLock,
  orderAlreadyExists,
  seatNotFound,
  seatNotLocked,
  showNotFound,
} from '../shared/errors';

/** 201 的响应体形状（`{ order }`）：只说这张订单，座位图 DTO 不加字段（本故事的 Never）。 */
export interface OrderView {
  id: number;
  showId: number;
  seatId: number;
  status: 'pending';
  /** 整数分（NFR-5），下单时从 `show.price_cents` 定格。 */
  amountCents: number;
  /** 支付窗口截止：接管时刻 + `config.orderPaymentWindowSeconds`（ADR-2）。 */
  expiresAt: string;
}

/**
 * 由持锁座位下单（FR-6 / ADR-2 / ADR-4）：把「我锁住的座位」变成「我要付钱的 pending 订单」。
 *
 * **原子接管**的形状（顺序固定，写死在事务里）：
 * 1. `show` 查询（不存在 → 404 `SHOW_NOT_FOUND`）。金额也在这里取：`show.price_cents` 是票价的
 *    唯一来源，**不接受请求体报价**（否则前端能把 45 元改成 1 元）。
 * 2. `seat` **`FOR UPDATE`**（不存在 / 不属该场次 → 404 `SEAT_NOT_FOUND`）。**这一步不判 `status`**：
 *    座位状态是在第 4 步、「接管成功之后」才校验的。加的是行锁，同一座位的并发下单在这里排队。
 * 3. 账本条件更新：`UPDATE "lock" SET released_at = ? WHERE seat_id=? AND show_id=? AND holder_id=?
 *    AND released_at IS NULL AND expires_at > ?`，**影响行数 == 1 才算拿到这把锁**。
 *    这是接管判据的唯一定义（ADR-1 同口径）：不允许「先查有没有有效锁，再插订单」——
 *    READ COMMITTED 下两个并发事务会双双查到有效锁，然后各插一张订单。
 *    「没有有效锁」（从没锁过 / 已取消 / 锁在别人名下 / 已过期）在这里就 0 行，
 *    因此 FR-6 的「无有效锁 → 400 `NO_ACTIVE_LOCK`」不会被座位状态校验抢在前面。
 * 4. **拿到锁之后**再判座位状态：`status ≠ locked` → 409 `SEAT_NOT_LOCKED`。抛错让整个事务回滚，
 *    第 3 步置位的 `released_at` 一并撤销 —— 账本不留接管痕迹。
 * 5. 插 `pending` 订单，`amountCents` 取第 1 步查到的 show、`expiresAt` = 接管时刻 + 300s。
 *
 * 任一步失败：抛错让整个事务回滚 —— 锁的 `released_at` 一并撤销，不会留下
 * 「锁已接管、订单不存在」（那会让座位既扫不回、也付不了款）。
 *
 * **座位状态本步不动**：`locked` 保留。`locked → sold` 是 2.3（出票）、`locked → available` 是
 * 2.4/2.5（支付失败 / 关单）。接管只换「计时的人」，不换「占用状态」；若这里改成别的状态，
 * 2.3 的 `locked → sold` 就失去起点，2.5 也无从「放回 available」（ADR-2 的原话是
 * 「锁 TTL 让位于订单支付窗口」，不是「座位解锁」）。故这里**不**调用 `transitionSeat`。
 *
 * **为什么状态校验放在接管之后、插单之前。** 脏数据的唯一危险形态是「座位 available/sold，
 * 但仍挂着本人的有效锁」：它在第 3 步会赢下账本、在第 4 步被拒并回滚，所以一样下不出
 * 「座位可选 + 订单待支付」的超卖半态（ADR-3 允许「`FOR UPDATE` 后校验拒绝」）。
 * 而「座位 available 且没有本人有效锁」（典型：刚取消）在第 3 步就是 0 行，走补读 → 400
 * `NO_ACTIVE_LOCK` —— 这正是 FR-6 的口径，若把状态校验提前，这条会被 409 `SEAT_NOT_LOCKED` 盖掉。
 * 座位行锁仍在第 2 步就拿到（并发写座位 / 两个并发下单都在这里排队），校验只是挪到行锁内更靠后的一步。
 * 判据始终是 DB 给的那两行结果（账本影响行数、`FOR UPDATE` 读到的状态），不是应用层的 if-else。
 *
 * **加锁顺序** seat → lock → order，与 `lockSeat`（seat → lock）同向，只与 `cancelLock`
 * （lock → seat）反向；真撞上死锁 / 事务超时（P2034 / P2028 / P2024 / 40P01）按既有口径
 * 映射为可重试的 409 `CONCURRENT_CONFLICT`，原始错误挂在 cause 上并打一条 warn。
 *
 * **不需要 advisory 锁**：本路径不计数、不涉及名额；同一把锁的并发由账本条件更新的行锁串行化，
 * 同一座位的并发由 `FOR UPDATE` 串行化。
 *
 * **时间一律用应用进程时钟** `new Date()`（与 1.2 / 1.3 / 1.5 同源）：`expires_at` 是
 * `TIMESTAMP(3)` 无时区，用 SQL `now()`（timestamptz）比较在东八区会差 8 小时
 * （`deferred-work.md` 已记）。
 *
 * **失败原因的归属（账本 0 行时的补读，顺序写死、测试逐条钉住）**：
 * ① 本人该座位已有 `pending` 订单 → 409 `ORDER_ALREADY_EXISTS`（带 `{ id, status, expiresAt }` 摘要）；
 * ② 本人该座位未释放的锁已过期 → 409 `LOCK_EXPIRED`；
 * ③ 其余（从没锁过 / 已取消 / 锁在别人名下） → 400 `NO_ACTIVE_LOCK`。
 * 补读**只决定失败原因的归属，不参与成功判定** —— 成功永远是「账本影响 1 行」。
 * ① 排在 ② 前面，是因为「同一把锁重复下单」是观众最可能撞上的那条（刷新页面、重复点提交），
 * 而此时那条锁的 `released_at` 已被置位，本就不会命中 ②。
 */
export async function createOrderFromLock(
  showId: number,
  seatId: number,
  holderId: string,
): Promise<OrderView> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // 1. 场次：存在性 + 票价来源（同一事务里取，取到即定格）。
        const show = await tx.show.findUnique({
          where: { id: showId },
          select: { id: true, priceCents: true },
        });
        if (show === null) throw showNotFound(showId);

        // 2. 座位行锁（**只判存在性与归属，不判状态**）。Prisma 没有 `FOR UPDATE` API，故手写 raw SQL
        //    （与 `lockSeat` 用 `$executeRaw` 取 advisory 锁同源）。`status::text` 是为了让驱动
        //    把枚举列当普通文本返回，不依赖它对自定义类型的反序列化能力；状态值留到第 4 步再判。
        const seats = await tx.$queryRaw<{ id: number; showId: number; status: SeatStatus }[]>`
          SELECT "id", "show_id" AS "showId", "status"::text AS "status"
          FROM "seat"
          WHERE "id" = ${seatId}
          FOR UPDATE
        `;
        const seat = seats[0];
        // 座位不存在，或存在却属于别的场次：对外一律 404（不泄漏别场次的座位是否存在）。
        if (seat === undefined || seat.showId !== showId) throw seatNotFound(seatId, showId);

        // 3. 账本接管：本人 + 未释放 + 未过期，影响行数 == 1 才算拿到这把锁（ADR-1）。
        //    `expires_at > takenOverAt` 是「有效锁」的定义（1.5 的限购用同一口径），
        //    过期但扫描器还没回收的锁不允许直接下单 —— 否则观众可以拖到 TTL 之后再来付款。
        //    「没有有效锁」（从没锁过 / 已取消 / 锁在别人名下 / 已过期）在这一步就是 0 行，
        //    所以 FR-6 的「无有效锁 → 400」不会被座位状态校验抢在前面。
        const takenOverAt = new Date();
        const claimed = await tx.lock.updateMany({
          where: { seatId, showId, holderId, releasedAt: null, expiresAt: { gt: takenOverAt } },
          data: { releasedAt: takenOverAt },
        });

        if (claimed.count === 1) {
          // 4. 拿到锁之后才校验座位状态：脏数据（座位被外部改回 available / 已售，却仍挂着本人
          //    有效锁）走到这里才被拒 —— 抛错让事务回滚，第 3 步置位的 `released_at` 一并撤销。
          //    若只更新账本就下单，会产出「座位可选 + 订单待支付」，别人下一毫秒就能锁走 → 超卖。
          if (seat.status !== 'locked') throw seatNotLocked(seat.status);

          // 5. 支付窗口：接管时刻 + 300s。计时权从锁 TTL 移交到这里，扫描器此后不再看这条锁
          //    （它只扫 `released_at IS NULL`）。
          const expiresAt = new Date(
            takenOverAt.getTime() + config.orderPaymentWindowSeconds * 1000,
          );

          try {
            const order = await tx.order.create({
              data: { showId, seatId, holderId, amountCents: show.priceCents, expiresAt },
              select: {
                id: true,
                showId: true,
                seatId: true,
                status: true,
                amountCents: true,
                expiresAt: true,
              },
            });

            return {
              id: order.id,
              showId: order.showId,
              seatId: order.seatId,
              status: 'pending',
              amountCents: order.amountCents,
              expiresAt: order.expiresAt.toISOString(),
            };
          } catch (error) {
            // 物理兜底（偏唯一索引 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'`）被触发：
            // 该座位已有一张活着的订单（库被外部改脏，或历史路径漏判）。抛错让事务回滚 ——
            // 锁的 released_at 一并撤销，账本与订单不会一有一无。
            // 这里**不带**订单摘要：本人账本 0 行意味着没有可复用的本人订单，硬塞一份只会误导前端。
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
              throw orderAlreadyExists();
            }
            throw error;
          }
        }

        // 账本 0 行 = 没拿到锁。下面三步只决定「为什么没拿到」，不改任何数据（事务必然回滚/无写入）。
        const pendingOrder = await tx.order.findFirst({
          where: { seatId, showId, holderId, status: 'pending' },
          select: { id: true, status: true, expiresAt: true },
        });
        if (pendingOrder !== null) throw orderAlreadyExists(pendingOrder);

        const expiredLock = await tx.lock.findFirst({
          where: {
            seatId,
            showId,
            holderId,
            releasedAt: null,
            expiresAt: { lte: takenOverAt },
          },
          select: { id: true },
        });
        if (expiredLock !== null) throw lockExpired(seatId);

        throw noActiveLock(seatId);
      },
      {
        // 与锁座 / 取消同一组预算：都要在 web 端 10s 请求超时之内给出确定答案（maxWait 3s + timeout 5s）。
        // 并发下单时第二个请求会排在座位行锁上，预算太紧会把正常排队误判成失败。
        maxWait: 3_000,
        timeout: 5_000,
        // 判定依赖「对方提交后重新求值 WHERE」：READ COMMITTED 下第二个请求在行锁释放后
        // 重新读取座位行、再让账本条件更新命中 0 行 —— 这正是本故事要的语义。
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] createOrderFromLock 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}
