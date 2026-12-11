/**
 * 观众身份（clientId）：存在 localStorage，随 `X-Client-Id` 上送，锁表落 `holder_id`。
 *
 * 口径是「同一浏览器」，**不防伪造**（1.5 的限购也只承诺这个口径），所以这里不做任何
 * 校验/签名，只保证形状能被后端 accept（8–64 位 `[A-Za-z0-9_-]`）。
 */
const STORAGE_KEY = 'cinema-seat.client-id';

/** 仅供测试与 `storage` 事件比对：同一个 key 才是「本页身份被别的标签页改写」。 */
export const CLIENT_ID_STORAGE_KEY = STORAGE_KEY;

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
  // 「已加载的标签页」靠下面的 storage 监听收敛（先写者收不到自己的事件，但会收到后写者的事件）。
  cached = readStored() ?? created;
  return cached;
}

/**
 * 跨标签页收敛：另一个标签页写入后，本页内存里的 id 必须跟上，否则会出现
 * 「两标签页各算一个 holder、名额翻倍」。
 *
 * 只采纳「key 匹配 **且** 新值形状合法」的写入：形状非法（旧版本 / 手工改动）宁可忽略，
 * 也不要让本页拿着一个后端会 400 的 id 去锁座。删除（newValue === null）同样忽略 ——
 * 本页仍持有合法 id，另一个标签页随后会重新写入并再次触发本监听。
 *
 * 注意 `storage` 事件**只**在其它标签页写入时触发，所以这里不会与自己写入形成回环。
 * 边界：两个标签页在同一个 tick 内首载且都已完成写入时，仍可能短暂并存两个 id；
 * 本页承诺的是「收敛」，不是「绝不并发」—— 彻底消除需要登录 / 会话。
 */
function adoptSharedId(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY) return;
  const next = event.newValue;
  if (next === null || !CLIENT_ID_PATTERN.test(next)) return;
  cached = next;
}

if (typeof globalThis.window?.addEventListener === 'function') {
  globalThis.window.addEventListener('storage', adoptSharedId);
}

/** 仅供测试：丢掉模块级缓存，模拟「新开一个浏览器（独立 localStorage）」。 */
export function resetClientIdCache(): void {
  cached = null;
}
