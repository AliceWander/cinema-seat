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

  it('失败/跳过的重试退避钉在 30 秒（不是「下一拍重试」）', () => {
    // 退避时长决定坏行多久后重新入队；用例靠「时钟前推 31s」验证它确实生效，
    // 这里漂移会让那条用例变成空转。
    expect(config.lockSweepRetryBackoffMs).toBe(30_000);
  });
});
