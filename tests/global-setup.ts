import { execSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/shared/db';
import { config } from '../src/shared/config';

const MIGRATIONS_DIR = fileURLToPath(new URL('../prisma/migrations', import.meta.url));

/** 1.3 的到期扫描偏索引。它只写在迁移 SQL 里（schema.prisma 看不到），必须显式校验。 */
const REQUIRED_INDEX = 'lock_expires_at_active_idx';

/** 磁盘上的迁移目录名（跳过 `migration_lock.toml` 这类文件）。 */
function migrationsOnDisk(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

type MigrationState =
  /** 迁移表不存在：库是 `prisma db push` 建的，`migrate deploy` 会报 P3005。 */
  | { kind: 'no-history' }
  /** 有失败的迁移记录（`finished_at IS NULL`）：`migrate deploy` 会报 P3009 并整段卡住。 */
  | { kind: 'failed'; names: string[] }
  /** 迁移表正常，返回已应用（且未回滚）的迁移名。 */
  | { kind: 'ok'; applied: string[] };

/**
 * 读取迁移表状态。先判表在不在，而不是用 catch 吞掉一切：连不上库 / 权限不足这类错误必须照常
 * 抛出，否则会被当成「缺表」去跑 migrate deploy，把真正的故障伪装成一次部署。
 */
async function migrationState(): Promise<MigrationState> {
  const [probe] = await prisma.$queryRaw<{ table: string | null }[]>`
    SELECT to_regclass('public._prisma_migrations')::text AS "table"
  `;
  if (probe === undefined || probe.table === null) return { kind: 'no-history' };

  const failed = await prisma.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM _prisma_migrations
    WHERE finished_at IS NULL AND rolled_back_at IS NULL
  `;
  if (failed.length > 0) {
    return { kind: 'failed', names: failed.map((row) => row.migration_name) };
  }

  const applied = await prisma.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
  `;
  return { kind: 'ok', applied: applied.map((row) => row.migration_name) };
}

/** 偏索引是否真的在库里（`db push` 会按 schema 重建索引，把它悄悄删掉）。 */
async function hasRequiredIndex(): Promise<boolean> {
  // 查 pg_indexes 而不是 to_regclass：后者按「关系名」匹配，同名表/视图也会命中，
  // 这里要确认的是一条真正的索引。
  const rows = await prisma.$queryRaw<{ indexname: string }[]>`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = ${REQUIRED_INDEX}
  `;
  return rows.length > 0;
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
  const state = await migrationState();
  const onDisk = migrationsOnDisk();

  // 有表却没有迁移历史，才是 `db push` 建的库：直接 deploy 会是 P3005，必须先把现有结构「认领」成基线。
  // 全新空库同样没有迁移表，但 `migrate deploy` 在空库上可以直接建表，所以照常往下走，
  // 让「缺失表时自动补迁移」对刚 createdb 出来的空库也成立。
  if (state.kind === 'no-history' && !tablesMissing) {
    throw new Error(
      '[tests] 库里没有迁移历史（_prisma_migrations 不存在），无法执行 migrate deploy（P3005）。\n' +
        '该库很可能是 `prisma db push` 建的。请二选一：\n' +
        '  a) 换成用迁移建的库（推荐）：创建空库后执行 `npm run db:migrate`；\n' +
        '  b) 就地认领（会清空该库数据）：`npx prisma migrate reset --force`。',
    );
  }

  // 失败迁移会让后续每条 deploy 都报 P3009，且不会自行恢复，必须人工 resolve。
  if (state.kind === 'failed') {
    throw new Error(
      `[tests] 存在未完成的迁移：${state.names.join(', ')}（P3009）。\n` +
        '请先排查失败原因，然后执行：\n' +
        state.names.map((name) => `  npx prisma migrate resolve --rolled-back ${name}`).join('\n') +
        '\n修好迁移 SQL 后重新跑测试即可（本文件会再次 deploy）。',
    );
  }

  // 全新空库没有迁移记录，磁盘上的每一条迁移都是待应用。
  const applied = state.kind === 'ok' ? state.applied : [];
  const pending = onDisk.filter((name) => !applied.includes(name));
  if (tablesMissing || pending.length > 0) {
    console.log(
      `[tests] 检测到 ${pending.length} 条未应用的迁移${tablesMissing ? '（或缺表）' : ''}，` +
        '执行 prisma migrate deploy…',
    );
    execSync('npx prisma migrate deploy', { stdio: 'inherit' });
  }

  // 差集为空也不代表索引在：`db push` 会把偏索引按 schema 重建掉，而迁移名早已记录在案。
  // 这里再查一次，缺了就明确报错 —— 否则索引断言会以「索引不存在」的形式在某个用例里偶然暴露。
  if (!(await hasRequiredIndex())) {
    throw new Error(
      `[tests] 迁移记录齐全，但偏索引 ${REQUIRED_INDEX} 不存在。\n` +
        '多半是有人跑过 `prisma db push`，它按 schema.prisma 重建索引时把只写在迁移 SQL 里的索引删掉了。\n' +
        '恢复方式（任选）：\n' +
        `  a) psql -c 'CREATE INDEX IF NOT EXISTS "${REQUIRED_INDEX}" ON "lock"("expires_at") WHERE "released_at" IS NULL';\n` +
        '  b) `npx prisma migrate reset --force` 后重跑测试（会清空数据）。',
    );
  }

  await prisma.$disconnect();
}
