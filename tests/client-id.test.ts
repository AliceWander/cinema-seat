// @vitest-environment jsdom
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientId, CLIENT_ID_STORAGE_KEY, resetClientIdCache } from '../web/src/client-id';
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

  it('写后回读：存储里的最终值（可能是另一标签页写的）被采用，而不是自己刚生成的', () => {
    const OTHER_TAB_ID = 'other-tab-client-0001';
    const realSetItem = globalThis.localStorage.setItem.bind(globalThis.localStorage);

    // 模拟另一标签页在「本页写入」与「本页回读」之间写入了自己的 id：存储最终值是它的。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      realSetItem(key, value);
      realSetItem(key, OTHER_TAB_ID);
    });

    const id = getClientId();

    expect(id).toBe(OTHER_TAB_ID);
    expect(globalThis.localStorage.getItem(globalThis.localStorage.key(0) ?? '')).toBe(OTHER_TAB_ID);
    // 采用回读值之后，进程内也稳定在它上面。
    expect(getClientId()).toBe(OTHER_TAB_ID);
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

/** 另一个标签页写存储时，浏览器给本页派发 `storage` 事件（jsdom 不自动派发，这里手动模拟）。 */
function fireStorage(key: string, newValue: string | null): void {
  globalThis.window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
}

describe('web/src/client-id 跨标签页收敛（storage 事件）', () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    resetClientIdCache();
    vi.restoreAllMocks();
  });

  it('另一个标签页改写 id 后，本页内存里的 id 跟上（后写者胜、双方收敛）', () => {
    const first = getClientId();
    const otherTabId = 'other-tab-client-0002';

    // 模拟另一标签页：先写存储，再由浏览器派发 storage 事件。
    globalThis.localStorage.setItem(CLIENT_ID_STORAGE_KEY, otherTabId);
    fireStorage(CLIENT_ID_STORAGE_KEY, otherTabId);

    expect(first).not.toBe(otherTabId);
    expect(getClientId()).toBe(otherTabId);
    // 采纳的是后端接受得了的形状，且进程内稳定在它上面。
    expect(() => requireClientId(fakeRequest(getClientId()))).not.toThrow();
  });

  it('新值形状非法时不采纳（继续用当前合法 id）', () => {
    const first = getClientId();

    for (const bad of ['bad value', 'short', '', null]) {
      fireStorage(CLIENT_ID_STORAGE_KEY, bad);
      expect(getClientId()).toBe(first);
    }
  });

  it('另一标签页 clear() 派发的 storage(newValue=null) 不采纳，本页 id 不变', () => {
    const first = getClientId();

    // 对方清空存储 → 浏览器给本页派发一条 newValue=null 的 storage 事件。
    globalThis.localStorage.clear();
    fireStorage(CLIENT_ID_STORAGE_KEY, null);

    // 本页仍持有合法 id：继续用它（对方随后会重新生成并写入，届时再收敛）。
    expect(getClientId()).toBe(first);
    expect(() => requireClientId(fakeRequest(getClientId()))).not.toThrow();
  });

  it('其它 key 的 storage 事件不影响身份', () => {
    const first = getClientId();
    const otherTabId = 'other-tab-client-0003';

    // 同一份存储里别的键被改写：本页只关心自己的 key。
    fireStorage('cinema-seat.something-else', otherTabId);

    expect(getClientId()).toBe(first);
  });
});
