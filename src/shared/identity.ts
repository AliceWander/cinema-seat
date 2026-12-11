import type { Request } from 'express';
import { invalidArgument } from './errors';

/**
 * 观众身份的唯一来源：前端 `localStorage` 里的 `clientId`，随 `X-Client-Id` 上送。
 * 它**不防伪造**，只用于「同一浏览器」口径的持锁归属与限购（1.4 / 1.5 复用），
 * 因此这里只做「形状合法」校验，不做任何真实性校验，也不引入登录/会话 Cookie。
 *
 * 形状：8–64 字节，字符集 `[A-Za-z0-9_-]`（UUID / base64url 都能直接放进来）。
 */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export const CLIENT_ID_HEADER = 'X-Client-Id';

/** 校验失败就 400，且必须在触达 DB 之前调用（spec 的 I/O 矩阵要求「不触达 DB」）。 */
export function requireClientId(req: Request): string {
  const raw: unknown = req.get(CLIENT_ID_HEADER);

  if (raw === undefined || raw === null || raw === '') {
    throw invalidArgument(`缺少请求头 ${CLIENT_ID_HEADER}`);
  }
  if (typeof raw !== 'string' || !CLIENT_ID_PATTERN.test(raw)) {
    throw invalidArgument(
      `${CLIENT_ID_HEADER} 格式非法：需 8–64 位且仅含字母、数字、下划线、连字符`,
    );
  }
  return raw;
}
