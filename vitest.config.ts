import { defineConfig } from 'vitest/config';

/**
 * 测试用运营令牌：必须在任何测试模块导入 `src/shared/config.ts` 之前就位 ——
 * `config` 在模块加载期 fail-fast（缺 `OPERATOR_TOKEN` 即抛），晚一步会让整套测试在收集阶段变红。
 *
 * 写在**顶层**而不是 `test.env`：`globalSetup` 在主进程先于测试环境求值，`test.env` 传不到那里。
 * 这里**无条件赋值**（不是 `??=`）：测试恒用这个固定值，既不继承 shell 里 export 的 `OPERATOR_TOKEN`，
 * 也不继承本机 `.env`（dotenv 不覆盖已存在的 env）。否则「令牌错了必须 403」这类字面断言会随
 * 运行环境变红变绿 —— 测试不该随谁的 `.env` 漂移。
 */
process.env.OPERATOR_TOKEN = 'test-operator-token';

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
