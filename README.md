# 电影票选座系统

> 软件项目管理 · BMAD-Method 与多智能体敏捷开发 · 课程作业
> BMAD-METHOD v6.12.1

## 1. 项目简介

一个支持在线选座购票的影院售票系统：观众可查看场次、选定具体座位、锁定后付款出票；运营可排片、管理座位、处理退票。

**核心问题**：座位是独占资源，同一座位在同一时刻只能归属一个用户。锁定与售出之间存在时间窗口，若状态变更不是原子操作，并发请求会导致同一座位被多人同时持有（超售）；此外锁座超时未释放会造成"幽灵占座"，订单超时未关单会造成库存泄漏。

## 2. 启动步骤

> 待第 3 周实现后补全，此处为约定的最终形态。

```bash
# 1. 环境要求：Python 3.13、PostgreSQL 16
# 2. 安装依赖
pip install -r requirements.txt

# 3. 配置环境变量（复制 .env.example 为 .env 后填写数据库连接）
cp .env.example .env

# 4. 初始化数据库
alembic upgrade head

# 5. 启动服务
uvicorn app.main:app --reload

# 6. 运行测试
pytest -v
```

## 3. 分工说明

| 组员 | 学号 | 负责范围 | 主要产物 |
|---|---|---|---|
| **AliceWander**<br>`1278156253@qq.com` | 待填 | **产品与体验线**：分析工作流、PRD、史诗与故事、前端座位图、`sprint-status.yaml`、决策日志汇总与终审、readMe 文档、终期演示主讲 | `product-brief.md`<br>`PRD.md`<br>`epics-and-stories.md`<br>`README.md` |
| 待填 | 待填 | **架构与技术线**：架构工作流与 6 条 ADR、`project-context.md`、后端实现（锁座/订单/支付/退票）、并发测试、**实验 A 全程**、度量表与复盘 | `architecture.md`<br>`project-context.md`<br>源码与测试<br>`retrospective.md` |

### 故事分配（共 14 条 / 35 点）

| 组员 | 承担故事 | 故事点 |
|---|---|---|
| AliceWander | S1–S4（Epic 1 全部）、S10、S11、S14 | 15 |
| 待填 | S5–S9（Epic 2 全部）、S12、S13 | 20 |

> S12 / S13 是同一个人承担的，因为实验 A 的对照组与实验组必须由同一人操作，见下方说明。

### 里程碑分工

| 里程碑 | 主讲 | 内容 |
|---|---|---|
| M1（第 1 周） | AliceWander | 5 分钟选题 pitch + PRD 评审 |
| M2（第 2 周） | 待填 | 架构答辩 + 6 条 ADR 取舍 |
| M3（第 3 周） | AliceWander | 可运行 demo（座位图直观演示并发互斥） |
| M4（第 4 周） | AliceWander 主讲<br>待填 补实验结论 | 终期演示 + 实验 A 数据 |

### 实验 A 的角色约束

实验 A 要求"**同一个人操作、同一天完成、同一宿主同一模型**"，因此 S12（实验组 X）与 S13（对照组 Y）必须由**同一位组员**独立完成，另一人不参与、不提示。该组员同时负责五项指标的测量与结论撰写。

## 4. AI 使用声明（必交）

本作业**允许并鼓励**使用 AI 工具，以下为如实声明：

| 项 | 内容 |
|---|---|
| 方法论框架 | BMAD-METHOD **v6.12.1**（MIT 许可） |
| 使用的 AI 工具 | 待填 |
| 模型与版本 | 待填 |
| 使用范围 | 需求分析、PRD 与架构文档撰写、代码生成、测试用例生成、文档润色 |
| 关键会话记录 | 已导出至 `_bmad-output/` 与 `docs/ai-sessions/`（待补），含每个工作流的会话截图 |

**声明原则**：如实声明不扣分；隐瞒使用按学术不端处理。本组所有 AI 生成的产物均已人工评审与修改，关键取舍记录见 `decision-log.md`。

## 5. 目录结构

```
cinema-seat/
├── README.md                    # 本文件
├── decision-log.md              # 人机决策日志（≥15 条）
├── retrospective.md             # 复盘报告（度量表 + 实验 A 结论）
├── sprint-status.yaml           # 冲刺状态（多次提交，过程证据）
├── _bmad-output/                # BMAD 产物
│   ├── planning-artifacts/      # product-brief / PRD / architecture / epics / project-context
│   └── implementation-artifacts/# 实施阶段产物
├── app/                         # 应用源码
│   ├── api/                     # 路由层
│   ├── domain/                  # 领域逻辑（座位状态机）
│   ├── service/                 # 业务编排与事务边界
│   ├── repository/              # 数据访问
│   ├── models/                  # SQLAlchemy 模型
│   ├── errors.py                # ErrorCode 枚举
│   └── config.py                # 配置（时长、限购等参数）
├── tests/                       # 按故事前缀命名的测试
├── migrations/                  # Alembic 迁移
└── docs/
    └── ai-sessions/             # AI 会话记录（过程证据）
```

> 目录结构随 BMAD 工作流产出可能调整，以最终提交为准。
