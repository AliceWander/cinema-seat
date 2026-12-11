---
title: 'Story 1.4b 取消锁的界面接入（解「达上限只能等到期」死结）'
type: 'feature'
created: '2026-12-11'
status: 'in-progress'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'd855029'
context:
  - 'src/seat/seat-map.service.ts'
  - 'src/seat/seat-map.routes.ts'
  - 'src/shared/identity.ts'
  - 'src/seat/lock.service.ts'
  - 'web/src/App.tsx'
  - 'web/src/SeatMap.tsx'
  - 'web/src/api.ts'
  - 'web/src/types.ts'
  - 'web/src/client-id.ts'
  - 'web/src/seat-map.css'
  - 'tests/seat-map.test.ts'
  - 'tests/seat-map.dom.test.tsx'
  - 'tests/app-lock.dom.test.tsx'
  - 'tests/client-id.test.ts'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 1.4 只交付了 `DELETE .../lock` 的后端接口，界面没有入口。两个后果：① 1.5 把上限设为 4 后，观众达到上限时唯一可执行的动作是干等 120s，而这已写进错误文案（「请等待到期后再选」）—— 一条只提供等待的提示；② 演示时无法展示「取消后别人立刻能锁」。

**Approach:** 座位图 DTO 加 `mine: boolean`（服务端按当前 `X-Client-Id` 比对有效锁），前端把「自己锁的座位」从不可点变为可点的取消入口，复用 1.4 的 DELETE，乐观回到 `available`。

**范围声明（必须如实写进 README）：** 本故事解的是「取消没有入口」。另一个死结「限购可清 localStorage 绕过」**只能收敛、不能消除** —— 本故事让同一浏览器的多个标签页共享一个 `clientId`（监听 `storage` 事件），防止「两标签页各算一个 holder、名额翻倍」。彻底解决需要登录/会话，超出本故事与 1.5 的口径。

## Boundaries & Constraints

**Always:**
- `mine` 的**唯一来源是服务端**，判定条件与 1.5 的「有效锁」完全一致：`holder_id = <X-Client-Id>` **且** `released_at IS NULL` **且** `expires_at > 应用时钟`。禁止前端用「本地记录过的 seatId 集合」推断：刷新即丢、跨标签页不一致、到期不自知。
- 座位图新增**一条**按 holder 的查询（`select seatId`，走 `lock_holder_active_idx`），与既有 `findUnique + include` 合计仍为 2 条 SQL；禁止逐座位查询（N+1，NFR-3）。
- `GET /api/shows/:showId/seats` 的 `X-Client-Id` 是**可选头**：缺头、头格式非法一律按匿名处理（`mine` 全 false）并返回 200，**不 400**。它是 1.1 的公开只读接口，加可选头不能让它变成会拒绝请求的接口；降级为匿名不产生任何写入或错误判据。
- 取消成功 = 账本释放 + 状态机 `locked → available` 都成立（1.4 后端已保证）。前端成功后乐观把该座位改为 `status: 'available', mine: false`，再拉一拍后台刷新对齐。
- 取消的失败分支必须与锁座的同码错误分开措辞：`NOT_LOCK_HOLDER`(403) → 「这把锁不属于当前浏览器」；`SEAT_NOT_AVAILABLE`(409) 在取消语境 → 「这把锁已不在（可能已到期或被其他标签页取消）」。不得复用锁座的「已被选择」。
- visitor 身份跨标签页收敛：`web/src/client-id.ts` 监听 `storage`（key 匹配且新值形状合法才采纳），让已加载的标签页跟上存储的最终值。
- 修 `deferred-work.md` 已登记的 #69：旧场次 POST 的 `finally` 不得清除新场次的在途标记（`setLockingSeatId(null)` 前先比对当前场次）。

**Never:**
- 不加取消确认弹窗、不加倒计时/`lockedUntil`：1.2 已顺延 `lockedUntil`，本轮不引入（会连带触发 web 侧 DTO 形状校验，故事明显变大）。误触成本 = 重新点一次锁回。
- 不新增 HTTP 接口：复用 `DELETE /api/shows/:showId/seats/:seatId/lock`。
- 不改座位状态机、不改 1.5 的限购判定、不动 `cancelLock` 的服务端语义。
- 不在响应里暴露他人的 `holder_id`：`mine` 只回答「是不是你的」。
- 不做登录、会话、签名：身份口径仍是「同一浏览器、不防伪造」。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output | Error Handling |
|---|---|---|---|
| 座位图带本人头 | 该 holder 有 2 把有效锁 | 200；对应 2 个座位 `mine=true`，其余 false | — |
| 座位图无头 | 无 `X-Client-Id` | 200；`mine` 全 false | 不 400（1.1 契约不变） |
| 座位图头非法 | `X-Client-Id: bad value` | 200；`mine` 全 false | 非法头降级匿名，不打日志噪音 |
| 本人锁已到期未回收 | `expires_at <= now`、座位仍 `locked` | `mine=false`（不算有效锁） | 界面不提供取消；1s 内扫描器回收 |
| 点自己锁的座位 | `locked` + `mine=true` | DELETE → 200 | 乐观 `available`，提示「已释放 A3」 |
| 取消时锁已被扫描器回收 | 座位 `available`、无有效锁 | 409 `SEAT_NOT_AVAILABLE` | 提示「这把锁已不在」+ 后台刷新 |
| 取消时被另一标签页先取消 | 同上 | 409 同上 | 同上；不提示成错误态 |
| 取消他人的锁 | 伪造/串用 clientId | 403 `NOT_LOCK_HOLDER` | 提示「不属于当前浏览器」+ 刷新 |
| 取消在途切场次 | POST/DELETE 未回就切 | 结果丢弃 | 不写新场次提示（沿用 1.2 守卫） |
| 锁座/取消在途再点其它座位 | `pendingSeatId !== null` | 不发第二个写请求 | 提示「正在处理上一个座位…」 |
| 两标签页分别首载 | 同时读到空存储 | 最终共享同一个 `clientId` | 监听 `storage`，后写者胜且双方收敛 |

## Tasks & Acceptance

- [ ] `src/shared/identity.ts` -- `optionalClientId(req): string | null`：缺头 / 形状非法返回 null -- FR-2 / 1.1 契约
- [ ] `src/seat/seat-map.service.ts` -- `SeatView.mine`；`getSeatMap(showId, holderId | null)`，有 holder 时一条 `lock.findMany` 取 `seatId` 集合 -- FR-4 / NFR-3
- [ ] `src/seat/seat-map.routes.ts` -- 传 `optionalClientId(req)` -- FR-4
- [ ] `web/src/types.ts` -- `SeatView.mine: boolean` -- 契约
- [ ] `web/src/api.ts` -- `fetchSeatMap(showId, clientId, signal)` 带 `X-Client-Id`；新增 `cancelLock(showId, seatId, clientId)` -- FR-4
- [ ] `web/src/SeatMap.tsx` -- `mine` 的 `locked` 座位可点（触发 `onCancel`）；`is-mine` 类与 aria-label；summary 加「你已锁 N 把」 -- FR-4
- [ ] `web/src/seat-map.css` -- `.seat.is-mine` 视觉标识（不新增 `seat--*` 状态类，状态 class 仍恰一个） -- 契约
- [ ] `web/src/client-id.ts` -- `storage` 事件收敛（形状校验后采纳） -- 1.5 遗留
- [ ] `web/src/App.tsx` -- `handleCancelSeat`、写操作统一在途标记、取消错误分支、footer 文案、#69 场次守卫 -- FR-4
- [ ] `tests/seat-map.test.ts` -- 带头出 `mine`、无头全 false、非法头全 false 且 200、已到期不算 mine -- FR-4
- [ ] `tests/app-lock.dom.test.tsx` -- 点自己座位发 DELETE 且带 `X-Client-Id`、成功回 `available`、403/409 文案、旧场次结果丢弃 -- FR-4
- [ ] `tests/client-id.test.ts` -- `storage` 事件后 `getClientId()` 采纳新值；非法新值不采纳 -- 1.5 遗留
- [ ] `tests/seat-map.dom.test.tsx` -- fixture 补 `mine`；断言 `mine` 的 locked 座位可点、他人 locked 不可点 -- FR-4
- [ ] `README.md` -- 取消段去掉「界面尚未接入」，接口清单补 GET 的可选头与 `mine` -- 交付要求

**AC 兑现方式：** epics 的 1.4 AC（「取消后座位立即可被他人锁座 / 解他人锁 403」）后端已由 `tests/cancel-lock.test.ts` 27 例钉住。本故事补的是**可达性**：一条 DOM 用例证明「点自己锁的座位 → 发出 DELETE → 座位回到可选」，一条接口用例证明「GET 带本人头时该座位 `mine=true`」。

## Verify

**Commands:**
- `npm run typecheck` -- 无 TS 错误（`SeatView.mine` 是必填，所有 fixture 缺字段都会编译失败）
- `npm test` -- 既有 138 项全绿 + 新增全绿
- 手工（可选，演示前）：两浏览器窗口锁同场不同座位，各自 `mine` 只有自己的那把；A 取消后 B 的下一拍轮询看到座位变可选

**Evidence:** `mine` 必须由真实锁表行推出，不得在前端硬编码；「无头/非法头仍 200」必须有用例，否则 1.1 的公开读契约会被悄悄改写。

## Design Notes

**为什么改 DTO 而不是加 `GET /my-locks`。** 座位图本来就每秒刷新，`mine` 随之免费更新（到期回收、别的标签页取消都会在下一次轮询反映出来）；单独接口要多一次往返，且两份数据会有一拍的错位。代价是 DTO 多一个字段 —— 这是 `mine` 的语义必须由服务端持有权威的唯一办法。

**为什么 `mine` 也看 `expires_at`。** 若只判 `released_at IS NULL`，一个到期但未被回收的座位会显示可取消，点了却拿到 409（或取消成功但观众本可以直接等 1s）。与 1.5 的「有效锁」同口径，界面与限购名额说的是同一件事。`cancelLock` 仍允许取消过期锁（1.4 的宽容），只是界面不给这个入口。

**为什么 `GET` 对非法头宽容。** 1.1 的 `GET /seats` 是无条件的 200，`curl` 直接可用；加可选头若变成「头写错就 400」，等于把一个只读接口变成有前置条件的接口，且错误的头只会让 `mine` 无意义，不会让数据错。对比 1.2 的 POST：缺头必须 400，因为缺头会让「谁的锁」无从落账。

**误触不加确认。** 取消的代价是把座位重新锁回来（一次点击），而确认框会让演示每次取消都多一步。已锁座位加 `is-mine` 的实线/角标区分，`title` 与 `aria-label` 都写「点此释放」，误触可自查。若后续出现真实误触投诉，再补二次确认。

**跨标签页收敛的边界。** `storage` 事件只在**其它**标签页写入时触发，因此两个标签页同时首载时，先写者的内存值不会自己更新（它收不到自己的事件）。实际收敛路径是：后写者读回存储值 → 先写者收到事件 → 两者一致。这不覆盖「两个标签页在同一个 tick 内首载且都已完成写入」，极端并发下仍可能短暂并存两个 id；真正消除要服务端会话。本故事的承诺是「收敛」，不是「绝不并发」。清 localStorage 仍可绕过限购，README 必须如实写明。

## Acceptance Criteria（源自 epics.md · Story 1.4）

**Given** 我持有一把有效锁
**When** 我在界面上点自己已锁的座位
**Then** 座位立即回到可选，他人下一拍轮询即可锁座
**And** 解他人持有的锁返回 403（界面不提供入口，接口层已有 27 例覆盖）

</frozen-after-approval>

## Review Findings

（单轮 2 路：盲审 + 边界，按实验 A 结论跳过验收审计）

## Review Triage Log

（单轮评审的逐条判定）
