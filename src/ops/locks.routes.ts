import { Router } from 'express';
import type { ActiveLockRow } from '../seat/lock.queries';
import { toActiveLockList } from './locks.service';
import { requireOperator } from './operator-token';

/**
 * 装配运营路由需要的只读依赖。全部由组合根（`src/app.ts`）注入：
 * `src/ops/` 自己不 import 座位域 / 订单域的任何实现（只允许 `import type`），也不 import
 * `src/shared/db` —— 表只归各自 owner 模块，`tests/module-boundary.test.ts` 钉住这两条。
 */
export interface OpsRouterDeps {
  /** 座位域的只读出口；`now` 与判 `expired` 用的是同一个时刻。 */
  listActiveLocks: (now: Date) => Promise<ActiveLockRow[]>;
  /** `config.operatorToken`：静态令牌，全等比对。 */
  operatorToken: string;
}

/**
 * `GET /api/ops/locks` —— 当前全部持锁（Story 3.1 / FR-12）。
 *
 * 先过令牌闸再取数：未授权请求一次 DB 都不碰（无法用响应时间探测「库里有没有锁」）。
 * `Cache-Control: no-store`：响应体含全量 `holderId`，被共享代理缓存住就是把明细发给下一个请求者
 * （与座位图的 `mine`、订单列表同惯例）。
 *
 * 本故事不做分页参数：持锁上限 = `maxLocksPerHolder × 座位数`，课程规模下无界增长不可达（1.2 评审已裁）。
 */
export function createOpsRouter(deps: OpsRouterDeps): Router {
  const router = Router();

  router.get('/locks', async (req, res) => {
    // 先设头再过闸：403 响应同样是「随身份变化」的敏感回包，不能被代理缓存住。
    res.set('Cache-Control', 'no-store');
    requireOperator(req, deps.operatorToken);

    // 一次请求只取一个「现在」：`expired` 与 `remainingSeconds` 必须出自同一时刻。
    const now = new Date();
    const rows = await deps.listActiveLocks(now);

    res.json(toActiveLockList(rows, now));
  });

  return router;
}
