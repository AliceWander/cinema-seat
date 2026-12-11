---
title: 'Story 2.2b 支付页与 mine 跨域合并'
type: 'feature'
created: '2026-12-12'
status: 'done'
route: 'dispatch'
review_loop_iteration: 2
baseline_commit: '9b5c2ff'
context:
  - '{project-root}/AGENTS.md'
---

> **2026-12-12 人方批准：三处决策按推荐执行（B 同页状态机 / A 暴露 timeout 出口 / B 新增 `pending` 字段）。**
> 冻结块自此锁定，改动只能按 `AGENTS.md` 的「规格冻结块的处理顺序」与 `decision-log.md` D-057 处理
> —— 在 `## Spec Change Log` 写建议 + 待确认，原文不动。实现中与原矩阵不符的两处已按该纪律登记为建议。

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 2.1–2.6 把后端写路径与读路径全打通了，但浏览器里点不出「付款 → 拿票」：锁座之后没有任何入口下单，付完款也没有任何地方能看到票；更糟的是下单接管会置位 `lock.released_at`，座位图的 `mine` 立刻变 false，观众**自己那个待支付的座位**被显示成「被他人锁定」且点不动（`deferred-work.md` 的 open 项，2.1 Design Notes 已裁定「2.2 接入支付页时在路由层合并」）。FR-6 / FR-7 / FR-8 / FR-10 的用户可见面目前只存在于 curl 与测试里。

**Approach:** 在既有单页应用里把座位图从「只能锁」延伸到「锁 → 下单 → 模拟支付 → 结果」：选中自己已锁的座位时出现「去支付」，下单成功后同一页面进入支付态（**不跳路由**，座位图常驻可见，变灰的那一格就是价值证据）；支付用 mock 网关的三个出口驱动三态回显（`success` → 出票、`fail` → 关单释放、`timeout` → 什么都不发生，等 2.5 的扫描关单）；`mine` 的跨域部分在**组合根**合并（`src/app.ts` 注入订单域的只读查询），`src/seat/` 不反向依赖 `src/order/`。身份只有一份实现：`web/src/client-id.ts` 的 `getClientId()`，与 1.4b 的取消入口同源。

## Boundaries & Constraints

**Always:**
- 身份只从 `web/src/client-id.ts` 的 `getClientId()` 取，随 `X-Client-Id` 上送；**禁止**在组件里另存 `clientId`、另生成 UUID、或读第二个 storage key（`AGENTS.md`「前端身份与支付页的归属」）。
- 每次座位图请求都带同一个 `clientId`；未就绪时按匿名请求（服务端保证 200 且 `mine` 全 false），不得因此 400。
- 三态只信后端返回的 `order.status`。前端本地状态（点击过什么、倒计时归零）**不得**用来推断「已支付 / 已关闭」。
- 倒计时只是展示：由 `expiresAt` 与本地时钟算剩余秒数；归零只表示「可能即将关单」，必须等后端说 `closed` 才切换 UI（关单由 2.5 的扫描做，≤5s）。
- 金额只在展示层除 100 格式化（`amountCents` 整数分，NFR-5）；禁止任何金额用浮点参与计算或再落库。
- 支付成功后刷新座位图（该座位应变 `sold`），并就地显示**这一次**出的票（票号 + 座位 + 场次）。
- `mine` 的跨域部分在组合根合并；`src/seat/` 禁止 import `src/order/`（依赖方向单向，见 `epic-2-context.md`）。
- 面板的每个失败分支都按错误码给独立措辞，不把 409 说成「座位已被选」、不把超时说成「支付失败」。

**Never:**
- 不引入路由库（react-router 等）、不手写 history、不做 URL 深链 —— 支付态不占用 URL（理由见决策 1）。
- 不新增后端写接口：下单复用 2.1 的 `POST /api/shows/:showId/seats/:seatId/orders`，支付复用 2.2 的 `POST /api/mock-gateway/pay`，查复用 2.6 的 `GET /api/orders` / `GET /api/tickets`。
- 不做「我的票」完整列表页：本故事只显示刚出的那一张票（完整列表进 `README.md` 未做清单）。
- 不新增表 / 迁移 / 错误码；若确实需要新错误码，必须同步 `web/src/api.ts` 的 `API_ERROR_CODES`（`tests/error-code-contract.test.ts` 双向守）。
- 不做登录 / 会话 / 身份加固：口径仍是「同一浏览器、不防伪造、清 localStorage 即换身份」（`deferred-work.md` 已声明）。
- 不在前端自行判定超时并显示「已关闭」；不为演示缩短支付窗口（`config.orderPaymentWindowSeconds` 不做环境变量）。

## I/O & Edge-Case Matrix

| Scenario | Trigger / State | Expected UI | Error Handling |
|---|---|---|---|
| 选中自己已锁的座位 | `mine=true` 且 `status=locked` | 出现「去支付」，不发请求 | 取消入口同时保留（1.4b 行为不变） |
| 去支付成功 | `POST .../orders` → 201 | 进入 pending 面板：座位、场次、金额、剩余秒数 | — |
| 重复下单 | 409 `ORDER_ALREADY_EXISTS`（错误体带顶层 `order` 摘要） | **不报错**，直接按摘要的 `status` 进入对应态（pending → 支付面板；paid → 成功态；closed → 关单态） | 摘要缺失（P2002 兜底）时提示「该座位已有订单，请刷新」 |
| 锁已被取消 / 从未持有 | 400 `NO_ACTIVE_LOCK` | 面板收起、座位图刷新、提示「这把锁已失效，请重新选座」 | — |
| 锁刚过期 | 409 `LOCK_EXPIRED` | 「锁已超时，请重新选座」 | 与上一行措辞分开 |
| 座位状态异常 | 409 `SEAT_NOT_LOCKED` | 「座位状态异常，请刷新后重试」 | 脏数据兜底，正常走不到 |
| 支付成功 | 网关 `result=success` → 200 `paid` | 成功态：票号、座位、场次；座位图该格变 `sold` | 重复点击不重复出票（后端幂等，N≥3 次同结果） |
| 支付失败 | `result=fail` → 200 `closed` | 关单态：「支付失败，座位已释放」+「重新选座」 | — |
| 网关超时 | `result=timeout` → 200 `pending` | 面板标记「等待支付窗口结束」，倒计时继续；归零后每 1s 轮询订单态，直到 `closed` → 「支付超时，系统已关闭订单并释放座位」 | 轮询上限 30 次后停手并提示手动刷新（不假装成功） |
| 刷新页面（有 pending 单） | bootstrap `GET /api/orders?page_size=100` | 取最近一条未过期的 `pending` → 直接回到该订单支付态 | 列表被翻页挤出首页时退回座位图（不猜） |
| 刷新页面（无 pending 单） | 同上 | 停在座位图，无提示 | — |
| 支付时订单已不存在 | 404 `ORDER_NOT_FOUND` | 「订单不存在或已失效」+ 回座位图 | 与他人订单同码，不区别 |
| 状态与本次支付相斥 | 409 `ORDER_NOT_PAYABLE` | 「订单状态与本次支付相斥，请刷新确认」 | 需人工介入的信号，不只提示重试 |
| 并发冲突 | 409 `CONCURRENT_CONFLICT` | 「操作冲突，请稍后重试」+ 刷新订单态 | 可重试，与上面两条分开 |
| 双标签页同时下单 | 一者 201、一者 409 带摘要 | 后者进入同一订单的支付态 | 不出现「两个支付面板」 |
| 支付中重复点击 | 按钮在请求期间禁用 | 只有一次在途请求 | 禁用态按请求结束解除，不靠定时器 |

</frozen-after-approval>

## 待批决策（三处）

> 这三处决定 spec 的体量与后端改动面。**未批准前不必实现**；建议都给了推荐项与代价，可以直接勾选。

### 决策 1：支付页与座位图的关系

| | A 独立路由 `/pay/:orderId` | B 同页状态机（**推荐**） | C 模态弹层 |
|---|---|---|---|
| 实现 | 新增 router 依赖或手写 hash 路由 + 直连刷新 bootstrap | App 里加 `payState`，面板占「选中座位」提示区 | `<dialog>` 覆盖座位图 |
| 深链 / 分享 | 可以 | 不可以（刷新靠 `GET /api/orders` 恢复） | 不可以 |
| 演示效果 | 座位图被切走，要返回才看到变灰 | 座位图常驻，付款瞬间能看到那格变灰 | 座位图被遮住，要关掉才看到 |
| 代价 | +60~100 行、多一个依赖评审点、`App` 双入口 | 最少；但 `App.tsx` 已有 491 行，本故事会再加约 150 行 | a11y（焦点陷阱 / Esc）成本 |
| spec 体积 | 多一节「URL 契约 + 刷新路由恢复」 | 无额外小节 | 多一节「模态与焦点管理」 |

**推荐 B**，依据：① `epics.md` 的 UX 段把「座位图变灰」定为**唯一的价值证据载体**，独立路由会把证据切走；② 支付页需要的东西（`clientId`、场次上下文、座位行列、座位图刷新能力）座位图页全都有，跳转只是搬运；③ 深链没有消费者——本系统没有「把支付链接发给别人」的场景，而 `GET /api/orders` 已经能兜住刷新；④ 不引入新依赖。
**代价**：`App.tsx` 会更长。缓解：把面板拆成 `web/src/PaymentPanel.tsx`（纯展示 + 回调），`App.tsx` 只留状态与请求。

### 决策 2：`timeout` 出口要不要暴露在 UI

- **A（推荐）暴露**：第三个按钮「模拟网关超时（不回调）」。它是**唯一能让 2.5 的自动关单在界面上被看见**的入口；但支付窗口 300s 且不做环境变量（`config.ts` 的既定口径），演示时要等 5 分钟才看到 `closed`，因此本故事的演示主路径仍是 `fail`（立即关单），`timeout` 只做「订单保持 pending、座位仍在手」的中间态回显 + 倒计时归零后的轮询。
- **B 不暴露**：只保留 success / fail 两个按钮。界面更简单，但「无回调 → 关单」这条 FR-8 的可见证据缺一环，评审时只能指测试。

**推荐 A**，并把轮询写死（归零后 1s/次、上限 30 次）。**代价**：多一个按钮 + 一段轮询逻辑 + 一条 DOM 用例（用假时钟推进）。
**另需你确认**：是否接受「演示 `timeout` 到 `closed` 需要真等 300s」。若不接受，唯一替代是给 `config` 加演示开关——这会打破「支付窗口不做环境变量」的既有决定，本 spec 不主动提。

### 决策 3：`mine` 的跨域合并落点与字段

| | A 覆盖 `mine` | B 新增 `pending` 字段（**推荐**） |
|---|---|---|
| 语义 | `mine = 有效锁 ∪ 本人 pending 单` | `mine = 有效锁`（1.4b 不变）；`pending = 本人有 pending 单覆盖该座位` |
| 取消入口 | 会误判：pending 单的锁已置 `released_at`，点取消必得 409 | 不变，仍只认 `mine` |
| 支付入口 | 需要前端另判「这单是不是我的」才能决定给不给取消按钮 | 由 `pending` 决定，两个入口各认一个字段 |
| 后端改动 | 组合同上，但不加字段 | 同上；DTO 多一个布尔 |
| 1.4b 测试 | 需改写「mine 的唯一来源是有效锁」的多条断言 | 不动 |

**推荐 B**：`mine` 表达的是「这把锁归你，可取消」，`pending` 表达的是「这个座位正等你付钱」。合并成一个布尔会让「可取消」这个动作指向一个必然失败的请求（锁已被订单接管，`released_at` 非空）。DTO 加字段是 additive，`tests/seat-map.test.ts` 的三种来源断言不受影响。
**落点**（两个方案都必须）：`seat-map.routes.ts` 改成工厂 `createSeatMapRouter({ findPendingSeatIds })`，实现由 `src/app.ts` 绑定订单域的只读查询 —— `src/seat/` 不 import `src/order/`。**代价**：`seatMapRouter` 这个 module 级单例要改签名，`src/app.ts` 与 `tests/seat-map.test.ts` 的装配点跟着改（约 10 行）。

## Code Map

- `web/src/App.tsx` — 支付态状态机（`payState: PayPanelState | null`，`phase` 独立于 `order.status`）、`openOrderPanel` / `handleOrder` / `handlePaySeat` / `handlePay(result)`、刷新后的 bootstrap、窗口到期后的关单轮询、把 `clientId` 传给所有请求。
- `web/src/PaymentPanel.tsx` — **新建**：三态渲染 + 倒计时 + 三个按钮（success / fail / timeout）+ 禁用态；纯展示，不发请求（回调交给 `App`，便于 DOM 测试单独渲染）。
- `web/src/SeatMap.tsx` — 锁座成功后父级渲染「A3 已锁定 · 去支付」操作条；座位格新增 `onPay` 入口（只对 `pending=true` 的格可点，`is-pending` 附加类）—— 实现与原意图不同，理由见 `## Spec Change Log` 第二条。
- `web/src/api.ts` — 新增 `createOrder` / `payWithMockGateway` / `fetchOrders`（`fetchTickets` 本故事无消费者，未加，见 Implementation Notes）；`API_ERROR_CODES` 已含本故事用到的全部码，**不新增**。
- `web/src/types.ts` — 新增 `OrderStatus`、`OrderItem`（按 2.6 的 `OrderListItemView` 抄字段）、`TicketItem`。
- `src/order/query.service.ts` — 新增只读 `findPendingSeatIds(showId, holderId): Promise<Set<number>>`：`holder_id = ? AND show_id = ? AND status = 'pending'`，**不滤 `expires_at`**（理由见 `## Spec Change Log` 第一条；走 `order_holder_id_status_idx`）。
- `src/seat/seat-map.routes.ts` — 改工厂函数 `createSeatMapRouter({ findPendingSeatIds })`：先取集合，再调用 `getSeatMap(showId, holderId, pendingSeatIds)`。
- `src/seat/seat-map.service.ts` — `SeatView` 加 `pending: boolean`；`getSeatMap` 增加一个**纯值参数** `pendingSeatIds?: ReadonlySet<number>`（只收 id 集合，不收订单对象，座位域不认识订单语义），缺省为空集 → `pending` 全 false。排序与 DTO 组装仍在这一处，路由不重写 DTO。
- `src/app.ts` — 装配：`createSeatMapRouter({ findPendingSeatIds })`，实现绑定订单域。
- `tests/app-pay.dom.test.tsx` — **新建**：三态 × 失败分支 × 刷新恢复 × 倒计时轮询（假时钟）。
- `tests/seat-map.test.ts` — 补 `pending` 字段的三种来源断言（本人 pending / 他人 / 已 closed）。

## Tasks & Acceptance

**Execution:**（批准后再勾）
- [x] `web/src/types.ts` / `api.ts` — 三个请求函数（`createOrder` / `payWithMockGateway` / `fetchOrders`）+ 视图类型 -- FR-6 / FR-7 / FR-11
- [x] `src/order/query.service.ts` — `findPendingSeatIds` -- FR-10
- [x] `src/seat/seat-map.service.ts` + `routes.ts` + `src/app.ts` — `pending` 字段与工厂注入 -- FR-10 / ADR-3
- [x] `web/src/PaymentPanel.tsx` — 三态 + 倒计时 + 三按钮 -- FR-7 / FR-8
- [x] `web/src/App.tsx` — 状态机 + 下单 + 支付 + 刷新恢复 -- FR-6 / FR-7
- [x] `tests/app-pay.dom.test.tsx` / `tests/seat-map.test.ts` — 矩阵逐行 -- FR-6/7/8/10/11
- [x] `README.md` — 支付页一段（含演示脚本）+ 目录树与计数 -- 交付文档

**Acceptance Criteria:**
- Given 我锁住一个座位，when 我点它，then 出现「去支付」且同时保留「取消」入口（1.4b 不回归）
- Given 我点「去支付」，when 后端 201，then 面板显示座位 / 场次 / 金额（¥45.00）/ 剩余秒数
- Given 支付成功，when 网关返回 `paid`，then 面板显示票号且座位图该格变 `sold`
- Given 支付失败，when 网关返回 `closed`，then 面板文案是「支付失败，座位已释放」，不是「超时」
- Given 网关超时不回调，when 倒计时归零且扫描把订单置 `closed`，then 面板切换为超时文案；**在收到 `closed` 之前不得自行切换**
- Given 我有未支付订单，when 刷新页面，then 自动回到该订单的支付面板；没有 pending 单时停在座位图
- Given 同一浏览器的两个标签页，when 一个完成支付，then 另一个下次刷新看到 `closed` / `paid` 的真相，不出现两个并存面板
- Given 他人订单 / 已失效订单，when 发起支付，then 404 文案不泄漏「存在但属于别人」

## Implementation Notes

**实现记录（2026-12-12）。** 三处决策全部按批准执行，未新增后端写接口、未新增表 / 迁移 / 错误码。

- **后端**：`src/order/query.service.ts` 新增 `findPendingSeatIds(showId, holderId)`（只回 id 集合）；
  `src/seat/seat-map.service.ts` 的 `SeatView` 加 `pending: boolean`，`getSeatMap` 收一个**纯值参数**
  `pendingSeatIds?: ReadonlySet<number>`（缺省空集，1.1 的只读契约不变）；`src/seat/seat-map.routes.ts`
  由 module 级单例改为工厂 `createSeatMapRouter(deps)`；`src/app.ts` 在组合根绑定实现
  —— `src/seat/` 没有一行 import 指向 `src/order/`，`tests/module-boundary.test.ts` 仍绿。
- **前端**：`web/src/PaymentPanel.tsx`（新建，纯展示 + 回调）；`web/src/App.tsx` 加支付态状态机、
  刷新恢复、到期关单轮询；`web/src/api.ts` 加 `createOrder` / `payWithMockGateway` / `fetchOrders`
  并让 `requestJson` 支持 JSON 请求体；`web/src/types.ts` 加订单 / 网关类型；`SeatMap` 支持
  `pending` 座位可点（`onPay`）与 `is-pending` 附加类（不新增 `seat--*` 状态类，契约测试仍守得住）。
- **入口的三个来源**：① 锁座成功后出现「A3 已锁定 · 去支付」操作条；② 点座位图上 `pending` 的座位；
  ③ 刷新后 bootstrap 找回最近一笔 `pending` 订单直接开面板。三者都走同一个 `openOrderPanel`。
- **未实现**：`fetchTickets`（Code Map 里列过）。原因：本故事不显示票列表（`Never` 已写），
  唯一可能的消费者是「刷新后看已出的票」，而那是完整票列表页的事。留着就是无人调用的死代码，
  2.6 的 `GET /api/tickets` 仍在，等真正要列表页时再包一层。
- **测试数**：266 → **285**（`tests/app-pay.dom.test.tsx` 14 项、`tests/seat-map.test.ts` 19 → 24 项），
  `npm run typecheck` 干净。
- **反向验证（两条，都真跑过再回退）**：
  ① 把 `findPendingSeatIds` 的 `WHERE` 加上 `expires_at > now` → 「窗口已过但订单仍 pending」变红
  （`expected false to be true`），撤掉后复绿 —— 这条钉住「状态是唯一真相、不看时间」。
  ② 在关单轮询里加一段「本地时钟到点就 `setPayState(phase:'closed')`」→
  「窗口已过但服务端迟迟不关单」变红，撤掉后复绿 —— 这条钉住「前端不得自行判定已关闭」。

**评审轮补充（2026-12-12，round 2）。** 2 条 patch（详见 `## Review Triage Log` Round 2）：

- **`openOrderPanel` 打开 closed 订单时按后端时间戳算成因**：409 摘要找回与 NOT_PAYABLE 恢复
  是轮询照不到的两条路，成因不能靠面板兜底猜。测试 292 条里新增的 2 条（超时被找回 / 失败被找回）
  钉住它；反向验证：回退该行 → 超时用例红。
- **边界契约补动态 `import()` 一路**：`from` 语法之外的越界形态。反向验证：注入动态 import → 红。
- 顺带钉死一个「看起来像反模式但不是」的点（Triage #3）：直连路径按点击判成因、轮询路径按
  时间戳判成因——两条路径的因果信息来源不同，各自都用最可靠的那个。

**测试数复评：290 → 292**（`app-pay.dom` 18 → 20）。

**评审轮补充（2026-12-12，round 1）。** 10 条 patch、2 条 defer、4 条 false，逐条见 `## Review Triage Log`。
代码侧改了四处：

- **网络异常不再说「支付失败」**：`requestJson` 的 fetch 抛错（非 `ApiError`）时文案改为
  「网络异常，支付结果未知，请刷新页面确认订单状态」——请求可能已到后端并完成结算，
  断言失败就是撒谎。三条已知错误码（404 / 409 相斥 / 409 冲突）的措辞不变。
- **关闭成因改由后端时间戳判**：新增 `closedReasonOf(order)`，`closed_at < expires_at` → `fail`，
  否则 → `timeout`。原实现按「当前这次点的是不是 timeout」猜，另一标签页点「失败」时这一侧会
  显示「支付超时」。
- **409 摘要缺失的文案按冻结矩阵对齐**：改为「`A3` 已有订单，请刷新页面」。
- **依赖方向补了静态契约**：`tests/module-boundary.test.ts` 新增「座位域不 import 订单域」
  （原先那条只拦 ORM 碰表，一行 `import { findPendingSeatIds } from '../order/...'` 完全拦不住，
  而代码注释与 `deferred-work` 都声称「照旧能拦住」——这是本轮最值得记的一条）。

**测试数复评：285 → 290**（`app-pay.dom` 14 → 18、`module-boundary` 5 → 6）。
**新增三条反向验证**：注入跨域 import → 边界契约红；删掉轮询上限分支 → 上限用例红
（`Unable to find … role "alert"`）；把 `closedReasonOf` 强制返回 `'timeout'` → 成因用例红
（`expected '支付超时…' to be null`）。三条均回退后复绿。

## Spec Change Log

> 按 `AGENTS.md`「规格冻结块的处理顺序」：以下两处是**建议文本 + 待确认**，冻结块原文一字未动。

- **2026-12-12 · 建议改 I-O 矩阵「刷新页面（有 pending 单）」一行。** 原文写「取最近一条**未过期**的
  `pending`」；实现取的是「最近一条 `pending`」，**不看 `expiresAt`**。依据：`settlePayment` 显式不判
  `expires_at`（`src/order/payment.service.ts` 注释：「`pending` 就付、`closed` 就拒」），
  所以过期但尚未被扫描关掉的订单**仍然付得成**；按时间过滤会把它从界面抹掉，座位反而显示成
  「他人锁定」——正是本故事要修的 bug 的另一种形态。`tests/seat-map.test.ts` 有一条用例钉住这个事实
  （「窗口已过但订单仍 pending：pending 保持 true」）。**建议改为**：「取最近一条 `pending`（不看
  `expiresAt`：状态是唯一真相，窗口到期与否由 2.5 写进状态）」。
- **2026-12-12 · 建议改 I-O 矩阵「选中自己已锁的座位」一行。** 原文写「选中自己已锁的座位时出现
  『去支付』，取消入口同时保留（1.4b 行为不变）」——两句在交互上不可同时成立：点自己已锁的座位
  当前就是「取消」（1.4b 的一次点击），要「出现去支付」就得改成二次确认，那 1.4b 的体验与用例都会变。
  实现选择**不动 1.4b**：「去支付」的入口是 ① 锁座成功后出现的操作条 ② 点 `pending` 的座位
  ③ 刷新恢复。**建议改为**：「锁座成功后出现『A3 已锁定 · 去支付』操作条；点 `pending` 的座位回到
  支付面板；点自己已锁的座位仍是取消（1.4b 不变）」。

## Review Triage Log

### Round 2（2026-12-12）· 复核 round 1 的 patch（只审 diff，三路）

5 条结论：**2 patch、3 false**。round 1 的 10 条 patch 逐条重审：8 条直接通过，
2 条挖出延伸问题（下表 #1、#2）。

| # | 路 | 发现 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | 边界 | `openOrderPanel` 恒置 `closedReason: null`。409 摘要找回（`handleOrder` → `openOrderById`）与 `ORDER_NOT_PAYABLE` 恢复重读都可以把 **closed** 订单装进面板，而关单轮询只在 `phase='pending'` 时跑、救不了这两条路；`closedReason=null` 被面板兜底渲染成「支付失败，座位已释放」——扫描关单（真超时）的订单就被说错了。与 round 1 #4 是同一类病（前端替后端断言事实），换条入口还活着 | patch（medium） | `openOrderPanel` 打开 `closed` 订单时按 `closedReasonOf(item)` 算成因；新增 2 条用例（超时被找回 / 失败被找回，409 mock 改为复用预置订单）；**反向验证**：把该行回退成 `null` → 超时用例红，恢复后复绿 |
| 2 | 验证缺口 | round 1 新增的边界契约只认 `from`；动态 `await import('../order/…')` 没有关键字 `from`，一行绕过——契约名是「座位域不 import 订单域」，声称的范围比实际宽 | patch（low） | 补 `IMPORTS_ORDER_DOMAIN_DYNAMIC`（`import\s*\(\s*['"][^'"]*\/order\/`）并入同一条契约；**反向验证**：向 `seat-map.service.ts` 注入一行动态 import → 红，移除后复绿 |
| 3 | 盲审 | `handlePay` 直连路径的 `closedReason` 仍按「这次点的是不是 timeout」判——形似 round 1 #4 删掉的反模式 | false | 直连路径**有**因果事实：点击的就是网关裁决，后端 200 确认。且 `result='timeout'` + `status='closed'` 不可达（timeout 出口后端不关单；已关单则 409 `ORDER_NOT_PAYABLE`）。反方向的反例反而证明它对：窗口已过但扫描未到 + 用户点「失败」→ `closed_at > expires_at`，按时间戳会误判成「超时」，按点击判才是对的。**两条路径各用各自最可靠的信号**（直连 = 点击，轮询 = 时间戳），不改 |
| 4 | 盲审 | `closedReasonOf` 在 `closedAt=null`（closed 却无时间戳）时兜底 `'timeout'`，是一次静默猜测 | false | 后端两条关单路径（网关 fail 当场关、2.5 扫描）都写 `closed_at`，该分支不可达；防御分支总要选一边，且两个调用点的 `status` 已确认是 `closed` |
| 5 | 边界 | 关单轮询读到 `item === undefined`（订单被翻页挤出首页）时静默 `return`，继续轮询到上限 | false | 上限 30 拍兜住、停手后提示手动刷新，与「不假装成功」一致；「挤出首页」属 2.6 的分页语义，本故事不扩（个人订单量下 100 条封顶够用） |

### Round 1（2026-12-12）· 盲审 / 边界 / 验证缺口三路

16 条规范化结论：**10 patch、2 defer、4 false**。判定口径：`intent_gap` 改规格、`bad_spec` 改规格并回填、
`patch` 直接改代码、`defer` 进 `deferred-work.md`。

| # | 路 | 发现 | 判定 | 处置 |
|---|---|---|---|---|
| 1 | 盲审 | `Verification` 的手动检查写「刷新页面仍能看到这张票（`GET /api/tickets`）」，但 `fetchTickets` 从未实现、刷新只恢复 `pending` —— 这条检查**做不出来** | patch（high，红线：文档与代码不一致） | 改写为「已支付的订单刷新后不再弹面板」，并说明原因 |
| 2 | 验证缺口 | `module-boundary.test.ts` 只拦「ORM 碰对方的表」；一行 `import { findPendingSeatIds } from '../order/...'` 完全拦不住，而 `seat-map.routes.ts` 注释、`deferred-work`、本 spec 的 Always 都声称「照旧能拦住」 | patch（high） | 新增静态契约「座位域不 import 订单域」；**反向验证**：注入该 import → 红 |
| 3 | 边界 | 轮询「上限 30 拍后停手并提示手动刷新」是矩阵里明文要求的一行，**零用例**；「窗口已过」那条只验证了不谎称关闭 | patch | 新增用例（`neverClose` 让扫描器停摆，推进 31 拍后断言提示出现且列表请求数不再增长）；**反向验证**：删掉上限分支 → 红 |
| 4 | 边界 | 轮询读到 `closed` 时 `closedReason: current.closedReason ?? 'timeout'` —— 只要不是本面板点 timeout 关的，一律归因超时。另一标签页点「失败」时这里会说「支付超时」 | patch（medium） | 新增 `closedReasonOf(order)`：`closed_at < expires_at` → `fail`，否则 `timeout`（两个值都来自后端）；新增用例；**反向验证**：强制返回 `'timeout'` → 红 |
| 5 | 盲审 | `handlePay` 的 else 分支把**网络中断 / 请求超时**也写成「支付失败：…」，而请求可能已到达后端并出票 | patch（medium） | 非 `ApiError` 单独分支：「网络异常，支付结果未知，请刷新页面确认订单状态」；新增用例（`payThrows`） |
| 6 | 边界 | 409 `ORDER_ALREADY_EXISTS` 但错误体无摘要（P2002 兜底）这条分支既没用例，文案也没按矩阵（矩阵写「该座位已有订单，请刷新」） | patch | 文案改为「`A3` 已有订单，请刷新页面」；新增用例断言提示且不开面板 |
| 7 | 盲审 | Code Map 写 `findPendingSeatIds` 带 `expires_at > 应用时钟`，实现不滤 —— 且这条与本 spec 的 Spec Change Log 第一条自相矛盾 | patch（文档） | 改 Code Map 并与变更记录互链 |
| 8 | 盲审 | Code Map 写「座位格本身**不加**入口」，实现给 `SeatMap` 加了 `onPay` | patch（文档） | 改 Code Map，指向 Spec Change Log 第二条 |
| 9 | 盲审 | Code Map 的函数名 `handleStartPayment` 不存在（实际是 `openOrderPanel` / `handleOrder`） | patch（文档） | 改 Code Map |
| 10 | 盲审 | `Verification` 手动检查里有一行「`mkdir` 级联：两个标签页…」——乱码，不是「双标签页」 | patch（文档） | 改为「双标签页」并写清 201/409 的预期 |
| 11 | 边界 | 支付面板开着时切场次：面板仍是上一场的订单，座位图已换场，`paid` 文案「座位图上这一格已变为已售」指向不存在的格 | defer | 属交互设计取舍，本故事 AC 未覆盖；记入 `deferred-work.md`，与「我的票」列表页一并考虑 |
| 12 | 边界 | AC「双标签页一个完成支付」只有 DOM 替身用例，没有真实后端并发用例 | defer | 真实并发由 `tests/concurrency/order-timeout.test.ts` 的交叉故事用例承担（网关 timeout → 关单 → 座位可重锁）；双标签页的**同座位下单**由 2.1 的 409 摘要路径覆盖，重复建设不划算 |
| 13 | 盲审 | `phase='paid'` 且 `ticketId=null`（摘要恢复 / 轮询发现他处已付）时文案是「已出票。」没有票号 | false | 「已出票」是事实（`paid` 必然已有票），缺的只是号；2.6 无详情接口、本故事不做票列表，编一个号比留白更糟。已在 Open Questions 3 记录 |
| 14 | 边界 | 点 `pending` 座位时只发只读 `GET`，没禁用座位图，可重复点 | false | 每次都是无副作用读；禁用反而让整张图闪，与 1.2 的「只禁被点的那个」纪律冲突 |
| 15 | 验证缺口 | `findPendingSeatIds` 的 `show_id` 过滤没有专门用例（同 holder 在别场有 pending 单） | false | `seat.id` 全局唯一，构造不出「同一 id 跨场次」；该过滤是防御性条件，测不出差异即说明不可测，不写假用例 |
| 16 | 验证缺口 | AC「他人订单 404 不泄漏存在性」在本 story 只有 DOM 替身 | false | 真实后端同码已由 2.2 的回调/网关用例覆盖（`payment-callback.test.ts` 的 404 断言），本条不新增 |

## Design Notes

**为什么支付态不占 URL。** 支付页的身份是「一笔订单」，而不是「一个页面」——同一笔订单在刷新后要靠 `GET /api/orders` 认回来，而不是靠路径里的 id。用 URL 反而要额外回答「这个 id 不是我的怎么办」（那就必须做存在性判定，正是 2.2 与 2.6 一直在避免的事）。不占 URL 的代价是「不能分享支付链接」，而本系统没有这个场景。

**为什么倒计时不是判定。** 前端时钟可被改、可漂移，而订单是否关闭由 `order.status` 与 2.5 的扫描决定（ADR-4：先到者改、后到者幂等放弃）。若前端在归零瞬间就显示「已关闭」，就会出现「界面说关了、库里还 pending」的假一致——这正是本项目反复踩过的「宽容让错误静默」的另一种形态。

**为什么 `pending` 是独立字段而不是复用 `mine`。** `mine` 在 1.4b 的语义是「可取消」的唯一依据。订单接管后锁的 `released_at` 已置位，`mine=true` 却点取消必得 409 —— 把两件事并成一个布尔，等于给 UI 埋一个必然失败的按钮。拆开后每个字段只回答一个问题，两个入口各自可测。

**为什么合并放在组合根。** `epic-2-context.md` 的依赖方向是「订单域可依赖座位域，反之不许」。`seat-map.routes` 直接 import 订单域的查询会破这条线（2.1 Design Notes 当初写的就是这条，写法本身需要更正）。改成路由工厂注入，`seat/` 只声明「我需要一个能告诉我本人 pending 座位的函数」，实现由 `app.ts` 绑定 —— 跨域拼接只发生在装配处。

**为什么支付按钮只暴露 mock 网关。** 真实支付网关不在本系统范围内（FR-7 明确是模拟网关）。前端调 `POST /api/mock-gateway/pay` 时把 `result` 交给按钮，等于把「网关怎么决定」显式化 —— 答辩时能指着按钮说「这里模拟的是网关的选择」，而不是藏在代码里的一个常量。

## Verification

**验收记录（2026-12-12，人方 `npm run dev` 真机点验）：** 主路径（锁座 → 去支付 → 模拟支付成功 →
票号 + 座位变已售）、失败分支、超时语义（不回调保持 pending、扫描关单后自动切「支付超时」）、
刷新恢复、双标签页全部通过。状态自此置 `done`。

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm test` -- expected: 既有 266 项全绿 + `tests/app-pay.dom.test.tsx` 全绿

**Actual (2026-12-12)：** `npm run typecheck` 无错；`npm test` = **18 文件 / 292 项全绿**
（round 1 后 290 + round 2 的 `app-pay.dom` 用例 2）。

> **环境备注（2026-12-12 round 2）**：WorkBuddy 会话的 bash 沙箱里 vitest 的 forks/threads 池
> worker 初始化会断（`__vitest_worker__` 状态丢失，全套件 0 test 失败）；同机器 PowerShell 默认池
> 与 bash + `--pool=vmThreads` 均正常。全量验证以 PowerShell 默认池为准；沙箱内迭代用 vmThreads。

**Manual checks:**
- 真浏览器（`npm run dev`）：锁座 → 出现操作条 → 去支付 → 模拟成功 → 显示票号，座位图该格变「已售」
- 模拟失败：同一路径点「失败」→ 座位回到可选 → 面板文案是「支付失败」，不是「超时」
- 刷新恢复：下单后**不付**、刷新 → 自动回到该订单的支付面板（`GET /api/orders?status=pending`）；
  已支付的订单刷新后**不会**再弹面板（`paid` 是终态，本故事没有票列表页，见 Open Questions 3）
- 双标签页：同一座位两边点「去支付」→ 只有一个 201，另一个 409 带摘要并直接进同一笔订单的面板

## Open Questions

1. **演示 `timeout` → `closed` 要真等 300s**（`config.orderPaymentWindowSeconds` 不做环境变量）。当前建议：演示主路径用 `fail`，`timeout` 只在界面上证明「订单保持 pending、座位仍在我手里」，关单的 ≤5s 由 `tests/concurrency/order-timeout.test.ts` 承担。若你要求界面上完整演示超时关单，需要另议「演示开关」。
2. **支付页刷新恢复靠拉一页列表**（`GET /api/orders?page_size=100` 后本地匹配 id），因为 2.6 明确不做详情接口。个人订单量（每人 ≤4 张活单 + 历史数十）下可接受；若将来要「分享支付链接」，需重新评估详情的存在性泄漏（2.6 Design Notes 已论证）。
3. **完整「我的票」列表页**不在本故事：2.6 的 `GET /api/tickets` 已可用，但 UI 只显示刚出的这张票。
