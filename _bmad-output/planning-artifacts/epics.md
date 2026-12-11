---
status: final
stepsCompleted: [1, 2, 3, 4]
inputDocuments:
  - "_bmad-output/planning-artifacts/prds/prd-cinema-seat-2026-12-10/prd.md"
  - "_bmad-output/planning-artifacts/architecture/architecture-cinema-seat-2026-12-10/ARCHITECTURE-SPINE.md"
  - "_bmad-output/planning-artifacts/briefs/brief-cinema-seat-2026-12-10/addendum.md"
---

# 电影票选座系统 - Epic Breakdown

## Overview

This document provides the complete epic and story breakdown for 电影票选座系统, decomposing the requirements from the PRD, UX Design if it exists, and Architecture requirements into implementable stories.

## Requirements Inventory

### Functional Requirements

FR-1: 场次与座位图展示 —— 观众查看某场次下所有座位的实时三态（available/locked/sold），每个座位对象含 status 字段且与 DB 一致；前端按 status 渲染互斥的 CSS class（seat--available/seat--locked/seat--sold）。

FR-2: 并发锁座互斥 —— 对可选座位原子判定独占；对同一座位并发 N（N≥50）个锁座请求恰好 1 成功、其余返回 409；库中同一座位同一时刻仅一条有效持锁记录。

FR-3: 锁座超时释放 ⟨实验 A · X⟩ —— 锁到期自动失效、座位回到可选；超过 TTL 后在「TTL + 一个扫描周期」内回到可选；未到期锁不被误释放。边界：周期性扫描到期锁，并调用与 FR-4 完全相同的释放函数。

FR-4: 主动取消锁座 ⟨实验 A · Y⟩ —— 持锁用户可主动取消自己的锁；释放后座位立即可被他人锁；释放他人持有的锁返回 403。

FR-5: 座位状态机与持锁规则 —— 状态跃迁受状态机约束，非法跃迁被拒；单用户有效持锁上限 4（第 5 个锁座返回 409）；同一座位不可重复锁。

FR-6: 由持锁座位下单 —— 无有效锁下单返回 400；锁已过期下单返回 409；成功时订单进入 pending。

FR-7: 模拟支付网关与回调 —— 对接自写模拟网关，暴露 mock 回调；success/fail 两态各自正确落库，timeout 态不产生任何回调（由 FR-10 兜底）。

FR-8: 支付成功出票 —— 原子出票：订单→paid、座位→sold、生成票三步同事务；任一步失败全部回滚。

FR-9: 支付失败回调释放 —— 收到 fail 回调时：座位回收、锁清除、订单 closed；不依赖时间推进，仅凭回调触发。分工：覆盖「有回调」分支。

FR-10: 订单超时自动关单（无回调）—— 支付窗口内既无成功也无失败回调、纯超窗未付时系统自动关闭订单并释放座位；由定时/扫描触发（注入时钟验证），与 FR-9 互斥互补。

FR-11: 订单与票查询 —— 只能查询自己名下的订单/票；分页与状态过滤正确。

FR-12: 锁座实时监控 —— 运营查看当前所有持锁及剩余时长；持锁列表含每把锁的剩余时长；过期锁标记为异常。

FR-13: 运营强制释放/作废（含退款登记）—— 作废使原票失效（验票必拒）且必生成退款记录；座位释放为可选仅限未开场场次；同一座位不得因作废产生两张有效票；每次操作写审计日志；无权限访问返回 403。

FR-14: 超卖告警与对账 —— 对账任务持续比对「座位状态」与「订单/票」，不一致时告警；注入不一致数据能检出；一致时零误报。

### NonFunctional Requirements

NFR-1: 并发一致性 —— 同一座位并发锁座 N（N≥100）成功数恰好 1；任意时刻不存在同座位两个有效持锁记录。验证：并发集成测试 N≥100 线程。

NFR-2: 时效性 —— 锁到期后，座位在「到期点 + 一个扫描周期」内完成回收并回到可选，回收时延 ≤5 秒；订单超时未付后关闭且座位释放，时延 ≤5 秒。验证：注入时钟时间推进测试。（注：TTL=120s 是锁的寿命，与回收时延无关；「≤5 秒」约束的是到期后的回收完成时延。）

NFR-3: 性能 —— 座位图查询接口 P95 ≤ 200 ms；锁座接口 P95 ≤ 300 ms。验证：负载测试。

NFR-4: 幂等性 —— 支付回调、作废、强制释放三操作重复调用 N（N≥3）次，最终状态与单次一致（不产生重复票/退款记录/状态跃迁）。幂等键：order_id / ticket_id / lock_id。

NFR-5: 金额精度 —— 所有金额字段以整数分存储与运算，全程禁止浮点数参与金额计算。验证：静态检查 + 边界用例（¥0.1 + ¥0.2 == 30 分）。

### Additional Requirements

> 以下技术需求源自架构文档（ARCHITECTURE-SPINE.md），会影响史诗与故事的实现方式，需在对应故事中体现。

- **Starter Template（冷启动脚手架）**：架构 §Stack / §Structural Seed 定义了项目骨架，需在 Epic 1 Story 1 之前搭建。技术栈：TypeScript 5.x + Node.js 22 LTS + React 19 + Vite（SPA，非 SSR）+ Express + Prisma 7.x（锁 ^7，勿升 8 RC）+ PostgreSQL 16+ + Vitest/Jest。目录结构按 `src/{seat,order,ops,shared}` + `migrations/` + `tests/{concurrency,e2e}`。
- **ADR-1（锁座原子判定落点）**：锁座互斥必须在数据库层完成，禁止应用层进程内锁。座位表条件更新 `UPDATE ... WHERE status='available'` 以影响行数==1 判定；锁表偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL`；需要「先读后写」用 `SELECT ... FOR UPDATE`。
- **ADR-2（时钟所有权）**：一个座位任意时刻仅由锁或订单之一计时。锁有效性唯一真相源是 `expires_at`；锁转订单在同一事务内原子接管（置 released_at 或等价）；回收扫描器只扫未被订单接管的锁。数值：TTL=120s，回收扫描周期=1s。
- **ADR-3（座位状态单一真相源）**：座位状态是单一枚举字段，锁表/票表只是历史账本，禁止反推状态。非法跃迁必须在事务内被 DB 拒绝。票表唯一约束 `UNIQUE (order_id)`、`UNIQUE (seat_id, show_id)`。
- **ADR-4（出票原子性与幂等）**：出票是单事务（FOR UPDATE 锁订单行→校验 pending→一步改三处）；幂等键 order_id，已 paid 幂等返回；回调与关单竞态都先 FOR UPDATE 串行化；订单已 closed 收到成功回调→拒绝出票并生成退款记录+告警。
- **ADR-5（失效可见任务边界）**：对账与锁回收是两套独立任务。锁回收周期 1s；对账以手动触发端点（POST /reconcile）为主，定时对账默认关闭。作废幂等键 ticket_id。开场后座位禁释放（开场时间已到即已开场）。
- **一致性约定**：错误响应统一 400/403/409 语义；领域实体英文命名；状态用全小写枚举字符串；金额整数分；进程内不持有唯一性状态。
- **NFR-2 时效预算**：锁寿命 TTL=120s；锁到期后回收完成的时延 = 扫描周期 1s，满足「到期点 + 一个扫描周期 ≤ 5s」的回收时延上限。订单支付窗口 = **300s**（本拆分阶段补定，见 Story 2.5），订单超时关单时延 ≤5s。

### UX Design Requirements

（无 UX 设计契约 —— 本阶段跳过 [CU] Create UX，无 UX-DR 提取。）

### FR Coverage Map

| FR | Epic | Story |
|----|------|-------|
| FR-1 | Epic 1 | 1.1 |
| FR-2 | Epic 1 | 1.2 |
| FR-3 | Epic 1 | 1.3 |
| FR-4 | Epic 1 | 1.4 |
| FR-5 | Epic 1 | 1.5 |
| FR-6 | Epic 2 | 2.1 |
| FR-7 | Epic 2 | 2.2 |
| FR-8 | Epic 2 | 2.3 |
| FR-9 | Epic 2 | 2.4 |
| FR-10 | Epic 2 | 2.5 |
| FR-11 | Epic 2 | 2.6 |
| FR-12 | Epic 3 | 3.1 |
| FR-13 | Epic 3 | 3.2 |
| FR-14 | Epic 3 | 3.3 |

> 可追溯性第二跳（FR → ADR → 故事 → 测试）由每条故事卡头部的标注行承载（见下）。NFR 不独立成史诗，作为跨史诗约束随相关故事落地：NFR-1→Story 1.2、NFR-2→Story 1.3/2.5、NFR-3→Story 1.1、NFR-4→Story 2.3/3.2、NFR-5→Story 2.2/2.3/3.2。

## Epic List

### Epic 1: 选座与锁座
观众能够查看某场次的实时座位图，并对可选座位发起原子锁座——并发抢座时恰好一人成功，锁带 TTL 到期自灭、可主动取消。这是核心史诗，交付 UJ-1 的「锁到真实座位」闭环。
**FRs covered:** FR-1, FR-2, FR-3, FR-4, FR-5
**冲刺分配:** Epic 1 全部 → Sprint 1

### Epic 2: 订单与出票
观众能把持有的锁转成订单，经模拟支付网关三态回调后原子出票或释放，订单超时自动关单杜绝库存泄漏，并可查询自己的订单与票。交付 UJ-1 的「付款→拿票」闭环。
**FRs covered:** FR-6, FR-7, FR-8, FR-9, FR-10, FR-11
**冲刺分配:** Epic 2 全部 → Sprint 2

### Epic 3: 运营与并发可观测性
运营能实时看到所有持锁及剩余时长、强制回收卡死锁、作废异常票并登记退款，对账任务持续比对并告警。让失效可见、不靠人想起。交付 UJ-2 闭环。
**FRs covered:** FR-12, FR-13, FR-14
**冲刺分配:** Story 3.1 → Sprint 1；Story 3.2、3.3 → Sprint 2

---

## Epic 1: 选座与锁座

观众能够查看某场次的实时座位图，并对可选座位发起原子锁座——并发抢座时恰好一人成功，锁带 TTL 到期自灭、可主动取消。这是核心史诗，交付 UJ-1 的「锁到真实座位」闭环。

**相关 NFR**：NFR-1（并发一致性）、NFR-2（时效性）、NFR-3（性能）
**相关架构约束**：Starter Template、ADR-1、ADR-2、ADR-3

### Story 1.1: 场次与座位图展示

> **FR-1 · ADR-3 · NFR-3 · 冲刺：Sprint 1**

As a 观众，
I want 查看某场次下所有座位的实时三态（可选/已锁/已售），
So that 我知道哪些座位还能选、哪些已被占用。

**Acceptance Criteria:**

*组 A · 脚手架（实现前提，不计故事点）*

**Given** 项目按架构 §Stack 初始化（TS 5.x / Node 22 / React 19 / Vite / Express / Prisma 7.x / PostgreSQL 16+）
**When** 执行启动与迁移命令
**Then** 项目可启动、`prisma migrate` 可跑通、健康检查端点返回 200

*组 B · 接口（对应 FR-1 / NFR-3）*

**Given** 某场次存在且含多个座位，各座位在库中状态不同
**When** 我请求该场次的座位图
**Then** 返回的每个座位对象含 `status` 字段，取值严格限定为 `available`/`locked`/`sold` 之一，且与数据库实际状态一致
**And** 前端按 `status` 渲染互斥 CSS class（`seat--available`/`seat--locked`/`seat--sold`），三 class 至少各含一条可区分视觉属性，断言检查 DOM class 列表
**And** 座位图查询接口 P95 ≤ 200 ms（NFR-3）
**And** 场次不存在时返回 404

### Story 1.2: 并发锁座互斥（含状态机不变量）

> **FR-2 · FR-5（状态机不变量）· ADR-1 · ADR-3 · NFR-1 · 冲刺：Sprint 1**

As a 观众，
I want 对一个可选座位发起锁座且系统原子判定我能否独占，
So that 热门场次开票时我抢到的座位不会被别人同时抢走。

**Acceptance Criteria:**

**Given** 一个 `available` 座位，无任何持锁记录
**When** 对同一座位并发发起 N（N≥100）个锁座请求
**Then** 成功数恰好 1，其余均返回 409（冲突）
**And** 数据库中不存在同座位两条「有效持锁」记录（`UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 物理保证）
**And** 非法状态跃迁（如「可选→已售」不经持锁）在数据库层被拒（约束或 `FOR UPDATE` 后校验当前状态）
**And** 并发锁座测试在 1.2 结项时跑通，不留到 Epic 末（对应 NFR-1 验证方式）

### Story 1.3: 锁座超时释放 ⟨实验 A · X⟩

> **FR-3 · ADR-2 · NFR-2 · 冲刺：Sprint 1**

As a 观众，
I want 我锁住的座位在我离开后自动回到可选，
So that 不会出现「幽灵占座」——没人拥有却无人可用。

**Acceptance Criteria:**

**Given** 一个座位处于 `locked` 状态，锁的 TTL=120s（与 ADR-2 一致），且 `expires_at` 已到
**When** 回收扫描器运行（周期 1s）
**Then** 座位在「到期点 + 一个扫描周期」内回到 `available`，回收时延 ≤5 秒（NFR-2）
**And** 未到期的锁不被误释放

> 说明：TTL=120s（锁的寿命）与「到期后回收时延 ≤5s」是两件事——前者是锁活多久，后者是到期后多久被回收，勿混淆。

*难度相当性论证（实验 A 对照，评审必查）* —— 与 1.4 的 6 代理指标对比：

| 代理指标 | 1.3（X·超时释放） | 1.4（Y·主动取消） | 差值 |
|---|---|---|---|
| 新增/修改文件数 | 3（扫描器 + 释放逻辑 + 测试） | 2（取消接口 + 测试） | 1 个 |
| 新增表/字段 | 0 | 0 | 0 |
| 对外接口数 | 0（后台任务） | 1（DELETE 锁） | 1 个 |
| 业务规则条数 | 2（到期判定、仅扫未接管锁） | 2（仅本人、释放即可选） | 0 |
| AC 条数 | 2 | 3 | 1 条 |
| 预估人时 | 6h | 5h | ~17% |

> 差值均在 ±20% 预算内。实现阶段两故事各自独立编码、互不引用；「复用同一释放函数」属于实验结束后的重构，记入技术债，不进入本故事 AC。

### Story 1.4: 主动取消锁座 ⟨实验 A · Y⟩

> **FR-4 · ADR-2 · NFR-2 · 冲刺：Sprint 1**

As a 持锁观众，
I want 主动取消我自己持有的锁，
So that 我改变主意时能立即释放座位。

**Acceptance Criteria:**

**Given** 我持有一把有效锁
**When** 我发起取消请求
**Then** 座位立即可被他人锁座
**And** 释放他人持有的锁返回 403

*难度相当性论证（与 1.3 对照）*：见上表，差值在 ±20% 内。实现阶段与 1.3 各自独立编码、互不引用。

### Story 1.5: 持锁规则

> **FR-5 · ADR-3 · NFR-1 · 冲刺：Sprint 1**

As a 系统，
I want 强制持锁数量与重复锁规则，
So that 单个用户不能无限囤锁、同一座位不会被重复占用。

**Acceptance Criteria:**

**Given** 一个用户已持有 4 把有效锁
**When** 该用户发起第 5 个锁座请求
**Then** 返回 409，前 4 个成功（并发下同）
**And** 同一座位已有有效锁时再锁返回冲突

---

## Epic 2: 订单与出票

观众能把持有的锁转成订单，经模拟支付网关三态回调后原子出票或释放，订单超时自动关单杜绝库存泄漏，并可查询自己的订单与票。交付 UJ-1 的「付款→拿票」闭环。

**相关 NFR**：NFR-2（关单时效）、NFR-4（幂等）、NFR-5（金额精度）
**相关架构约束**：ADR-2（时钟所有权·锁转订单原子接管）、ADR-4（出票原子性与幂等）

### Story 2.1: 由持锁座位下单

> **FR-6 · ADR-2 · 冲刺：Sprint 2**

As a 观众，
I want 将自己持有的有效锁转成订单，
So that 我能进入支付流程为锁住的座位付款。

**Acceptance Criteria:**

**Given** 一个未持有有效锁的用户发起下单
**When** 请求下单
**Then** 返回 400
**And** 锁已过期时下单返回 409
**And** 下单成功时订单进入 `pending` 状态，且在同一事务内锁记录标记为「已由订单接管」（置 `released_at` 或等价），此后锁不再被回收扫描器扫到（ADR-2）

### Story 2.2: 模拟支付网关与回调

> **FR-7 · ADR-4 · NFR-5 · 冲刺：Sprint 2**

As a 系统，
I want 对接自写的模拟支付网关并暴露 mock 回调，
So that 无需真实支付通道即可驱动三态支付流程。

**Acceptance Criteria:**

**Given** 一个 `pending` 订单发起支付
**When** 模拟网关回调 success
**Then** 订单转 `paid`、座位转 `sold`、生成 1 张票
**And** 当回调为 fail 时，订单转 `closed`、座位转 `available`、票数不变（0 张）
**And** timeout 态不产生任何回调（表现为「无回调」，由 Story 2.5 超窗扫描兜底）
**And** 金额全程以整数分存储与运算，禁止浮点参与金额路径（NFR-5）

### Story 2.3: 支付成功出票

> **FR-8 · ADR-4 · NFR-4 · NFR-5 · 冲刺：Sprint 2**
>
> **交付方式**：由 Story 2.2 一并交付（原子事务不可拆，见 decision-log D-053）。
> 本条保留为 FR-8 的可追溯锚点；实现与测试见 spec-2-2 与 tests/payment-callback.test.ts。

As a 观众，
I want 支付成功后系统原子出票，
So that 我拿到确定的票，不会出现「钱付了座位没了」或「座位锁死票没出」。

**Acceptance Criteria:**

**Given** 一个 `pending` 订单收到 success 回调
**When** 出票逻辑执行
**Then** 订单→`paid`、座位→`sold`、生成票，三步在同一事务内完成
**And** 任一步失败则全部回滚，不留中间态
**And** 幂等：以 `order_id` 为幂等键，已 `paid` 时重复回调幂等返回成功，不重复出票（`UNIQUE (order_id)` 兜底，NFR-4）

### Story 2.4: 支付失败回调释放

> **FR-9 · ADR-4 · 冲刺：Sprint 2**
>
> **交付方式**：由 Story 2.2 一并交付（原子事务不可拆，见 decision-log D-053）。
> 本条保留为 FR-9 的可追溯锚点；实现与测试见 spec-2-2 与 tests/payment-callback.test.ts。

As a 系统，
I want 收到 fail 回调时回收座位、清除锁、关闭订单，
So that 支付失败后座位立即回到可选，不产生占座。

**Acceptance Criteria:**

**Given** 一个 `pending` 订单收到 fail 回调
**When** 处理回调
**Then** 座位被回收、锁被清除、订单进入 `closed`
**And** 不依赖时间推进，仅凭回调触发即可完成上述状态流转（与 2.5 的无回调分支互斥互补）

### Story 2.5: 订单超时自动关单（无回调）

> **FR-10 · ADR-2 · ADR-4 · NFR-2 · 冲刺：Sprint 2**

As a 系统，
I want 支付窗口内既无成功也无失败回调的订单被自动关闭并释放座位，
So that 用户停在支付页不回来时，座位不会无限期被占（杜绝库存泄漏）。

**Acceptance Criteria:**

**Given** 一个订单在支付窗口（**300s**）内未收到任何回调
**When** 支付窗口计时到点
**Then** 订单自动进入 `closed` 且座位释放，无库存泄漏，关单时延 ≤5 秒（NFR-2）
**And** 该路径由定时/扫描触发（注入时钟验证），不依赖外部回调
**And** 与 2.4 互斥互补：有 fail 回调走 2.4，纯超窗无回调走本故事

### Story 2.6: 订单与票查询

> **FR-11 · 冲刺：Sprint 2**

As a 观众，
I want 查询自己的订单与票，
So that 我能确认付款结果和已购的票。

**Acceptance Criteria:**

**Given** 用户已存在若干订单/票
**When** 查询订单/票列表（带 page/page_size/status 参数）
**Then** 只能查询自己名下的订单/票，无法查到他人的（越权返回 403 或仅返回本人数据）
**And** 响应含 `total` 总条数；`page` 默认 1，`page_size` 默认 20、上限 100
**And** 非法 `status` 值返回 400

---

## Epic 3: 运营与并发可观测性

运营能实时看到所有持锁及剩余时长、强制回收卡死锁、作废异常票并登记退款，对账任务持续比对并告警。让失效可见、不靠人想起。交付 UJ-2 闭环。

**相关 NFR**：NFR-4（幂等）、NFR-5（金额精度）
**相关架构约束**：ADR-5（失效可见任务边界）

### Story 3.1: 锁座实时监控

> **FR-12 · ADR-5 · 冲刺：Sprint 1**

As a 运营，
I want 查看当前所有持锁及其剩余时长，
So that 我能一眼发现哪些锁已卡死、需要处置。

**Acceptance Criteria:**

**Given** 系统存在若干持锁（含已过期锁）
**When** 运营打开持锁监控列表
**Then** 列表包含每把锁的剩余时长
**And** 过期锁被标记为异常
**And** 无权限访问返回 403

### Story 3.2: 运营强制释放/作废（含退款登记）

> **FR-13 · ADR-3 · ADR-5 · NFR-4 · NFR-5 · 冲刺：Sprint 2**

As a 运营，
I want 强制回收卡死的锁、并对已售票作废，
So that 现场出问题时我能处置，同时每一步留痕、可追溯。

**Acceptance Criteria:**

**Given** 运营账号已登录（单运营账号，无角色矩阵）
**When** 对一张已售票执行作废
**Then** 作废使原票失效，验票必拒
**And** 作废必生成一条退款记录（`ticket_id` 唯一约束兜底），不存在「票已作废、无退款记录」
**And** 座位释放为可选仅限未开场场次；开场后（开场时间已到）座位不得释放为可选
**And** 同一座位不得因作废产生两张有效票（`UNIQUE (seat_id, show_id)` 保证）
**And** 每次操作写入审计日志
**And** 无权限访问返回 403
**And** 幂等：对同一张已作废票重复作废，幂等返回，不重复生成退款记录、不重复释放座位（NFR-4）

> **开放项（2026-12-11 CR 裁定遗留，待 3.2 spec 落实）**：`order` 表当前只有 `closed_at`，没有 `paid_at`。FR-13 原文不含「退款窗口」这个概念，FR-14 的对账比的是状态一致性而非时间，故「补 `paid_at`」唯一可能的依据是退款记录的时间轴。3.2 建 `refund_record` 时先看它自带的 `created_at` 是否够用：够用则 `order.paid_at` 永不补；不够用（如要算「支付到退款」的时长，且退款的 `created_at` 会被重放写入）再以新迁移补 `paid_at`。裁定与否决理由见 `decision-log.md` D-054。
**And** 金额以整数分存储与运算（NFR-5）

### Story 3.3: 超卖告警与对账

> **FR-14 · ADR-5 · 冲刺：Sprint 2**

As a 运营，
I want 对账任务持续比对「座位状态」与「订单/票」并在不一致时告警，
So that 超卖等失效无需人主动发现，系统自己报警。

**Acceptance Criteria:**

**Given** 一套对账任务（以手动触发端点 `POST /reconcile` 为主，定时对账默认关闭）
**When** 注入人为不一致数据（座位状态与订单/票脱节）后触发对账
**Then** 对账任务能检出并报告
**And** 数据一致时零误报
