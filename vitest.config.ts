import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'node',
    globalSetup: ['tests/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 关掉文件级并行：并发用例（100 个请求抢同一座位）与 P95 用例打同一个库，
    // 并行跑会互相抢行锁与连接池，P95 ≤ 300ms 变得不可复现。
    fileParallelism: false,
  },
});
