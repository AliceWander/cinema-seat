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

/**
 * 形状解析的唯一出处：合法 → id，缺头 / 非字符串 / 空串 / 形状非法 → null。
 * 两个出口（可选头 / 必需头）只是对 null 的处理不同，校验口径必须完全一致，故共用这里。
 */
function parseClientId(raw: unknown): string | null {
  if (typeof raw !== 'string' || !CLIENT_ID_PATTERN.test(raw)) return null;
  return raw;
}

/**
 * 可选身份：公开只读接口（1.1 的 `GET /seats`）用它比对 `mine`。
 *
 * 与 `requireClientId` 的区别只在失败出口：缺头 / 空串 / 形状非法一律返回 null（按匿名处理），
 * **不抛错**。1.1 的 GET 是无条件的 200，加可选头不能让它变成「头写错就 400」的有前置条件接口；
 * 头非法只会让 `mine` 失去意义（全 false），不会让座位数据出错，因此这里也不打日志噪音。
 */
export function optionalClientId(req: Request): string | null {
  return parseClientId(req.get(CLIENT_ID_HEADER));
}

/** 校验失败就 400，且必须在触达 DB 之前调用（spec 的 I/O 矩阵要求「不触达 DB」）。 */
export function requireClientId(req: Request): string {
  const raw: unknown = req.get(CLIENT_ID_HEADER);

  // 顺序与文案保持不变：先区分「没带」，再区分「带了但形状不对」。
  if (raw === undefined || raw === null || raw === '') {
    throw invalidArgument(`缺少请求头 ${CLIENT_ID_HEADER}`);
  }

  const parsed = parseClientId(raw);
  if (parsed === null) {
    throw invalidArgument(
      `${CLIENT_ID_HEADER} 格式非法：需 8–64 位且仅含字母、数字、下划线、连字符`,
    );
  }
  return parsed;
}
