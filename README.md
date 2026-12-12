# 电影票选座系统

> 软件项目管理 · BMAD-Method 与多智能体敏捷开发 · 课程作业
> 当前阶段：**已封仓（2026-12-12）· 14 条故事 + 2 个界面接入单元全部 done，3 个史诗关闭，实验 A 完成并封存对照组，复盘与交付物就位**

## 1. 项目简介

一个支持在线选座购票的影院售票系统：观众可查看场次、选定具体座位、锁定后付款出票；运营可排片、管理座位、处理退票。

**核心问题**：座位是独占资源，同一座位在同一时刻只能归属一个用户。锁定与售出之间存在时间窗口，若状态变更不是原子操作，并发请求会导致同一座位被多人同时持有（超售）；此外锁座超时未释放会造成"幽灵占座"，订单超时未关单会造成库存泄漏。

> **规划深度档位：完整方案设计**（官方三档：轻量 / 标准 / 完整方案设计）。选此档的判据是"需求要拆成多个史诗、可能由不同智能体并行实现"——本项目 3 个史诗 / 14 条故事，实现阶段确实由多个子代理按 spec 并行产出，属完整档。收益在实验 A 里有实测：规划产物把非功能约束（单轮预算、失败退避、重入保护、关停顺序）变成了代码，仅凭口述需求推不出这四条（`record.md §4.1`）；代价是多出的规划工时与产物量，且实测显示规划深度**不会**减少返工轮次（`record.md §4.4` 推翻该假设）。声明全文见 `_bmad-output/planning-artifacts/briefs/brief-cinema-seat-2026-12-10/product-brief.md` 的「规划深度档位」一节。

## 2. 当前进度

| 阶段 | 状态 | 产物 |
|---|---|---|
| 环境准备 | ✅ 完成 | BMAD-METHOD 6.12.1（core / bmm / bmb，34 个 skill） |
| 选题登记 | ✅ 完成 | 电影票选座系统（并发风险：座位独占） |
| 分析 · 产品简报 | ✅ 完成 | `product-brief.md` + `addendum.md`（补充材料） |
| 规划 · PRD | ✅ 完成 | FR-1~FR-14 / NFR-1~NFR-5 / 6 项 Non-Goals |
| 方案 · 架构 | ✅ 完成 | 5 条 ADR（每条含被否决备选与理由）+ 讲解文档 |
| 方案 · 史诗与故事 | ✅ 完成 | 3 史诗 / **14 条故事**（含验收标准与实验 A 配对论证） |
| 方案 · 项目上下文 | ✅ 完成 | `project-context.md`：12 条实现规则（`AGENTS.md` 只留指针，供宿主自动加载） |
| 方案 · 冲刺规划 | ✅ 完成 | `sprint-status.yaml`：14 条故事，过程状态见该文件（过程证据起点） |
| 实施 · 源码与测试 | ✅ 完成（14/14 故事；3.2 人方真机验收 2026-12-12） | Story 1.1 座位图、1.2 并发锁座、1.3 到期回收、1.4 主动取消 + 1.4b 界面接入、1.5 持锁上限、2.1 由持锁座位下单、2.2 模拟支付网关与统一回调、2.5 订单超时自动关单、2.6 订单与票查询（仅后端）、2.2b 支付页（界面接入：下单 → 模拟支付 → 三态回显 + 座位图 `pending` 合并）、3.1 锁座实时监控（持锁列表 + 聚合健康，仅后端）、3.3 超卖告警与对账（`POST /api/ops/reconcile`，仅后端）、3.2 运营强制释放与作废（含退款登记，仅后端）（22 文件 / 389 项测试全绿，含 N=100 并发、8 并发限购、P95、1s 回收周期、接管后不被回收、同座并发两单、进程关停顺序、支付回调 N≥3 重放与并发同单、脏座位结算回滚、脏票表三态（已付无票 / 撞 `UNIQUE (order_id)` / 撞 `UNIQUE (seat_id, show_id)`）、结算事务预算的语句取消、超时关单 ≤5s、关单退避与同轮去重、「回调 / 关单恰一方赢」、网关 `timeout` → 关单的跨故事接缝、订单/票查询的他人数据不可见与越界分页 400、表所有权的静态边界契约（含运营域方向）、支付页三态与失败分支措辞、超时「不自行判定已关闭」、刷新恢复、待支付座位可点、`pending` 与 `mine` 各答一个问题、运营令牌 403 同码同文案、`remainingSeconds` 的 500ms 边界、`/health` 三条 degraded 判据与 4 周期 / 2 周期容差、对账六条不变式逐类检出与零误报、250→200 截断与 `truncated`、双扫去抖动、403 零 DB 访问、强制释放的三种拒绝（未过期锁 / 订单占位 / 已售）与幂等 `alreadyReleased`、作废的开场口径（已开场不释放座位）与并发同票恰一次退款、作废后再售同座的偏唯一索引、审计随事务回滚消失、规则 2 排除已作废票、规则 5 零误报、规则 1 认任意票行与规则 6 检出作废缺退款、`sold→available` 唯一调用点的静态断言） |
| 实验 A · 规划深度对照 | ✅ 完成 | X = Story 1.3（完整规划），Y = Story 1.4（仅口述需求，封存于 `experiment/baseline-Y`）；记录见 `_bmad-output/experiments/experiment-A/`。实验结束后 Y 的实现原样合入 main（`3be13ea`） |
| 复盘与交付 | ✅ 完成（2026-12-12） | `retrospective.md`：五项度量（会话轮数未测 / 首轮通过率 0% / 违反 project-context 6 次 / ADR 冲突 0 实现 + 2 提议 / 返工 16/16）+ 实验 A 六项与三问 + 「哪几条 project-context 规则真拦住过智能体」+ 实验 B（教师口头豁免，D-040 作同源替代样本）；数字口径由 `decision-log.md` D-062 钉死 |

> 本节随课程推进同步更新。仓库中未出现的产物，即代表尚未生成——不以计划代替事实。

> **交付名对照**：作业模板要求的文件名与工作流默认名不同，交付前已按模板改名（内容未动，`git mv` 保留历史）。`brief.md` → `product-brief.md`、`prd.md` → `PRD.md`、`ARCHITECTURE-SPINE.md` → `architecture.md`、`AGENTS.md` 的规则正文 → `project-context.md`。已完成的历史文档（各 `spec-*.md`、`decision-log.md`、`.memlog.md`）里出现的旧名是当时的记录，不回改；按此对照关系找现在的位置。

## 3. 分工说明

两人组，按阶段侧重不同，全程共同维护决策日志与评审台账。

| 组员 | 姓名 | 学号 | Git 身份 | 侧重 |
|---|---|---|---|---|
| A | 刘宇海 | 2601020046 | `AliceWander` | 规划与流程：BMAD 环境、产品简报、PRD、架构、冲刺规划、第三个史诗 |
| B | 杨金晓 | 2601027147 | `yangjinxiao1` | 实现与交付：史诗拆分、规则书、前两个史诗与测试、前端、实验 A、运营域、复盘 |

- **共同部分**：实验选题，`decision-log.md`（62 条）与各 spec 的评审台账由两人共同维护；README 两边都有提交。
- **交叉评审**：规划产物由 B 逐条审阅（评审发现写回 spec 的台账），实施产物由 A 终审；否决与实质修改逐条记在 `decision-log.md`。

### 3.1 里程碑主讲

| 里程碑 | 主讲 | 负责讲清的内容 |
|---|---|---|
| M1 选题 pitch + 简报评审 | A | 问题陈述、目标用户、成功度量、v1 范围与三条 Non-Goals |
| M2 架构答辩 | A | 5 条 ADR 的取舍与**被否决的备选**、状态机单一入口、并发正确性为何必须落在数据库 |
| M3 可运行 demo | B | 座位图并发互斥（两窗口抢同一座）、锁到期自动回收、锁座实时监控 |
| M4 终期演示 | A 主线，B 补实验结论 | 强制释放与作废、对账六条不变式、实验 A 的六项度量与「难度相当性不成立」、五项复盘度量 |

### 3.2 Git 贡献分布（可复核）

统计口径：`main` 全历史截至 **`512c005`**（102 次提交）——该提交是代码与规划产物的封口点，其后的提交只含交付文档与会话导出，不计入。行数由 `--numstat` 累加，排除 BMAD 一次性安装目录。

| 指标 | B `yangjinxiao1` | A `AliceWander` |
|---|---|---|
| 提交数 | 83（81.4%） | 19（18.6%） |
| 增 / 删行（排除 `.claude/skills`、`.workbuddy`） | +31 738 / −2 155 | +3 910 / −276 |
| 一次性安装内容（非本组编写） | — | +41 662（`.claude/skills/`，BMAD 34 个 skill 的第三方内容） |

复核命令（在 `512c005` 上执行，输出即上表）：

```bash
git shortlog -sn 512c005
git log 512c005 --author=yangjinxiao1 --pretty=tformat: --numstat -- . ':(exclude).claude/skills' ':(exclude).workbuddy' | awk 'NF==3 && $3 !~ /^\.claude\// {a+=$1;d+=$2} END{print "+"a" / -"d}'
```

> 提交数差距的成因：实现阶段由子代理按 spec 产出代码后由 B 落库并逐轮修复，A 的工作集中在规划产物与终审——两者的判断都沉淀在 `decision-log.md` 与各 spec 的台账里，只是 A 的产出以文档提交为主。分工不按"谁写得多"分，而按"谁对哪一段负责"分。

## 4. AI 使用声明（必交）

**工具与模型**
- 宿主：WorkBuddy；工作流：BMAD-METHOD 6.12.1（`bmm` 模块 34 个 skill，含 product-brief / prd / architecture / create-epics-and-stories / project-context / sprint-planning / build / code-review / retrospective）
- 模型：DeepSeek-V4.1-Flash（全部会话与子代理同模型，未切换）

**使用范围**
- 全部规划产物（`product-brief.md`、`PRD.md`、`architecture.md`、`epics.md`、`project-context.md`、`sprint-status.yaml`）由工作流生成、人方逐条审阅与改写；否决与实质修改记在 `decision-log.md`（62 条中 29 条属否决/实质修改）。
- 实现：**16 个交付单元**（14 条故事 + `1.4b` 界面接入 + `2.2b` 支付页）的代码与测试全部由实现子代理写出。人方不写业务代码，职责是逐条裁定评审发现：多数故事三轮（首轮盲审 + 边界 + 验收审计），`2.2` 按分级定为两轮；每轮 3–4 路并行评审，16 个单元累计 **434 条发现**，逐条处置（patch / defer / false）写在各自 spec 的 `## Review Triage Log`，口径见 `decision-log.md` D-062。
- 实验 A 的对照组（Story 1.4）由**仅收到一段口述需求**的独立子代理在 `experiment/baseline-Y` 分支实现并封存，条件与结论见 `_bmad-output/experiments/experiment-A/record.md`（含混杂因素登记）。实验结束后该实现**原样合并**进 main（`3be13ea`），合并时只补文档、不改封存分支上的代码。
- 运营域（Epic 3）与前端接入同样由子代理实现；`3.2` 的真机验收由人方执行（启动服务、真锁座、真下单、真作废、真对账），不通过则不置 done。
- 未由 AI 代做的部分：选题、范围取舍、四条 ADR 的最终选择、全部否决判定、实验设计、真机验收、全部交付文档的终稿。

**关键会话记录**
- 导出正文：`docs/ai-sessions/`（16 个会话，2026-12-10 → 2026-12-12；保留指令原文与回复正文，剔除工具往返与系统注入块，索引见该目录 `README.md`）
- 原始会话：`~/.workbuddy/projects/D-code-cinema-seat/*.jsonl` 与 `~/.workbuddy/projects/D-code/*.jsonl`（本地，不入库——含全部工具调用原文，单会话最大 8 MB）
- 归档入口：`_bmad-output/experiments/experiment-A/`（协议 + 实测记录）、各 spec 的 `Review Triage Log`（逐条发现的处置）、`decision-log.md`（每条决策的触发与依据）

## 5. 启动步骤

前置：Node.js 22 LTS、本机 PostgreSQL 16（默认库 `cinema_seat`）。

```bash
# 1. 建库（库名需与 DATABASE_URL 一致；用 psql / pgAdmin 均可）
createdb -h localhost -U postgres cinema_seat

# 2. 安装依赖（postinstall 会自动执行 prisma generate）
npm install

# 3. 配置连接串与运营令牌：复制模板后按需修改（Windows 用 copy .env.example .env）
cp .env.example .env

# 4. 生成运营令牌并填进 .env 的 OPERATOR_TOKEN（Story 3.1：缺失时服务与测试都在导入阶段直接失败）
node -e "console.log(crypto.randomUUID())"

# 5. 迁移 + 确定性种子（1 场次 · 8×12=96 座 · available 80 / locked 10 / sold 6）
npm run db:migrate
npm run db:seed

# 6. 启动：Express(3000) + Vite(5173)
npm run dev
```

- 健康检查（Story 3.1 起是聚合健康，不是静态 200）：`curl -sf localhost:3000/health` → `200` 且 `status=ok`；两个扫描器任一停摆 / 停摆超过 4 个周期 / 有「过期超过 2 个周期仍未回收」的锁 → **503** `status=degraded`（body 仍带两组统计，能看出是哪一组坏了）。探针匿名可读、不含任何持锁明细
- 选座页：<http://localhost:5173>（`/api` 由 Vite 代理到 Express）
- 只读接口：`GET /api/shows`、`GET /api/shows/:showId/seats`、`GET /api/orders`、`GET /api/tickets`（后两个需 `X-Client-Id`）
  - 座位图的 `X-Client-Id` 是**可选头**：带上时每个座位多一个 `mine: boolean`（「这把有效锁是不是你的」，取消入口的唯一依据）；缺头或头格式非法一律按匿名处理、`mine` 全 false、**仍返回 200**（不 400，1.1 的公开读契约不变）
  - 座位图响应带 `Cache-Control: no-store`：`mine` 随身份变化，共享缓存不能把一个人的视图发给另一个人
- 锁座接口：`POST /api/shows/:showId/seats/:seatId/lock`，需带头 `X-Client-Id`（8–64 位 `[A-Za-z0-9_-]`）
  - 成功 201；座位非可选 409（`SEAT_NOT_AVAILABLE`）；座位不在该场次 404（`SEAT_NOT_FOUND`）
  - 400（`INVALID_ARGUMENT`）：缺 `X-Client-Id`、头形状非法（长度不在 8–64 或含其它字符）、`showId`/`seatId` 不是正整数 —— 这些请求都不触达数据库
  - 持锁上限（Story 1.5，FR-5）：同一 `X-Client-Id` 同时最多 **4** 把有效锁（未取消 **且** 未到期），第 5 个返回 409 `LOCK_LIMIT_EXCEEDED`（文案「最多同时锁定 4 个座位…」）。已取消、已到期但尚未被扫描器回收的锁都不占名额；上限按 holder 隔离，与他人无关；并发 8 个座位抢同一 holder 也恰 4 个 201、4 个 409
- 取消锁接口（Story 1.4）：`DELETE /api/shows/:showId/seats/:seatId/lock`，与锁座同一个头 `X-Client-Id`，400 的三种情况与锁座同序同口径
  - 成功 200，座位立即回到 `available`，他人可以马上再锁；已到期但尚未被扫描器回收的本人锁同样可以取消
  - 解他人的锁 403（`NOT_LOCK_HOLDER`）；没有本人有效锁可取消 409（`SEAT_NOT_AVAILABLE`，重复取消也是 409，不做幂等）；死锁 / 事务超时等并发冲突同为 409，但错误码是 `CONCURRENT_CONFLICT`（可重试，与「没得取消」区分）
  - 界面入口（Story 1.4b）：自己锁的座位在座位图上显示为实线 + 底部蓝色角标，`title` / `aria-label` 为「点此释放」；点一下即发 DELETE，成功后座位立刻回到可选，他人下一拍轮询（约 1s）即可锁座。座位图摘要显示「你已锁 N 把」。
- 下单接口（Story 2.1，FR-6）：`POST /api/shows/:showId/seats/:seatId/orders`，与锁座同一个头 `X-Client-Id`，400 的三种前置（showId / seatId 非整数、缺或非法 `X-Client-Id`）同序同口径、都不触达数据库
  - 成功 201 `{ order: { id, showId, seatId, status, amountCents, expiresAt } }`：订单为 `pending`，`expiresAt` = 接管时刻 + 300s（`config.orderPaymentWindowSeconds`）；**同一事务内**该锁的 `released_at` 已置位 —— 计时权从「锁 TTL 120s」移交给「订单支付窗口 300s」，回收扫描器此后扫不到这条锁，座位仍是 `locked`（`locked → sold` 属 2.3，`locked → available` 属 2.4/2.5）
  - 金额只取 `show.price_cents`（单场统一票价，整数分，默认 4500 = 45.00 元；seed 显式写值），**不接受请求体报价**，下单后定格、不随场次改价而变
  - 400（`NO_ACTIVE_LOCK`）：该座位没有本人未释放的有效锁 —— 从没锁过、已取消、锁在别人名下都走这一条（不回显他人身份）
  - 409（`LOCK_EXPIRED`）：本人的锁已过期、扫描器还没回收
  - 409（`SEAT_NOT_LOCKED`）：账本接管成功、但座位当前不是 `locked` —— 只可能是脏数据（座位被外部改回 `available` / 已售，锁却还挂着本人）；此时整笔回滚，`released_at` 一并撤销，避免产出「座位可选 + 订单待支付」的超卖半态。正常的「已取消」不落在这里（那条是 400）
  - 409（`ORDER_ALREADY_EXISTS`）：本人已为该座位下过单，**不产生第二张订单**；错误体额外带顶层订单摘要 `{ error, order: { id, status, expiresAt } }`（受控扩展，其余错误体仍是纯 `{ error }`），刷新页面后前端可据此跳回支付页
  - 同座并发两单：恰 1 个 201、1 个 409（第二个在座位行锁上排队，提交后账本 0 行、补读到第一张订单）；死锁 / 事务超时等并发冲突同为 409，错误码 `CONCURRENT_CONFLICT`（可重试）
  - 未做（不在 2.1 范围）：支付页 UI 与前端入口（2.2b）；订单 / 票查询已由 2.6 提供，关单由 2.5 的扫描器承担，出票由 2.2 的结算承担
- 支付回调（Story 2.2，FR-7 / ADR-4）：`POST /api/payments/callback`，**唯一**的回调入口，success 与 fail 共用（2.4 的支付失败也走这里），**不需要** `X-Client-Id` —— 网关不认人
  - 请求体 `{ orderId, result }`，`result` 只接受 `success` / `fail`；`timeout` 不走回调（见下）
  - success 成功 200 `{ order: { status: 'paid' }, ticket: { id } }`：**同一事务内**订单 `paid`、座位 `locked → sold`、恰 1 张票；票不存金额（唯一来源是 `order.amount_cents`，NFR-5）
  - fail 成功 200 `{ order: { status: 'closed' } }`：座位回到 `available`、**不出票**，且不依赖任何时间推进
  - 幂等键 = `order_id`（ADR-4）：同一方向重放 N 次都是 200 且响应一致（票恒 1 张、座位仍 `sold`），不产生第二次写入；`ticket` 表的 `UNIQUE (order_id)` 是物理兜底
  - 409 `ORDER_NOT_PAYABLE`：状态与方向**相斥** —— 已 `closed` 收到 success（钱已付、座位已放走），或已 `paid` 收到 fail（座位已售，不能释放）。必须显式失败：退款记录与告警属 3.2 / 3.3，本故事只保证「可被看见」
  - 404 `ORDER_NOT_FOUND`：订单不存在；400 `INVALID_ARGUMENT`：`result` 非 `success`/`fail`、`orderId` 非正整数（这两类不触达数据库）
  - 判定只认订单状态：`pending` 就付、`closed` 就拒，**不看 `expires_at`** —— 越过 300s 但 2.5 还没关单时照样出票（先到者赢），回调也不改 `expires_at`
- 模拟支付网关（Story 2.2，D-007 自写 mock）：`POST /api/mock-gateway/pay`，需带头 `X-Client-Id` 且必须就是这张订单的下单人（非本人订单 404 `ORDER_NOT_FOUND`，与「不存在」同码同文案，不泄漏存在性）
  - 请求体 `{ orderId, result }`，`result` 三态：`success` / `fail` → 进程内直接投递同一套结算（与回调同形状的 200）；`timeout` → **什么都不做**（无回调、无写入，200 `{ order: { status: 'pending' } }`），由 2.5 的关单扫描兜底
  - 网关是「谁在什么时候触发回调」的模拟器，回调仍是独立入口：幂等与并发用例直接向 `/api/payments/callback` 投递
  - 未做（不在 2.2 范围）：退款记录与告警（3.2 / 3.3）；订单与票查询见 2.6，关单扫描见 2.5。支付页 UI 与座位图 `pending` 的跨域合并已由 2.2b 交付
- 订单与票查询（Story 2.6，FR-11）：`GET /api/orders`、`GET /api/tickets`，都需带头 `X-Client-Id`（缺失 / 形状非法 400，先于 DB），响应都带 `Cache-Control: no-store`（随身份变化，同座位图的 `mine`）
  - 未做（不在 2.6 范围）：按订单 id 取单条、按座位 / 场次过滤。只有列表，没有「详情」入口 —— 越权之所以不需要 403，正是因为不存在「拿别人的 id 来取」的参数（见下一条）。支付页（2.2b）因此靠「拉一页列表、本地按 id 匹配」认回订单
  - **只查本人**：身份进 SQL 的 `WHERE holder_id = ?`，他人数据根本不进结果集，`total` 同口径。没有 403 分支 —— 列表没有「拿别人的 id 来取」的入口，也就没有需要拦的那一步（与 2.2 的「不泄漏存在性」同源）；响应**不回显 `holderId`**
  - `total` 与 `items` 同一快照 —— 交互式事务 + `isolationLevel: RepeatableRead`（数组式 `$transaction([...])` 只是同事务；READ COMMITTED 下每条语句各取快照，翻页时 `total` 会与索引漂移）；排序 `createdAt DESC, id DESC`（同毫秒按 `id` 兜底，否则分页边界会重复或漏行）
  - `GET /api/orders` 支持 `?status=`：白名单取 `OrderStatus` 枚举（`pending` / `paid` / `closed`，大小写敏感），`total` 随过滤收窄；`REFUNDED` / 空串 / `Paid` 一律 400 `INVALID_ARGUMENT`
  - `GET /api/tickets` **不接受** `status`：票没有状态列（票只在 `paid` 之后生成），`?status=...` 一律 400 —— 忽略会让「只看有效票」的开关看起来在工作，实际什么都没过滤
  - 分页 `?page` / `?page_size`（请求参数用 snake_case，是 AC 的原文；响应里的 `pageSize` 用 camelCase，与其它 DTO 一致）：缺省 1 / 20，`page_size` 上限 **100**；非正整数（`0` / `-1` / `1.5` / `abc` / 空串）与 `page_size > 100` 一律 400，**不静默钳制**（钳到 100 会让调用方以为拿全了）；`page=99` 超出末页是 200 + 空 `items` + 真实 `total`，不是 404
  - 列表项附带场次（`show.title` / `show.startsAt`，ISO 字符串）与座位（`seat.rowLabel` / `seat.colLabel`）的最小可读信息，2.2b 不必再发一轮请求去拼；两者在脏数据（场次 / 座位行已被删）时是 `null` 而不是丢行 —— 丢行会让 `total` 与 `items` 口径分叉。订单项带 `amountCents`（整数分原样，NFR-5）与 `closedAt`（关单时刻，未关单为 `null`），票项**不带金额、不带状态**（金额的唯一真相是 `order.amount_cents`）
  - 响应形状：`{ total, page, pageSize, items }`
  - **身份口径同全系统**：身份就是 `X-Client-Id`（前端 `localStorage` 的 `clientId`，不防伪造）。拿到别人的 id 就能读他的订单与票 —— 这与「锁座 / 下单 / 支付」同源，不是本接口新增的洞；要真正防伪造需登录/会话，不在当前范围
- 支付页（Story 2.2b，FR-6 / FR-7 / FR-8 / FR-10）：**没有新增任何后端接口**，只用 2.1 的下单、2.2 的网关、2.6 的订单列表
  - 形态是**同页状态机**而不是独立路由：座位图常驻可见，付款成功的那一格当场变灰 —— `epics.md` 把「座位图变灰」定为唯一的价值证据载体，跳路由会把它切走；刷新恢复靠 `GET /api/orders?status=pending` 认回订单，不靠 URL
  - 三个入口：① 锁座成功后出现「A3 已锁定 · 去支付」操作条；② 点座位图上 `pending` 的座位（这格原本点不动，正是 2.1 遗留的那个 bug）；③ 刷新后自动回到最近一笔 `pending` 订单
  - 三态只信后端 `order.status`：`pending` 显示座位 / 场次 / 金额 / 倒计时 + 三个网关出口（成功 / 失败 / 超时）；`paid` 显示票号并刷新座位图为 `sold`；`closed` 按成因分文案（网关回 fail =「支付失败」，窗口到期被扫描关单 =「支付超时」）
  - **倒计时只是展示**：归零不代表已关闭，前端每 1s 问一次 `GET /api/orders`，直到后端说 `closed`（上限 30 拍后提示手动刷新）。`timeout` 出口**不投递回调**，订单留在 `pending`、座位仍在手，演示「无回调 → 2.5 关单」的中间态；完整看到关单需等 300s 窗口
  - 座位图 DTO 新增 `pending: boolean`（本人待支付订单覆盖这格），与 `mine` 分开：`mine=true` 才能「取消」、`pending=true` 才能「去支付」—— 订单接管会置位 `lock.released_at`，所以待支付的座位必然 `mine=false`，合成一个布尔就会给出「可取消但取消必得 409」的按钮
  - 跨域合并在**组合根**：`createSeatMapRouter({ findPendingSeatIds })` 由 `src/app.ts` 绑定订单域实现，`src/seat/` 不 import `src/order/`（`tests/module-boundary.test.ts` 守着）
  - 未做（不在 2.2b 范围）：「我的票」完整列表页（只显示刚出的那一张）、分享支付链接、把支付窗口做成可调参数
- 运营持锁监控（Story 3.1，FR-12）：`GET /api/ops/locks`，**只认请求头 `X-Operator-Token`**（与 `.env` 的 `OPERATOR_TOKEN` 全等）
  - 200 `{ total, locks: [{ id, showId, seatId, holderId, expiresAt, remainingSeconds, expired }] }`：全部**未释放**的锁（`released_at IS NULL`），按 `expiresAt` 升序（最先过期 / 最可能卡死的排最前）；`remainingSeconds` / `expired` 由服务端按进程时间算好下发（客户端不算）；响应带 `Cache-Control: no-store`（含全量 `holderId`）
  - 403 `OPERATOR_UNAUTHORIZED`：缺头与错令牌**同码同文案、逐字节一致**（不泄漏「令牌存在性」）。运营身份与观众身份 `X-Client-Id` 是两套，不复用
  - `expired: true` 即「已过期但扫描器还没回收」的可见形态：扫描器正常时这种行存活 ≤1s，长期存在就是「卡死」。本接口只读，强制回收属 3.2
  - 不做分页：持锁上限 = `maxLocksPerHolder × 座位数`，课程规模下无界增长不可达（1.2 评审已裁）
- 超卖告警与对账（Story 3.3，FR-14）：`POST /api/ops/reconcile`（同一道 `X-Operator-Token` 闸：缺头与错值同码同文案 403、`no-store`）
  - **只报告、不修复**：一次只读扫描四份数据（座位状态 / 有效锁 / 全部票 / 未关单占位），按**六条**不变式比对（第 5 条由 3.2 追加；规则 1 口径与第 6 条由 2026-12-12 裁定修订），返回分类计数与明细；不新增表 / 迁移 / 错误码，也不做定时对账（ADR-5：定时会让「注入 → 检出」在测试里不确定）
  - 200 响应形状 `{ status, checkedAt, scanned, total, counts, mismatches, truncated }`：`status` 只有 `consistent` / `mismatch`，**检出不一致不改 HTTP 状态**（报告是数据，不是故障；409 会让管道分不清「接口报错」与「报出了不一致」）
  - 六条不变式（键统一 `(showId, seatId)`，逐条独立计数、不合并成一句「不一致」）：`SOLD_WITHOUT_TICKET`（`sold` 但**一行票都没有** —— 存在任意票行、含已作废的票即视为一致；判据不看 `starts_at`、不读时钟，2026-12-12 裁定）、`TICKET_WITHOUT_SOLD_SEAT`（有**有效**票但座位不是 `sold`；已作废票不参与，3.2）、`ACTIVE_LOCK_ON_UNLOCKED_SEAT`（有效锁压在非 `locked` 座位）、`LOCKED_SEAT_WITHOUT_OWNER`（`locked` 但既无有效锁、也无 `pending`/`paid` 订单占位）、`ORDER_ON_SELLABLE_SEAT`（未关单订单的座位存在且 `status='available'`；3.2 追加，用来接住「作废只放座、不关单」）、`VOIDED_WITHOUT_REFUND`（票已作废但 `refund_record` 无对应行 —— 抓「作废只写了一半」，2026-12-12 裁定）
  - `counts` 恒为全量真值，`mismatches` 默认最多 200 条并带 `truncated`（修完前 200 条不等于干净）；明细按 `type`/`showId`/`seatId` 升序、同一键只出现一次
  - 首扫命中后**复扫取交集**（去抖动）：4 条独立语句会读到「座位已 `sold`、票尚未可见」的半提交态；真不一致两次都在，健康路径仍只扫一次、也不打告警
  - 孤儿行（`lock` / `ticket` 指向不存在的座位）带 `seatMissing: true` 报告，不用 `INNER JOIN` 静默吞掉；座位状态只从座位域读，禁止用「有无锁 / 票」反推（ADR-3）
  - 不纳入：`pending` 已过 `expires_at` 仍 `pending`（关单漏跑属 2.5 的 `order-sweeper`，`/health` 已监控其 `running`；纳入需容差，反而给零误报引入参数）
- 运营强制释放与作废（Story 3.2，FR-13）：两条写入口，同一道 `X-Operator-Token` 闸（缺头与错值同码同文案 403、`no-store` 在闸之前）；每次**实际生效**的处置在同一事务内写一行 `ops_action_log`
  - `POST /api/ops/shows/:showId/seats/:seatId/force-release` —— 把卡死的座位放回可选，**无请求体**
    - 200 `{ released: true }`：账本 `lock.released_at` 置位（若有锁）→ 座位 `locked → available`（顺序不可换，同一事务）
    - 200 `{ alreadyReleased: true }`：座位本就 `available` —— 幂等重放，不写第二行审计
    - 409 `LOCK_NOT_EXPIRED`：座位被一把 `expires_at > now` 的有效锁持着 —— **未过期不算卡死**，等扫描器或让观众自行取消
    - 409 `ORDER_HOLDS_SEAT`：该座位有 `pending` / `paid` 订单（订单接管后锁已释放、座位仍 `locked`）——先处置订单，别把「有人可能要付钱」的座位卖给别人
    - 409 `SEAT_NOT_LOCKED`（已售不归本入口，作废走订单域）/ 404 `SEAT_NOT_FOUND`
    - 幂等键是**座位**（`(showId, seatId)`），不是 `lockId`：锁可能根本不存在（种子库与 1.3 遗留的「`locked` 无账本」），而运营看到的永远是座位图上那一格
  - `POST /api/ops/tickets/:ticketId/void` —— 作废票 + 登记退款，**无请求体**（金额不读请求体，只取 `order.amountCents`）
    - 200 `{ voided: true, seatReleased, refund: { id, ticketId, orderId, amountCents, status, createdAt } }`：票 `voided_at` 置位、`refund_record` 1 行（`amountCents === order.amountCents`，整数分）、订单 `paid → closed`（写 `closed_at`）
    - `seatReleased: true` 仅当**未开场**（`show.startsAt <= 本次操作的进程时钟` 即已开场）：未开场座位回 `available` 可再售；**已开场座位保持 `sold`**（FR-13：开场后只退钱，不能再卖一次）
    - 200 `{ alreadyVoided: true, refund }`：重复作废 —— 回读原退款记录，不重复退款、不重复释放、不重复审计（`refund_record.ticket_id` 唯一是物理兜底，并发同票恰一次退款）
    - 404 `TICKET_NOT_FOUND`；票行一律保留（失效只由 `voided_at` 表达），`GET /api/tickets` 的 `voided` 字段即对外出口（不新建验票端点）
    - **`closed` 是终态、不是成因**：未支付超时（2.5 / 2.2 fail）与「已退款作废」（3.2）共用这一个值，两者靠有没有 `refund_record` 行区分 —— 读到 `closed` 不要反推「一定是超时」（D-060）
  - 票的唯一性语义：`UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`（一座一**有效**票）——作废后同座可再售，`UNIQUE (order_id)` 仍是全量（一单一票不因作废放开）
  - 不做：真实退款回调 / 退款状态机（v1 只有 `registered` 一态）、补 `order.paid_at`（`refund_record.created_at` 就是时间轴）、运营角色矩阵、删票行、批量「一键清库」
- 独立启动：`npm run dev:api` / `npm run dev:web`；测试 `npm test`（需库可达，缺失表或未应用迁移时自动补迁移）；类型检查 `npm run typecheck`

**查询接口（2.6）用 curl 演示**（服务先 `npm run dev:api`；`demo-holder-001` 是 8–64 位 `[A-Za-z0-9_-]` 的合法头，换成任意同形状的值即是另一个「人」）：

```bash
# 本人的订单：带场次与座位、分页（示例只列 items 的第一条，`…` 是省略的其余条目）
curl -s "localhost:3000/api/orders?page_size=2" -H "X-Client-Id: demo-holder-001"
# → {"total":N,"page":1,"pageSize":2,"items":[
#      {"id":1,"showId":1,"seatId":1,"status":"paid","amountCents":4500,
#       "expiresAt":"...","createdAt":"...","closedAt":null,
#       "show":{"title":"流浪地球 3","startsAt":"2027-06-01T11:30:00.000Z"},
#       "seat":{"rowLabel":"A","colLabel":"1"}}, … ]}
# `show` / `seat` 在脏数据（场次或座位行已被删）时是 null，行本身不会被丢掉。

# 只看已支付（total 同步收窄）
curl -s "localhost:3000/api/orders?status=paid" -H "X-Client-Id: demo-holder-001"

# 我的票：无金额、无状态
curl -s "localhost:3000/api/tickets" -H "X-Client-Id: demo-holder-001"

# 换一个身份查同一 URL：看不到上一个人的任何订单
curl -s "localhost:3000/api/orders?page_size=2" -H "X-Client-Id: demo-holder-002"

# 非法参数一律 400，且不触达 DB
curl -s -o /dev/null -w "%{http_code}\n" "localhost:3000/api/orders?page_size=101" -H "X-Client-Id: demo-holder-001"
curl -s -o /dev/null -w "%{http_code}\n" "localhost:3000/api/tickets?status=paid" -H "X-Client-Id: demo-holder-001"
```

**运营监控（3.1）用 curl 演示**（服务先 `npm run dev:api`，`OPERATOR_TOKEN` 填 `.env` 里的值；本故事按决策 4 只交付 API，无运营 UI）：

```bash
# 先真锁 2–3 把（种子的 seat.status='locked' 不写账本，所以刚种完库时列表必然是 total:0）
curl -s -X POST localhost:3000/api/shows/1/seats/1/lock -H "X-Client-Id: demo-holder-001"
curl -s -X POST localhost:3000/api/shows/1/seats/2/lock -H "X-Client-Id: demo-holder-001"

# 持锁列表：按 expiresAt 升序，每把带剩余秒数与 expired 标记
curl -s localhost:3000/api/ops/locks -H "X-Operator-Token: $OPERATOR_TOKEN"
# → {"total":2,"locks":[
#      {"id":1,"showId":1,"seatId":1,"holderId":"demo-holder-001",
#       "expiresAt":"2026-12-12T03:04:05.000Z","remainingSeconds":117,"expired":false}, … ]}

# 无令牌 / 错令牌：同一个 403，响应体逐字节相同
curl -s -o /dev/null -w "%{http_code}\n" localhost:3000/api/ops/locks                      # 403
curl -s localhost:3000/api/ops/locks -H "X-Operator-Token: wrong"                          # 403 OPERATOR_UNAUTHORIZED

# 制造 degraded 的两种既有手段（不加演示开关）：
#   a) 停掉扫描器（kill 进程 / 在测试里不 startLockSweeper）→ body 里对应组 running=false
#   b) 手工把一把锁的 expires_at 改到过去且不释放 → 超过 2 个周期仍未回收 → staleExpiredLocks>0
# 两种都让 `/health` 变 503 degraded，而 body 仍带全部统计（探针能看出差在哪）。
```

**对账（3.3）用 curl 演示**（服务先 `npm run dev:api`，令牌同上；`POST` 只是**触发一次只读扫描**，不写库、不修数据）：

```bash
# 健康数据（正常锁 / 订单接管 / 已出票）：status=consistent、total=0
curl -s -X POST localhost:3000/api/ops/reconcile -H "X-Operator-Token: $OPERATOR_TOKEN"
# → {"status":"consistent","checkedAt":"2026-12-12T03:04:05.000Z",
#    "scanned":{"seats":96,"activeLocks":3,"tickets":2,"openOrders":1},
#    "total":0,"counts":{"ACTIVE_LOCK_ON_UNLOCKED_SEAT":0,"LOCKED_SEAT_WITHOUT_OWNER":0,
#    "ORDER_ON_SELLABLE_SEAT":0,"SOLD_WITHOUT_TICKET":0,"TICKET_WITHOUT_SOLD_SEAT":0,
#    "VOIDED_WITHOUT_REFUND":0},
#    "mismatches":[],"truncated":false}

# 注入一条不一致（把一座已售出座位的票删掉），再跑一次看它被检出；接口只报告、不修复
psql "$DATABASE_URL" -c "DELETE FROM ticket WHERE seat_id = <SEAT_ID>;"
curl -s -X POST localhost:3000/api/ops/reconcile -H "X-Operator-Token: $OPERATOR_TOKEN"
# → {"status":"mismatch", … ,"total":1,"counts":{…,"SOLD_WITHOUT_TICKET":1},
#    "mismatches":[{"type":"SOLD_WITHOUT_TICKET","showId":1,"seatId":<SEAT_ID>}],"truncated":false}

# 无令牌 / 错令牌：同一个 403，响应体逐字节相同（未授权一次 DB 都不碰）
curl -s -o /dev/null -w "%{http_code}\n" -X POST localhost:3000/api/ops/reconcile   # 403
```

**强制释放 / 作废（3.2）用 curl 演示**（先真锁几把让座位处于 `locked`；`$SHOW` / `<SEAT_ID>` / `<TICKET_ID>` 换成实际 id —— 场次 id 由自增主键决定，**不一定是 1**，先 `curl -s localhost:3000/api/shows` 取一下）：

```bash
# 卡死座位（锁已过期但扫描器还没扫到）：强制释放 → 台账置 released_at、座位回可选
curl -s -X POST localhost:3000/api/ops/shows/$SHOW/seats/<SEAT_ID>/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"
# → {"released":true}
curl -s -X POST localhost:3000/api/ops/shows/$SHOW/seats/<SEAT_ID>/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"      # 再来一次 → {"alreadyReleased":true}（不写第二行审计）

# 拒绝的三种：未过期的锁 / 订单占位 / 已售
curl -s -X POST localhost:3000/api/ops/shows/$SHOW/seats/<LOCKED_SEAT_ID>/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"      # → 409 LOCK_NOT_EXPIRED
curl -s -X POST localhost:3000/api/ops/shows/$SHOW/seats/<PENDING_SEAT_ID>/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"      # → 409 ORDER_HOLDS_SEAT
curl -s -X POST localhost:3000/api/ops/shows/$SHOW/seats/<SOLD_SEAT_ID>/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"      # → 409 SEAT_NOT_LOCKED

# 路径 id 非正整数（abc / 1.5 / 0）：400 INVALID_ARGUMENT，且在触达写命令之前就返回
curl -s -o /dev/null -w "%{http_code}\n" -X POST localhost:3000/api/ops/shows/$SHOW/seats/abc/force-release \
  -H "X-Operator-Token: $OPERATOR_TOKEN"      # 400

# 真锁 → 真下单 → 真支付出票后作废该票（未开场场次：座位回可选、订单 closed、退款登记）
curl -s -X POST localhost:3000/api/ops/tickets/<TICKET_ID>/void \
  -H "X-Operator-Token: $OPERATOR_TOKEN"
# → {"voided":true,"seatReleased":true,
#    "refund":{"id":1,"ticketId":7,"orderId":3,"amountCents":4500,"status":"registered",
#              "createdAt":"2026-12-12T03:04:05.000Z"}}
curl -s localhost:3000/api/tickets -H "X-Client-Id: demo-holder-001"   # 该票 voided:true
curl -s -X POST localhost:3000/api/ops/reconcile -H "X-Operator-Token: $OPERATOR_TOKEN"  # 仍 consistent

# 重复作废同一张票：200 {"alreadyVoided":true,"refund":{…}}（退款仍 1 行、座位不变）
curl -s -X POST localhost:3000/api/ops/tickets/<TICKET_ID>/void \
  -H "X-Operator-Token: $OPERATOR_TOKEN"
```

已开场的场次作废后 `seatReleased` 为 `false`、座位保持 `sold` —— 票失效 + 退款登记照常，但已放映的座位不能再卖一次。

`npm run db:seed` 是直接写 `seat.status` 的演示数据（80 可选 / 10 锁定 / 6 已售），**没有对应的锁与票账本行**（1.3 登记的遗留）——刚种完库直接对账会报 10 条 `LOCKED_SEAT_WITHOUT_OWNER` 与 6 条 `SOLD_WITHOUT_TICKET`。那不是对账误报：种子数据本身就不满足不变式；要看 `consistent`，先按上面 3.1 那节真锁几把、或真下单出票。

`DATABASE_URL` 没有默认值：缺失或空白时，服务与测试都在导入阶段直接失败，并提示执行 `cp .env.example .env`（`.env` 不入库）。唯一宽容的点是 `prisma generate` —— `postinstall` 早于 `cp .env`，而生成不需要真库；`migrate` / `db seed` 仍会自己要求真实连接串（这条不对称是有意的，见 `prisma.config.ts`）。数据库不可达时接口直接失败，不使用 mock/SQLite 顶替。

`OPERATOR_TOKEN` 与 `DATABASE_URL` 同口径：缺失、空白或**形状非法**时**导入 `config` 即抛错**（文案带生成命令），不做「生成随机令牌只打日志」——后者会让「令牌配错」看起来像代码故障。形状要求：全部是可打印 ASCII（`\x21-\x7E`，不含空格 / 换行 / 中文）且长度 ≥16 —— 它要原样放进 `X-Operator-Token` 请求头，放不进的值只会表现为「启动成功但运营请求恒 403」。`vitest.config.ts` 顶层**无条件**赋值 `test-operator-token`：测试恒用这个固定值，既不继承 shell 里 export 的 `OPERATOR_TOKEN`，也不继承本机 `.env`（dotenv 不覆盖已存在的 env）。

**用界面演示支付页**（`npm run dev`，浏览器打开 Vite 端口）：选一个可选座位 → 座位变「已锁」并出现「A3 已锁定 · 去支付」→ 点「去支付」→ 面板显示座位 / 场次 / ¥45.00 / 倒计时 → 点「模拟支付成功」→ 面板显示票号、座位图上这一格变「已售」；改点「模拟支付失败」则座位回到可选、文案是「支付失败，座位已释放」。下单后**先不付、直接刷新页面**，会自动回到那笔订单的支付面板；把这笔订单「稍后支付」收起后，那个座位仍是可点的「待支付」格，不是「他人锁定」。

当前故事（1.1–1.5 + 1.4b + 2.1 + 2.2 + 2.2b + 2.5·仅后端 + 2.6·仅后端 + 3.1·仅后端）已能点选可选座位锁座：成功后座位立即置灰、409 `SEAT_NOT_AVAILABLE` 显示「已被选择」、409 `LOCK_LIMIT_EXCEEDED` 显示「你已锁定 4 个座位」；页面可见时每秒轮询座位图，另一浏览器的锁约 1s 内可见。同一 `clientId` 同时最多 4 把有效锁（FR-5，`config.maxLocksPerHolder`）；名额只按「未取消且未到期」计数，且由事务级 advisory 锁按 holder 串行化，并发下不会超发。锁 TTL=120s，到期后由进程内 1s 周期扫描器自动回收（`src/seat/lock-sweeper.ts`，ADR-2）：座位回到 `available`、账本置 `released_at`；座位已售或本就空闲时只清账本、不改座位状态。订单侧的 1s 关单扫描（`src/order/order-sweeper.ts`，2.5）同进程运行：`pending` 订单满 300s 后约 1s 内变 `closed`、座位回 `available`。

**下单（2.1）**：`POST /api/shows/:showId/seats/:seatId/orders` 把「我锁住的座位」变成 300s 的 `pending` 订单。接管是**原子**的：同一事务里座位 `FOR UPDATE` 校验 → 账本条件更新置 `released_at` → 插订单，任一步失败整笔回滚（不会留下「锁已接管、订单不存在」）。接管后座位仍 `locked`、计时权交给订单支付窗口，1.3 的扫描器不再回收这条锁 —— 这就是 ADR-2 说的「锁 TTL 让位于订单支付窗口」，此前 1.x 里「锁到期即被回收、锁住的座位永远变不成订单」的断点由此接上。本故事没有前端入口（支付页属 2.2b），只能 curl 调用。

**支付（2.2）**：`POST /api/mock-gateway/pay` 让一个 `pending` 订单走向 `paid` 或 `closed`。结算的骨架是「`FOR UPDATE` 订单行 → 见 `pending` 才动 → 状态机的座位跃迁 → 订单一跳 → （success 才）插票」，全部在同一事务里。同一订单的并发回调在订单行锁上排队，后到者读到已提交的新状态后**按方向分流**：同向重放（已 `paid` 再来 success、已 `closed` 再来 fail）幂等 200 且响应与首次一致；方向相斥（`closed` 收到 success、`paid` 收到 fail）一律 409 `ORDER_NOT_PAYABLE`，绝不静默成功 —— 这是 ADR-4 的「先到者改、后到者放弃」，不是 last-write-wins。脏库（订单 `paid` 但查不到票）→ 500 `INTERNAL_ERROR` 并打 warn：不替外部改库补写、也不合成一个「已出票」的成功。`timeout` 态什么都不投递，订单停在 `pending` 等 2.5 的关单扫描（2.5 已落地：满 300s 后约 1s 内被关单，座位回 `available`）。**前端无入口**（支付页属 2.2b）。

**超时关单（2.5）**：`src/order/order-sweeper.ts` 是订单域的 1s 周期扫描器，与 1.3 的 `lock-sweeper` **同构**（周期 / 批大小 / 单条事务预算 / 退避全部沿用 `config.lockSweep*`，不新造参数；重入保护与关停等在途轮同口径），只换选取集合与出口：谓词是 `status = 'pending' AND expires_at <= now`（只看时间会把「越窗但 2.2 已出票」的 `paid` 订单改错，所以状态与时间必须同时写在 `WHERE` 里）。每条一事务、顺序固定**先订单行（条件更新 `pending → closed`，影响 1 行才算赢）后座位**（`locked → available`，走 `releaseLockedSeat`）：订单行是它与 2.2 结算的唯一同步点（2.2 用 `FOR UPDATE`，这里用条件更新，在同一行锁上排队，后到者命中 0 行即放弃 —— 回调与关单**恰一方赢**）。座位已不在 `locked`（已售 / 已取消 / 已删）时**只关单、不动座位并 warn**：关单是这条订单的唯一出口，不能因为脏座位把订单永远卡在 `pending`；留下的残余态是「订单 `closed`、座位停在原状态」，且这把锁的 `released_at` 已被 2.1 置位，1.3 的回收与取消都不会再碰它 —— 要复原只能按手工释放那一段改库。它**不写 `lock` 表** —— `released_at` 是 2.1 的接管痕迹，碰它等于把「已接管」改回「被释放」。时效分两层：矩阵逐条用注入时钟（`sweepExpiredOrders({ now })`）造「已过窗 / 未到窗」，不真等 300s；端到端那条把支付窗口改成 1.2s 再靠真 1s 定时器，实测「到期后一个周期 + 500ms 抖动」内关单（≤5s 的上界由它覆盖）。**关单时刻落库**（`order.closed_at`，写注入的扫描时钟，值可逐值比对）：共三个写入点，缺一就会漏统计 —— ① 本扫描器（超时关单，注入的扫描时钟）、② 2.2 的 fail 回调（应用时钟）、③ 3.2 的作废（应用时钟，「已退款作废」是第三个来源，与「未支付超时」共用 `closed` 终态，靠有没有 `refund_record` 区分）；`paid` 本身的迁移不写该列。NFR-2 的「≤5s」因此不只在测试内成立，生产库可回看每单何时离开 `pending`。**时效不是无条件承诺**：单批 100 条、单轮预算 1s，同一拍到期的订单超过这一批时，剩余部分留给下一拍（`hasMore`），突发积压会顺延若干拍，只在「每拍到期量 ≤ 批大小」时才是「到期点 + 一个周期」。
未做（不在 2.5 范围）：支付页 UI（2.2b）、退款记录与告警（3.2 / 3.3；3.3 已交付）、运营强制回收（3.1）；订单与票查询见 2.6。

**锁座实时监控（3.1，纯读）**：此前两个扫描器在后台安静地跑、没有任何入口能看到它们活着（1.3 评审 #68 与 2.5 评审 defer #11 都把「挂 /health」顺延到这里），本故事补上两件事。① `GET /api/ops/locks`（新 `src/ops/` 域的第一个路由）返回全部 `released_at IS NULL` 的锁，按 `expiresAt` 升序、每把带服务端算出的 `remainingSeconds` 与服务端判定的 `expired`；`expired=true` 就是「已过期但扫描器还没回收」的可见形态 —— 扫描器正常时这种行存活 ≤1s，长期存在即卡死。运营身份是一个静态令牌（`OPERATOR_TOKEN`，请求头 `X-Operator-Token` 全等比对），缺头与错值走同一个 403 `OPERATOR_UNAUTHORIZED`、响应逐字节一致；观众身份 `X-Client-Id` 不防伪造，**故意不复用**。② `/health` 从静态 `{status:'ok'}` 升级为聚合健康：`status: ok | degraded`（ok → 200、degraded → **503**，`curl -sf` 直接可判），body 带两个 sweeper 的现成 stats（`rounds` / `skippedTicks` / `maxConcurrentRounds` / `running` / `lastRunAt` / `lastRunDurationMs`）与「已过期仍未回收的锁数」。degraded 判据只有三个可观测信号：任一 sweeper `running=false`、`lastRunAt` 距今超过 4 个扫描周期（慢库一轮 ≈2.5s + 拍间 1s，3s 会误判「忙」为「死」）、存在 `expires_at <= now - 2 × lockSweepIntervalMs` 且未释放的锁（2 个周期容差，否则每把锁正常到期都会把探针打成 503）。三条并列判定、不聚合掩盖：一好一坏时 body 里仍看得出是哪一组坏了。`/health` 匿名可读且**不含** `holderId` / 座位号；DB 查询失败照常 500（不伪装成 503，探针「非 200 即坏」同样成立）。依赖方向照 2.2b 的工厂模式：`src/ops/` 只拿座位域的**类型**，取数实现由 `src/app.ts` 注入；`createApp(overrides)` 因此留了注入缝，测试用假 stats 就能走到 200 / 503，不启停真定时器。**口径三处，读之前先对齐**：① `/health` 是 **readiness** 而不是 liveness —— 判据③看的是库内数据（有锁过期未回收就 degraded），重启进程不会让它变健康，编排别拿它当重启条件（liveness 用「进程能回 HTTP」即可）；② 列表的 `total` 是「**未释放的锁数**」，不等于「被占座位数」——已被订单接管的 pending 座位（`released_at` 已置位）不在列表里，而座位仍是 `locked`；③ 列表的 `expired` 是**零容差**（`expires_at <= now`），`/health` 的判据③留了 **2 个扫描周期**容差 —— 两处口径不同是有意的：列表要如实标出「这一刻已过期」，探针则不能被「每把锁正常到期后存活 ≤1s」打成周期性 503（判据③迟 2s 才翻脸，因此不会与列表的 `expired=true` 同一拍出现）。**不做强制回收（3.2；3.2 已交付）、不做对账告警（3.3；3.3 已交付）、不做运营 UI（决策 4：API + curl 演示）。**

**用 curl 演示六步**（success / 幂等重放 / 方向相斥 / timeout / fail / 超时关单；服务先 `npm run dev:api`；`$SHOW` 与四个**互不相同的未售座位** `$SEAT` / `$SEAT2` / `$SEAT3` / `$SEAT4` 换成真实值，`$ORDER` / `$ORDER2` / `$ORDER3` / `$ORDER4` 是各自下单响应里的 `order.id`。一张订单只能演一个方向，第 4 / 5 / 6 步要换一个**未售**座位置新走一遍第 0 步 —— 第 0 步的 `$SEAT` 在 success 之后已经是 `sold`，再锁必 409）：

```bash
# 0) 准备一个 pending 订单：锁座 → 下单
curl -X POST localhost:3000/api/shows/$SHOW/seats/$SEAT/lock  -H "X-Client-Id: demo-holder-001"
curl -X POST localhost:3000/api/shows/$SHOW/seats/$SEAT/orders -H "X-Client-Id: demo-holder-001"

# 1) success：座位变 sold、出 1 张票
curl -X POST localhost:3000/api/mock-gateway/pay \
  -H "X-Client-Id: demo-holder-001" -H "Content-Type: application/json" \
  -d "{\"orderId\": $ORDER, \"result\": \"success\"}"
# → {"order":{"status":"paid"},"ticket":{"id":1}}

# 2) 同一订单再投一次 success 回调：票数仍为 1，响应与首次一致（幂等）
curl -X POST localhost:3000/api/payments/callback \
  -H "Content-Type: application/json" -d "{\"orderId\": $ORDER, \"result\": \"success\"}"

# 3) 已 paid 的订单收到 fail：409 ORDER_NOT_PAYABLE，座位不会被释放
curl -i -X POST localhost:3000/api/payments/callback \
  -H "Content-Type: application/json" -d "{\"orderId\": $ORDER, \"result\": \"fail\"}"

# 4) timeout（另取一个未售 $SEAT2 重走第 0 步得到 $ORDER2）：什么都不发生，订单仍 pending、座位仍 locked
curl -X POST localhost:3000/api/mock-gateway/pay \
  -H "X-Client-Id: demo-holder-001" -H "Content-Type: application/json" \
  -d "{\"orderId\": $ORDER2, \"result\": \"timeout\"}"
# → {"order":{"status":"pending"}}

# 5) fail（另取一个未售 $SEAT3 重走第 0 步得到 $ORDER3）：订单 closed、座位回 available、票 0 张
curl -X POST localhost:3000/api/mock-gateway/pay \
  -H "X-Client-Id: demo-holder-001" -H "Content-Type: application/json" \
  -d "{\"orderId\": $ORDER3, \"result\": \"fail\"}"

# 6) 超时关单（另取一个未售 $SEAT4 重走第 0 步得到 $ORDER4）：把支付窗口拨到 1 分钟前，
#    关单扫描器 1s 周期。改完立刻查会看到 pending —— 不是没生效，是这一拍还没跑到，
#    所以先等 2s 再查（等 0 秒就查是这条演示最容易踩的坑）
psql "$DATABASE_URL" -c "UPDATE \"order\" SET expires_at = now() AT TIME ZONE 'UTC' - interval '1 minute' WHERE id = $ORDER4;"
sleep 2
psql "$DATABASE_URL" -c "SELECT status, closed_at FROM \"order\" WHERE id = $ORDER4;"
```

看座位图核对：`curl -s localhost:3000/api/shows/$SHOW/seats` —— success 后该座位 `status` 为 `sold`，fail 后是 `available`，timeout 后先是 `locked`，支付窗口（300s）一过就被 2.5 的关单扫描转回 `available`。票数（shell 展开 `$ORDER`，可直接粘贴执行）：

```bash
psql "$DATABASE_URL" -c "SELECT count(*) FROM ticket WHERE order_id = $ORDER;"
```

**取消入口（1.4b）**：自己锁的座位可直接点开（实线 + 蓝色角标），释放后座位立刻可选，不必等到期 —— 这是达到 4 把上限后除「等」之外的第二条出路。服务端按 `X-Client-Id` 算 `mine`，判定条件与限购的「有效锁」完全一致（未释放 **且** 未到期），所以「到期但扫描器还没回收」的锁不会显示为可释放。

**身份口径（如实声明）**：身份是前端 `localStorage` 的 `clientId`，随 `X-Client-Id` 上送，**不防伪造**。1.5 的限购口径是「同一浏览器」，含义有两条边界：① 同一浏览器的多个标签页通过 `storage` 事件收敛到同一个 `clientId`，名额不会按标签页翻倍；② 手动清掉 `localStorage` 会得到新身份、重新获得 4 个名额。**本系统不防黄牛，也不防清库绕过**；要真正防伪造需登录/会话，不在当前范围。`storage` 收敛的极限是两个标签页在同一 tick 内首载且都已完成写入时可能短暂并存两个 id，承诺是「收敛」而非「绝不并发」。

**手工释放被锁的座位**（演示自救；正常情况下 1.3 的扫描器已自动处理）：锁表只是账本、座位状态才是真相，两步都要写。先查要放的锁：

```sql
SELECT id, seat_id, show_id, holder_id, expires_at
FROM "lock" WHERE released_at IS NULL ORDER BY expires_at;
```

再按座位释放这一把（同一条事务原则：先置 `released_at`，再把座位放回 `available`）：

```sql
BEGIN;
UPDATE "lock" SET released_at = now() AT TIME ZONE 'UTC' WHERE seat_id = <SEAT_ID> AND released_at IS NULL;
UPDATE "seat" SET status = 'available' WHERE id = <SEAT_ID> AND status = 'locked';
COMMIT;
```

置 `released_at` 同时会腾出一个限购名额（1.5 的计数只看 `released_at IS NULL` 且未到期的行），所以演示时「放掉一把再锁一把」是有效的自救手段。

`AT TIME ZONE 'UTC'` 不能省：`released_at` 是 `TIMESTAMP(3)`（无时区），Prisma 写入的是 UTC 值，而裸 `now()` 会按 psql 会话时区换算，在东八区会差 8 小时。

只想清掉全场次的有效锁时，把两句的 `seat_id = <SEAT_ID>` 换成 `show_id = <SHOW_ID>`（座位那条对应换成 `WHERE show_id = <SHOW_ID> AND status = 'locked'`）。注意：重置后重新 `npm run db:seed` 会把种子场次的座位状态写回 80/10/6，但不会删锁表里的行。

## 5.1 演示录屏

`meeting_01.mp4`（仓库根目录，74 MB）——10 分钟演示，按本节的启动步骤从干净库起跑，覆盖：

1. 启动与种子状态（96 座：80 available / 10 locked / 6 sold）
2. 两个窗口抢同一座位：一个变灰，一个收到「已被选择」
3. 锁到期自动回收（1s 扫描周期，端到端 ≤5s）
4. 下单 → 模拟支付 → 出票 → 支付页三态回显
5. 运营强制释放与作废（退款登记）、作废后同座可再售
6. 对账：干净数据零误报 → 注入一条不一致 → 检出 → 回滚归零
7. 全量测试（22 文件 / 389 项）

## 6. 目录结构

当前实际结构（✅ = 已有产物）：

```
cinema-seat/
├── .gitignore
├── .env.example             ✅ DATABASE_URL / PORT / OPERATOR_TOKEN 模板（.env 不入库）
├── project-context.md       ✅ 智能体规则书（12 条实现规则；作业交付名）
├── AGENTS.md                ✅ 指针（3 行，宿主自动加载后指向 project-context.md）
├── README.md
├── package.json             ✅ scripts：dev / dev:api / dev:web / test / typecheck / db:migrate / db:seed
├── package-lock.json
├── tsconfig.json            ✅ 单包 TS 配置（server + web + tests 一起 typecheck）
├── vitest.config.ts         ✅ 测试入口（globalSetup 负责补迁移）
├── prisma.config.ts         ✅ Prisma 7 配置（schema / migrations / seed 入口）
├── .claude/skills/          # BMAD 安装生成的 34 个 skill（入库，队友 clone 即可用）
├── .workbuddy/skills/       # 同一批 skill 的桥接副本（本地，已 gitignore，不入库）
├── _bmad/                   # BMAD 核心与模块配置（core / bmm / bmb）
├── _bmad-output/            # 所有工作流产物
│   ├── planning-artifacts/
│   │   ├── briefs/brief-cinema-seat-2026-12-10/
│   │   │   ├── product-brief.md     ✅ 产品简报
│   │   │   ├── addendum.md          ✅ 补充材料（考虑过什么、为什么没选）
│   │   │   └── .memlog.md           ✅ 该工作流决策事件流
│   │   ├── prds/prd-cinema-seat-2026-12-10/
│   │   │   ├── PRD.md               ✅ FR-1~14 / NFR-1~5
│   │   │   └── .memlog.md           ✅
│   │   ├── architecture/architecture-cinema-seat-2026-12-10/
│   │   │   ├── architecture.md      ✅ 5 条 ADR + 不变量
│   │   │   ├── architecture-overview.html ✅ 讲解文档
│   │   │   └── .memlog.md               ✅
│   │   └── epics.md                 ✅ 3 史诗 / 14 条故事（FR→ADR→故事→冲刺 全标注）
│   ├── implementation-artifacts/
│   │   ├── sprint-status.yaml       ✅ 故事状态（14/14 done，3 个 epic 均 done；留在 BMad 默认位置）
│   │   ├── epic-1-context.md        ✅ Epic 1 上下文
│   │   ├── spec-1-1-seat-map-display.md ✅ Story 1.1 规格
│   │   ├── spec-1-2-seat-lock-mutex.md  ✅ Story 1.2 规格（含评审三轮发现与决策）
│   │   ├── spec-1-3-lock-timeout-release.md ✅ Story 1.3 规格（到期回收，实验 A · X 组）
│   │   ├── spec-1-4-cancel-ui.md    ✅ Story 1.4b 规格（取消的界面接入：`mine` 字段 + 取消入口）
│   │   ├── spec-1-5-lock-limit.md   ✅ Story 1.5 规格（持锁上限，单轮评审）
│   │   ├── spec-2-1-create-order-from-lock.md ✅ Story 2.1 规格（由持锁座位下单）
│   │   ├── spec-2-2-mock-payment-gateway.md  ✅ Story 2.2 规格（模拟网关 + 统一回调 + 票表）
│   │   ├── spec-2-5-order-timeout-close.md   ✅ Story 2.5 规格（订单超时自动关单）
│   │   ├── spec-2-2b-payment-ui.md   ✅ Story 2.2b 规格（支付页 + `pending` 跨域合并，三处决策待批记录在案）
│   │   └── deferred-work.md         ✅ 已确认但不在当前故事范围内的事项
│   └── experiments/experiment-A/    ✅ 实验 A：protocol.md（实验前写定）+ record.md（实测与结论）+ claims-Y.md
├── prisma/
│   ├── schema.prisma        ✅ Show（含 `priceCents`）/ Seat / Lock / Order / Ticket（含 `voidedAt`）/ RefundRecord / OpsActionLog + SeatStatus / OrderStatus / RefundStatus 枚举、索引（四条偏索引在迁移 SQL）
│   ├── seed.ts              ✅ 确定性种子：1 场次（票价 4500 分）· 8×12=96 座（80/10/6）
│   └── migrations/          ✅ 迁移 SQL（偏唯一索引 `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` + 到期扫描偏索引 `(expires_at) WHERE released_at IS NULL` + 按人计数偏索引 `(holder_id) WHERE released_at IS NULL` + 订单偏唯一索引 `UNIQUE (seat_id, show_id) WHERE status <> 'closed'` + 订单普通索引 `(holder_id, status)` 与 `(status, expires_at)`（后者正是关单扫描的 WHERE 形状）+ 票表全量唯一 `UNIQUE (order_id)` 与查票普通索引 `(holder_id)` + 3.2 的票偏唯一索引 `UNIQUE (seat_id, show_id) WHERE voided_at IS NULL`（旧的 `ticket_seat_id_show_id_key` 已被同一条迁移 DROP）、`refund_record`（`ticket_id` 唯一）、`ops_action_log`）
├── src/                     ✅ 应用源码（模块化单体）
│   ├── app.ts               # 组合根：createApp(overrides) 注入十条跨域只读实现 + 两条运营写命令（默认实现绑定最终解析后的只读依赖）；装配 /health（聚合健康）、座位域路由、订单域路由（含支付回调）、运营路由（`/api/ops`，**只挂一次**）、404 与错误中间件
│   ├── server.ts            # 启动与优雅关闭（先停两个扫描器，再关连接）
│   ├── seat/                # 座位域（`seat-map.routes.ts` 改工厂，`pending` 由组合根注入）：seat-map.*、lock.*、lock.queries.ts（3.1 的只读出口：持锁列表 / stale 计数）、seat-reconcile.queries.ts（3.3 对账的座位状态窄列出口）、lock-sweeper.ts（1s 到期回收）、seat-state.ts（状态机唯一入口）、seat-release.ts（释放共用的一步）、seat-status.ts（批量读座位状态，订单域唯一入口）、seat-labels.ts（批量读座号，订单域唯一入口）、show-refs.ts（批量读场次标题 / 开场时间，订单域唯一入口）、force-release.service.ts（3.2 强制释放：座位行锁 + 未过期锁 / 订单占位判定 + 先账本后座位 + 审计）、params.ts
│   ├── order/               # ✅ 订单域：order.service.ts（由持锁座位下单 / 原子接管）、order.routes.ts、payment.service.ts（统一回调结算 / 幂等判定）、payment.gateway.ts（mock 网关三态）、payment.routes.ts（回调 + 网关两条入口）、order-sweeper.ts（1s 超时关单）、query.service.ts（订单 / 票只读列表：count 与 findMany 同事务）、query.routes.ts（`GET /api/orders` / `GET /api/tickets`）、order-reconcile.queries.ts（3.3 对账的票 / 未关单占位窄列出口 + 3.2 的 `hasOpenOrderOnSeat`）、void-ticket.service.ts（3.2 作废：票行锁 + 退款登记 + 订单 closed + 未开场才释放座位 + 审计）
│   ├── shared/              # 跨域共享：config.ts（含 `operatorToken` 的 fail-fast）、db.ts、errors.ts、identity.ts、conflicts.ts（可重试冲突识别）、pagination.ts（分页唯一解析出处：默认 20 / 上限 100）、audit.ts（3.2：`ops_action_log` 的唯一写入口，两域各在自己的事务里调用 —— 放这里而不是 `src/ops/`，否则两域要反向依赖运营域）
│   ├── ops/                 ✅ 运营域（3.1 起，3.2 合成一个 router）：operator-token.ts（`X-Operator-Token` 全等闸，四条路由共用）、ops.routes.ts（`GET /locks` + `POST /reconcile` + `POST /shows/:showId/seats/:seatId/force-release` + `POST /tickets/:ticketId/void`；3.1 / 3.3 曾各挂一次前缀，3.2 收成一处）、locks.service.ts（剩余秒数 / expired 的纯计算）、health.routes.ts（`GET /health` 聚合健康 + `evaluateHealth` 三判据）、reconcile.service.ts（六条不变式的纯计算：全量 counts + 明细截断）；不碰任何表，取数与两条写命令全部由组合根注入
│   └── generated/           # prisma generate 产物（已 gitignore，不入库）
├── web/                     ✅ 前端 SPA（Vite + React 19）
│   ├── index.html
│   ├── vite.config.ts       # dev 时 /api 代理到 Express
│   └── src/                 # main.tsx、App.tsx（1s 轮询 + 支付态状态机）、SeatMap.tsx、PaymentPanel.tsx（支付面板：三态 / 倒计时 / 三出口）、api.ts、client-id.ts、types.ts、seat-map.css
├── tests/
│   ├── global-setup.ts      ✅ 真实库探测 + 缺失表（seat/show/lock）时补迁移（禁止 mock/SQLite 顶替）+ 校验两条迁移专属偏索引（锁的到期扫描、票的「一座一有效票」）
│   ├── config.test.ts       ✅ DATABASE_URL / OPERATOR_TOKEN 的导入期严格 + TTL=120 / 扫描周期=1s / 每人限购=4 钉值（ADR-2）
│   ├── error-code-contract.test.ts ✅ web 与后端错误码键集双向相等（禁止手抄漂移）
│   ├── ops-locks.test.ts    ✅ 运营持锁列表 I/O 矩阵（令牌 403 同码同文案 / 升序 / 字段集冻结 / 过期标 expired / no-store / 空表 200）+ `remainingSeconds` 的 500ms 与到期边界（Story 3.1）
│   ├── reconcile.test.ts    ✅ 对账 I/O 矩阵（一致零误报 / R1–R6 逐类注入不串类、R2 与 R3 各覆盖两种非法座位状态 / 四类同时注入的排序去重 / `seatMissing` 孤儿行 / 250→200 截断与恰好 200 边界、跨类截断取排序后前 N 条 / 403 双 body 相同且零 reader 调用 / 双扫去抖动与「交集保留第二扫对象」/ 读错误 500）+ `reconcile` 纯函数的 limit 截断 + 真库夹具的六条不变式零误报（含「`closed` 订单不算占位」的负向断言）+ 3.2 的规则 2 排除已作废票与规则 5 的三条边界 + 2026-12-12 的规则 1 新口径（作废票也算有票）与规则 6 的正反两面（Story 3.3 / 3.2）
│   ├── ops-actions.test.ts  ✅ 运营强制释放与作废 I/O 矩阵（卡死两种形态 / 未过期锁 409 / 订单占位 409 / 已售 409 / 幂等 `alreadyReleased` / 作废的开场口径与 `alreadyVoided` / 票不存在 404 / 并发同票恰一次退款 / `startsAt == now` 视为已开场 / 作废后再售同座且第二张有效票被拒 / 观众侧 `voided` / 403 双 body 相同且写命令零调用 / 审计行数与 `outcome` / 审计随事务回滚消失）（Story 3.2）
│   ├── health.test.ts       ✅ `/health` 聚合健康（ok 200 / 三判据 503 / 一好一坏可分辨 / 无明细泄漏 / 首个未完成轮判 ok / 4 周期新鲜度边界 / 真库 2 周期 stale 容差）（Story 3.1）
│   ├── seat-map.test.ts     ✅ 座位图接口与边界 + `mine` 的三种来源（本人有效锁 / 已释放 / 跨场次）+ `pending` 的三种来源（本人待支付 / 他人 / 已结算 / 窗口已过仍 pending）+ `no-store`
│   ├── lock.test.ts         ✅ 锁座 I/O 矩阵 + 非法跃迁 + 偏索引兜底 + P95
│   ├── cancel-lock.test.ts  ✅ 取消锁 I/O 矩阵 + 归属 403/409 判定顺序 + 取消与锁座并发交错（Story 1.4）
│   ├── lock-limit.test.ts   ✅ 持锁上限 I/O 矩阵（4 把成功 / 第 5 个 409 / 8 并发恰 4 成功）+ 按人计数偏索引形状（Story 1.5）
│   ├── payment-callback.test.ts ✅ 支付回调与 mock 网关 I/O 矩阵（success/fail/幂等 N≥3/相斥 409/timeout 无回调/非本人 404/并发同单/票表两道唯一闸 + 查票索引形状）（Story 2.2）
│   ├── app-pay.dom.test.tsx ✅ 支付页（Story 2.2b）：下单 → 三态回显 / 失败分支措辞 / 结算在途禁点 / 超时不自行判定关闭 / 刷新恢复 / 待支付座位可点
│   ├── query.test.ts        ✅ 订单 / 票查询 I/O 矩阵（三状态倒序 / 他人数据不可见 / status 过滤与非法值 400 / 分页与越界 400 不触达 DB / 同毫秒 id 兜底 / 并发各见自己 / 票上无金额无状态 / no-store）+ `RepeatableRead` 同快照 / 孤儿行 `null` / 105 单真截断 / 空结果（Story 2.6）
│   ├── module-boundary.test.ts ✅ 表所有权静态契约（订单域不碰 seat 表 / 座位域不碰 order·ticket / 行锁读是唯一例外）+ 运营域方向（seat·order 不 import ops / ops 不 import db / ops 只允许 `import type` 依赖两域）+ 写入口方向（ops 不得值导入两条写实现 / 两条写实现落在各自域 / 审计只能经 `writeOpsAudit` 写）
│   ├── order-create.test.ts ✅ 下单 I/O 矩阵（由持锁座位下单 / 无锁 400 / 过期 409 / 重复 409+摘要 / 脏数据 / 404）+ 接管后不被回收 + 同座并发恰 1 单 + 金额取 show + 订单偏索引形状（Story 2.1）
│   ├── concurrency/lock-mutex.test.ts ✅ N=100 并发抢同座（NFR-1）
│   ├── concurrency/lock-timeout.test.ts ✅ 到期回收 I/O 矩阵 + 1s 周期时效 + 重入保护（NFR-2）
│   ├── concurrency/order-timeout.test.ts ✅ 超时关单 I/O 矩阵 + 关单 ≤5s（注入时钟）+ 与回调并发恰一方赢 + 网关 timeout → 关单接缝 + 不写 lock 表 + 关闭后出口恢复（Story 2.5）
│   ├── seat-map.dom.test.tsx ✅ 三态 class 互斥与 CSS 契约（jsdom）
│   ├── app-lock.dom.test.tsx ✅ 轮询可见性、锁座/取消反馈、写操作在途闸、后台失败不弹错误条（jsdom）
│   ├── client-id.test.ts    ✅ 前端 clientId 与后端校验形状同源 + 跨标签页 `storage` 收敛
│   └── seat-contract.test.ts ✅ 座位状态枚举契约（后端 enum ↔ web 类型 ↔ CSS）
├── decision-log.md          ✅ 人机决策日志（62 条，其中 29 条否决/实质修改）
├── retrospective.md         ✅ 复盘报告（五项度量 + 实验 A 结论 + 实验 B 说明）
├── meeting_01.mp4           ✅ 10 分钟演示录屏（见 §5.1）
└── docs/
    └── ai-sessions/         ✅ AI 会话导出（16 个会话正文 + 索引 README，见 §4）
```

`src/ops` 自 Story 3.1 起已建（监控部分：持锁列表 + `/health` 聚合健康），3.3 补了对账（手动端点、只报告不修复），3.2 补了强制释放与作废两**条**写入口（合成一个 router 后 `/api/ops` 只挂一次）；`tests/e2e` 未建 —— 端到端链路（真锁 → 真下单 → 真支付 → 作废 → 对账）以真库手测走通并录入 §5.1 的演示录屏，自动化侧由 `tests/` 下真库集成测试与 jsdom 组件测试覆盖。目录命名以架构脊柱的 Structural Seed 为准；`src/order` 自 Story 2.1 起已建，2.2 补齐了「统一回调 + mock 网关 + 票表」，2.5 补了超时关单，2.6 补了订单 / 票两条只读查询。现有六条写路径：由持锁座位下单（2.1）、支付结算（2.2，success / fail）、网关发起支付（2.2，三态）、超时关单（2.5）、运营强制释放（3.2）、运营作废（3.2，含退款登记）。3.1 **不新增写路径**：它是纯读故事；3.3 同样不新增写路径（`POST` 只是触发一次只读扫描，不做定时、不做修复）。
