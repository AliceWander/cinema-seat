import 'dotenv/config';

const DEFAULT_PORT = 3000;

function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT 配置非法：${raw}`);
  }
  return port;
}

/**
 * 连接串必须由 .env 的 DATABASE_URL 提供，不设默认值。
 * 设默认值意味着「变量名拼错 / .env 不存在」时仍能连上某个本机库 —— 一旦有写路径，
 * 就是往错误的库写数据且无人察觉。宁可启动即失败。
 */
export function resolveDatabaseUrl(raw: string | undefined): string {
  const url = raw?.trim();
  if (url === undefined || url === '') {
    throw new Error(
      'DATABASE_URL 未配置：请先执行 `cp .env.example .env`（Windows 用 `copy .env.example .env`），' +
        '确认连接串指向本机 PostgreSQL 16 后，再重启服务或测试。',
    );
  }
  return url;
}

/**
 * 运营令牌必须由 .env 的 OPERATOR_TOKEN 提供，不设默认值 —— 与 `resolveDatabaseUrl` 同款 fail-fast。
 *
 * 这里**不生成随机令牌**：那样「忘了配」会表现成「所有运营请求 403」，让配置错误看起来像代码故障。
 * 导入即抛错，文案带可执行命令；令牌本身不进库、不落日志、不进响应体。
 *
 * 除「非空」外还要校验**形状**：令牌要原样放进 `X-Operator-Token` 请求头，而 HTTP 头只接受
 * 可打印 ASCII（`\x21-\x7E`，不含空格）。含 CR/LF、中文、emoji 或过短（<16）的值会让
 * 「启动成功但运营请求恒 403」—— 那一刻既没有报错也没有线索，比启动失败难查得多。
 */
const OPERATOR_TOKEN_PATTERN = /^[\x21-\x7E]{16,}$/;

export function resolveOperatorToken(raw: string | undefined): string {
  const token = raw?.trim();
  if (token === undefined || token === '') {
    throw new Error(
      'OPERATOR_TOKEN 未配置：请先执行 `cp .env.example .env`（Windows 用 `copy .env.example .env`），' +
        '为 OPERATOR_TOKEN 生成一个令牌（`node -e "console.log(crypto.randomUUID())"`）并填入，' +
        '再重启服务或测试。',
    );
  }

  // 长度下限也在正则里（`{16,}`）：两件事同一条判据，避免「改了一处忘了另一处」。
  if (!OPERATOR_TOKEN_PATTERN.test(token)) {
    throw new Error(
      'OPERATOR_TOKEN 形状非法：令牌要能原样放进 HTTP 头 `X-Operator-Token`，' +
        '因此必须全部是可打印 ASCII（不含空格、换行、中文）且长度不少于 16。' +
        '请重新生成一个，例如 `node -e "console.log(crypto.randomUUID())"`，再重启服务或测试。',
    );
  }
  return token;
}

/** 端口、数据库连接串、运营令牌等集中于此，禁止散落魔数（AGENTS.md / ADR-2）。 */
export const config = {
  port: resolvePort(process.env.PORT),
  databaseUrl: resolveDatabaseUrl(process.env.DATABASE_URL),
  /**
   * 运营接口（`GET /api/ops/locks`）的静态令牌：请求头 `X-Operator-Token` 必须与它**全等**。
   *
   * 3.1 的裁定是「单运营账号 = 一个静态令牌」（3.2 的强制回收复用同一道闸）：观众身份走
   * `X-Client-Id` 且不防伪造，运营视角必须另立一套，否则清掉 localStorage 换个 id 就能看到全量持锁。
   */
  operatorToken: resolveOperatorToken(process.env.OPERATOR_TOKEN),
  /**
   * 锁 TTL（秒）：锁能活多久。ADR-2 定死 120，不做环境变量可调。
   * 注意与「回收时延」是两件事：到期后座位多久回到可选，由扫描周期决定（1.3，周期 1s，
   * 约束「TTL + 一个扫描周期 ≤ 5s」是 NFR-2 的回收指标，不是这个值的指标）。
   */
  lockTtlSeconds: 120,
  /**
   * 同一 holder 同时可持的有效锁上限（FR-5：上限 4，第 5 个 409）。AGENTS.md 点名的四个魔数之一，
   * 禁止散落到 service / 测试字面量里（测试另用本值断言，见 tests/config.test.ts）。
   * 「有效锁」= 未释放且未到期；已取消、已到期未回收的锁都不占名额（1.5 的计数口径）。
   */
  maxLocksPerHolder: 4,
  /**
   * 订单支付窗口（秒，FR-10 / ADR-2：定死 300，不做环境变量可调）。
   *
   * 「接管时刻 + 本值 = 订单 `expires_at`」，与锁 TTL 是**两套窗口的移交**而不是叠加：
   * 下单那一刻锁的 `released_at` 置位，计时权从 `lock.expires_at`（120s）交给订单的支付窗口（300s），
   * 回收扫描器此后不再看这条锁（见 ADR-2 与 `src/seat/lock-sweeper.ts`）。
   * 时间一律用应用进程时钟 `new Date()`，与写 `expires_at` 同源；不用 SQL `now()`（列无时区，会差 8 小时）。
   */
  orderPaymentWindowSeconds: 300,
  /**
   * 支付结算（`POST /api/payments/callback` 与 mock 网关）的单事务预算（毫秒）。
   *
   * 与 `lockSweepReleaseTimeoutMs` 同口径，同时用作三处：等待连接的 `maxWait`、事务 `timeout`、
   * 以及事务内由 PostgreSQL 执行的 `statement_timeout`。**只有后者能真正中止一条语句**：
   * Prisma 的 `timeout` 不会取消已经发出的语句，被行锁阻塞的 `SELECT ... FOR UPDATE`
   * 会一直等到行锁释放，把连接与 web 端的 10s 请求预算一起耗掉（实测见
   * `lockSweepReleaseTimeoutMs` 的注释）。取 5s 是 web 端 10s 的一半，留出回滚与回包。
   *
   * 被取消的语句以 SQLSTATE 57014 返回，由 `src/shared/conflicts.ts` 识别为可重试冲突 → 409。
   */
  settlePaymentTimeoutMs: 5_000,
  /**
   * 结算事务内由 PostgreSQL 执行的 `statement_timeout`（毫秒）。
   *
   * **必须严格小于 `settlePaymentTimeoutMs`**：两者相等时谁先到期是竞态，实测 Prisma 侧先赢
   * （P2028 事务超时），`statement_timeout` 就形同虚设 —— 它唯一的价值是「取消语句」而不是
   * 「拒绝提交」，只有它先到，被行锁阻塞的 `FOR UPDATE` 才会被数据库真正中止。
   * 留 1s 差值：取消 → 回滚 → 回 409 的收尾时间。
   */
  settleStatementTimeoutMs: 4_000,
  /**
   * 回收扫描周期（毫秒）：**与 `lockTtlSeconds` 是两件事** —— TTL 决定「锁能活多久」，
   * 这个值决定「到期后多久被扫到」。NFR-2 的「到期点 + 一个扫描周期内回到可选」
   * 由它负责；ADR-2 定死 1s，不做环境变量可调。
   */
  lockSweepIntervalMs: 1000,
  /**
   * 回收的**单批**大小：一轮会在 `lockSweepIntervalMs` 内反复取批直到排空，
   * 批大小只决定「每批查多少行」，不决定轮长（轮长由上面的周期封顶）。
   */
  lockSweepBatchSize: 100,
  /**
   * 回收单条的事务预算（毫秒），同时用作三处：等待连接的 `maxWait`、事务 `timeout`、
   * 以及事务内由 PostgreSQL 执行的 `statement_timeout`。
   *
   * 只有 `statement_timeout` 能真正卡住时长：Prisma 的 `timeout` 不会取消已经发出的语句，
   * 被行锁阻塞的更新会一直等到行锁释放（实测 2527ms 才返回）。所以单条回收的上界是
   * 「每条语句至多 500ms」，一条事务最多三条语句，最坏约 1.5s；被阻塞的语句在 500ms 被取消，
   * 该条计入失败并在下一拍按退避重试。整轮在预算到点后不再启动新的回收，因此一轮最长约
   * 1s（预算）+ 1.5s（最后一条）≈ 2.5s，短于关停时对扫描器的 3s 停等上限。
   */
  lockSweepReleaseTimeoutMs: 500,
  /**
   * 回收抛错的锁的**首次**跨轮退避（毫秒）。之后按连续失败次数翻倍：1s、2s、4s……
   * 上限是下面的 `lockSweepRetryBackoffMs`；锁一旦被成功处理，失败次数清零。
   *
   * 取一个扫描周期：临时故障（例如连接池被瞬时占满）下一拍就重试，不会让到期座位多锁 30s；
   * 只有连续失败的坏行才会被逐步压到 30s 一次。
   */
  lockSweepFailureBackoffBaseMs: 1_000,
  /**
   * 回收跨轮退避的上限（毫秒），到期回收是后台任务，坏行不该每拍重试一次。两种用途：
   * - 抛错的锁：连续失败时逐次翻倍，封顶于此值；
   * - 状态机没赢下跃迁而被跳过的锁（确定性的坏行）：直接退避满此值。
   * 退避只作用于「这一条已经失败或被跳过」的调度，**不改变正常锁的时效**（正常锁仍在一个扫描周期内回收）。
   */
  lockSweepRetryBackoffMs: 30_000,
} as const;
