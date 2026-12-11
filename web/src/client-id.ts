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
  // 采用「回读到的那个」让两个标签页收敛到同一个 id，否则同一浏览器并存两个 clientId，
  // 1.5 的「同一浏览器限购 4」就能被同一用户绕过。
  cached = readStored() ?? created;
  return cached;
}

/** 仅供测试：丢掉模块级缓存，模拟「新开一个浏览器（独立 localStorage）」。 */
export function resetClientIdCache(): void {
  cached = null;
}
