import { Router } from 'express';
import { optionalClientId } from '../shared/identity';
import { getSeatMap, listShows } from './seat-map.service';
import { parseShowId } from './params';

/**
 * 装配座位图路由需要的跨域依赖（Story 2.2b）。
 *
 * 座位图要回答两个问题：「这格是不是你锁的」（`mine`）与「这格是不是等你付钱」（`pending`）。
 * 后者的事实住在订单域，而 `epic-2-context.md` 的依赖方向是「订单域可依赖座位域，反之不许」——
 * 所以这里**声明端口**，由组合根（`src/app.ts`）绑定订单域的实现。座位域没有一行 `import`
 * 指向 `src/order/`，`tests/module-boundary.test.ts` 照旧能拦住越界。
 */
export interface SeatMapRouterDeps {
  /** 本人待支付订单覆盖的座位 id 集合；只回 id，座位域不需要订单对象。 */
  findPendingSeatIds: (showId: number, holderId: string) => Promise<ReadonlySet<number>>;
}

/**
 * 座位图与场次列表（Story 1.1 的只读契约不变）。
 *
 * 工厂而不是 module 级单例：本故事第一次需要注入外部实现，单例会逼 `seat/` 反向 import
 * `order/`。`src/app.ts` 每进程装配一次，没有测试副作用。
 */
export function createSeatMapRouter(deps: SeatMapRouterDeps): Router {
  const router = Router();

  router.get('/api/shows', async (_req, res) => {
    res.json(await listShows());
  });

  /**
   * `X-Client-Id` 是可选头：缺头 / 非法头按匿名处理（`mine`、`pending` 全 false）并返回 200，
   * 绝不 400 —— 这是 1.1 的公开只读接口，加可选头不能让它变成会拒绝请求的接口。
   */
  router.get('/api/shows/:showId/seats', async (req, res) => {
    const showId = parseShowId(req.params.showId);
    // 响应随 `X-Client-Id` 变化（`mine` / `pending`）：任何共享缓存都可能把 A 的视图发给
    // 匿名者 / 另一个 holder，因此这条必须禁缓存。只加在这一条：`/api/shows` 与身份无关。
    res.set('Cache-Control', 'no-store');

    const holderId = optionalClientId(req);
    // 匿名不查订单域：语义上没有「谁的待支付」，也省一次固定查询。
    const pendingSeatIds =
      holderId === null ? new Set<number>() : await deps.findPendingSeatIds(showId, holderId);

    res.json(await getSeatMap(showId, holderId, pendingSeatIds));
  });

  return router;
}
