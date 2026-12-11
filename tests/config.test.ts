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
});
