import { defineConfig } from 'vitest/config';

/**
 * 测试用运营令牌：必须在任何测试模块导入 `src/shared/config.ts` 之前就位 ——
 * `config` 在模块加载期 fail-fast（缺 `OPERATOR_TOKEN` 即抛），晚一步会让整套测试在收集阶段变红。
 *
 * 写在**顶层**而不是 `test.env`：`globalSetup` 在主进程先于测试环境求值，`test.env` 传不到那里。
 * 求值顺序决定了这里赋值**先于** `src/shared/config.ts` 的 `import 'dotenv/config'`，而 dotenv 默认
 * 不覆盖已存在的 env —— 所以本机 `.env` 里的真令牌在测试里**不会**生效，测试恒用这个固定值。这
 * 是有意的：测试不该随谁的 `.env` 变红或变绿。
 */
process.env.OPERATOR_TOKEN ??= 'test-operator-token';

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
