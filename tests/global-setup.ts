import { execSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/shared/db';
import { config } from '../src/shared/config';

const MIGRATIONS_DIR = fileURLToPath(new URL('../prisma/migrations', import.meta.url));

/** 磁盘上的迁移目录名（跳过 `migration_lock.toml` 这类文件）。 */
function migrationsOnDisk(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/** 库里已应用（且未被回滚）的迁移名；迁移表本身不存在时返回 null。 */
async function appliedMigrations(): Promise<string[] | null> {
  // 先判表在不在，而不是用 catch 吞掉一切：连不上库 / 权限不足这类错误必须照常抛出，
  // 否则会被当成「缺表」去跑 migrate deploy，把真正的故障伪装成一次部署。
  const [probe] = await prisma.$queryRaw<{ table: string | null }[]>`
    SELECT to_regclass('public._prisma_migrations')::text AS "table"
  `;
  if (probe === undefined || probe.table === null) return null;

  const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
  `;
  return rows.map((row) => row.migration_name);
}

/**
 * 测试前置：必须连真实本机 PostgreSQL（禁止 mock/SQLite 顶替）。
 * 缺 DATABASE_URL 时 src/shared/config.ts 会在导入阶段就抛出（先于本函数），所以这里只需
 * 处理「串存在但库连不上」这一种失败，并且不再让人去怀疑 .env 没配。
 */
export async function setup(): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    console.error(
      `[tests] 数据库不可达：${config.databaseUrl}\n` +
        '请确认本机 PostgreSQL 16 已启动、库已创建，且该连接串可直连（psql 同一串能连上）。',
    );
    throw error;
  }

  const rows = await prisma.$queryRaw<
    { seatTable: string | null; showTable: string | null; lockTable: string | null }[]
  >`
    SELECT to_regclass('public.seat')::text AS "seatTable",
           to_regclass('public.show')::text AS "showTable",
           to_regclass('public.lock')::text AS "lockTable"
  `;
  const tables = rows[0];

  // 半迁移态（有 seat 无 show、或有 seat/show 无 lock）同样要补迁移，
  // 否则测试会以「表不存在」的伪原因失败，而不是自愈。
  const tablesMissing =
    tables === undefined ||
    tables.seatTable === null ||
    tables.showTable === null ||
    tables.lockTable === null;

  // 表齐全也要比对迁移差集：只看「表在不在」的话，已有的库永远停在旧迁移上 ——
  // 1.3 新增的偏索引不会出现在别人的机器上，索引与性能断言就悄悄失真。
  const applied = await appliedMigrations();
  const onDisk = migrationsOnDisk();
  const pending = applied === null ? onDisk : onDisk.filter((name) => !applied.includes(name));

  if (tablesMissing || pending.length > 0) {
    console.log(
      `[tests] 检测到 ${pending.length} 条未应用的迁移${tablesMissing ? '（或缺表）' : ''}，` +
        '执行 prisma migrate deploy…',
    );
    execSync('npx prisma migrate deploy', { stdio: 'inherit' });
  }

  await prisma.$disconnect();
}
