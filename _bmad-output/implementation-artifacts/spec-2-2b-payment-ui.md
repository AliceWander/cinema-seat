---
title: 'Story 2.2b 支付页与 mine 跨域合并'
type: 'feature'
created: '2026-12-12'
status: 'in-review'
route: 'dispatch'
review_loop_iteration: 0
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

- `web/src/App.tsx` — 支付态状态机（`payState: idle | pending | paid | closed`）、`handleStartPayment` / `handlePay(result)`、刷新后的 bootstrap、把 `clientId` 传给所有请求。
- `web/src/PaymentPanel.tsx` — **新建**：三态渲染 + 倒计时 + 三个按钮（success / fail / timeout）+ 禁用态；纯展示，不发请求（回调交给 `App`，便于 DOM 测试单独渲染）。
- `web/src/SeatMap.tsx` — 选中自己已锁的座位时，父级渲染「去支付」；座位格本身**不加**入口（`mine` 与 `pending` 的取舍在面板里做）。
- `web/src/api.ts` — 新增 `createOrder` / `payWithMockGateway` / `fetchOrders`（`fetchTickets` 本故事无消费者，未加，见 Implementation Notes）；`API_ERROR_CODES` 已含本故事用到的全部码，**不新增**。
- `web/src/types.ts` — 新增 `OrderStatus`、`OrderItem`（按 2.6 的 `OrderListItemView` 抄字段）、`TicketItem`。
- `src/order/query.service.ts` — 新增只读 `findPendingSeatIds(showId, holderId): Promise<Set<number>>`：`holder_id = ? AND show_id = ? AND status = 'pending' AND expires_at > 应用时钟`（走 `order_holder_id_status_idx`）。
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

（待评审轮次后填。）

## Design Notes

**为什么支付态不占 URL。** 支付页的身份是「一笔订单」，而不是「一个页面」——同一笔订单在刷新后要靠 `GET /api/orders` 认回来，而不是靠路径里的 id。用 URL 反而要额外回答「这个 id 不是我的怎么办」（那就必须做存在性判定，正是 2.2 与 2.6 一直在避免的事）。不占 URL 的代价是「不能分享支付链接」，而本系统没有这个场景。

**为什么倒计时不是判定。** 前端时钟可被改、可漂移，而订单是否关闭由 `order.status` 与 2.5 的扫描决定（ADR-4：先到者改、后到者幂等放弃）。若前端在归零瞬间就显示「已关闭」，就会出现「界面说关了、库里还 pending」的假一致——这正是本项目反复踩过的「宽容让错误静默」的另一种形态。

**为什么 `pending` 是独立字段而不是复用 `mine`。** `mine` 在 1.4b 的语义是「可取消」的唯一依据。订单接管后锁的 `released_at` 已置位，`mine=true` 却点取消必得 409 —— 把两件事并成一个布尔，等于给 UI 埋一个必然失败的按钮。拆开后每个字段只回答一个问题，两个入口各自可测。

**为什么合并放在组合根。** `epic-2-context.md` 的依赖方向是「订单域可依赖座位域，反之不许」。`seat-map.routes` 直接 import 订单域的查询会破这条线（2.1 Design Notes 当初写的就是这条，写法本身需要更正）。改成路由工厂注入，`seat/` 只声明「我需要一个能告诉我本人 pending 座位的函数」，实现由 `app.ts` 绑定 —— 跨域拼接只发生在装配处。

**为什么支付按钮只暴露 mock 网关。** 真实支付网关不在本系统范围内（FR-7 明确是模拟网关）。前端调 `POST /api/mock-gateway/pay` 时把 `result` 交给按钮，等于把「网关怎么决定」显式化 —— 答辩时能指着按钮说「这里模拟的是网关的选择」，而不是藏在代码里的一个常量。

## Verification

**Commands:**
- `npm run typecheck` -- expected: 无 TS 错误
- `npm test` -- expected: 既有 266 项全绿 + `tests/app-pay.dom.test.tsx` 全绿

**Actual (2026-12-12)：** `npm run typecheck` 无错；`npm test` = **18 文件 / 285 项全绿**
（既有 266 + `tests/app-pay.dom.test.tsx` 14 + `tests/seat-map.test.ts` 的 `pending` 用例 5）。

**Manual checks:**
- 真浏览器（`npm run dev`）：锁座 → 点座位 → 去支付 → 模拟成功 → 座位变灰 + 显示票号 → 刷新页面仍能看到这张票（`GET /api/tickets`）
- 模拟失败：同一路径点「失败」→ 座位回到可选 → 面板文案是「支付失败」
- 刷新恢复：下单后不付、刷新 → 自动回到支付面板
- `mkdir` 级联：两个标签页同一座位 → 只有一个能下单，另一个直接进支付态

## Open Questions

1. **演示 `timeout` → `closed` 要真等 300s**（`config.orderPaymentWindowSeconds` 不做环境变量）。当前建议：演示主路径用 `fail`，`timeout` 只在界面上证明「订单保持 pending、座位仍在我手里」，关单的 ≤5s 由 `tests/concurrency/order-timeout.test.ts` 承担。若你要求界面上完整演示超时关单，需要另议「演示开关」。
2. **支付页刷新恢复靠拉一页列表**（`GET /api/orders?page_size=100` 后本地匹配 id），因为 2.6 明确不做详情接口。个人订单量（每人 ≤4 张活单 + 历史数十）下可接受；若将来要「分享支付链接」，需重新评估详情的存在性泄漏（2.6 Design Notes 已论证）。
3. **完整「我的票」列表页**不在本故事：2.6 的 `GET /api/tickets` 已可用，但 UI 只显示刚出的这张票。
