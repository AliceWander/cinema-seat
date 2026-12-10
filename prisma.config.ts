import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// 与运行时「严格」有意不对称：这里是宽容的，运行时（src/shared/config.ts）缺 DATABASE_URL 直接抛。
// 原因：`postinstall` 的 `prisma generate` 跑在 `cp .env` 之前，而生成不需要真库；若此处也用
// prisma/config 的 env()，全新 clone 会在 `npm install` 就失败。宽容只到 generate 为止 ——
// migrate / db seed 仍会自己报「datasource.url 缺失」，那才是需要真实连接串的时刻。
// 本文件因此不承担校验职责，也不回落到任何默认串：undefined 就是 undefined。
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL,
  },
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
});
