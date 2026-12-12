import { Prisma } from '../generated/prisma/client';
import type { SeatStatus } from '../generated/prisma/enums';
import { writeOpsAudit } from '../shared/audit';
import { config } from '../shared/config';
import { isRetryableConflict } from '../shared/conflicts';
import { prisma } from '../shared/db';
import {
  concurrentConflict,
  internalError,
  lockNotExpired,
  orderHoldsSeat,
  seatNotFound,
  seatNotLocked,
} from '../shared/errors';
import { releaseLockedSeat } from './seat-release';

/**
 * 运营强制释放（Story 3.2 / FR-13）—— 把一把卡死的座位放回可选。
 *
 * **只处置「卡死」**，不替观众释放还活着的锁：
 * - 座位已是 `available` → 幂等 200 `{ alreadyReleased: true }`，零写入（含零审计）；
 * - 座位是 `sold` → 409 `SEAT_NOT_LOCKED`（已售不归本入口，作废走订单域）；
 * - 座位 `locked` 且存在**未过期**的有效锁（`expires_at > now`）→ 409 `LOCK_NOT_EXPIRED`：
 *   未过期不构成卡死，运营应等扫描器或让观众自行取消；
 * - 座位 `locked` 但被 `pending` / `paid` 订单占着 → 409 `ORDER_HOLDS_SEAT`：订单还活着，
 *   先处置订单；释放座位等于把「有人可能要付钱」的位子卖给下一个人；
 * - 其余（无有效锁 / 有锁但全部已过期）才动手：置账本 `released_at` → 座位 `locked → available`。
 *
 * **顺序不可换**（AGENTS.md / D-049）：先账本后座位，同一事务。反过来会让「座位已可选、
 * 锁仍有效」的半态对下一个请求可见 —— 同一座位出现两个持有者（FR-2 / NFR-1）。
 *
 * **以座位为键，不以锁为键**（Design Note 2）：锁可能根本不存在（种子库与 1.3 遗留的
 * 「`locked` 无账本」），而运营看到的永远是座位图上的那一格。以座位为键同时覆盖「有锁」与
 * 「无锁」两种卡死，且幂等键就是人给的参数，不需要先查 `lock_id`。
 *
 * **并发正确性不靠应用层判重**（Design Note 7）：座位行 `FOR UPDATE` 把同一座位的并发处置排队，
 * 后到者在行锁释放后读到的是**已提交**的新状态（READ COMMITTED），于是自然落到幂等分支；
 * 座位跃迁仍由状态机的条件更新（影响行数 == 1）判定。
 *
 * 订单域的那一问走注入的 `hasOpenOrderOnSeat`（座位域不碰 `order` 表）；它跑在**另一个连接**上，
 * 但下单 / 结算都会先 `SELECT seat ... FOR UPDATE`，本事务持有的座位行锁已经把那条路径挡住。
 */
export interface ForceReleaseInput {
  showId: number;
  seatId: number;
  /** 本次操作的进程时钟：既判「锁是否过期」，也写进账本与审计（同源，不另取时钟）。 */
  now: Date;
}

/** 「该座位是否有未关单订单」—— 由组合根注入订单域的窄列查询。 */
export type HasOpenOrderOnSeat = (showId: number, seatId: number) => Promise<boolean>;

export type ForceReleaseOutcome = { released: true } | { alreadyReleased: true };

/** `FOR UPDATE` 读到的那一行座位（`status::text` 让驱动把枚举列当普通文本返回）。 */
interface LockedSeat {
  id: number;
  showId: number;
  status: SeatStatus;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function forceReleaseSeat(
  input: ForceReleaseInput & { hasOpenOrderOnSeat: HasOpenOrderOnSeat },
): Promise<ForceReleaseOutcome> {
  const { showId, seatId, now, hasOpenOrderOnSeat } = input;

  try {
    return await prisma.$transaction(
      async (tx) => {
        // 与结算同一手法：Prisma 的 `timeout` 不取消已发出的语句，让 PostgreSQL 在预算到点时
        // 取消被行锁阻塞的 `FOR UPDATE`（第三个参数 true = `SET LOCAL`，只对本事务生效）。
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(config.settleStatementTimeoutMs)}, true)`;

        const rows = await tx.$queryRaw<LockedSeat[]>`
          SELECT "id", "show_id" AS "showId", "status"::text AS "status"
          FROM "seat"
          WHERE "id" = ${seatId}
          FOR UPDATE
        `;
        const seat = rows[0];
        // 座位不存在、或存在但属于别的场次：对外一律 404（与锁座 / 取消同口径），零写入。
        if (seat === undefined || seat.showId !== showId) throw seatNotFound(seatId, showId);

        // 1. 已是可选：幂等成功。不写审计 —— 这次调用没有改变任何状态。
        if (seat.status === 'available') return { alreadyReleased: true } satisfies ForceReleaseOutcome;

        // 2. 已售不归本入口：作废 / 退票走订单域（`voidTicket`）。
        if (seat.status !== 'locked') throw seatNotLocked(seat.status);

        // 3. 还有一把未过期的有效锁：不算卡死，拒绝。
        const held = await tx.lock.findFirst({
          where: { seatId, showId, releasedAt: null, expiresAt: { gt: now } },
          select: { id: true },
        });
        if (held !== null) throw lockNotExpired(seatId);

        // 4. 订单还占着座位：先处置订单，不释放座位。
        if (await hasOpenOrderOnSeat(showId, seatId)) throw orderHoldsSeat(seatId);

        // 5. 动手：先账本、后座位（顺序不可换）。`updateMany` 与 `cancelLock` 同款 WHERE，
        //    至多一条命中由偏唯一索引保证；写成「>= 1」是允许库被外部改脏时仍能放开。
        const released = await tx.lock.updateMany({
          where: { seatId, showId, releasedAt: null },
          data: { releasedAt: now },
        });

        // 没有可置位的锁 = 「`locked` 但没有任何有效锁」的卡死形态：只放座位，仍然算生效。
        const freed = await releaseLockedSeat(tx, { seatId, showId });
        if (!freed) {
          // 行锁已保证走到这里时座位仍是 `locked`；跃迁 0 行说明库被外部改脏。整笔回滚，
          // 宁可报可重试冲突，也不留「账本已置 released_at、座位仍锁死」的半态。
          console.warn(
            `[api] 强制释放：座位 ${seatId} 的状态机跃迁未生效（账本已置位 ${released.count} 行），整笔回滚`,
          );
          throw concurrentConflict();
        }

        await writeOpsAudit(tx, {
          action: 'force_release',
          showId,
          seatId,
          outcome: 'applied',
          createdAt: now,
        });

        return { released: true } satisfies ForceReleaseOutcome;
      },
      {
        // 与锁座 / 结算同一组预算（web 端 10s 请求超时之内给出确定答案）。
        maxWait: config.settlePaymentTimeoutMs,
        timeout: config.settlePaymentTimeoutMs,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      // 这里没有任何唯一约束会被本事务触碰；撞上说明库被外部改脏，按内部错误暴露而不是静默成功。
      console.warn('[api] 强制释放撞到唯一约束，疑似外部改库', error);
      throw internalError();
    }
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] forceReleaseSeat 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}
