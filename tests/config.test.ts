import { describe, expect, it } from 'vitest';
import { resolveDatabaseUrl } from '../src/shared/config';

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
