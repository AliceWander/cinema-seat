---
title: 'Story 2.5 订单超时自动关单'
type: 'feature'
created: '2026-12-11'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/AGENTS.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `pending` 订单满 300s 后没有路径关掉它。1.3 的回收器只认 `released_at IS NULL`，而下单接管已把锁置位，它永久退出待回收集合；订单侧又没有扫描器。座位因此永久停在 `locked`：取消、重下、回调三条出口全断（`deferred-work.md` 登记的结构性死结），演示「支付超时」当场卡座。

**Approach:** 新增订单域扫描器，与 1.3 的 `lock-sweeper` 同构（1s 周期 + 单批预算 + 跨轮退避 + 重入保护 + 关停等在途轮），只换选取条件为 `status='pending' AND expires_at <= now`。每条一事务：条件更新订单 `pending→closed`（与 2.2 结算的 `FOR UPDATE` 在同一行锁上排队）→ 座位 `locked→available`（`releaseLockedSeat`，D-049）。座位已不在 `locked` 时只关单、不动座位并 warn —— 关单是出口，不能因脏座位把订单永远卡在 `pending`。

## Boundaries & Constraints

**Always:**
- 谓词必须同时含 `status='pending'` 与 `expires_at <= now`。只看时间会把「越窗但 2.2 已出票」的 `paid` 订单改 `closed`（2.2 裁定：判定只认订单状态）。
- 同一事务；顺序固定**先订单行（条件更新，影响 1 行才算赢）后座位**。反过来会留下「座位已可选、订单仍 pending」的窗口。
- **不写 `lock` 表**：`released_at` 是 2.1 的接管痕迹（ADR-2），碰它等于把「已接管」改回「被释放」。
- 周期/批大小/事务预算/退避沿用 `config.lockSweep*`（1s / 100 / 500ms / 1s→30s），不新造参数。
- 关单时延 ≤5s 必须注入时钟验证，不靠真实等 300s。
- 关停沿用 1.3：先停扫描器等在途轮，再关 HTTP、再 `$disconnect`；3s 上限由两个扫描器**并行**等。

**Never:**
- 不做 UI（2.2b）、订单/票查询（2.6）、退款与告警（3.2/3.3）、运营强制回收（3.1）。
- 不发「超时回调」、不调 `settlePayment`、不插票、不动 `amount_cents`。
- 不新建迁移/表/索引（`@@index([status, expiresAt])` 已是本查询形状）。
- 不改 1.3 的 `lock-sweeper` 与 2.2 的结算；两套扫描器共用参数，不共用退避状态（`orderId` vs `lockId`）。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|---|---|---|---|
| 正常超窗 | `pending`，`expires_at <= now` | 订单 `closed` + 座位 `available`，同事务，票 0 | — |
| 再扫同一单 | 已 `closed` | 不再命中，零写入 | 幂等 |
| 未到窗 | `pending`，`expires_at > now` | 不动 | — |
| 已支付但过窗 | `paid`，`expires_at <= now` | 不动，座位仍 `sold`、票仍 1 | 谓词挡住 |
| 回调与扫描并发 | 同一 `pending` 单 | 恰一方赢：回调赢 → `paid`/`sold`/票 1；扫描赢 → `closed`/`available`/票 0。无 5xx | 后到者 0 行即放弃 |
| 座位已不在 `locked` | 超窗，座位 `available`/`sold` | 订单仍 `closed`，座位不动，warn | 只关单，不卡死 |
| 座位已删 / 场次不符 | 超窗 | 订单 `closed`，无行可改，warn | 同上 |
| 超批 | 到期数 > 批大小 | 本轮只处理一批，剩余留下一拍（`hasMore`） | 预算到点收手 |
| 单条抛错 | 一条事务冲突/超时 | 该条 warn 并退避，同轮其余照常 | 不中断整轮 |
| 关闭后出口恢复 | 同座位重新锁座 + 下单 | 201 / 201（偏唯一索引 `WHERE status <> 'closed'` 放行） | — |
| 接管痕迹不变 | 扫描后回读 `lock` 行 | `released_at` 仍是 2.1 写入值 | 不写 lock 表 |

</frozen-after-approval>

## Code Map

- `src/seat/lock-sweeper.ts` — 结构母本：批循环 + 预算 + 退避 + `set_config('statement_timeout')`、`setInterval().unref()` + 重入布尔 + 在途 promise、`stop` 等收尾。抄形状，不 import 内部函数。
- `src/seat/seat-release.ts` `releaseLockedSeat(tx, { seatId, showId })` — `locked→available` 唯一入口，返回 boolean。
- `src/order/payment.service.ts` — 2.2 结算的 `SELECT ... FOR UPDATE`；本故事的订单条件更新与之排队，**不要改它**。
- `src/shared/config.ts` — `orderPaymentWindowSeconds=300` 与 `lockSweep*` 六项，全部沿用。
- `src/server.ts` — `startLockSweeper()` 与 `stopSweeperWithTimeout()`（3s 上限）的接线点。
- `prisma/schema.prisma` — `Order` 的 `status`/`expiresAt` 与 `@@index([status, expiresAt])`；`lock`/`order` 无外键，删场次不级联。
- `tests/concurrency/lock-timeout.test.ts` — 夹具与时钟注入范例（`{ now }` 注入、`waitFor`）；新测试照抄，`afterAll` 清理序 ticket→order→lock→seat→show。`tests/payment-callback.test.ts:newPendingOrder` 是「经真实接口造 `pending` 单」的现成做法。

## Tasks & Acceptance

**Execution:**
- [ ] `src/order/order-sweeper.ts` -- `sweepExpiredOrders({ now, limit, budgetMs })` + `startOrderSweeper` / `stopOrderSweeper` / stats；单条事务 = 条件更新订单 → `releaseLockedSeat` -- FR-10 / ADR-4 / NFR-2
- [ ] `src/server.ts` -- 启动拉起，关停并行等两个扫描器（仍 3s 上限） -- 关停顺序
- [ ] `tests/concurrency/order-timeout.test.ts` -- 矩阵逐行 + 与回调并发 + 时延 ≤5s（注入时钟）+ 不写 lock 表 + 出口恢复 -- NFR-2 / NFR-1
- [ ] `README.md` -- 超时关单一段（含 psql 改 `expires_at` 的演示法）、测试树与计数 -- 交付文档

**Acceptance Criteria:**
- Given `pending` 且 `expires_at` 已过，when 扫到，then 订单 `closed`、座位 `available`、无票，且该座位能重新锁座并下单
- Given `expires_at` 刚过，when 注入时钟推进并等一拍，then 订单在之后 ≤5s 内 `closed`（NFR-2）
- Given 已 `paid` 的订单越过 300s，when 扫描跑过，then 仍 `paid`、座位 `sold`、票 1 张
- Given 关单成功，when 回读 `lock.released_at`，then 仍是 2.1 接管时的值
- Given SIGTERM 且扫描在途，when 关停，then 在途轮收尾后才断开数据库

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Design Notes

**为什么先关单后放座位。** 订单行是本故事与 2.2 的唯一同步点：2.2 用 `FOR UPDATE`，这里用条件更新，同一行锁上排队，后到者 `WHERE status='pending'` 命中 0 行即放弃。先放座位会留下「座位可选、订单 pending」的瞬间，回调再来就撞 `locked→sold` 0 行而整笔回滚 —— 钱收了票出不了。

**为什么两套扫描器不抢行。** 1.3 只取 `released_at IS NULL`；`pending` 单的锁已被 2.1 接管，两集合按定义不相交，同一座位不会被跃迁两次。唯一重叠面是「同座两张单」，由 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'` 挡住，所以新扫描器不需要任何跨模块锁。

**评审口径**：2 轮（盲审 + 边界）。与 1.3 同构，同类风险 1.3 已三轮覆盖；边界层必须专门回答「两个扫描器同写 `seat` / 有没有对同一座位的两次跃迁尝试」。

## Verification

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm test` -- expected: 既有 206 项全绿 + 新增 `order-timeout.test.ts` 全绿

**Manual checks:**
- 下单拿到 `pending` → `psql "$DATABASE_URL" -c "UPDATE \"order\" SET expires_at = now() - interval '1 minute' WHERE id = <id>;"` → 1s 内日志出现关单、座位图回可选、可重新锁座下单。
