/**
 * 错误码与错误体序列化的唯一出处（AGENTS.md：禁止在业务代码里裸写错误字符串或临时新造错误码）。
 * HTTP 语义：400 参数错 / 403 无权限 / 404 资源不存在 / 409 状态冲突 / 500 内部错误。
 */
export const ErrorCodes = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  SHOW_NOT_FOUND: 'SHOW_NOT_FOUND',
  SEAT_NOT_FOUND: 'SEAT_NOT_FOUND',
  SEAT_NOT_AVAILABLE: 'SEAT_NOT_AVAILABLE',
  LOCK_LIMIT_EXCEEDED: 'LOCK_LIMIT_EXCEEDED',
  NOT_LOCK_HOLDER: 'NOT_LOCK_HOLDER',
  /**
   * 事务级并发冲突（死锁 / 写冲突 / 事务与连接池超时），409 且可重试。
   * 必须与 SEAT_NOT_AVAILABLE 分开：座位冲突意味着「这个座位没了」，而这个码意味着
   * 「这次没做成，但状态多半没变」——前端据此措辞，才不会把「稍后重试」说成「这把锁已不在」。
   */
  CONCURRENT_CONFLICT: 'CONCURRENT_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
  };
}

/** 业务错误的唯一载体：code 是稳定契约，message 面向人；cause 保留被包装的原始异常（不发给客户端）。 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, status: number, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export function invalidArgument(message: string): AppError {
  return new AppError(ErrorCodes.INVALID_ARGUMENT, 400, message);
}

export function showNotFound(showId: number): AppError {
  return new AppError(ErrorCodes.SHOW_NOT_FOUND, 404, `场次不存在：${showId}`);
}

export function routeNotFound(method: string, path: string): AppError {
  return new AppError(ErrorCodes.NOT_FOUND, 404, `路由不存在：${method} ${path}`);
}

/** 座位不存在，或存在但不属于请求里的场次 —— 两者对外都是「这个场次里没有这座位」。 */
export function seatNotFound(seatId: number, showId: number): AppError {
  return new AppError(ErrorCodes.SEAT_NOT_FOUND, 404, `场次 ${showId} 下不存在座位：${seatId}`);
}

/**
 * 座位当下不可锁（409）。failedStatus 只用于拼文案，不参与判定：
 * 判定永远是「条件更新影响行数 == 1」（ADR-1），这里拿到的状态是判定之后补读的。
 * 文案区分「已被他人锁」与「已售」，前端据此不必自己去猜失败原因。
 */
export function seatNotAvailable(failedStatus: 'available' | 'locked' | 'sold'): AppError {
  const reason =
    failedStatus === 'sold' ? '该座位已售出，请选择其他座位' : '该座位已被他人锁定，请选择其他座位';
  return new AppError(ErrorCodes.SEAT_NOT_AVAILABLE, 409, reason);
}

/**
 * 锁座：同一 holder 的有效锁已达上限（409，FR-5）。
 * 与 `seatNotAvailable` 同为 409、但原因不同：座位是可选的一条，稳住的是「一个人能囤几把」，
 * 前端据此可以让观众先释放一把，而不是去点别的座位。
 * 上限数字随文案一起给出（`最多同时锁定 N 个`），界面直接展示 message 即可，不必自己拼。
 * 出路在 1.4b 之后是「先释放一把」：选座页给自己锁的座位加了取消入口，
 * 所以文案给出的是可执行动作；在取消界面接入之前这里只能写「等待到期」（D-045 的范围外记录于 1.5 遗留）。
 */
export function lockLimitExceeded(max: number): AppError {
  return new AppError(
    ErrorCodes.LOCK_LIMIT_EXCEEDED,
    409,
    `最多同时锁定 ${max} 个座位，请先释放一个已锁的座位`,
  );
}

/**
 * 取消锁：该座位的有效锁挂在别人名下（403）。
 * 文案不回显 holderId —— 「谁锁的」不还给调用方，只告诉他自己没有这个权限。
 */
export function notLockHolder(seatId: number): AppError {
  return new AppError(ErrorCodes.NOT_LOCK_HOLDER, 403, `座位 ${seatId} 不是由你锁定的，无法取消`);
}

/**
 * 取消锁：没有「本人名下的有效锁」可取消（409）。
 * 与 `seatNotAvailable` 分开：一个动作是「锁」（409 表示抢不到），另一个是「取消」（409 表示没得取消），
 * 文案要让观众立刻知道现在该做什么。三档文案对应补读到的座位状态，可直接从 `seat.status` 传入。
 */
export function seatNotCancellable(failedStatus: 'available' | 'locked' | 'sold'): AppError {
  const reason = {
    available: '该座位当前未被锁定，无需取消',
    locked: '该座位没有可取消的有效持锁记录',
    sold: '该座位已售出，无法取消锁定',
  }[failedStatus];
  return new AppError(ErrorCodes.SEAT_NOT_AVAILABLE, 409, reason);
}

/**
 * 事务级并发冲突（Prisma P2034 / P2028 / P2024、PostgreSQL 40P01 死锁）：可重试，不是服务端故障。
 * 独立错误码 CONCURRENT_CONFLICT（与 SEAT_NOT_AVAILABLE 分开）：冲突时事务已回滚，锁 / 座位多半
 * 保持原样，前端不能把它说成「座位/锁没了」。原始错误挂在 cause 上，便于线上追查。
 */
export function concurrentConflict(cause?: unknown): AppError {
  return new AppError(
    ErrorCodes.CONCURRENT_CONFLICT,
    409,
    '操作与并发请求冲突，请稍后重试',
    cause,
  );
}

export function internalError(): AppError {
  return new AppError(ErrorCodes.INTERNAL_ERROR, 500, '服务器内部错误');
}

export function toErrorBody(code: ErrorCode, message: string): ErrorBody {
  return { error: { code, message } };
}

/** 4xx 语义的普通 Error（如 express.json() 的解析错误带 status: 400）。 */
function clientErrorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status } = error as { status?: unknown };
  return typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

/** 任意异常 → { status, body }。非 AppError 一律 500，且不把内部细节漏给客户端。 */
export function serializeError(error: unknown): { status: number; body: ErrorBody } {
  if (error instanceof AppError) {
    return { status: error.status, body: toErrorBody(error.code, error.message) };
  }

  const clientStatus = clientErrorStatus(error);
  if (clientStatus !== null) {
    // 请求本身有问题：保留 4xx 状态，但只回固定文案，不泄漏解析器原始文本。
    return {
      status: clientStatus,
      body: toErrorBody(ErrorCodes.INVALID_ARGUMENT, '请求格式错误'),
    };
  }

  const fallback = internalError();
  return { status: fallback.status, body: toErrorBody(fallback.code, fallback.message) };
}
