# ADR-0003：后端多服务商解析收敛在 VCP 服务器层

**日期**: 2026-08-15
**状态**: accepted
**参与**: 阿漂（决策）、I.R.I.S.（实现）

## 决策

后端生态（插件/AgentAssistant/AgentHeartbeat 等）发起 LLM 调用时按场景选择不同服务商与模型，**provider 解析逻辑收敛在 VCP 服务器请求处理层单点**，插件只在 loopback 请求里带 `X-VCP-Provider: <名字>` 头，**不持有密钥、不自行解析**。

可执行细节：

- `modules/providerRegistry.js` 单例承载 `providers.json` 的加载/热监听/解析；导出 `resolve(name)`、`resolveForRequest(headers, envFallback)`、`exists(name)`、`listNames()`。
- 三处现有覆盖点统一调用 `resolveForRequest`，优先级链：`X-VCP-Provider`（按名，未知名→400 + 可用列表）> `X-VCP-API-URL`/`X-VCP-API-Key`（裸头，向后兼容）> `config.env` 默认。
- 未知 provider 名字 **直接 400**（带可用列表），不静默回退——配置错误响亮暴露。
- `providers.json` gitignore，只提交 `.example`；密钥不过插件配置。

## 理由

**为什么不可逆**：批2（AgentAssistant `processToolCall` 接 `provider`/`model` 参数 + loopback headers 带覆盖头）与批3（AgentHeartbeat 三处 LLM 调用点跟随心跳 provider/model）会把"插件只传名字"固化为跨插件协议契约。一旦多插件依赖此收敛点，再散回"各插件自行解析服务商"成本极高，且必然导致密钥落入插件配置。

**为什么收敛在服务器层而非插件**：插件不直接调上游 LLM，走的是 loopback 到 VCP 服务器自身（`Plugin/AgentAssistant/AgentAssistant.js` loopback `http://127.0.0.1:${PORT}/v1/chat/completions`）。解析逻辑放服务器层：①单点不散落 ②密钥不经过插件 ③VCPChat 客户端现有 `X-VCP-API-URL`/`X-VCP-API-Key` 裸头机制零感知、原样保留。

**代价**：服务器层多一个单例模块与三处接入点；provider 解析失败（未知名）需调用方处理 400（非流式直接 400，流式因协议固有限制以 error chunk 文案带 provider 名告知）。

## 证据

- `modules/providerRegistry.js:13`（`class ProviderRegistry`）、`:100`（`resolve`）、`:123`（`resolveForRequest` 优先级链单点收敛）
- `modules/chatCompletionHandler.js:1205`（`X-VCP-Provider` 读取）、`:1208`（`resolve` 调用）、`:1212`（未知名 `err.status = 400`）
- `routes/specialModelRouter.js:91`（chat 覆盖点）、`:149`（embedding 覆盖点）
- `server.js:935`（`/v1/models` 覆盖点）、`:1735`（启动序列 `providerRegistry.initialize()`）
- `.gitignore`：`providers.json` 入忽略，`.example` 入库
- 决策源头：`.scratch/backend-multi-provider/issues/00-master-plan.md`（阿漂 2026-08-12 拍板 4 项决策）

## 相关

- ADR-0002 工作留存机制（本批票据/计划入仓、进度入 memory，遵循此机制）
- `CONTEXT.md` 红线「绝不触第三方 API 短测」——本批纯 infra，零远程探测
- 批2/批3 待办：`AgentAssistant.js` `processToolCall` 接 `provider`/`model`、`AgentHeartbeat.js` 三处 LLM 调用点接入
