import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// 不用 prisma/config 的 env()：缺 .env 时它会抛错，而 postinstall 的 `prisma generate` 早于 `cp .env`，
// 生成不需要真库，所以这里只做「有就用、没有就留给 migrate 报错」。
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
