# AgentHeartbeat

周期唤醒已配置的 Agent 进行事件驱动的主动联络：在闲置、时间节点、心态变化、自发想念等场景下主动对用户说一句话，无事静默。插件默认关闭，不会自动消耗模型额度。

## 快速开始

1. 将 `config.env.example` 复制为 `config.env`，设置 `HEARTBEAT_ENABLED=true`。
2. 在管理面板打开 **Agent 心跳** 页面，从「可添加」列表一键启用目标 Agent（推荐）。
3. 或手动：将 `config.json.example` 复制为 `config.json`，把 `YourAgentName` 换成真实名称。
4. 调整间隔/活跃时段/工具白名单，或手动触发巡检；在场景配置区调参控制主动联络的触发条件与频率。

## Agent 名称必须一致

心跳配置的 **键名** 与运行时 `agent_name` / `Maid` **必须等于** AgentAssistant 注册的 `chineseName`。

| 来源 | 是否可用作心跳名 |
| --- | --- |
| AgentAssistant 的 `chineseName`（`AGENT_<base>_CHINESE_NAME` 或本地 `config.json`） | ✅ 唯一正确来源 |
| `Agent/*.txt` 文件名 | ❌ 不是运行时名称 |
| VCPChat 会话标题 | ❌ 无关 |

可用名称以 `AgentAssistant.listAgents()` 返回的 `name` 字段为准。管理面板会列出已加载但尚未配置心跳的 Agent，避免手写拼错。

示例：`I.R.I.S.`、`小爱` 等含点号或中文的名称均合法；路径穿越字符（`/`、`\`、`..`）会被拒绝。

## 行为说明

- 每轮使用独立的 `temporary_contact` AgentAssistant 会话，`session_id` 固定为 `heartbeat:<名称>`，不污染主对话历史。
- 仅注入该 Agent 显式配置的工具白名单；`AgentAssistant`、`AgentHeartbeat`、`AgentMessage` 永远不会注入模型。
- 模型若只回复 `HEARTBEAT_OK`（可被 Markdown 包裹），保持静默；命中场景产出的主动消息经 WebSocketServer 广播直达 VCPLog（`agent_proactive_message`），并按内容哈希去重；无 WebSocket 时降级为普通通知气泡。
- 通知投递失败会写入 `pendingDelivery`，下轮优先重投。
- 连续失败达到上限后自动暂停该 Agent 的调度。

## 配置项

见 `config.env.example` 与 `config.json.example`。全局开关 `HEARTBEAT_ENABLED` 目前仅由 `config.env` / 插件配置注入控制；页面展示状态，不在页内切换全局开关。
