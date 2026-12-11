import type { ActiveLockRow } from '../seat/lock.queries';

/**
 * 持锁监控列表的视图组装（Story 3.1 / FR-12）。
 *
 * 这里**只做纯计算**，一个 ORM 都不碰：行由座位域的 `listActiveLocks` 取（组合根注入），
 * `remainingSeconds` / `expired` 由服务端按应用进程时间算好再下发 —— 客户端不算，否则
 * 「浏览器时钟偏了 5 分钟」就会被显示成「这把锁已卡死」。
 */

/** 列表项：字段集由规格的 I/O 矩阵行 1 冻结（无 `createdAt`、无 `releasedAt`）。 */
export interface ActiveLockView {
  id: number;
  showId: number;
  seatId: number;
  holderId: string;
  /** ISO 字符串（与其它 DTO 同口径，不把 `Date` 交给 `JSON.stringify` 的默认格式）。 */
  expiresAt: string;
  /** 距到期的整秒数；已过期时为 0 或负数（照实给，不钳到 0）。 */
  remainingSeconds: number;
  /** `expires_at <= now`（服务端判）。扫描器正常时这种行存活 ≤1s，长期存在即「卡死」的可见形态。 */
  expired: boolean;
}

export interface ActiveLockList {
  total: number;
  locks: ActiveLockView[];
}

/**
 * 剩余秒数（Design Note 7 的公式）。
 *
 * 裸 `Math.floor` 会把「还剩 500ms」算成 `0` 而 `expired=false` —— 违反「未过期 ⇒
 * `remainingSeconds > 0`」的矩阵行 4。所以未过期一侧向下取整后**至少给 1**；
 * 已过期一侧 `Math.ceil` 让 -0.4s 显示 0、-1.4s 显示 -1，照实不给假精度。
 */
function remainingSecondsOf(expiresAt: Date, now: Date): number {
  const seconds = (expiresAt.getTime() - now.getTime()) / 1000;
  return seconds <= 0 ? Math.ceil(seconds) : Math.max(1, Math.floor(seconds));
}

/** 行 → 视图。`now` 由路由取一次并同时用于 `expired` 与 `remainingSeconds`，两者不会互相矛盾。 */
export function toActiveLockList(rows: readonly ActiveLockRow[], now: Date): ActiveLockList {
  return {
    total: rows.length,
    locks: rows.map((row) => ({
      id: row.id,
      showId: row.showId,
      seatId: row.seatId,
      holderId: row.holderId,
      expiresAt: row.expiresAt.toISOString(),
      remainingSeconds: remainingSecondsOf(row.expiresAt, now),
      expired: row.expiresAt.getTime() <= now.getTime(),
    })),
  };
}
