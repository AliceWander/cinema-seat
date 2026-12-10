---
title: '1-2 并发锁座互斥（含状态机不变量）'
type: 'feature'
created: '2026-12-11'
status: 'draft'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: ''
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

（待 bmad-build 生成正式 spec 时补全。Story 1.2：对 `available` 座位发起原子锁座，并发 N≥100 时成功数恰好 1，其余 409；同座位不得有两条有效持锁记录。）

</frozen-after-approval>

## Open Questions

> 本节由 Story 1.1 收尾时预置（2026-12-11），来源为 1-1 walkthrough 的未闭合点。正式 spec 生成时必须逐条落定，不得原样带入实现。

- **锁座的「当前用户」从哪里来（阻塞 1.2）** — 1.2 要按用户区分锁归属（同一用户重复锁同座应幂等/或 409 语义不同），1.5 要按用户实施「单用户同时持锁 ≤ 4」的上限。但截至 1-1，全仓没有任何身份来源：PRD 只为运营侧描述了「单运营账号已登录」，观众侧未定义。
  - 候选 A：前端生成 `clientId` 存 `localStorage`，随请求头 `X-Client-Id` 上送。成本最低，演示期可接受；代价是可伪造，1.5 的限购只是「同一浏览器」限购，AC 必须写明不防伪造，否则这条 NFR 类断言名不副实。
  - 候选 B：服务端签发的会话 Cookie。能防跨设备伪造，但要引入会话存储与过期策略，属 1.2 之外的新表面。
  - 候选 C：显式声明「v1 单用户、不做归属区分」。代价是 1.5 的持锁上限无法实现，需回改 epics。
  - 需定：选哪一个、`lock` 表是否落 `holder_id` 列、以及 409 与「重复锁自己已持有的座」的区分语义（这两者都返回 409 会让 1.5 的限购统计分不清「自己」与「别人」）。

- **DTO 形状校验的触发点（不阻塞 1.2，但触发后必须做）** — 当前 `web/src/api.ts:33` 用 `as T` 强转响应，边界零校验；已有 `tests/seat-contract.test.ts` 守住枚举与 CSS，但守不住字段形状（如 `screen` 改名会静默渲染成空白）。触发条件：**1.2 给座位加 `lockedUntil`（前端要渲染倒计时）时一并引入 DTO 形状校验**，届时后端新增字段、前端新增消费点，是同一次改动的两半。在此之前接受现状，不单独开故事。
