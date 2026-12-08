# VCPToolBox 领域上下文（CONTEXT）

> 本文件是仓库的**领域上下文与术语表**，与 `AGENTS.md`（知识库/入口）、`docs/DOCUMENTATION_INDEX.md`（技术导航）分工：这里写"词汇、决策索引、工作流规矩"。`docs/adr/` 是架构决策记录。

## 这是什么

VCPToolBox 是以 Node.js 为核心的 AI 中间层：大型插件运行时（`Plugin/`）、内嵌管理前端（`AdminPanel/`）、Rust N-API 向量组件（`rust-vexus-lite/`），常配 **VCPChat**（Electron 桌面前端）一起工作。两仓并行：VCPToolBox 承载服务，VCPChat 承载 UI，跨仓特性用同一票据互引。

## 导航

- `AGENTS.md` — 项目知识库与入口（含 Agent skills 契约）
- `docs/DOCUMENTATION_INDEX.md` — 全景技术文档导航
- `docs/agents/*.md` — 工程技能读取/写入的契约（issue-tracker / triage-labels / domain）
- `docs/adr/` — 架构决策记录（见下索引）
- `docs/OPEN_ISSUES.md` — 开放问题台账（跨批未决问题/挂账的唯一落点）

## 术语表（Glossary）

| 词 | 含义 |
|----|------|
| **Agent** | AgentAssistant 注册角色，以 `chineseName` 标识（如 `I.R.I.S.`）；心跳配置键名 = 运行时 `agent_name`/`Maid` |
| **心跳（AgentHeartbeat）** | 定时 + 事件驱动主动联络插件；tick 评估事件源（idle_nudge / time_node / mood_shift / mood_bright / spontaneous / reply_followup），命中才主动发消息，无事 `HEARTBEAT_OK` 静默 |
| **会话影子（conversationShadow）** | 服务端缓存每个 agent 最近对话尾与 `lastActivity`，是"主动性"的上下文来源；持久化于 `config/conversation-shadow.json`（gitignore） |
| **悄悄话 / 主动话题（isProactive topic）** | VCPChat 侧由 proactiveInbox 维护的专用话题，承接主动消息；用户在此回复 → 请求带 `isProactiveTopic` → 服务端 `reply_followup` 闭环 |
| **主动消息（proactive）** | 后端 `pushProactive` 广播 `agent_proactive_message`；前端按 `runId` 去重落盘；消息气泡带场景徽标 |
| **reply_followup** | 批7 场景：用户回应主动话题后安静 N 分钟，轻跟进一次（每线程至多一次） |
| **mood_bright** | 批7 正向情绪场景（心情明亮→分享欲），与 mood_shift 共享冷却池 |
| **批次** | 心跳改造按批推进（批1-7），批状态账本记在助手 memory（`heartbeat-batch-status-ledger`） |
| **ADR** | Architecture Decision Record，见 `docs/adr/`（决策/理由/证据三段式） |
| **.scratch** | 仓库内"可弃置批次票据"目录；当前权威票据在 `.scratch/heartbeat-proactivity/issues/` |

## 决策索引（ADR）

- **ADR-0001** 心跳主动契约：vcpchatExtensions 以 `requestContext` 嵌套承载身份信息，后端双形状兼容
- **ADR-0002** 工作留存机制：仓库装决策/票据/计划，memory 装进度，批次边界四件套守恒
- **ADR-0003** 后端多服务商解析收敛在 VCP 服务器层：插件只传 `X-VCP-Provider` 名字，密钥与解析单点收敛在 `modules/providerRegistry.js`

（现存平面决策文档如 `docs/ARCHITECTURE.md` §9「关键设计决策」、`docs/*DEVPLAN.md` 继续有效，ADR 与它们交叉引用，不重写。）

## 工作流规矩

**批次边界四件套守恒**（任何一批完成即执行，之后上下文可弃）：
1. 关闭 `.scratch/<feature>/issues/` 票据（或 GH issue）
2. 更新助手 memory 进度账本
3. 产生不可逆决策 → 新增 `docs/adr/NNNN-*.md`
4. 提交信息带批次前缀（如 `feat(heartbeat)`），跨仓同步提交

## 红线

- **绝不触第三方 API 短测/探测**：检索只走本地（DailyNoteSearcher BM25 / OpenHerPersona 本地 SQLite 只读）；KnowledgeBaseManager 文本查询会调远程 embedding → 主动链路禁用
- **OpenHerPersona 只读 snapshot**：不复活 prompt 注入 / persona_delta / 时间衰减 / 关键词启发 / 主动发送
- **写 dailynote 需目录白名单 + 显式授权**（逐条追加，防批量不可逆操作）

## 相关

- `docs/agents/domain.md`（ADR 布局与消费规则）
- 助手 memory：`heartbeat-batch-status-ledger.md`（进度账本）