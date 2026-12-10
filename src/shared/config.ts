import 'dotenv/config';

/** 本机 PostgreSQL 16 默认连接串（见 .env.example）；库不可达时直接失败，不用 mock/SQLite 顶替。 */
const DEFAULT_DATABASE_URL =
  'postgresql://postgres:postgres@localhost:5432/cinema_seat?schema=public';

const DEFAULT_PORT = 3000;

function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT 配置非法：${raw}`);
  }
  return port;
}

/** 端口、数据库连接串等集中于此，禁止散落魔数（AGENTS.md / ADR-2）。 */
export const config = {
  port: resolvePort(process.env.PORT),
  databaseUrl: process.env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL,
} as const;
