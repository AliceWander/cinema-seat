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

async function shutdown(signal: string): Promise<void> {
  console.log(`[api] 收到 ${signal}，正在关闭…`);
  // 先停扫描器并等它在途那一轮收尾，再关连接：否则扫描器可能在 $disconnect 之后
  // 才发起查询，把一个正常的退出变成一堆「连接已关闭」的 warn。
  await stopLockSweeper();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
