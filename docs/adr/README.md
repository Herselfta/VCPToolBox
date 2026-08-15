# docs/adr/ —— 架构决策记录

本目录承载 VCPToolBox 的**不可逆/难逆转**决策，供任何 agent 或人在动手前读取相关领域。格式沿用 `docs/agents/domain.md` 布局（single-context：根 `CONTEXT.md` + `docs/adr/`），正文用**决策 / 理由 / 证据**三段式（先例见 `docs/ARCHITECTURE.md` §9）。

## 新增 ADR 的规矩

1. 编号递增：`NNNN-<kebab-slug>.md`，`NNNN` 从 `0001` 起不重用（冲突=决策被推翻，另写新的）
2. 头部元数据：`日期 / 状态（proposed|accepted|superseded）/ 参与`
3. 正文三段：**决策**（一句+可执行细节）/ **理由**（为什么不可逆、代价）/ **证据**（文件:行号 + 现状）
4. 用 `相关:` 交叉引用既有 ADR 或平面文档（`ARCHITECTURE.md` §9、`docs/*DEVPLAN.md`），不重写现存文档
5. 新 ADR 落盘后：更新本 `README.md` 索引 + 根 `CONTEXT.md` 决策索引

## 索引（最新在前）

| ADR | 标题 | 状态 |
|-----|------|------|
| [0003-backend-provider-resolution.md](./0003-backend-provider-resolution.md) | 后端多服务商解析收敛在 VCP 服务器层 | accepted |
| [0002-heartbeat-work-retention.md](./0002-heartbeat-work-retention.md) | 工作留存机制：仓库装决策/票据/计划，memory 装进度 | accepted |
| [0001-heartbeat-proactive-contract.md](./0001-heartbeat-proactive-contract.md) | 心跳主动契约：vcpchatExtensions requestContext 嵌套形状 | accepted |

## 相关

- `docs/agents/domain.md` — 领域文档消费规则与布局
- `CONTEXT.md` — 领域术语 + 决策索引
- `AGENTS.md` § Agent skills — 工程技能契约