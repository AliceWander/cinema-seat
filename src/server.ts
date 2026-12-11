import type { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp } from './app';
import { startOrderSweeper, stopOrderSweeper } from './order/order-sweeper';
import { startLockSweeper, stopLockSweeper } from './seat/lock-sweeper';
import { config } from './shared/config';
import { prisma } from './shared/db';

const app = createApp();

/**
 * 停扫描器 / 关 HTTP 连接的上限。两者都可能被「一条迟迟拿不到连接的扫描查询」或「在途的 HTTP 请求」拖住，
 * 无限等会让「关进程」变成一个可能永不返回的操作。超时就告警并继续。
 */
const STOP_SWEEPER_TIMEOUT_MS = 3_000;
const CLOSE_SERVER_TIMEOUT_MS = 3_000;

let server: Server | null = null;

/** 超时返回 null。 */
async function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 停两个扫描器（1.3 的到期回收 + 2.5 的超时关单），最多等 `STOP_SWEEPER_TIMEOUT_MS`。
 *
 * 两者**并行**等：上限是「一次关停最多 3s」，不是「每个扫描器 3s」（串行会让最坏值翻倍）。
 * 任一拒绝都就地处理掉：一旦它向上抛，后面的 close / $disconnect 全被跳过；
 * 而超时放弃等待后，这些 promise 仍可能稍后拒绝 —— 不挂 handler 会变成未处理拒绝。
 */
async function stopSweepersWithTimeout(): Promise<void> {
  const swallow =
    (name: string) =>
    (error: unknown): true => {
      console.warn(`[api] 停${name}时出错，继续关闭`, error);
      return true;
    };

  const stopping = Promise.all([
    stopLockSweeper().then(() => true, swallow('回收扫描器')),
    stopOrderSweeper().then(() => true, swallow('关单扫描器')),
  ]).then(() => true);

  const stopped = await raceWithTimeout(stopping, STOP_SWEEPER_TIMEOUT_MS);
  if (stopped === null) {
    console.warn(
      `[api] 扫描器 ${STOP_SWEEPER_TIMEOUT_MS}ms 内未收尾，放弃等待，继续关闭`,
    );
  }
}

/**
 * 关 HTTP 连接，最多等 `CLOSE_SERVER_TIMEOUT_MS`；超时就强制断开剩余连接。
 *
 * 导出只为让测试能在进程内用真实 server 与一条在途请求走到「强制断开」分支：
 * 子进程用例在 Windows 上收不到真正的 SIGTERM（kill 即强杀），走不到这里。
 */
export async function closeServerWithTimeout(target: Server): Promise<void> {
  const closed = await raceWithTimeout(
    new Promise<true>((resolve) => target.close(() => resolve(true))),
    CLOSE_SERVER_TIMEOUT_MS,
  );
  if (closed === null) {
    console.warn(
      `[api] HTTP 连接 ${CLOSE_SERVER_TIMEOUT_MS}ms 内未关闭（keep-alive 未断），强制断开`,
    );
    target.closeAllConnections();
  }
}

let shutdownPromise: Promise<void> | null = null;

async function runShutdown(signal: string): Promise<void> {
  console.log(`[api] 收到 ${signal}，正在关闭…`);

  // 顺序有意义：先停扫描器（并等它们在途那一轮收尾），再关连接、断开数据库。
  // 换序会在 $disconnect 之后还有扫描器查询，把正常退出变成一堆「连接已关闭」的 warn。
  await stopSweepersWithTimeout();
  if (server !== null) await closeServerWithTimeout(server);
  // 断连失败不能让 shutdown() 以拒绝收场：信号处理处只 `void` 了它，未处理的拒绝会让进程
  // 以非 0 码崩溃，而且后面的 process.exit(0) 不再执行。记一条 warn 后照常走完退出流程。
  try {
    await prisma.$disconnect();
  } catch (error) {
    console.warn('[api] 断开数据库连接时出错，继续退出', error);
  }

  // 只有作为入口脚本运行时才强制退出；被测试 import 时 shutdown() 必须正常返回。
  if (isEntryPoint) process.exit(0);
}

/**
 * 优雅关闭：停扫描器 → 关 HTTP → 断开数据库。可被测试直接调用。
 *
 * 幂等覆盖「关闭过程中重复收到信号」：并发重复调用共享同一次关闭，`SIGINT` 连按不会
 * 重复执行关停步骤。上一次关停结束后再调用会重新走一遍（此时各步都是无害的空操作）。
 */
export function shutdown(signal: string): Promise<void> {
  if (shutdownPromise !== null) {
    console.log(`[api] 已在关闭中，忽略重复的 ${signal}`);
    return shutdownPromise;
  }

  shutdownPromise = runShutdown(signal).finally(() => {
    shutdownPromise = null;
  });
  return shutdownPromise;
}

/** 只有直接 `tsx src/server.ts` 时才是入口；被 import（测试）时不得有监听等副作用。 */
const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  server = app.listen(config.port, () => {
    console.log(`[api] 已启动：http://localhost:${config.port}`);
  });

  // 到期锁回收（1.3）：进程内 1s 周期扫描，单实例（ADR-2）。
  startLockSweeper();
  // 订单超时关单（2.5）：同一周期、同一批大小与预算，选取集合是 `pending AND expires_at <= now`。
  startOrderSweeper();

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}
