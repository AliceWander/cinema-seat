/**
 * 观众身份（clientId）：存在 localStorage，随 `X-Client-Id` 上送，锁表落 `holder_id`。
 *
 * 口径是「同一浏览器」，**不防伪造**（1.5 的限购也只承诺这个口径），所以这里不做任何
 * 校验/签名，只保证形状能被后端 accept（8–64 位 `[A-Za-z0-9_-]`）。
 */
const STORAGE_KEY = 'cinema-seat.client-id';

/** 与后端 src/shared/identity.ts 的 CLIENT_ID_PATTERN 同源；tests/client-id.test.ts 守住两边一致。 */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** 页面内兜底：localStorage 不可写（隐私模式 / 配额满）时仍要给出稳定 id。 */
let cached: string | null = null;

function randomId(): string {
  const cryptoObject: Crypto | undefined = globalThis.crypto;
  if (typeof cryptoObject?.randomUUID === 'function') {
    // UUID v4：36 位、含连字符，正好落在允许的字符集内。
    return cryptoObject.randomUUID();
  }
  // 老浏览器兜底：时间戳 + 随机串，仍然只有 [0-9a-z-]，长度 ≥ 8。
  return `c${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function readStored(): string | null {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
    // 存了脏值（旧版本 / 手工改动）就当没存：宁可换新 id，也不要每次锁座都被 400。
    return stored !== null && CLIENT_ID_PATTERN.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

function persist(id: string): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, id);
  } catch {
    // 写不进去不影响本次会话：模块级 cached 已在进程内固定。
  }
}

export function getClientId(): string {
  if (cached !== null) return cached;

  const stored = readStored();
  if (stored !== null) {
    cached = stored;
    return stored;
  }

  const created = randomId();
  persist(created);

  // 回读：两个标签页同时首载时会各自读到空存储、各写一个 id，后写者覆盖前者。
  // 采用「回读到的那个」= 采用存储里的最终值，后完成写入的标签页不会把对方写的 id 顶掉。
  // 保证范围仅此而已：**先**完成首载的标签页仍持有内存里的旧 id，直到整页重载才一致。
  // 要让已加载的标签页也收敛，得监听 storage 事件 —— 留给 1.5 做限购时处理。
  cached = readStored() ?? created;
  return cached;
}

/** 仅供测试：丢掉模块级缓存，模拟「新开一个浏览器（独立 localStorage）」。 */
export function resetClientIdCache(): void {
  cached = null;
}
