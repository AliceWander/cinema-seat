import { createApp } from './app';
import { startLockSweeper, stopLockSweeper } from './seat/lock-sweeper';
import { config } from './shared/config';
import { prisma } from './shared/db';

const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`[api] 已启动：http://localhost:${config.port}`);
});

// 到期锁回收（1.3）：进程内 1s 周期扫描，单实例（ADR-2）。
startLockSweeper();

/**
 * 停扫描器的上限。`stopLockSweeper()` 会等它在途那一轮收尾，而一条已经在跑的事务收不了手 ——
 * 无限等会让「关进程」变成一个可能永不返回的操作。超时就放弃等待，继续关连接。
 */
const STOP_SWEEPER_TIMEOUT_MS = 3_000;

async function stopSweeperWithTimeout(): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STOP_SWEEPER_TIMEOUT_MS);
  });

  // 两个分支都在这里处理掉：超时放弃等待后，`stopping` 仍可能稍后拒绝 —— 不在这里挂 handler，
  // 它会变成未处理拒绝；而一旦它向上抛，后面的 server.close / $disconnect / exit 全被跳过。
  const stopping = stopLockSweeper().then(
    () => true,
    (error: unknown) => {
      console.warn('[api] 停扫描器时出错，继续关闭', error);
      return true;
    },
  );

  try {
    const stopped = await Promise.race([stopping, timeout.then(() => false)]);
    if (!stopped) {
      console.warn(`[api] 扫描器 ${STOP_SWEEPER_TIMEOUT_MS}ms 内未收尾，放弃等待，继续关闭`);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function shutdown(signal: string): Promise<void> {
  console.log(`[api] 收到 ${signal}，正在关闭…`);
  // 先停扫描器并等它在途那一轮收尾，再关连接：否则扫描器可能在 $disconnect 之后
  // 才发起查询，把一个正常的退出变成一堆「连接已关闭」的 warn。
  await stopSweeperWithTimeout();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
