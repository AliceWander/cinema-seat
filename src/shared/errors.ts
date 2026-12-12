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
  /**
   * 下单（Story 2.1）：账本上没有「本人未释放的有效锁」（400）。
   * 覆盖四种输入：从没锁过、已取消、锁在别人名下、以及本人锁已释放但座位仍是 `locked` 的残留态。
   * 400 而不是 409 —— 这不是「状态冲突、稍后重试就好」，而是「你手上没有可用来下单的那把锁」，
   * 调用方要做的动作是回去重新锁座。刻意不回显 holder_id：谁锁的不还给调用方。
   * 判定只由账本条件更新的影响行数给出（座位状态校验在接管成功之后），所以「已取消」不会被
   * `SEAT_NOT_LOCKED` 抢走 —— FR-6 的「无有效锁 → 400」优先。
   */
  NO_ACTIVE_LOCK: 'NO_ACTIVE_LOCK',
  /**
   * 下单（Story 2.1）：本人这把锁已过期、回收扫描器还没扫到（409）。
   * 与 NO_ACTIVE_LOCK 分开：锁确实是他自己的，只是时间到了 —— 前端可以照实说「已超时」，
   * 而不是让观众以为自己从没锁过。同样是「回去重新选座」，但不用怀疑点错了座位。
   */
  LOCK_EXPIRED: 'LOCK_EXPIRED',
  /**
   * 下单（Story 2.1）：账本接管成功、但座位当前不是 `locked`（409）。
   * 只在「本人确实持有有效锁」时出现（接管判据先过），所以这是脏数据：座位被外部改回
   * available / sold，锁却还挂着。这种情况**必须拒绝**：只更新账本就下单会产出
   * 「座位可选 + 订单待支付」，别人立刻能锁走 → 超卖（ADR-3 的「`FOR UPDATE` 后校验拒绝」）。
   * 抛错时整笔回滚，接管的 `released_at` 一并撤销。
   * 正常的「已取消」不落在这里 —— 那种态账本 0 行，落在 NO_ACTIVE_LOCK。
   */
  SEAT_NOT_LOCKED: 'SEAT_NOT_LOCKED',
  /**
   * 下单（Story 2.1）：本人已为该座位下过单（409）。
   * 错误体额外带 `order: { id, status, expiresAt }`（见 `AppError.details`）——
   * 刷新后前端要立刻把观众带回支付页：2.6 的 `GET /api/orders` 虽然能查到（按时间倒序取第一条即可），
   * 但那是第二次往返，且分页后不保证还在第一页；摘要省掉这一步。
   * 物理兜底（P2002）触发时也映射成本码，但**不带**摘要：那一刻没有可复用的本人订单可断言。
   */
  ORDER_ALREADY_EXISTS: 'ORDER_ALREADY_EXISTS',
  /**
   * 支付回调 / 网关发起支付（Story 2.2）：订单不存在（404）。
   * 两个入口共用：回调是网关投递的，网关发起支付时则**用它一并覆盖「别人的订单」** ——
   * 非本人订单与不存在的订单必须是同一个码、同一句文案，否则「猜 orderId」就能探测出谁下了单。
   */
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  /**
   * 支付回调（Story 2.2）：订单已不在 `pending`，且**与本次回调方向相斥**（409）。
   * 只有两种形态：已 `closed` 收到 success（钱已付、座位已放走）、已 `paid` 收到 fail（座位已售、不能释放）。
   * 同向重放是幂等 200，不落在这里（见 `src/order/payment.service.ts` 的判定表）。
   * 必须显式失败：静默 200 会把「钱已付、票没出」埋进日志里 —— 退款记录与告警属 3.2 / 3.3。
   */
  ORDER_NOT_PAYABLE: 'ORDER_NOT_PAYABLE',
  /**
   * 运营接口（Story 3.1）：缺 `X-Operator-Token` 或令牌不匹配（403）。
   * **不区分「没带」与「带错」**：两个出口共用 `operatorUnauthorized()`，响应体逐字节一致，
   * 否则「有没有配令牌」本身会变成可探测的信息。令牌是静态配置（`config.operatorToken`），
   * 与观众身份 `X-Client-Id` 是两套 —— 观众身份不防伪造，不能拿来当运营闸。
   */
  OPERATOR_UNAUTHORIZED: 'OPERATOR_UNAUTHORIZED',
  /**
   * 运营作废（Story 3.2）：`ticketId` 无对应票行（404）。
   * 不给「已被作废」留第二个码：已作废是幂等 200（`alreadyVoided`），不是错误。
   */
  TICKET_NOT_FOUND: 'TICKET_NOT_FOUND',
  /**
   * 运营强制释放（Story 3.2）：座位被未关单（`pending` / `paid`）订单占着（409）。
   * 与 `LOCK_NOT_EXPIRED` 分开：那条是「等扫描器 / 等观众取消」，这条是「订单还活着，先处置订单」——
   * 两者的正确动作不同，运营界面不能只给一句「冲突」。
   */
  ORDER_HOLDS_SEAT: 'ORDER_HOLDS_SEAT',
  /**
   * 运营强制释放（Story 3.2）：座位被一把**未过期**的有效锁持着（409）。
   * 未过期不构成卡死 —— 运营该等扫描器或让观众自行取消，而不是替观众释放。
   */
  LOCK_NOT_EXPIRED: 'LOCK_NOT_EXPIRED',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * 错误体顶层的额外字段（受控扩展）：只在 `AppError.details` 显式传入时出现，
 * 其余错误体形状仍是纯 `{ error }`。目前唯一的用处是 `ORDER_ALREADY_EXISTS` 的 `order` 摘要。
 */
export type ErrorDetails = Record<string, unknown>;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
  };
}

/**
 * 业务错误的唯一载体：code 是稳定契约，message 面向人；cause 保留被包装的原始异常（不发给客户端）；
 * details 是**要随错误体一起返回**的额外顶层字段（会序列化给客户端，别往里放内部细节）。
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: ErrorDetails | undefined;

  constructor(
    code: ErrorCode,
    status: number,
    message: string,
    cause?: unknown,
    details?: ErrorDetails,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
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
 * 运营接口：令牌缺失或不匹配（403）。
 *
 * 同一个工厂覆盖两种输入，响应体逐字节一致 —— 「没带令牌」与「带错令牌」必须无法区分，
 * 否则攻击者能先确认「这台机器上运营接口存在且配了令牌」，再专心猜值。
 * 文案不提令牌的任何形状（长度 / 前缀），也不回显收到的值。
 */
export function operatorUnauthorized(): AppError {
  return new AppError(
    ErrorCodes.OPERATOR_UNAUTHORIZED,
    403,
    '运营令牌缺失或不匹配，无法访问运营接口',
  );
}

/**
 * 运营作废：票不存在（404，Story 3.2）。
 * 与支付入口的 `orderNotFound` 同口径：文案只回显入参 id，不泄漏任何票面内容。
 */
export function ticketNotFound(ticketId: number): AppError {
  return new AppError(ErrorCodes.TICKET_NOT_FOUND, 404, `票不存在：${ticketId}`);
}

/**
 * 运营强制释放：座位被一把未过期的有效锁持着（409，Story 3.2）。
 *
 * 这个码的含义是「**现在**不该由运营动手」：锁没到期就不算卡死，等扫描器回收或让观众自己取消
 * 都会自然解决。文案给出可执行动作，避免运营反复重试。
 */
export function lockNotExpired(seatId: number): AppError {
  return new AppError(
    ErrorCodes.LOCK_NOT_EXPIRED,
    409,
    `座位 ${seatId} 仍被一把未过期的有效锁持有，请等待其到期或由观众自行取消`,
  );
}

/**
 * 运营强制释放：座位被未关单（`pending` / `paid`）订单占着（409，Story 3.2）。
 *
 * 与 `LOCK_NOT_EXPIRED` 分开是因为处置动作不同：订单还活着，先处置订单（作废 / 关单），
 * 而不是释放座位 —— 释放会把「有人可能要付钱」的座位直接卖给下一个人。
 */
export function orderHoldsSeat(seatId: number): AppError {
  return new AppError(
    ErrorCodes.ORDER_HOLDS_SEAT,
    409,
    `座位 ${seatId} 上存在未关单的订单，无法强制释放`,
  );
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

/**
 * 下单：账本上没有「本人未释放的有效锁」（400）。
 * 四种输入（从没锁过 / 已取消 / 锁在别人名下 / 锁已释放但座位仍 locked 的残留态）对外是同一个码：
 * 调用方要做的动作完全一样（重新锁定），而「锁在别人名下」也不能通过这个接口被探测出来。
 */
export function noActiveLock(seatId: number): AppError {
  return new AppError(
    ErrorCodes.NO_ACTIVE_LOCK,
    400,
    `座位 ${seatId} 没有你名下的有效锁，请重新选座并锁定后再下单`,
  );
}

/**
 * 下单：本人这把锁已过期（409）。
 * 文案必须说「已超时」而不是「没有锁」—— 观众看到的是自己刚点过的座位，
 * 说成「没有锁」会让人以为自己点错了。
 */
export function lockExpired(seatId: number): AppError {
  return new AppError(
    ErrorCodes.LOCK_EXPIRED,
    409,
    `座位 ${seatId} 的锁定已超时，请重新选座并锁定后再下单`,
  );
}

/**
 * 下单：座位当前不是 `locked`（409）。
 * `failedStatus` 只用于拼文案，不参与判定 —— 判定永远是「`FOR UPDATE` 读到的是什么」（ADR-3）。
 */
export function seatNotLocked(failedStatus: 'available' | 'locked' | 'sold'): AppError {
  // 与 `seatNotAvailable` 同一写法：只有 sold 需要单独措辞，其余（available / 理论上的 locked）
  // 都归到「当前没被锁」，前端不必自己猜失败原因。
  const reason = failedStatus === 'sold' ? '该座位已售出，无法下单' : '该座位当前未被锁定，无法下单';
  return new AppError(ErrorCodes.SEAT_NOT_LOCKED, 409, reason);
}

/** `ORDER_ALREADY_EXISTS` 带出的订单摘要：只够前端跳回支付页，不含金额等业务字段。 */
export interface OrderSummary {
  id: number;
  status: 'pending' | 'paid' | 'closed';
  expiresAt: string;
}

/**
 * 下单：本人已为该座位下过单（409）。
 *
 * 带摘要时错误体是 `{ error, order: { id, status, expiresAt } }`（受控扩展，见 `AppError.details`）：
 * 刷新后前端靠它立刻把观众带回支付页 —— 2.6 的 `GET /api/orders` 也能查到，但要再一次往返、且
 * 订单被翻页挤出首页时还得翻，摘要省掉这一步。
 * 不带摘要的调用只出现在物理兜底（P2002）上：那一刻「本人账本 0 行」意味着没有可复用的本人订单，
 * 硬塞一份别人的订单摘要反而会误导前端。
 */
export function orderAlreadyExists(order?: {
  id: number;
  status: OrderSummary['status'];
  expiresAt: Date;
}): AppError {
  if (order === undefined) {
    return new AppError(
      ErrorCodes.ORDER_ALREADY_EXISTS,
      409,
      '该座位已有订单，无法重复下单，请重新选座',
    );
  }

  return new AppError(
    ErrorCodes.ORDER_ALREADY_EXISTS,
    409,
    `该座位你已下单（订单 ${order.id}），请继续完成支付`,
    undefined,
    {
      order: {
        id: order.id,
        status: order.status,
        // 与其它 DTO 同口径：对外一律 ISO 字符串，不把 Date 交给 JSON.stringify 的默认格式。
        expiresAt: order.expiresAt.toISOString(),
      } satisfies OrderSummary,
    },
  );
}

/**
 * 支付：订单不存在（404）。
 * 网关发起支付时「别人的订单」也走这里 —— 两者对外必须是同一个码、同一句文案，
 * 否则换个 `orderId` 就能试出谁的订单存在（spec 的「不泄漏存在性」）。
 * 文案不回显任何订单内容（连座位号都不给）。
 */
export function orderNotFound(orderId: number): AppError {
  return new AppError(ErrorCodes.ORDER_NOT_FOUND, 404, `订单不存在：${orderId}`);
}

/**
 * 支付回调：订单状态与回调方向相斥（409）。
 *
 * 两种形态都必须**显式失败**，不能被幂等 200 吞掉：
 * - 已 `closed` 收到 success：钱已付、座位已放走 —— 拒绝出票，但必须让人看见（退款记录 / 告警属 3.2 / 3.3）；
 * - 已 `paid` 收到 fail：座位已售出，绝不能被打回 `available`。
 * 同向重放（已 paid 再来 success、已 closed 再来 fail）**不落在这里**，那是幂等 200。
 */
export function orderNotPayable(
  orderId: number,
  detail: { currentStatus: OrderSummary['status']; result: 'success' | 'fail' },
): AppError {
  const reason =
    detail.result === 'success'
      ? '无法出票（如已扣款请联系影院处理）'
      : '无法按失败处理（座位已出票）';
  // 文案带上当前状态，便于日志与前端区分两种相斥形态；错误体形状仍是纯 `{ error }`（不带 details）。
  // 状态词用中文（枚举值只在 `code` 与日志里出现）：这句话直接展示给观众，不该露出 `closed` / `paid`。
  const statusText = detail.currentStatus === 'closed' ? '已关闭' : '已支付';
  return new AppError(
    ErrorCodes.ORDER_NOT_PAYABLE,
    409,
    `订单 ${orderId} 当前${statusText}，${reason}`,
  );
}

export function internalError(): AppError {
  return new AppError(ErrorCodes.INTERNAL_ERROR, 500, '服务器内部错误');
}

/**
 * 错误体的唯一拼装点。`details` 显式传入时被展开到**顶层**（`{ error, order }`），
 * 不嵌套在 `error` 里 —— 前端 `readError` 读顶层 `order` 即可，既有错误的处理路径不受影响。
 */
export function toErrorBody(
  code: ErrorCode,
  message: string,
  details?: ErrorDetails,
): ErrorBody {
  return { error: { code, message }, ...details };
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
    // details 只在显式带时展开（目前只有 ORDER_ALREADY_EXISTS 的 `order`）；
    // 其余错误体仍是纯 `{ error }`，既有前端与契约测试都不受影响。
    return {
      status: error.status,
      body: toErrorBody(error.code, error.message, error.details),
    };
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
