import { Router } from 'express';
import { OrderStatus } from '../generated/prisma/enums';
import { invalidArgument } from '../shared/errors';
import { requireClientId } from '../shared/identity';
import { parsePagination } from '../shared/pagination';
import { listOrders, listTickets } from './query.service';

const queryRouter = Router();

/**
 * `status` 白名单直接取 `OrderStatus` 枚举（`pending` / `paid` / `closed`，大小写敏感）。
 * 拼一份字面量数组就是第二个真相：枚举加值时忘记同步，过滤会静默漏掉整档订单。
 */
const ORDER_STATUSES: readonly string[] = Object.values(OrderStatus);

function parseStatus(raw: unknown): OrderStatus | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !ORDER_STATUSES.includes(raw)) {
    throw invalidArgument(
      `status 必须是 ${ORDER_STATUSES.join(' / ')} 之一，收到：${JSON.stringify(raw)}`,
    );
  }
  return raw as OrderStatus;
}

/**
 * GET /api/orders —— 本人的订单列表（Story 2.6 / FR-11）。
 *
 * 顺序固定：身份 → 分页 → status，三者都在触达 DB 之前抛出（`requireClientId` 的 400 文案与
 * 「先于 DB」的顺序照 `src/shared/identity.ts`）。Express 5 会把 async 拒绝直接交给错误中间件，
 * 所以这里不写 try/catch。
 *
 * `Cache-Control: no-store`：响应随身份变化，任何共享缓存都会把 A 的订单发给 B
 * （与座位图的 `mine` 同理，写法照 `src/seat/seat-map.routes.ts:20`）。
 */
queryRouter.get('/api/orders', async (req, res) => {
  const holderId = requireClientId(req);
  const pagination = parsePagination(req.query);
  const status = parseStatus(req.query.status);

  res.set('Cache-Control', 'no-store');
  res.json(await listOrders(holderId, { ...pagination, status }));
});

/**
 * GET /api/tickets —— 本人的票列表（Story 2.6 / FR-11）。
 *
 * **`status` 一律 400**（而不是忽略）：票没有状态列（票只在 `paid` 之后生成），任何过滤都只能是
 * 「恒全量」或「恒空」。忽略会让调用方把「什么都没过滤」当成「只看有效票」——
 * 400 是最短的反馈路径。
 *
 * 其它未知查询参数（如 `?foo=1`）不参与语义，忽略；分页的严格性仍由 `parsePagination` 负责。
 */
queryRouter.get('/api/tickets', async (req, res) => {
  const holderId = requireClientId(req);
  // 与 `/api/orders` 同一顺序（身份 → 分页 → status）：同一个坏请求在两个入口该报同一个字段，
  // 否则「先修哪个参数」取决于你打的是哪个接口。
  const pagination = parsePagination(req.query);

  if (req.query.status !== undefined) {
    throw invalidArgument('票没有状态列，不支持 status 过滤');
  }

  res.set('Cache-Control', 'no-store');
  res.json(await listTickets(holderId, pagination));
});

export { queryRouter };
