# ADR-0001 心跳主动契约：vcpchatExtensions requestContext 嵌套形状

- **日期**: 2026-08-09
- **状态**: accepted
- **参与**: I.R.I.S. / Herselfta

## 决策

前端 `vcpchatExtensions` 将身份信息承载于 **`requestContext` 嵌套层**（`agentId/agentName/topicId/ownerType/isProactiveTopic`）。后端消费方**双形状兼容**读取：优先 `requestContext`，回退顶层（兼容旧直传形状）。`isProactiveTopic === true` 表示该请求来自主动话题（悄悄话），服务端据此记录回复线程 → `reply_followup` 闭环。

## 理由

- 2026-08-08 定位到 **P0**：前端三分副本（`chatHandlers.js` / `vcpClient.js` / `groupchat.js`）早已构造嵌套形状，后端 `conversationShadow` 只读顶层 → `syncFromRequest` 恒返回 false → 会话影子**从未写入** → `idle_nudge` 永不触发、`spontaneous` 的 `userIdle` 恒真（用户活跃也照发）。这是"AI 主动感失真"的结构性根因。
- 选择改**后端双形状**而非改三份前端副本：把兼容逻辑收敛到**单一消费点**，对现有/未来前端都宽容；但前端副本必须保持同步（已加防漂移注释）。
- 该形状是跨仓硬契约，改它等价于破坏双向兼容，故记 ADR。

## 证据

- `E:\VCPChat\modules\ipc\chatHandlers.js:38-84`（buildVcpChatExtensionsFromMessages / buildRequestContext）
- `E:\VCPChat\modules\vcpClient.js:45-91`（同构副本，未接线但需同步）
- `E:\VCPToolBox\modules\conversationShadow.js:137-185`（syncFromRequest 双形状解包 + isProactiveTopic 落条目）
- `E:\VCPToolBox\modules\chatCompletionHandler.js:745-760`（影子同步 + onProactiveReply 守卫钩子）
- `E:\VCPToolBox\modules\conversationShadow.js:1-30`（头注：形状事故说明）

## 相关

- ADR-0002（留存机制）；`docs/agents/domain.md`（ADR 布局）
- 助手 memory：`heartbeat-batch-status-ledger.md`（P0 修复记录）