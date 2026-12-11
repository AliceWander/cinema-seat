import 'dotenv/config';

const DEFAULT_PORT = 3000;

function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT 配置非法：${raw}`);
  }
  return port;
}

/**
 * 连接串必须由 .env 的 DATABASE_URL 提供，不设默认值。
 * 设默认值意味着「变量名拼错 / .env 不存在」时仍能连上某个本机库 —— 一旦有写路径，
 * 就是往错误的库写数据且无人察觉。宁可启动即失败。
 */
export function resolveDatabaseUrl(raw: string | undefined): string {
  const url = raw?.trim();
  if (url === undefined || url === '') {
    throw new Error(
      'DATABASE_URL 未配置：请先执行 `cp .env.example .env`（Windows 用 `copy .env.example .env`），' +
        '确认连接串指向本机 PostgreSQL 16 后，再重启服务或测试。',
    );
  }
  return url;
}

/** 端口、数据库连接串等集中于此，禁止散落魔数（AGENTS.md / ADR-2）。 */
export const config = {
  port: resolvePort(process.env.PORT),
  databaseUrl: resolveDatabaseUrl(process.env.DATABASE_URL),
  /**
   * 锁 TTL（秒）：锁能活多久。ADR-2 定死 120，不做环境变量可调。
   * 注意与「回收时延」是两件事：到期后座位多久回到可选，由扫描周期决定（1.3，周期 1s，
   * 约束「TTL + 一个扫描周期 ≤ 5s」是 NFR-2 的回收指标，不是这个值的指标）。
   */
  lockTtlSeconds: 120,
  /**
   * 回收扫描周期（毫秒）：**与上面的 TTL 是两件事** —— TTL 决定「锁能活多久」，
   * 这个值决定「到期后多久被扫到」。NFR-2 的「到期点 + 一个扫描周期内回到可选」
   * 由它负责；ADR-2 定死 1s，不做环境变量可调。
   */
  lockSweepIntervalMs: 1000,
  /**
   * 回收的**单批**大小：一轮会在 `lockSweepIntervalMs` 内反复取批直到排空，
   * 批大小只决定「每批查多少行」，不决定轮长（轮长由上面的周期封顶）。
   */
  lockSweepBatchSize: 100,
  /**
   * 回收单条的事务预算（毫秒），同时用作 `maxWait` 与 `timeout`：最坏一条 ≈ 2 × 该值。
   * 取 500 → 最坏一条 1s，既在 NFR-2 的 5s 回收上限内，也短于关停时对扫描器的 3s 停等上限。
   */
  lockSweepReleaseTimeoutMs: 500,
  /**
   * 回收失败/跳过的锁的跨轮退避（毫秒）：到期回收是后台任务，坏行不该每拍重试一次。
   * 只作用于「这一条已经失败」的调度，**不改变正常锁的时效**（正常锁仍在一个扫描周期内回收）。
   */
  lockSweepRetryBackoffMs: 30_000,
} as const;
