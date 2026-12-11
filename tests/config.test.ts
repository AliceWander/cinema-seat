import { describe, expect, it } from 'vitest';
import { config, resolveDatabaseUrl } from '../src/shared/config';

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
