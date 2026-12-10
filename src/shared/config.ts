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
} as const;
