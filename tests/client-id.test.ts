// @vitest-environment jsdom
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientId, resetClientIdCache } from '../web/src/client-id';
import { requireClientId } from '../src/shared/identity';

/**
 * 前端 clientId 与后端校验是两份手抄（web 不 import src/），这里把它们钉在一起：
 * 生成出来的 id 必须能被 requireClientId 接受，否则浏览器里每次锁座都会 400。
 */
function fakeRequest(value: string | undefined): Request {
  return { get: () => value } as unknown as Request;
}

describe('web/src/client-id', () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    resetClientIdCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('生成的 id 能通过后端 requireClientId（形状同源）', () => {
    const id = getClientId();

    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(() => requireClientId(fakeRequest(id))).not.toThrow();
  });

  it('同一浏览器稳定：模块缓存与 localStorage 都指向同一个 id', () => {
    const first = getClientId();
    expect(getClientId()).toBe(first);

    // 只写一条：多写会让「同一浏览器」口径变成多份 id 并存。
    expect(globalThis.localStorage.length).toBe(1);

    // 模拟整页重载：缓存清掉后必须从 localStorage 读回同一个 id。
    resetClientIdCache();
    expect(getClientId()).toBe(first);
  });

  it('存储里是脏值时换一个新 id，而不是把脏值发给后端', () => {
    getClientId();
    const key = globalThis.localStorage.key(0);
    expect(key).not.toBeNull();

    globalThis.localStorage.setItem(key ?? '', 'bad value');

    resetClientIdCache();
    const id = getClientId();

    expect(id).not.toBe('bad value');
    expect(() => requireClientId(fakeRequest(id))).not.toThrow();
  });

  it('localStorage 不可用（隐私模式）时仍给出合法且进程内稳定的 id', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied');
    });

    const id = getClientId();

    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(getClientId()).toBe(id);
    expect(() => requireClientId(fakeRequest(id))).not.toThrow();
  });

  it('crypto.randomUUID 不可用时走兜底分支，生成的 id 仍合法', () => {
    // 老浏览器 / 非安全上下文下 randomUUID 不存在，兜底必须同样落在后端接受的字符集与长度内。
    vi.stubGlobal('crypto', {});

    const id = getClientId();

    expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(id).toMatch(/^c[0-9a-z]+-[0-9a-z]+$/); // 兜底格式：时间戳 + 随机串
    expect(() => requireClientId(fakeRequest(id))).not.toThrow();
  });
});
