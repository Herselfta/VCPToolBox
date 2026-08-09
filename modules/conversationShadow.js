// modules/conversationShadow.js
//
// 会话影子（Conversation Shadow）
// ----------------------------------------------------------------
// 服务端轻量缓存：按 Agent 缓存最近一次对话的尾部消息与最后活跃时间。
// 供 AgentHeartbeat 等主动机制读取「用户最近在聊什么 / 多久没互动」，
// 而不必耦合前端 VCPChat 的 history.json 文件结构（远程前端亦可用）。
//
// 工作原理：
// - VCPChat 等前端每次发起 /v1/chat/completions 时，会携带完整 messages 数组
//   与 vcpchatExtensions{ schemaVersion, messageTimestampBindings, requestContext }。
// - chatCompletionHandler 在转发上游前，把尾部消息同步进本模块（见 handle()）。
// - 下一轮请求会带回本轮的助手回复，因此影子「最终一致」，无需钩住响应。
//
// ⚠️ vcpchatExtensions 形状（2026-08-08 修复）：
// 前端实际把身份信息放在 requestContext 嵌套层（chatHandlers.js buildRequestContext：
// agentId/agentName/topicId/ownerType/isProactiveTopic），本模块曾只读顶层 →
// syncFromRequest 恒失败、影子从未写入（idle_nudge 永不触发、spontaneous 的
// userIdle 恒真）。现在双形状兼容：优先 requestContext 嵌套，回退顶层。
//
// 边界：
// - 持久化到 config/conversation-shadow.json（防抖原子写，服务重启后
//   lastActivity 跨重启可用）；ENV CONVERSATION_SHADOW_FILE 可覆盖路径。
// - 只存文本摘要（截断），不存多模态附件 / 完整消息体，避免膨胀。
// - getDigest 只在上下文新鲜（≤ CONTEXT_TTL_MS）时返回内容；
//   getLastActivity 始终返回原始时间戳（闲时检测需要知道「已经多久」）。

const fs = require('fs');
const path = require('path');

const MAX_TURNS = 12;          // 每个 agent 保留的最近消息条数（环形）
const MAX_TEXT_LEN = 300;      // 单条消息文本截断长度
const CONTEXT_TTL_MS = 6 * 60 * 60 * 1000;   // 对话影子的新鲜度（digest 可用窗口）
const ENTRY_TTL_MS = 24 * 60 * 60 * 1000;    // 条目硬清理（内存上限兜底）
const MAX_AGENTS = 50;         // 跟踪的 agent 数上限（防爆内存）
const SAVE_DEBOUNCE_MS = 2000; // 落盘防抖窗口（崩溃至多丢一个窗口的活跃数据，idle 判定容忍）

/** 落盘路径惰性解析：测试可在 require 后改 ENV 覆盖。config/ 是运行时持久化惯例目录。 */
function getPersistFile() {
  return process.env.CONVERSATION_SHADOW_FILE || path.resolve(__dirname, '..', 'config', 'conversation-shadow.json');
}

/** @type {Map<string, {turns: Array<{role:string,text:string,ts:number}>, lastActivity:number, topicId:string|null, agentId:string|null, isProactiveTopic:boolean}>} */
const shadows = new Map();
let diskLoaded = false;
let saveTimer = null;

/** 规范化 agent 名：trim。心跳配置与前端传入一致（如 "I.R.I.S."）。 */
function normalizeAgentName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 从单条消息提取纯文本（兼容 string 与多模态 content 数组）。 */
function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

/**
 * 惰性加载持久化影子（首次访问时同步读一次）。
 * 损坏文件 → 重命名 .corrupt.<ts> 后重建（对齐 AgentHeartbeat loadState 惯例）。
 */
function ensureLoaded() {
  if (diskLoaded) return;
  diskLoaded = true; // 先置位：加载失败也不反复重试
  const file = getPersistFile();
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !parsed.shadows || typeof parsed.shadows !== 'object') {
    try { fs.renameSync(file, `${file}.corrupt.${Date.now()}`); } catch (_) {}
    return;
  }
  const now = Date.now();
  for (const [name, entry] of Object.entries(parsed.shadows)) {
    if (shadows.has(name)) continue; // 内存条目更新，不覆盖
    if (!entry || typeof entry !== 'object' || typeof entry.lastActivity !== 'number') continue;
    if (now - entry.lastActivity > ENTRY_TTL_MS) continue; // 过期条目不入内存
    if (!Array.isArray(entry.turns)) entry.turns = [];
    shadows.set(name, {
      turns: entry.turns,
      lastActivity: entry.lastActivity,
      topicId: typeof entry.topicId === 'string' ? entry.topicId : null,
      agentId: typeof entry.agentId === 'string' ? entry.agentId : null,
      isProactiveTopic: entry.isProactiveTopic === true,
    });
  }
}

/** 防抖原子落盘（tmp + rename）。 */
function saveNow() {
  return new Promise(resolve => {
    const file = getPersistFile();
    const payload = {
      version: 1,
      savedAt: new Date().toISOString(),
      shadows: Object.fromEntries([...shadows.entries()].map(([name, e]) => [name, {
        turns: e.turns, lastActivity: e.lastActivity, topicId: e.topicId,
        agentId: e.agentId, isProactiveTopic: e.isProactiveTopic === true,
      }])),
    };
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.mkdir(path.dirname(file), { recursive: true }, () => {
      fs.writeFile(tmp, JSON.stringify(payload, null, 2), err => {
        if (err) { resolve(false); return; }
        fs.rename(tmp, file, err2 => resolve(!err2));
      });
    });
  });
}
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow().catch(() => {}); }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

/** 清理过期条目 + 控制 agent 数上限（惰性调用，不起定时器避免悬挂进程）。 */
function cleanup() {
  const now = Date.now();
  for (const [key, entry] of shadows) {
    if (now - entry.lastActivity > ENTRY_TTL_MS) shadows.delete(key);
  }
  // 上限兜底：超出时淘汰最久未活跃的
  if (shadows.size > MAX_AGENTS) {
    const sorted = [...shadows.entries()].sort((a, b) => a[1].lastActivity - b[1].lastActivity);
    const excess = shadows.size - MAX_AGENTS;
    for (let i = 0; i < excess; i++) shadows.delete(sorted[i][0]);
  }
}

/**
 * 从一次 chat 请求同步会话影子。
 * @param {object|null} vcpchatExtensions 前端注入的扩展。VCPChat 实际形状为
 *   { schemaVersion, messageTimestampBindings, requestContext:{ agentId, agentName, topicId, ownerType, isProactiveTopic } }；
 *   兼容顶层直传 { agentName, topicId, agentId } 的旧形状。
 * @param {Array} messages 前端携带的完整消息数组（原始、未处理）
 * @returns {boolean} 是否成功同步（无 agentName 则跳过返回 false）
 */
function syncFromRequest(vcpchatExtensions, messages) {
  if (!vcpchatExtensions || typeof vcpchatExtensions !== 'object') return false;
  ensureLoaded();
  // 双形状兼容：优先 requestContext 嵌套层，回退顶层（见头注的形状事故说明）。
  const ctx = (vcpchatExtensions.requestContext && typeof vcpchatExtensions.requestContext === 'object')
    ? vcpchatExtensions.requestContext
    : vcpchatExtensions;
  const agentName = normalizeAgentName(ctx.agentName ?? vcpchatExtensions.agentName);
  if (!agentName) return false;
  if (!Array.isArray(messages) || messages.length === 0) return false;

  // 只取 user/assistant 的尾部消息，抽文本、截断
  const tail = messages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-MAX_TURNS)
    .map(m => ({
      role: m.role,
      text: extractText(m).slice(0, MAX_TEXT_LEN),
      ts: Date.now()
    }))
    .filter(t => t.text.length > 0);

  const pickStr = key => {
    const v = ctx[key] ?? vcpchatExtensions[key];
    return typeof v === 'string' ? v : null;
  };
  const now = Date.now();
  shadows.set(agentName, {
    turns: tail,
    lastActivity: now,
    topicId: pickStr('topicId'),
    agentId: pickStr('agentId'),
    isProactiveTopic: ctx.isProactiveTopic === true || vcpchatExtensions.isProactiveTopic === true
  });
  cleanup();
  scheduleSave();
  return true;
}

/**
 * 取某 agent 的最近对话影子摘要（供注入主动消息 prompt）。
 * 仅在影子新鲜（≤ CONTEXT_TTL_MS）时返回内容，否则返回空串。
 * @param {string} agentName
 * @param {number} [maxTurns=8] 最多纳入的轮次
 * @returns {string} 形如「用户: …\n她: …」的多行摘要；无/过期返回 ''
 */
function getDigest(agentName, maxTurns = 8) {
  ensureLoaded();
  const key = normalizeAgentName(agentName);
  if (!key) return '';
  const entry = shadows.get(key);
  if (!entry || !Array.isArray(entry.turns) || entry.turns.length === 0) return '';
  if (Date.now() - entry.lastActivity > CONTEXT_TTL_MS) return '';

  const turns = entry.turns.slice(-Math.max(1, maxTurns));
  const lines = turns.map(t => `${t.role === 'user' ? '用户' : key}: ${t.text}`);
  return lines.join('\n');
}

/**
 * 取某 agent 最后一次聊天活跃时间戳（ms）。无记录返回 null。
 * 不受 CONTEXT_TTL_MS 影响——闲时检测需要知道「已经多久没动」。
 * @param {string} agentName
 * @returns {number|null}
 */
function getLastActivity(agentName) {
  ensureLoaded();
  const key = normalizeAgentName(agentName);
  if (!key) return null;
  const entry = shadows.get(key);
  return entry ? entry.lastActivity : null;
}

/**
 * 取某 agent 的完整影子条目（调试用，返回副本）。
 * @param {string} agentName
 */
function getSnapshot(agentName) {
  ensureLoaded();
  const key = normalizeAgentName(agentName);
  if (!key) return null;
  const entry = shadows.get(key);
  if (!entry) return null;
  return {
    turns: entry.turns.map(t => ({ ...t })),
    lastActivity: entry.lastActivity,
    topicId: entry.topicId,
    agentId: entry.agentId,
    isProactiveTopic: entry.isProactiveTopic === true
  };
}

/** 清空全部影子（测试 / 管理用）。持久化文件会在下次防抖落盘时同步为空状态。 */
function clearAll() {
  shadows.clear();
  scheduleSave();
}

module.exports = {
  syncFromRequest,
  getDigest,
  getLastActivity,
  getSnapshot,
  clearAll,
  saveNow,
  MAX_TURNS,
  MAX_TEXT_LEN,
  CONTEXT_TTL_MS,
  ENTRY_TTL_MS,
  _test: { getPersistFile, resetDiskLoadedForTest: () => { diskLoaded = false; } }
};
