import { describe, expect, it, vi } from 'vitest';
import { config, resolveDatabaseUrl, resolveOperatorToken } from '../src/shared/config';

describe('resolveDatabaseUrl', () => {
  it('缺失或空白时直接失败，并指出 .env.example', () => {
    for (const raw of [undefined, '', '   ']) {
      expect(() => resolveDatabaseUrl(raw)).toThrow(/cp \.env\.example \.env/);
    }
  });

  it('回落到任何默认连接串都不是合法行为', () => {
    // 曾经的默认值：有它时「变量拼错」会静默连上某个本机库。
    expect(() => resolveDatabaseUrl(undefined)).toThrow(/DATABASE_URL 未配置/);
  });

  it('保留连接串原文（仅去首尾空白）', () => {
    expect(resolveDatabaseUrl('  postgresql://u:p@localhost:5432/db  ')).toBe(
      'postgresql://u:p@localhost:5432/db',
    );
  });
});

describe('resolveOperatorToken（Story 3.1 / 决策 5：缺失即 fail-fast）', () => {
  it('缺失或空白时直接失败，且文案含 OPERATOR_TOKEN 与可执行指引', () => {
    for (const raw of [undefined, '', '   ']) {
      expect(() => resolveOperatorToken(raw)).toThrow(/OPERATOR_TOKEN 未配置/);
    }
    // 不能只说「没配」：要给出「复制模板 + 生成令牌」的具体动作，否则排查会止步于报错。
    expect(() => resolveOperatorToken(undefined)).toThrow(/cp \.env\.example \.env/);
    expect(() => resolveOperatorToken(undefined)).toThrow(/node -e/);
  });

  it('保留令牌原文（仅去首尾空白）', () => {
    expect(resolveOperatorToken('  op-token-1234567  ')).toBe('op-token-1234567');
  });

  it('形状非法（太短 / 不宜放进 HTTP 头）即抛错，且文案指出「令牌要能放进 HTTP 头」', () => {
    // 这些值都能「启动成功」，然后让运营请求恒 403 且无线索 —— 所以在配置期就拒绝。
    for (const raw of [
      'short-token', // 14 位
      'token with space 123456', // 含空格
      'token-1234567\nrest', // 含换行（trim 只去首尾）
      '运营-token-1234567890', // 非 ASCII
    ]) {
      expect(() => resolveOperatorToken(raw), raw).toThrow(/形状非法/);
    }
    expect(() => resolveOperatorToken('short-token')).toThrow(/HTTP 头/);
    // 边界：正好 16 位可打印 ASCII 必须通过（否则 `test-operator-token` 之外的合规令牌会被误拒）。
    expect(resolveOperatorToken('0123456789abcdef')).toBe('0123456789abcdef');
  });

  it('导入 config 即抛（不会退化成「服务起来了、所有运营请求静默 403」）', async () => {
    // 复核 AC6 的后半句：fail-fast 的落点是**模块加载期**，不是第一次用令牌时。
    // 若哪天改成「缺 env 就用空串」，全 403 会看起来像代码故障，比启动失败难查得多。
    expect(config.operatorToken).toBe('test-operator-token');

    vi.stubEnv('OPERATOR_TOKEN', '');
    vi.resetModules();
    try {
      await expect(import('../src/shared/config')).rejects.toThrow(/OPERATOR_TOKEN/);
    } finally {
      // 恢复 env 并清模块缓存：否则本文件之后的用例会拿到「上次导入失败」的状态。
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('config', () => {
  it('锁 TTL 钉死在 ADR-2 的 120 秒', () => {
    // 写死字面量而不是拿 config 与自己比较：锁座的 expiresAt 用例会引用这个值，
    // 若这里也跟着漂移，那些用例会变成恒真。
    expect(config.lockTtlSeconds).toBe(120);
  });

  it('回收扫描周期钉死在 ADR-2 的 1 秒（与 TTL 是两件事）', () => {
    // NFR-2 的「到期点 + 一个扫描周期 ≤ 5s」按这个值成立；
    // lock-timeout 用例拿它当上界，这里漂移会让那条时效断言一起放宽。
    expect(config.lockSweepIntervalMs).toBe(1000);
  });

  it('每批扫描条数与单条释放预算钉死（lock-timeout 的上界断言依赖它们）', () => {
    // 批次大小是「一轮最多推进多少条」的上界；释放预算是单条事务的 maxWait/timeout。
    // 两个值漂大都会让 lock-timeout 里「一轮没扫完就停」类断言失去意义。
    expect(config.lockSweepBatchSize).toBe(100);
    expect(config.lockSweepReleaseTimeoutMs).toBe(500);
  });

  it('同一 holder 的有效锁上限钉死在 FR-5 的 4', () => {
    // 写死字面量：lock-limit 用例按这个值拼「4 把成功、第 5 个 409」的夹具，
    // 若这里跟着漂移，那些用例会退化成「与本值自洽」的恒真断言。
    expect(config.maxLocksPerHolder).toBe(4);
  });

  it('订单支付窗口钉死在 ADR-2 的 300 秒', () => {
    // 支付窗口是 ADR-2 定死的数值，测试用字面量而不是 config 自比，否则常量改错时断言恒真。
    // order-create 的用例拿它当上界断言 expiresAt，这里漂移会让那条断言一起放宽。
    expect(config.orderPaymentWindowSeconds).toBe(300);
  });

  it('失败/跳过的重试退避：首次一个扫描周期，逐次翻倍，封顶 30 秒', () => {
    // 退避时长决定坏行多久后重新入队；lock-timeout 用例按「失败后 1s、再失败 2s、再失败 4s」
    // 的时序推进注入时钟来验证递增，这里漂移会让那条用例的时序全部错位。
    expect(config.lockSweepFailureBackoffBaseMs).toBe(1_000);
    // 跳过的锁固定退避满上限；抛错的锁连续失败时也封顶于此值。
    expect(config.lockSweepRetryBackoffMs).toBe(30_000);
  });

  it('支付结算的单事务预算钉死 5 秒（web 端 10s 的一半）', () => {
    // 三处同源：maxWait / 事务 timeout / 事务内 statement_timeout。调大等于让回调
    // 在行锁上多挂一会儿（网关会重投），调小会把正常的锁排队误判成冲突。
    expect(config.settlePaymentTimeoutMs).toBe(5_000);
  });
});
