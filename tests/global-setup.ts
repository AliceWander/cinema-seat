import { execSync } from 'node:child_process';
import { prisma } from '../src/shared/db';
import { config } from '../src/shared/config';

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
  if (
    tables === undefined ||
    tables.seatTable === null ||
    tables.showTable === null ||
    tables.lockTable === null
  ) {
    console.log('[tests] 未检测到完整的 seat/show/lock 表，执行 prisma migrate deploy…');
    execSync('npx prisma migrate deploy', { stdio: 'inherit' });
  }

  await prisma.$disconnect();
}
