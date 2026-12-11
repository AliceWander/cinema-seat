import { config } from '../shared/config';
import { prisma } from '../shared/db';

/**
 * 持锁账本的只读出口（Story 3.1 新增）。
 *
 * 为什么单独一个文件而不是塞进 `lock.service.ts`：`lock.service.ts` 是锁座 / 取消的写路径
 * （状态机 + 条件更新），运营域的监控只读、不写，也不该让运营接口碰得住写路径的私有实现。
 * 表所有权仍是座位域（AGENTS.md：每张表只有一个 owner 模块），运营域只经组合根注入这里的函数取数。
 */

/**
 * 一把未释放的锁的行形状。
 *
 * 字段集就是 `lock` 表真实存在的列：`lock` 没有 `created_at`（3.1 的规格已裁定列表不下发
 * 「持有时长」，那需要新增列 + 新迁移，属 3.2）。`releasedAt` 不回传 —— 这组行的
 * `released_at` 恒为 NULL，回传一个全是 null 的字段只会让调用方以为它有意义。
 */
export interface ActiveLockRow {
  id: number;
  seatId: number;
  showId: number;
  holderId: string;
  expiresAt: Date;
}

/**
 * 全部未释放的锁（`released_at IS NULL`），按 `expires_at` 升序。
 *
 * 排序 `[{ expiresAt: 'asc' }, { id: 'asc' }]`：最先过期的排最前（最可能卡死的排在列表顶部），
 * `id` 是同毫秒的稳定兜底 —— 否则两次请求的行序可能互换，运营看到的「第几把」会漂。
 *
 * `now` 不参与 `WHERE`：过期与否由调用方按**同一份进程时间**判定（`expired` 布尔在 ops 域算），
 * 所以这里不传时间条件；签名保留 `now` 是为了让「一次请求只取一个当前时刻」在调用点可见。
 *
 * 索引：`released_at IS NULL` 的过滤走 `lock_expires_at_active_idx`（`(expires_at) WHERE
 * released_at IS NULL`），`ORDER BY expires_at` 也命中同一条索引，不需要额外排序。
 */
export async function listActiveLocks(_now: Date): Promise<ActiveLockRow[]> {
  return prisma.lock.findMany({
    where: { releasedAt: null },
    select: { id: true, seatId: true, showId: true, holderId: true, expiresAt: true },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
  });
}

/**
 * 「已过期仍未回收」的锁数（`/health` 判据③的唯一数据源）。
 *
 * 谓词与回收扫描器一致，但多留 **2 个扫描周期**的容差：扫描周期 1s，每把锁正常到期后都会在表里
 * 存活 ≤1s，没有容差的话健康系统会跟着每把锁到期周期性抖动成 503（3.1 规格的建议 2）。
 *
 * 用 `count` 不取行：只需要「有没有」，区间过滤命中 `lock_expires_at_active_idx`。
 * 时间用应用进程时钟（`now`），**不用 SQL `now()`** —— `expires_at` 是 `TIMESTAMP(3)` 无时区，
 * SQL `now()` 是 timestamptz，混用在东八区会差 8 小时（1.3 全程用进程时间的同一理由）。
 */
export async function countStaleExpiredLocks(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - 2 * config.lockSweepIntervalMs);

  return prisma.lock.count({
    where: { releasedAt: null, expiresAt: { lte: cutoff } },
  });
}
