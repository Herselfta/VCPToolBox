# ADR-0002 工作留存机制：仓库装决策/票据/计划，memory 装进度

- **日期**: 2026-08-09
- **状态**: accepted
- **参与**: I.R.I.S. / Herselfta（经 /grill-with-docs 访谈定稿）

## 决策

面向"AI 持续并进开发"的留存分工，按不可逆程度分层：

| 层 | 放哪 | 例子 |
|----|------|------|
| 决策（不可逆/难逆转） | **仓库** `docs/adr/NNNN-*.md` + 根 `CONTEXT.md` 领域术语/决策索引 | ADR-0001 心跳契约 |
| 票据（特性/批次） | 上 GitHub Issues（`gh` CLI，契约 `docs/agents/issue-tracker.md`）；**临时批次**用本地 `.scratch/<feature>/issues/`（用后即弃，随批次关闭/删除） | 批6-B/C/D |
| 长计划（叙事型） | `docs/plans/`（沿用 `*DEVPLAN.md` 元数据：日期/状态/参与者） | 现有 DEVPLAN 平面文档 |
| **助手侧进度** | 助手 **memory/** 进度账本（跨会话自动加载） | `heartbeat-batch-status-ledger` |

**批次边界四件套守恒**（任何一批完成即执行，之后上下文可弃）：
1. 关闭票据；2. 更新 memory 进度账本；3. 有不可逆决策 → 落 ADR；4. 提交带批次前缀，跨仓同步。

## 理由

- 目标是**让上下文可弃置**：一切状态落在仓库/磁盘，任何新会话从文件接续，不依赖单窗口记忆或"/compact 是否丢进度"的焦虑。
- `setup-matt-pocock-skills` 已认领 single-context 布局（`AGENTS.md:166-168` + `docs/agents/domain.md:13-39`），本决策是把该布局从"声明"变成"实际落盘"。
- 决策与进度分离：决策随 repo 走（可 review、跨机器），进度是助手私有（免 git 噪音）。

## 证据

- `E:\VCPToolBox\AGENTS.md:156-168`（Agent skills 段：issue-tracker / triage-labels / domain docs）
- `E:\VCPToolBox\docs\agents\domain.md:13-39`（single-context 布局）
- `E:\VCPToolBox\.scratch\heartbeat-proactivity\issues\`（批6 票据实作，00-live-verify 为第 0 优先级）
- `E:\VCPToolBox\CONTEXT.md`（本决策的领域上下文落点）

## 相关

- ADR-0001；`docs/agents/issue-tracker.md`（GH 票据）；`docs/agents/domain.md`
- 助手 memory：`heartbeat-batch-status-ledger.md`（进度账本入口）