# 电影票选座系统

> 软件项目管理 · BMAD-Method 与多智能体敏捷开发 · 课程作业
> 当前阶段：**第 2 周 · 规划与方案完成，M2 架构答辩就绪**

## 1. 项目简介

一个支持在线选座购票的影院售票系统：观众可查看场次、选定具体座位、锁定后付款出票；运营可排片、管理座位、处理退票。

**核心问题**：座位是独占资源，同一座位在同一时刻只能归属一个用户。锁定与售出之间存在时间窗口，若状态变更不是原子操作，并发请求会导致同一座位被多人同时持有（超售）；此外锁座超时未释放会造成"幽灵占座"，订单超时未关单会造成库存泄漏。

## 2. 当前进度

| 阶段 | 状态 | 产物 |
|---|---|---|
| 环境准备 | ✅ 完成 | BMAD-METHOD 6.12.1（core / bmm / bmb，34 个 skill） |
| 选题登记 | ✅ 完成 | 电影票选座系统（并发风险：座位独占） |
| 分析 · 产品简报 | ✅ 完成 | `brief.md` + `addendum.md`（补充材料） |
| 规划 · PRD | ✅ 完成 | FR-1~FR-14 / NFR-1~NFR-5 / 6 项 Non-Goals |
| 方案 · 架构 | ✅ 完成 | 5 条 ADR（每条含被否决备选与理由）+ 讲解文档 |
| 方案 · 史诗与故事 | ✅ 完成 | 3 史诗 / **14 条故事**（含验收标准与实验 A 配对论证） |
| 方案 · 项目上下文 | ✅ 完成 | `AGENTS.md`：12 条实现规则（交付前改名为 `project-context.md`） |
| 方案 · 冲刺规划 | ✅ 完成 | `sprint-status.yaml`：14 条故事全部 `backlog`（过程证据起点） |
| 实施 · 源码与测试 | ⬜ 未开始 | — |
| 复盘与交付 | ⬜ 未开始 | — |

> 本节随课程推进同步更新。仓库中未出现的产物，即代表尚未生成——不以计划代替事实。

## 3. 分工说明

> 待交付前填写。需包含：组员姓名与学号、各自负责范围、里程碑主讲安排；Git 贡献分布须与本节描述一致。

## 4. AI 使用声明（必交）

> 待交付前填写。需包含：使用的 AI 工具与模型版本、使用范围、关键会话记录存放路径。
> 声明原则：如实声明不扣分；隐瞒使用按学术不端处理。

## 5. 启动步骤

> 待实现完成后填写。本节内容须与仓库中真实存在的文件一致，不得提前写入尚不存在的命令与依赖。

## 6. 目录结构

当前实际结构（✅ = 已有产物，⬜ = 待生成）：

```
cinema-seat/
├── .gitignore
├── AGENTS.md                ✅ 智能体规则书（12 条实现规则，交付前改名为 project-context.md）
├── .claude/skills/          # BMAD 安装生成的 34 个 skill（入库，队友 clone 即可用）
├── .workbuddy/skills/       # 同一批 skill 的桥接副本（本地，已 gitignore，不入库）
├── _bmad/                   # BMAD 核心与模块配置（core / bmm / bmb）
├── _bmad-output/            # 所有工作流产物
│   ├── planning-artifacts/
│   │   ├── briefs/brief-cinema-seat-2026-12-10/
│   │   │   ├── brief.md             ✅ 产品简报
│   │   │   ├── addendum.md          ✅ 补充材料（考虑过什么、为什么没选）
│   │   │   └── .memlog.md           ✅ 该工作流决策事件流
│   │   ├── prds/prd-cinema-seat-2026-12-10/
│   │   │   ├── prd.md               ✅ FR-1~14 / NFR-1~5
│   │   │   └── .memlog.md           ✅
│   │   ├── architecture/architecture-cinema-seat-2026-12-10/
│   │   │   ├── ARCHITECTURE-SPINE.md    ✅ 5 条 ADR + 不变量
│   │   │   ├── architecture-overview.html ✅ 讲解文档
│   │   │   └── .memlog.md               ✅
│   │   └── epics.md                 ✅ 3 史诗 / 14 条故事（FR→ADR→故事→冲刺 全标注）
│   └── implementation-artifacts/
│       └── sprint-status.yaml       ✅ 14 故事全 backlog（交付前移到仓库根）
├── decision-log.md          ✅ 人机决策日志（34 条，其中 24 条否决/实质修改）
├── retrospective.md         ⬜ 复盘报告（待实验 A 完成）
└── docs/                    ⬜ 待建：ai-sessions/ 存放各工作流会话记录
```

应用源码（`src/seat`、`src/order`、`src/ops`、`src/shared`）与测试目录（`tests/`）在实施阶段生成，届时同步更新本节。目录命名以架构脊柱的 Structural Seed 为准。
