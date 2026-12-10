import { createApp } from './app';
import { config } from './shared/config';
import { prisma } from './shared/db';

const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`[api] 已启动：http://localhost:${config.port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`[api] 收到 ${signal}，正在关闭…`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.$disconnect();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
