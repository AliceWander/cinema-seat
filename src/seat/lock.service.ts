import { Prisma } from '../generated/prisma/client';
import { config } from '../shared/config';
import { prisma } from '../shared/db';
import { seatNotAvailable, seatNotFound } from '../shared/errors';
import { transitionSeat } from './seat-state';

/** 201 的响应体形状：只说「这把锁」，座位图 DTO 不加字段（见 spec 的 Never）。 */
export interface LockView {
  id: number;
  seatId: number;
  expiresAt: string;
}

/**
 * 锁座（FR-2 / FR-5 / ADR-1）。
 *
 * 互斥**只由数据库判定**，进程内没有任何 Map / mutex：
 * 1. 事务内先经状态机做条件更新 `available → locked`（`transitionSeat`），
 *    影响行数 == 1 作为唯一成功判据。并发第二个请求在该行锁上等待，前一个提交后
 *    READ COMMITTED 重新求值 WHERE → 0 行 → 409。
 * 2. 只有赢家才插锁记录；偏唯一索引 `(seat_id, show_id) WHERE released_at IS NULL` 撞车时
 *    整个事务回滚，不会留下「座位已锁、却没有锁记录」的半态。
 * 3. 0 行之后补读一次 seat 只用于拼 404/409 文案，不参与判定，因此不加 FOR UPDATE。
 *
 * 不做幂等返回：FR-5 明文「已有有效锁时再锁返回冲突」，同一 holder 重复锁同座同样 409。
 */
export async function lockSeat(showId: number, seatId: number, holderId: string): Promise<LockView> {
  return prisma.$transaction(
    async (tx) => {
      const won = await transitionSeat(tx, { seatId, showId, from: 'available', to: 'locked' });

      if (!won) {
        const seat = await tx.seat.findFirst({
          where: { id: seatId },
          select: { showId: true, status: true },
        });

        // 座位不存在，或存在却属于别的场次：对外一律 404，且本次事务未写入任何行。
        if (seat === null || seat.showId !== showId) throw seatNotFound(seatId, showId);

        throw seatNotAvailable(seat.status);
      }

      // TTL 在**赢下跃迁之后**才算：挂在事务外算会把排队等锁的时间算进这 120s，
      // 赢家的实际窗口被侵蚀（并发越大越明显）。
      // 仍用应用时钟（ADR-2：expires_at 是唯一真相源），1.3 的扫描器与 3.1 的剩余时长
      // 以同一个时钟比较，不与库时钟各执一词。
      const expiresAt = new Date(Date.now() + config.lockTtlSeconds * 1000);

      try {
        const lock = await tx.lock.create({
          data: { seatId, showId, holderId, expiresAt },
          select: { id: true, seatId: true, expiresAt: true },
        });

        return { id: lock.id, seatId: lock.seatId, expiresAt: lock.expiresAt.toISOString() };
      } catch (error) {
        // 物理兜底被触发：该座位已有未释放的锁记录（数据不一致，或并发下另一条路径已写入）。
        // 抛错让 Prisma 回滚整个事务，座位状态随跃迁一并撤销。
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw seatNotAvailable('locked');
        }
        throw error;
      }
    },
    {
      // 100 并发抢同一座位时，没抢到的请求会排在行锁后面。这里刻意压在 web 端 10s 请求超时之内
      // （maxWait 3s + timeout 5s = 最坏 8s）：否则会出现「页面报超时，锁其实已提交」的假失败。
      maxWait: 3_000,
      timeout: 5_000,
      // 显式声明：判定依赖「对方提交后重新求值 WHERE」，这正是 READ COMMITTED 的语义。
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    },
  );
}
