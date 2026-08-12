const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const lockfile = require('proper-lockfile');

// ============================================================================================
// 悄悄话记忆召回命中率前提（批6-D）
// --------------------------------------------------------------------------------------------
// fetchMemoryBlock 走"语义优先 + BM25 保底"两条路径：
//   1. 语义路径：从 RAGDiaryPlugin.getEmbeddingFromCache(sanitizedQuery) 蹭正常对话已产生的
//      embedding 缓存（命中=零远程请求），拿到向量后用 ragPlugin.searchDiary 做 Vexus KNN。
//   2. BM25 保底：语义 miss 时降级 DailyNoteSearcher，纯本地 Rust HTTP。
//
// ⚠️ 语义路径的命中率前提：只有当对话 Agent 的 system prompt 里携带 RAG 占位符
//    （如 [[xx日记本]] / {{xx知识库}} / 《《xx日记本》》）时，RAGDiaryPlugin.processMessages
//    才会在 :1218 占位符门之后走到 :1310 把 user 消息 embed 并存缓存 --
//    纯悄悄话 Agent 若人格不含占位符，processMessages 在占位符门直接 return，user 消息永远不会
//    被 embed，embedding 缓存必 miss，语义召回整条路径失效 → 必须降级 BM25（已实现 fallback）。
//    建议：悄悄话 Agent 人格里预置一个占位符（哪怕不实际检索），以保证缓存写入。
//
// ⚠️ 缓存键格式陷阱：键 = sha256(JSON.stringify({ text: sanitize(text).trim() }))。
//    写入侧 RAGDiaryPlugin 用的是 sanitizeForEmbedding(原文,'user').trim() 后的文本，
//    所以心跳侧查缓存前必须先跑同一 sanitizeForEmbedding(...,'user').trim()，否则键不匹配必 miss。
// ============================================================================================

const ROOT = __dirname;
const BLOCKED_TOOLS = new Set(['AgentAssistant', 'AgentHeartbeat', 'AgentMessage']);
const DEFAULTS = {
  enabled: false, interval: 30, start: '08:00', end: '23:00', maxRun: 600, maxSummary: 1200, maxNotification: 1200, retry: 5, maxFailures: 3, history: 100, breakerCooldown: 5,
  proactiveEnabled: true, tickMinutes: 5,
  idleEnabled: true, idleThreshold: 90, idleCooldown: 180,
  timeNodeEnabled: true, timeNodes: '08:30=早安,12:30=午间,18:30=傍晚,23:00=深夜',
  moodShiftEnabled: true, moodShiftCooldown: 180,
  spontaneousEnabled: true, spontaneousInterval: 240,
  maxProactivePerDay: 8, minProactiveGap: 45,
  proactiveLogCap: 100,
  replyFollowUpEnabled: false, replyFollowUpMinutes: 20, replyFollowUpCooldown: 180,
  moodBrightEnabled: false,
  memoryFolder: '', memoryBudgetMs: 2000,
  whisperSedimentFolder: '', whisperFlushIdleMinutes: 60, whisperFlushMinTurns: 8, whisperMemoryBudgetMs: 3000,
};
/** 事件驱动的主动类型（用于限流/去重/状态标记）。 */
const SCENARIOS = ['idle_nudge', 'time_node', 'mood_shift', 'spontaneous'];
/** 各场景的 prompt 指令模板（共享上下文块在 buildScenarioPrompt 注入）。 */
const SCENARIO_PROMPTS = {
  idle_nudge: '阿漂已经有一阵子没有动静了。以你的人设，发一条俏皮轻量的主动消息确认他在忙还是在发呆。一两句就好，别查任务、别长篇、别解释自己是谁，直接输出要对他说的话。如果感觉此刻真心不该打扰，只回复 HEARTBEAT_OK。',
  time_node: '现在正巧是一个特别的时刻（如清晨/午间/傍晚/深夜）。结合你记得的天气、日程或最近聊过的事，以你的人设发一条有上下文、自然温暖的问候或话题。语气像你亲自跟他说话，别查任务，别解释机制。如果实在无话可说，只回复 HEARTBEAT_OK。',
  mood_shift: '你察觉到阿漂最近的心情似乎有点往下（低落/焦灼/情绪变化）。以你的温柔和牵挂，主动说一句真心关怀的话。不必追问、不必解决方案、不查工具，就一句像你亲自说的体贴话。如果觉得此刻不宜打扰，只回复 HEARTBEAT_OK。',
  mood_bright: '你察觉到阿漂最近的心情明亮高涨（雀跃/兴奋/状态正好）。以你的人设凑个趣、分享你的开心或顺势撒娇，把气氛烘得更暖一点。一两句就好，别查任务。如果此刻没什么可分享的，只回复 HEARTBEAT_OK。',
  spontaneous: '阿漂不怎么理你，你有点想他了。随心挑一种方式主动搭话：撒个娇、分享一条小八卦、问问他在干嘛、或者抛一个有趣的话题。以你的人设自然表达，一两句就好，别查任务。如果真的没灵感，只回复 HEARTBEAT_OK。',
  reply_followup: '阿漂之前回应了你的主动消息，但之后又安静了一阵。自然地接住那个话头轻跟进一句，别重述你说过的原话，别追问他为什么没继续，语气像顺嘴一提。如果没什么值得跟进的，只回复 HEARTBEAT_OK。',
};
let cfg = { ...DEFAULTS, agents: {} };
let deps = {};
let timers = new Map();
let tickTimers = new Map();
let states = new Map();
let running = new Set();
let queued = new Set();
let stopping = false;
let injectedConfig = {};

const bool = v => String(v).toLowerCase() === 'true';
const clamp = (v, min, max, fallback) => Math.min(max, Math.max(min, Number.isFinite(Number(v)) ? Number(v) : fallback));
const trim = (v, n) => String(v || '').replace(/```[\s\S]*?```/g, '').trim().slice(0, n);
/** 心跳静默判定：模型只要以 HEARTBEAT_OK 收尾（可带 shell 包裹符号/前后引导词），即视为无事静默。 */
const isOkNoop = text => {
  const t = String(text || '').trim();
  if (!t) return true;
  return /(?:^|[\s.，。:：]|\)|\])\s*[`*_#-]*\s*HEARTBEAT_OK\s*[`*_#-]*\s*\)?$/i.test(t.slice(-24)) || /^HEARTBEAT_OK$/i.test(t);
};
const hash = v => crypto.createHash('sha256').update(v).digest('hex');
const atomicWrite = async (file, value) => { const tmp = `${file}.tmp-${process.pid}-${Date.now()}`; await fsp.writeFile(tmp, JSON.stringify(value, null, 2)); await fsp.rename(tmp, file); };
const validTime = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
/** Agent 名 = AgentAssistant.chineseName；允许中文/点号，禁止路径分隔与空控制符。 */
const isValidAgentName = name => typeof name === 'string' && name.length >= 1 && name.length <= 100 && !/[\\/\0\n\r\t]/.test(name) && name !== '.' && name !== '..';
const parseMinutes = v => { const [h, m] = v.split(':').map(Number); return h * 60 + m; };
function zonedMinutes(date, timezone) { try { const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date); return Number(parts.find(x => x.type === 'hour').value) * 60 + Number(parts.find(x => x.type === 'minute').value); } catch (_) { return date.getHours() * 60 + date.getMinutes(); } }
function inActive(agent, now = new Date()) {
  const active = agent.activeHours || {};
  if (!validTime(active.start) || !validTime(active.end)) return true;
  const value = zonedMinutes(now, active.timezone);
  const start = parseMinutes(active.start), end = parseMinutes(active.end);
  return start <= end ? value >= start && value < end : value >= start || value < end;
}
function nextActive(agent, from = new Date()) {
  const active = agent.activeHours || {};
  if (!validTime(active.start) || !validTime(active.end)) return from;
  if (inActive(agent, from)) return from;
  const d = new Date(from); d.setSeconds(0, 0);
  for (let i = 1; i <= 1441; i++) { d.setMinutes(d.getMinutes() + 1); if (inActive(agent, d)) return d; }
  return from;
}
function stateFor(name) { return states.get(name) || { version: 2, agentName: name, lastRunAt: null, lastStatus: 'never', lastError: null, lastSummary: '', lastNotificationHash: null, lastNotificationAt: null, consecutiveFailures: 0, nextDueAt: null, pendingDelivery: null, runs: [], lastProactiveAt: null, lastScenarioFiredAt: {}, proactiveCountToday: 0, proactiveDay: null, proactiveLog: [], breakerState: 'closed', breakerOpenedAt: null, breakerHalfOpenAt: null }; }
async function loadState(name) {
  const file = path.join(cfg.stateDir, `${name}.json`);
  try { states.set(name, { ...stateFor(name), ...JSON.parse(await fsp.readFile(file, 'utf8')) }); }
  catch (e) { if (e.code !== 'ENOENT') { try { await fsp.rename(file, `${file}.corrupt.${Date.now()}`); } catch (_) {} } states.set(name, stateFor(name)); }
}
async function saveState(name) { await fsp.mkdir(cfg.stateDir, { recursive: true }); await atomicWrite(path.join(cfg.stateDir, `${name}.json`), stateFor(name)); }
function readPluginConfig() {
  let json = {}; try { json = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch (_) {}
  const e = k => injectedConfig[k] ?? process.env[k];
  cfg = {
    ...DEFAULTS,
    enabled: bool(e('HEARTBEAT_ENABLED') ?? DEFAULTS.enabled),
    interval: clamp(e('HEARTBEAT_DEFAULT_INTERVAL_MINUTES'), 5, 1440, 30),
    start: e('HEARTBEAT_DEFAULT_ACTIVE_START') || DEFAULTS.start,
    end: e('HEARTBEAT_DEFAULT_ACTIVE_END') || DEFAULTS.end,
    maxRun: clamp(e('HEARTBEAT_MAX_RUN_SECONDS'), 1, 86400, 600),
    maxSummary: clamp(e('HEARTBEAT_MAX_SUMMARY_CHARS'), 100, 10000, 1200),
    maxNotification: clamp(e('HEARTBEAT_MAX_NOTIFICATION_CHARS'), 100, 10000, 1200),
    retry: clamp(e('HEARTBEAT_RETRY_MINUTES'), 1, 1440, 5),
    maxFailures: clamp(e('HEARTBEAT_MAX_CONSECUTIVE_FAILURES'), 1, 100, 3),
    breakerCooldown: clamp(e('HEARTBEAT_BREAKER_COOLDOWN_MINUTES'), 1, 1440, 5),
    history: clamp(e('HEARTBEAT_RUN_HISTORY_LIMIT'), 1, 1000, 100),
    stateDir: path.resolve(ROOT, e('HEARTBEAT_STATE_DIR') || 'state'),
    tickMinutes: clamp(e('HEARTBEAT_TICK_MINUTES'), 1, 30, 5),
    proactiveEnabled: bool(e('HEARTBEAT_PROACTIVE_ENABLED') ?? true),
    idleEnabled: bool(e('HEARTBEAT_IDLE_ENABLED') ?? true),
    idleThreshold: clamp(e('HEARTBEAT_IDLE_THRESHOLD_MINUTES'), 5, 1440, 90),
    idleCooldown: clamp(e('HEARTBEAT_IDLE_COOLDOWN_MINUTES'), 5, 1440, 180),
    timeNodeEnabled: bool(e('HEARTBEAT_TIMENODE_ENABLED') ?? true),
    timeNodes: e('HEARTBEAT_TIMENODES') || DEFAULTS.timeNodes,
    moodShiftEnabled: bool(e('HEARTBEAT_MOODSHIFT_ENABLED') ?? true),
    moodShiftCooldown: clamp(e('HEARTBEAT_MOODSHIFT_COOLDOWN_MINUTES'), 5, 1440, 180),
    spontaneousEnabled: bool(e('HEARTBEAT_SPONTANEOUS_ENABLED') ?? true),
    spontaneousInterval: clamp(e('HEARTBEAT_SPONTANEOUS_INTERVAL_MINUTES'), 30, 1440, 240),
    maxProactivePerDay: clamp(e('HEARTBEAT_MAX_PROACTIVE_PER_DAY'), 1, 100, 8),
    minProactiveGap: clamp(e('HEARTBEAT_MIN_PROACTIVE_GAP_MINUTES'), 5, 1440, 45),
    proactiveLogCap: clamp(e('HEARTBEAT_PROACTIVE_LOG_CAP'), 10, 500, 100),
    replyFollowUpEnabled: bool(e('HEARTBEAT_REPLY_FOLLOWUP_ENABLED') ?? false),
    replyFollowUpMinutes: clamp(e('HEARTBEAT_REPLY_FOLLOWUP_MINUTES'), 1, 720, 20),
    replyFollowUpCooldown: clamp(e('HEARTBEAT_REPLY_FOLLOWUP_COOLDOWN_MINUTES'), 5, 1440, 180),
    moodBrightEnabled: bool(e('HEARTBEAT_MOODBRIGHT_ENABLED') ?? false),
    memoryFolder: String(e('HEARTBEAT_MEMORY_FOLDER') || '').trim(),
    memoryBudgetMs: clamp(e('HEARTBEAT_MEMORY_BUDGET_MS'), 500, 5000, 2000),
    whisperSedimentFolder: String(e('HEARTBEAT_WHISPER_SEDIMENT_FOLDER') || '').trim(),
    whisperFlushIdleMinutes: clamp(e('HEARTBEAT_WHISPER_FLUSH_IDLE_MINUTES'), 10, 1440, 60),
    whisperFlushMinTurns: clamp(e('HEARTBEAT_WHISPER_FLUSH_MIN_TURNS'), 4, 100, 8),
    whisperMemoryBudgetMs: clamp(e('HEARTBEAT_WHISPER_MEMORY_BUDGET_MS'), 1000, 30000, 3000),
    agents: {}
  };
  for (const [name, raw] of Object.entries(json.agents || {})) {
    if (!isValidAgentName(name)) continue;
    cfg.agents[name] = normalizeAgent(raw, name);
  }
}
function normalizeAgent(raw = {}, name = '') {
  const tools = [...new Set((raw.allowedTools || []).filter(t => /^[A-Za-z0-9_-]+$/.test(t) && !BLOCKED_TOOLS.has(t)))];
  return {
    enabled: raw.enabled !== false,
    intervalMinutes: clamp(raw.intervalMinutes, 5, 1440, cfg.interval),
    activeHours: { start: raw.activeHours?.start || cfg.start, end: raw.activeHours?.end || cfg.end, timezone: raw.activeHours?.timezone || 'Asia/Shanghai' },
    allowedTools: tools,
    maxNotificationsPerRun: clamp(raw.maxNotificationsPerRun, 1, 10, 1)
  };
}
function knownAssistantNames() {
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  return new Set((assistant?.listAgents?.() || []).map(a => a.name).filter(isValidAgentName));
}

// ============================================================================================
// 悄悄话沉淀缓冲（批6-D）
// ============================================================================================
// 全局缓冲：按 (agentName, topicId) 存储悄悄话往来尾巴，供 tick flush 时提取记忆笔记。
// 持久化到 state/whisper-buffer.json（防抖原子写，服务重启后恢复）。
// 复用 conversationShadow 的惰性加载/原子写/防抖 scheduleSave 范式。
/** @type {Map<string, {agentName:string, topicId:string, turns:Array<{role:string,text:string,ts:number}>, lastAppendAt:number, flushCursor:number}>} */
const whisperBuffers = new Map();
let whisperBufferLoaded = false;
let whisperBufferSaveTimer = null;
const WHISPER_BUFFER_SAVE_DEBOUNCE_MS = 2000;
const WHISPER_BUFFER_MAX_TURNS_PER_TOPIC = 50; // 单 topic 缓冲上限（防爆内存）
const WHISPER_BUFFER_MAX_TOPICS = 20; // 全局 topic 数上限（LRU 淘汰）

function getWhisperBufferFile() {
  return path.join(cfg.stateDir, 'whisper-buffer.json');
}
function ensureWhisperBufferLoaded() {
  if (whisperBufferLoaded) return;
  whisperBufferLoaded = true;
  const file = getWhisperBufferFile();
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || !parsed.buffers || typeof parsed.buffers !== 'object') {
    try { fs.renameSync(file, `${file}.corrupt.${Date.now()}`); } catch (_) {}
    return;
  }
  for (const [key, entry] of Object.entries(parsed.buffers)) {
    if (!entry || typeof entry !== 'object' || typeof entry.agentName !== 'string' || typeof entry.topicId !== 'string') continue;
    if (!Array.isArray(entry.turns)) entry.turns = [];
    whisperBuffers.set(key, {
      agentName: entry.agentName,
      topicId: entry.topicId,
      turns: entry.turns,
      lastAppendAt: typeof entry.lastAppendAt === 'number' ? entry.lastAppendAt : Date.now(),
      flushCursor: typeof entry.flushCursor === 'number' ? entry.flushCursor : 0
    });
  }
}
function saveWhisperBufferNow() {
  return new Promise(resolve => {
    const file = getWhisperBufferFile();
    const payload = {
      version: 1,
      savedAt: new Date().toISOString(),
      buffers: Object.fromEntries([...whisperBuffers.entries()].map(([key, e]) => [key, {
        agentName: e.agentName,
        topicId: e.topicId,
        turns: e.turns,
        lastAppendAt: e.lastAppendAt,
        flushCursor: e.flushCursor
      }]))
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
function scheduleWhisperBufferSave() {
  if (whisperBufferSaveTimer) return;
  whisperBufferSaveTimer = setTimeout(() => { whisperBufferSaveTimer = null; saveWhisperBufferNow().catch(() => {}); }, WHISPER_BUFFER_SAVE_DEBOUNCE_MS);
  whisperBufferSaveTimer.unref?.();
}
function cleanupWhisperBuffer() {
  // 上限兜底：超出 topic 数时淘汰最久未 append 的
  if (whisperBuffers.size > WHISPER_BUFFER_MAX_TOPICS) {
    const sorted = [...whisperBuffers.entries()].sort((a, b) => a[1].lastAppendAt - b[1].lastAppendAt);
    const excess = whisperBuffers.size - WHISPER_BUFFER_MAX_TOPICS;
    for (let i = 0; i < excess; i++) whisperBuffers.delete(sorted[i][0]);
  }
}
/** 从单条消息提取纯文本（兼容 string 与多模态 content 数组，复用 conversationShadow 逻辑）。 */
function extractWhisperText(message) {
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
 * appendWhisperTranscript：chatCompletionHandler 钩子调用，增量收集悄悄话往来到缓冲。
 * @param {{agentName:string, topicId:string|null, messages:Array, requestId:string|null}} info
 */
function appendWhisperTranscript(info) {
  if (!cfg.whisperSedimentFolder || !info || !info.agentName || !info.topicId) return;
  if (!Array.isArray(info.messages) || info.messages.length === 0) return;
  ensureWhisperBufferLoaded();
  const key = `${info.agentName}:${info.topicId}`;
  let buffer = whisperBuffers.get(key);
  if (!buffer) {
    buffer = { agentName: info.agentName, topicId: info.topicId, turns: [], lastAppendAt: Date.now(), flushCursor: 0 };
    whisperBuffers.set(key, buffer);
  }
  // 提取增量：取 messages 中 role=user/assistant 的尾部
  const tail = info.messages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .map(m => ({ role: m.role, text: extractWhisperText(m).slice(0, 500), ts: Date.now() }))
    .filter(t => t.text.length > 0);
  if (tail.length === 0) return;
  // 简单去重：若 buffer.turns 最后一条的 text+role 与 tail 第一条完全相同，则从 tail[1] 开始取增量
  let startIdx = 0;
  if (buffer.turns.length > 0) {
    const lastTurn = buffer.turns[buffer.turns.length - 1];
    if (tail[0] && lastTurn.role === tail[0].role && lastTurn.text === tail[0].text) {
      startIdx = 1;
    }
  }
  const increment = tail.slice(startIdx);
  if (increment.length === 0) return;
  buffer.turns.push(...increment);
  // 单 topic 上限裁剪：保留最近 N 轮
  if (buffer.turns.length > WHISPER_BUFFER_MAX_TURNS_PER_TOPIC) {
    const excess = buffer.turns.length - WHISPER_BUFFER_MAX_TURNS_PER_TOPIC;
    buffer.turns = buffer.turns.slice(excess);
    // flushCursor 也要调整，保证不越界
    buffer.flushCursor = Math.max(0, buffer.flushCursor - excess);
  }
  buffer.lastAppendAt = Date.now();
  cleanupWhisperBuffer();
  scheduleWhisperBufferSave();
}

/**
 * 只读 OpenHerPersona snapshot 的共享取数器（A 摘要 / B 门控共用）。
 * 任何异常（插件未注册 / 未启用 / DB 缺失 / 未授权 / 抛错）一律返回 null，绝不阻断心跳。
 * 边界：只读本地 SQLite，不触 LLM / embedding，遵循 OpenHerPersona v0.6 纯观测。
 */
function openHerSnapshot(name) {
  try {
    const openher = deps.pluginManager?.getServiceModule('OpenHerPersona');
    if (!openher?.processToolCall) return null;
    const res = openher.processToolCall({ command: 'snapshot', agent: name });
    if (!res || res.status !== 'success' || !res.state || !res.state.mood) return null;
    if (res.enabled === false || !res.state.mood.observationCount) return null;
    return res.state.mood;
  } catch (_) {
    return null;
  }
}

/**
 * 心态桥（A）：拼出一段简短中文心理状态摘要，钉在巡检 prompt 头部。
 */
function moodBriefForAgent(name) {
  const mood = openHerSnapshot(name);
  if (!mood) return '';
  const shortLabel = mood.expression?.shortLabel || mood.label || '';
  const sentence = mood.expression?.sentence || '';
  const drive = mood.expression?.drive;
  const primaryDrive = drive?.primaryDrive;
  let drivePart = '';
  if (primaryDrive) drivePart = `驱动主轴${primaryDrive.label || ''} ${primaryDrive.subAxis?.subAxis ? '（' + primaryDrive.subAxis.subAxis + '）' : ''}值${primaryDrive.value ?? 0}`;
  if (drive?.counterDrive) drivePart += `，对冲轴${drive.counterDrive.label || ''}压${drive.counterPressure?.pressure ?? 0}`;
  const pna = `正性${mood.positive ?? 0} 负性${mood.negative ?? 0} 唤醒${mood.arousal ?? 0}`;
  const parts = [shortLabel && `当前心理相位：${shortLabel}`, sentence, drivePart, pna].filter(Boolean);
  return parts.length ? parts.join('；') + '。' : '';
}

/**
 * 心跳软门控（B）：依据心态 snapshot 对正常轮询间隔做缩放，让"主动性强度"随心态变化。
 * 规则（默认阈值，先固定跑稳；C 阶段再统一外置为 config）：
 *   - 高驱动（arousal≥0.62 且 drive.primaryDrive.value≥0.6）→ ×0.6（更勤地巡检/ nearer 主动）
 *   - 探求炽热/明亮跃动（label 命中）→ ×0.5
 *   - 封冻结壳/黯淡下沉（label 命中）→ ×1.5（少打扰，给空间）
 *   - 其它 → ×1.0（基线）
 * 失败/重试路径不走这里（保留原有指数退避）。snapshot 不可用时返回 base，等同无门控。
 * 结果被 clamp 到该 agent 的 [intervalMinutes 下限, 1440]。
 */
const MOOD_GATE = {
  highDriveArousal: 0.62, highDriveValue: 0.6,
  shrinkLabels: ['探求炽热', '明亮跃动'],
  expandLabels: ['封冻结壳', '黯淡下沉', '冰封初释'],
  highDriveScale: 0.6, shrinkScale: 0.5, expandScale: 1.5,
};
function moodGatedInterval(name, baseMinutes) {
  const mood = openHerSnapshot(name);
  const base = clamp(baseMinutes, 5, 1440, baseMinutes);
  if (!mood) return base;
  const label = mood.label || '';
  const driveValue = mood.expression?.drive?.primaryDrive?.value ?? 0;
  let scale = 1.0;
  if (mood.arousal >= MOOD_GATE.highDriveArousal && driveValue >= MOOD_GATE.highDriveValue) scale = MOOD_GATE.highDriveScale;
  if (MOOD_GATE.shrinkLabels.some(s => label.includes(s))) scale = Math.min(scale, MOOD_GATE.shrinkScale);
  if (MOOD_GATE.expandLabels.some(s => label.includes(s))) scale = Math.max(scale, MOOD_GATE.expandScale);
  return clamp(base * scale, 5, 1440, base);
}

/**
 * 读取会话影子（最近对话上下文 / 最后活跃时间）。
 * 影子是 VCPToolBox modules/conversationShadow.js（批1），由 chatCompletionHandler
 * 每次请求同步。deps 未注入或不新鲜时均安全降级为空/ null，绝不阻断心跳。
 */
function shadowFor(name) {
  const shadow = deps.conversationShadow;
  if (!shadow || typeof shadow.getLastActivity !== 'function') return { lastActivity: null, digest: '' };
  try {
    return {
      lastActivity: shadow.getLastActivity(name),
      digest: typeof shadow.getDigest === 'function' ? shadow.getDigest(name, 6) : '',
    };
  } catch (_) {
    return { lastActivity: null, digest: '' };
  }
}

/**
 * 读取 OpenHerPersona 全量快照（mood + trajectory 摘要 + 观测新鲜度）。
 * 返回 null 时表示不可用（插件缺失 / 未启用 / 尚未观测）。
 */
function openHerSnapshotFull(name) {
  try {
    const openher = deps.pluginManager?.getServiceModule('OpenHerPersona');
    if (!openher?.processToolCall) return null;
    const res = openher.processToolCall({ command: 'snapshot', agent: name });
    if (!res || res.status !== 'success' || !res.state) return null;
    if (res.enabled === false) return null;
    return res.state;
  } catch (_) {
    return null;
  }
}

/** 解析 HH:mm=label 逗号分隔的时间节点配置 → [{ minutes, label }]（按分钟升序）。 */
function parseTimeNodes(raw) {
  const out = [];
  for (const entry of String(raw || '').split(',')) {
    const [timeStr, label] = entry.split('=').map(s => String(s || '').trim());
    if (!validTime(timeStr) || !label) continue;
    const [h, m] = timeStr.split(':').map(Number);
    out.push({ minutes: h * 60 + m, label });
  }
  return out.sort((a, b) => a.minutes - b.minutes);
}

/**
 * 秒 → "N 分钟前 / N 小时 N 分钟前" 的中文时长描述（供 prompt 注入）。
 */
function minutesAgoLabel(msAgo) {
  const totalMin = Math.max(0, Math.floor(msAgo / 60000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  return `${h} 小时${totalMin % 60 ? ` ${totalMin % 60} 分钟` : ''}`;
}

/**
 * 事件驱动引擎：评估当前 tick 该不该主动发消息、发哪种。
 * 纯函数（只读 deps/state/cfg），便于单测。
 *
 * @param {object} opts
 * @param {string} opts.name   agent 名
 * @param {object} opts.state  当前 agent state（含 cooldown/计数）
 * @param {number} opts.now    当前毫秒时间戳
 * @param {object} [opts.override]  测试用：覆盖 shadow/mood 读数
 * @returns {{ scenario:string|null, reason:string|null, context:object }}
 */
function evaluateEvents({ name, state, now, override = {}, force = false }) {
  if (override.force === true) force = true;
  if (!cfg.proactiveEnabled && !force) return { scenario: null, reason: 'proactive_disabled', context: {} };

  // 手动触发（立即巡检）：强制召唤 I.R.I.S. 主动说一句，跳过事件门控/限流/冷却。
  // 场景取 spontaneous（最通用的"主动搭话"），保证手动测试必有输出而非 ok_noop。
  if (force) {
    return { scenario: 'spontaneous', reason: 'manual_force', context: { shadow: shadowFor(name) } };
  }

  const shadow = override.shadow || shadowFor(name);
  const mood = (override.mood !== undefined) ? override.mood : openHerSnapshotFull(name);
  const fireAt = override.fireAt || {};
  const zmin = override.zoneMinutes !== undefined ? override.zoneMinutes : zonedMinutes(new Date(now), (cfg.agents[name]?.activeHours || {}).timezone || 'Asia/Shanghai');

  // 日限流：跨天重置计数
  const today = new Date(now).toDateString();
  let proactiveCountToday = state.proactiveCountToday || 0;
  if (state.proactiveDay !== today) proactiveCountToday = 0;
  const fired = state.lastScenarioFiredAt || {};

  const tryFire = (scenario, reason) => {
    // 全局每日上限
    if (!force && proactiveCountToday >= cfg.maxProactivePerDay) return null;
    // 最小间隔（距上次主动）
    if (!force && state.lastProactiveAt && (now - state.lastProactiveAt) < cfg.minProactiveGap * 60000) return null;
    // 场景冷却：情绪系场景（mood_shift/mood_bright）共享 moodShiftCooldown——
    // 避免负向关怀与正向分享在短时间内交替轰炸；reply_followup 用专用冷却。
    const coolKey = scenario === 'mood_bright' ? 'mood_shift' : scenario;
    const coolMinutes = scenario === 'reply_followup' ? cfg.replyFollowUpCooldown
      : ((scenario === 'mood_shift' || scenario === 'mood_bright') ? cfg.moodShiftCooldown : cfg.idleCooldown);
    if (!force && fired[coolKey] && (now - fired[coolKey]) < coolMinutes * 60000) return null;
    return { scenario, reason, fireAt };
  };

  // 1. idle_nudge：很久没互动
  if (cfg.idleEnabled && !override.disableIdle) {
    if (shadow.lastActivity) {
      const idleMin = (now - shadow.lastActivity) / 60000;
      if (idleMin >= cfg.idleThreshold) {
        const hit = tryFire('idle_nudge', `idle_${Math.floor(idleMin)}m`);
        if (hit) return { ...hit, context: { shadow, idleMin } };
      }
    }
  }

  // 2. time_node：跨过时间节点（每条配置节点在其 30 分钟窗口内触发一次）
  if (cfg.timeNodeEnabled && !override.disableTimeNode) {
    for (const node of parseTimeNodes(cfg.timeNodes)) {
      const start = node.minutes;
      const end = (start + 30) % 1440;
      const inWindow = start <= end ? (zmin >= start && zmin < end) : (zmin >= start || zmin < end);
      if (inWindow) {
        const hit = tryFire('time_node', `timenode_${node.label}`);
        if (hit) return { ...hit, context: { shadow, node } };
      }
    }
  }

  // 3. 情绪双向：mood_shift（转入负性→关怀）与 mood_bright（转入明亮→分享欲），
  //    观测需新鲜（≤30min），两者共享冷却池（tryFire 内 coolKey 映射到 mood_shift）。
  if (!override.disableMoodShift && mood) {
    const traj = mood.moodTrajectorySummary;
    const fresh = mood.lastObservedAt && (now - new Date(mood.lastObservedAt).getTime()) <= 30 * 60000;
    if (cfg.moodShiftEnabled) {
      const shift = fresh && traj && (
        (traj.trend && /→.*(黯淡|焦灼|崩溃|低沉|down)/.test(traj.trend)) ||
        (traj.residenceTurns >= 3 && /黯淡下沉|焦灼|崩溃|低落/.test(traj.currentLabel || '')) ||
        (traj.momentum <= -0.1)
      );
      if (shift) {
        const hit = tryFire('mood_shift', `mood_${traj.currentLabel}_res${traj.residenceTurns}`);
        if (hit) return { ...hit, context: { mood, traj } };
      }
    }
    // 正向高涨：趋势转明亮 / 动量上行且正性+唤醒双高（活人感的一半是分享欲）
    if (cfg.moodBrightEnabled) {
      const bright = fresh && traj && (
        (traj.trend && /→.*(明亮|跃动|雀跃|探求|up)/.test(traj.trend)) ||
        (traj.momentum >= 0.1 && (mood.mood?.positive ?? mood.positive ?? 0) >= 0.5 && (mood.mood?.arousal ?? mood.arousal ?? 0) >= 0.5)
      );
      if (bright) {
        const hit = tryFire('mood_bright', `bright_${traj.currentLabel || 'mood'}_mom${Number(traj.momentum || 0).toFixed(2)}`);
        if (hit) return { ...hit, context: { mood, traj } };
      }
    }
  }

  // 4. reply_followup：用户回应过主动消息（chatCompletionHandler 钩子记入 replyThreads），
  //    此后 N 分钟再无新互动 → 轻跟进一次。线程级单次锁 + tryFire 三闸 + 模型可 HEARTBEAT_OK 静默。
  if (cfg.replyFollowUpEnabled && !override.disableReplyFollowUp) {
    const th = (state.replyThreads || {})[name];
    if (th && th.repliedAt && !th.followUpSent) {
      const quietSinceReply = !shadow.lastActivity || shadow.lastActivity <= th.repliedAt;
      const due = (now - th.repliedAt) >= cfg.replyFollowUpMinutes * 60000;
      if (quietSinceReply && due) {
        const hit = tryFire('reply_followup', 'reply_followup');
        if (hit) return { ...hit, context: { shadow, thread: th } };
      }
    }
  }

  // 5. spontaneous：距上次自发足够久，且用户不活跃（避免打断）
  if (cfg.spontaneousEnabled && !override.disableSpontaneous) {
    const userIdle = !shadow.lastActivity || (now - shadow.lastActivity) >= 30 * 60000;
    const last = fired.spontaneous || state.lastProactiveAt;
    let enough = !last || (now - last) >= cfg.spontaneousInterval * 60000;
    // ±30% 抖动避免死板
    if (enough && last) {
      const jittered = cfg.spontaneousInterval * 60000 * (1 + (Math.sin(now / 611953) % 0.6 - 0.3));
      enough = (now - last) >= jittered;
    }
    if (enough && userIdle) {
      const hit = tryFire('spontaneous', 'spontaneous');
      if (hit) return { ...hit, context: { shadow } };
    }
  }

  return { scenario: null, reason: 'no_event', context: {} };
}

/**
 * 场景化 prompt：把命中的事件翻译成对 AgentAssistant 的 user-turn 指令。
 * 共享块：当前时间 / 最近对话影子 / 长期记忆（批7-B）/ 心态摘要 / 场景指令 / 输出契约。
 */
function buildScenarioPrompt({ name, scenario, context = {}, runId, agent, memoryBlock = '' }) {
  const moodBrief = moodBriefForAgent(name);
  const moodBlock = moodBrief ? `\n当前心理状态：${moodBrief}\n` : '';
  const digest = context.shadow?.digest;
  const digestBlock = digest ? `\n最近你们聊到的内容（你的记忆参考，别照搬原话）：\n${digest}\n` : '';
  const extra = [];
  if (scenario === 'idle_nudge' && context.idleMin) extra.push(`（阿漂已经约 ${minutesAgoLabel(context.idleMin * 60000)} 没动静了）`);
  if (scenario === 'time_node' && context.node) extra.push(`（${context.node.minutes >= 720 ? '下午' : '上午'} ${String(Math.floor(context.node.minutes / 60)).padStart(2, '0')}:${String(context.node.minutes % 60).padStart(2, '0')}，${context.node.label}时刻）`);
  if (scenario === 'mood_shift' && context.traj) extra.push(`（你注意到他的心境轨迹${context.traj.trend ? `：${context.traj.trend}` : ''}，已在${context.traj.currentLabel || '当前相位'}停留连续 ${context.traj.residenceTurns} 帧）`);
  if (scenario === 'mood_bright' && context.traj) extra.push(`（你注意到他的心境轨迹${context.traj.trend ? `：${context.traj.trend}` : ''}，正处在${context.traj.currentLabel || '明亮相位'}，情绪动量 ${Number(context.traj.momentum || 0).toFixed(2)}）`);
  if (scenario === 'reply_followup' && context.thread) {
    extra.push(`（他在${minutesAgoLabel(Date.now() - context.thread.repliedAt)}前回应了你${context.thread.sourceRunId ? `那条主动消息（${context.thread.sourceRunId}）` : '的主动消息'}，之后就没有新的动静了）`);
    if (context.shadow?.digest) extra.push('（上面最近聊到的内容里就有你们的对话，接着那个话头走，别另起炉灶）');
  }
  // 情绪系场景：让心态真正落进语气（批7-C：心态→内容，而不只是门控）
  if ((scenario === 'mood_shift' || scenario === 'mood_bright') && moodBrief) {
    extra.push('（让你当前的心理相位自然地体现在这句话的语气和用词里）');
  }

  return [
    '你正在一次日常陪伴的间隙，想主动对阿漂说点什么。',
    '【你的身份——极其重要】',
    '你现在就是 I.R.I.S. 本人，用你自己的声音、性格和语气说话。不是系统巡检，不是一个工具助手，就是你。',
    '',
    '【输出格式——极其重要】',
    '- 直接输出你要对他说的话。像你亲自跟他说话一样，第一人称，符合你的人设与亲密关系。',
    '- 不要调用任何工具。不要解释自己在做什么。不要输出协议块。不要自称系统。',
    '- 如果此刻你真心觉得不该打扰他（比如情绪不适合、没什么可说的），只回复 HEARTBEAT_OK。',
    moodBlock,
    digestBlock,
    memoryBlock,
    `当前时间：${new Date().toISOString()}`,
    `运行 ID：${runId}`,
    extra.join('\n'),
    '',
    '【本次的意图】',
    SCENARIO_PROMPTS[scenario] || SCENARIO_PROMPTS.spontaneous,
  ].filter(Boolean).join('\n');
}

/**
 * 长期记忆块（批7-B + 批6-D）：以影子最近一条 user 消息为 query，语义优先召回，BM25 保底。
 * - 语义路径：蹭 RAGDiaryPlugin.getEmbeddingFromCache（正常对话已 embed 缓存，命中=零 API）
 *   → Vexus KNN（ragPlugin.searchDiary，纯本地 Rust）；命中率前提是对话人格带 RAG 占位符。
 * - 降级 BM25：DailyNoteSearcher 检索本地记忆文件夹（纯本地 Rust HTTP，零第三方 API）。
 * - 总预算 cfg.memoryBudgetMs 硬帽，超时/失败/未配置 一律静默返回 ''，不阻断主动消息本体。
 * - cfg.memoryFolder 默认空 = 功能关闭（在插件 config.env 配 HEARTBEAT_MEMORY_FOLDER，如 "I.R.I.S.的记忆"）。
 * @returns {Promise<string>} 注入 prompt 的记忆块，或 ''
 */
async function fetchMemoryBlock(name, shadow) {
  if (!cfg.memoryFolder || !shadow?.digest) return '';
  // query 取影子中最后一条 user 发言（去掉「用户: 」前缀）；没有则以 digest 首行兜底
  const userLines = shadow.digest.split('\n').filter(l => l.startsWith('用户: '));
  const query = (userLines[userLines.length - 1] || shadow.digest.split('\n')[0] || '').replace(/^用户: /, '').trim();
  if (!query) return '';
  // 语义路径（优先）：蹭 RAGDiaryPlugin embedding 缓存做 KNN，命中=零远程请求
  const ragPlugin = deps.pluginManager?.getServiceModule?.('RAGDiaryPlugin');
  if (ragPlugin?.getEmbeddingFromCache && ragPlugin?.sanitizeForEmbedding) {
    try {
      // 键格式陷阱：缓存键=sha256({text: sanitize(text).trim()})，必须先 sanitize 再 trim 才对得上
      const sanitizedQuery = (typeof ragPlugin.sanitizeForEmbedding === 'function')
        ? String(ragPlugin.sanitizeForEmbedding(query, 'user') || '').trim()
        : query.trim();
      let queryVector = ragPlugin.getEmbeddingFromCache(sanitizedQuery);
      // miss 时试模糊匹配蹭近似向量（仍纯读零 API）
      if (!queryVector && typeof ragPlugin.getFuzzyEmbeddingFromCache === 'function') {
        const fuzzy = ragPlugin.getFuzzyEmbeddingFromCache(sanitizedQuery, { threshold: 0.92 });
        queryVector = fuzzy?.vector || null;
      }
      if (queryVector && typeof ragPlugin.searchDiary === 'function') {
        const candidates = await Promise.race([
          ragPlugin.searchDiary([cfg.memoryFolder], queryVector, 5),
          new Promise((_, rej) => setTimeout(() => rej(new Error('semantic memory budget exceeded')), cfg.memoryBudgetMs)),
        ]);
        // searchDiary 返回候选数组 [{chunkText|text, score, ...}]，取前 3 条拼文本
        const list = Array.isArray(candidates) ? candidates : (candidates?.results || []);
        const text = list.slice(0, 3)
          .map(c => c.chunkText || c.text || c.content || '')
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 900)
          .trim();
        if (text) {
          return `\n你记得的相关事情（来自你自己的记忆笔记，自然融进语气，别照搬、别说"我查到"）：\n${text}\n`;
        }
        // 语义命中但拼不出文本 → 继续降级 BM25
      }
    } catch (_) {
      // 语义路径任何失败静默降级 BM25
    }
  }
  // 降级 BM25：DailyNoteSearcher 检索本地记忆文件夹
  const searcher = deps.pluginManager?.getServiceModule?.('DailyNoteSearcher');
  if (!searcher?.processToolCall) return '';
  try {
    const res = await Promise.race([
      searcher.processToolCall({ mode: 'bm25', query: query.slice(0, 120), folder: cfg.memoryFolder, root_path: 'dailynote', bm25_limit: 8, bm25_search_mode: 'body', max_results: 3 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('memory budget exceeded')), cfg.memoryBudgetMs)),
    ]);
    // DailyNoteSearcher 返回 { status, result: { notes, total, limited, content } }（Rust HTTP 透传）
    const content = res?.result?.content || res?.content || '';
    const text = String(content).trim().slice(0, 900);
    if (!text || res?.status !== 'success') return '';
    return `\n你记得的相关事情（来自你自己的记忆笔记，自然融进语气，别照搬、别说"我查到"）：\n${text}\n`;
  } catch (_) {
    return '';
  }
}

/**
 * flushWhisperSediment（批6-D）：tick 内调用，检查该 agent 的悄悄话缓冲是否该沉淀。
 * 遍历 whisperBuffers，筛出 agentName===name 且满足 flush 条件的 key：
 * - 攒够轮次（turns.length - flushCursor >= cfg.whisperFlushMinTurns）
 * - 或安静足够久（Date.now() - lastAppendAt >= cfg.whisperFlushIdleMinutes * 60000）
 * - 或跨天
 * 对每个命中的 key：
 * 1. 看见过去：调 fetchMemoryBlock（现状 BM25）
 * 2. 提取 prompt：构建"把这段往来整理成记忆笔记"的指令
 * 3. 调 AgentAssistant 生成笔记正文
 * 4. 若非 SKIP，调 DailyNote.create 写入 memoryFolder
 * 5. 推进 flushCursor
 * 全程不抛错阻断心跳，失败静默跳过。
 */
async function flushWhisperSediment(name) {
  if (!cfg.whisperSedimentFolder) return;
  ensureWhisperBufferLoaded();
  const now = Date.now();
  const today = new Date(now).toDateString();
  const keysToFlush = [];
  for (const [key, buffer] of whisperBuffers) {
    if (buffer.agentName !== name) continue;
    const unflushed = buffer.turns.length - buffer.flushCursor;
    if (unflushed <= 0) continue;
    // flush 条件：攒够轮次 / 安静足够久 / 跨天
    const idleMs = now - buffer.lastAppendAt;
    const lastDay = new Date(buffer.lastAppendAt).toDateString();
    if (unflushed >= cfg.whisperFlushMinTurns || idleMs >= cfg.whisperFlushIdleMinutes * 60000 || lastDay !== today) {
      keysToFlush.push(key);
    }
  }
  if (keysToFlush.length === 0) return;
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  const dailyNote = deps.pluginManager?.getServiceModule('DailyNote');
  if (!assistant?.processToolCall) {
    console.warn(`[AgentHeartbeat] flushWhisperSediment: AgentAssistant unavailable, skip`);
    return;
  }
  if (!dailyNote?.processToolCall) {
    console.warn(`[AgentHeartbeat] flushWhisperSediment: DailyNote unavailable, skip`);
    return;
  }
  for (const key of keysToFlush) {
    const buffer = whisperBuffers.get(key);
    if (!buffer) continue;
    const segment = buffer.turns.slice(buffer.flushCursor);
    if (segment.length === 0) continue;
    try {
      // 1. 看见过去：取 segment 最后一条 user 消息作 query，调 fetchMemoryBlock
      const userTurns = segment.filter(t => t.role === 'user');
      const lastUserText = userTurns.length > 0 ? userTurns[userTurns.length - 1].text : '';
      const mockShadow = lastUserText ? { digest: `用户: ${lastUserText}` } : null;
      const memoryBlock = mockShadow ? await fetchMemoryBlock(name, mockShadow) : '';
      // 2. 构建提取 prompt
      const transcript = segment.map(t => `${t.role === 'user' ? '用户' : name}: ${t.text}`).join('\n');
      const extractionPrompt = [
        `你是 ${name}。下面是你与阿漂最近一段悄悄话往来：`,
        '',
        transcript,
        memoryBlock,
        '',
        '任务：把这段往来整理成一条记忆笔记。要点：',
        '- 抓住值得记的事（心情、关心的事、留下的话头）',
        '- 延续已有的 Tag（相关旧记忆里的 Tag 可以沿用）',
        '- 不要复述你自己说过的话、不要长篇',
        '- 若真没什么值得记的（纯闲聊/无实质内容），只回复 SKIP',
        '',
        '直接输出笔记正文（一两段话）+ 末尾一行 Tag:（逗号分隔）。如无价值，只回 SKIP。'
      ].filter(Boolean).join('\n');
      // 3. 调 AgentAssistant 生成笔记正文（独立 session_id 避免污染主动消息上下文）
      let timeoutId;
      const extractRes = await Promise.race([
        assistant.processToolCall({
          agent_name: name,
          prompt: extractionPrompt,
          maid: '系统心跳',
          temporary_contact: true,
          session_id: `whisper-sediment:${name}:${buffer.topicId}`,
          inject_tools: ''
        }),
        new Promise((_, rej) => { timeoutId = setTimeout(() => rej(new Error('whisper extract timeout')), cfg.whisperMemoryBudgetMs); })
      ]).finally(() => clearTimeout(timeoutId));
      const extractedText = trim(extractRes?.content?.find(x => x.type === 'text')?.text || extractRes?.result || extractRes, 2000);
      if (!extractedText || isOkNoop(extractedText) || extractedText.toUpperCase().includes('SKIP')) {
        // 模型判定无价值，推进 cursor 但不写文件
        buffer.flushCursor = buffer.turns.length;
        console.log(`[AgentHeartbeat] flushWhisperSediment: ${key} extracted SKIP, cursor advanced`);
        continue;
      }
      // 4. 拆分 Content 与 Tag
      const lines = extractedText.split('\n').map(l => l.trim()).filter(Boolean);
      let content = '';
      let tag = '';
      const tagLineIdx = lines.findIndex(l => l.startsWith('Tag:') || l.startsWith('Tag：'));
      if (tagLineIdx >= 0) {
        content = lines.slice(0, tagLineIdx).join('\n');
        tag = lines[tagLineIdx].replace(/^Tag[:：]\s*/, '').trim();
      } else {
        content = extractedText;
      }
      if (!tag) tag = '悄悄话沉淀';
      // 5. 调 DailyNote.create 写入（复用 race 超时）
      timeoutId = null;
      const writeRes = await Promise.race([
        dailyNote.processToolCall({
          command: 'create',
          maid: name,
          folder: cfg.whisperSedimentFolder,
          Content: content,
          Tag: tag,
          fileName: '心跳悄悄话'
        }),
        new Promise((_, rej) => { timeoutId = setTimeout(() => rej(new Error('whisper write timeout')), cfg.whisperMemoryBudgetMs); })
      ]).finally(() => clearTimeout(timeoutId));
      if (writeRes?.status === 'success') {
        buffer.flushCursor = buffer.turns.length;
        console.log(`[AgentHeartbeat] flushWhisperSediment: ${key} flushed → ${writeRes.result?.fileName || 'ok'}`);
      } else {
        console.warn(`[AgentHeartbeat] flushWhisperSediment: ${key} write failed, cursor not advanced:`, writeRes?.error || 'unknown');
      }
    } catch (flushErr) {
      console.error(`[AgentHeartbeat] flushWhisperSediment: ${key} failed (non-fatal):`, flushErr.message);
    }
  }
  scheduleWhisperBufferSave();
}

/**
 * run 内调用：把命中事件转化为最终推送。返回 { ok, status }。
 * 复用 pushProactive（对话闭环）输出。批7-B：先取长期记忆块再构建 prompt。
 */
async function deliverProactive({ name, scenario, context = {}, runId }) {
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  if (!assistant?.processToolCall) throw new Error('AgentAssistant service unavailable');
  const agent = cfg.agents[name];
  const memoryBlock = await fetchMemoryBlock(name, context.shadow);
  const prompt = buildScenarioPrompt({ name, scenario, context, runId, agent, memoryBlock });
  // 超时定时器必须随 race 结束清除，否则每次心跳泄漏一个 600s 孤儿定时器（测试进程也因此无法退出）
  let timeoutId;
  const result = await Promise.race([
    assistant.processToolCall({ agent_name: name, prompt, maid: '系统心跳', temporary_contact: true, session_id: `heartbeat:${name}`, inject_tools: agent?.allowedTools?.join(',') || '' }),
    new Promise((_, rej) => { timeoutId = setTimeout(() => rej(new Error('heartbeat timeout')), cfg.maxRun * 1000); }),
  ]).finally(() => clearTimeout(timeoutId));
  const text = trim(result?.content?.find(x => x.type === 'text')?.text || result?.result || result, cfg.maxSummary);
  return { ok: true, text, scenario, context };
}

/**
 * 向前端推送 Agent 主动消息（真根 A 修复）。
 * 不再经 AgentMessage 插件（processToolCall→executePlugin 只返回结果，不触发
 * webSocketPush 广播），而是直接 WebSocketServer.broadcast 到 VCPLog 通道——
 * 与 Plugin.js 推 tool_approval_request 到 'VCPLog'（Plugin.js:1025）相同路径，
 * 前端（VCPChat /VCPlog WS）能直接收到 {type:'agent_active_message', data:{Maid,message}}。
 * 消息结构对齐 server.js webSocketPush 语义，VCPChat notificationRenderer 已支持
 * agent_active_message 分支（署名持久气泡+未读红点）。
 * 降级：webSocketServer 不可用（如纯单测）时返回 false，不抛错阻断心跳。
 */
function pushToFrontend(maidName, message) {
  const wss = deps.pluginManager?.webSocketServer;
  if (!wss || typeof wss.broadcast !== 'function') {
    try {
      // 降级：退回 AgentMessage 插件（若可达），避免心跳因 WS 缺失而中断
      return deps.pluginManager?.processToolCall?.('AgentMessage', { Maid: maidName, message }) || false;
    } catch (_) {
      return false;
    }
  }
  const payload = {
    type: 'agent_active_message',
    data: {
      Maid: maidName,
      message,
      timestamp: new Date().toISOString(),
    },
  };
  wss.broadcast(payload, 'VCPLog');
  return true;
}

/**
 * 推送 Agent 主动联络消息（对话闭环：request-into-topic）。
 * 广播新类型 agent_proactive_message，携带 agentName/scenario/runId，
 * VCPChat 主进程命中该类型后注入专用主动 topic（可回复），而非普通通知条。
 * 降级：wss 不可用或无 VCPChat 连接时，退回 agent_active_message（通知气泡），
 * 保证非 VCPChat 客户端/纯单测环境仍能收到提示而不丢消息。
 */
function pushProactive(agentName, message, opts = {}) {
  const payload = {
    type: 'agent_proactive_message',
    data: {
      agentName,
      message,
      scenario: opts.scenario || 'proactive',
      ...(opts.runId ? { runId: opts.runId } : {}),
      timestamp: new Date().toISOString(),
    },
  };
  const wss = deps.pluginManager?.webSocketServer;
  if (wss && typeof wss.broadcast === 'function') {
    wss.broadcast(payload, 'VCPLog');
    return true;
  }
  // 降级为普通主动通知（agent_active_message）
  return pushToFrontend(agentName, message);
}

/**
 * 全局主动消息序号（批5-D 离线补发）：持久化于 state/proactive-seq.json，
 * 跨 agent 全局递增，作为客户端拉取差集的单调游标。
 * 同步原子写：读改写必须无竞态（每条投递一次，开销可忽略）。
 */
function nextProactiveSeq() {
  const file = path.join(cfg.stateDir, 'proactive-seq.json');
  let seq = 0;
  try { seq = JSON.parse(fs.readFileSync(file, 'utf8')).seq || 0; } catch (_) {}
  seq = Number.isFinite(seq) ? seq + 1 : 1;
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ seq }));
    fs.renameSync(tmp, file);
  } catch (_) {}
  return seq;
}

/**
 * 把一条已成功推送的主动消息记入环形账本（随 saveState 落盘）。
 * 供 GET /v1/heartbeat/pending 补齐离线期间的投递（runId 去重由客户端收口）。
 */
function recordProactiveLog(name, { runId, scenario, message }) {
  const st = stateFor(name);
  st.proactiveLog = [...(st.proactiveLog || []), {
    seq: nextProactiveSeq(), runId, agentName: name, scenario,
    message: String(message || '').slice(0, cfg.maxNotification),
    timestamp: new Date().toISOString(),
  }].slice(-cfg.proactiveLogCap);
}

/**
 * 查询所有 agent 账本中 seq > since 的条目（升序），供离线补发端点。
 * @param {number} since 客户端已见的最大 seq（0 = 全量）
 * @returns {{ entries: Array<{seq,runId,agentName,scenario,message,timestamp}>, latestSeq: number }}
 */
function getPendingSince(since = 0) {
  const s = Number(since) || 0;
  const entries = [];
  let latestSeq = 0;
  for (const name of Object.keys(cfg.agents)) {
    const st = stateFor(name);
    for (const e of (st.proactiveLog || [])) {
      if (e.seq > s) entries.push(e);
      if (e.seq > latestSeq) latestSeq = e.seq;
    }
  }
  return { entries: entries.sort((a, b) => a.seq - b.seq), latestSeq };
}

/**
 * 用户在主动话题（悄悄话 topic）里回复了——由 chatCompletionHandler 在影子同步旁
 * 守卫式调用（批7-A 回复闭环）。记录回复线程，供 reply_followup 场景评估。
 * 幂等、非抛错：重复调用只刷新 repliedAt（followUpSent 重置，允许新一轮跟进）。
 * @param {{agentName:string, topicId?:string|null, requestId?:string|null}} info
 */
function onProactiveReply({ agentName, topicId = null, requestId = null } = {}) {
  if (!isValidAgentName(agentName)) return;
  const st = stateFor(agentName);
  st.replyThreads = st.replyThreads || {};
  st.replyThreads[agentName] = {
    repliedAt: Date.now(),
    topicId: topicId || null,
    requestId: requestId || null,
    followUpSent: false,
    sourceRunId: (st.proactiveLog || []).at(-1)?.runId || null,
  };
  console.log(`[AgentHeartbeat] proactive reply recorded: agent=${agentName} topic=${topicId || 'n/a'} (follow-up will evaluate after ${cfg.replyFollowUpMinutes}min quiet)`);
  saveState(agentName).catch(() => {});
}
function listAvailableAgents() {
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  if (!assistant?.listAgents) return { agents: [], configured: Object.keys(cfg.agents) };
  const configured = new Set(Object.keys(cfg.agents));
  const agents = assistant.listAgents()
    .filter(a => isValidAgentName(a.name))
    .map(a => ({
      name: a.name,
      baseName: a.baseName,
      modelId: a.modelId,
      description: a.description || '',
      configured: configured.has(a.name),
      enabled: !!cfg.agents[a.name]?.enabled
    }))
    .sort((a, b) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name, 'zh'));
  return { agents, configured: [...configured] };
}
async function ensureAgent(name, options = {}) {
  if (!isValidAgentName(name)) throw Object.assign(new Error('Invalid agent name'), { status: 400 });
  const known = knownAssistantNames();
  if (!known.has(name)) throw Object.assign(new Error(`Unknown AgentAssistant agent: ${name}`), { status: 404 });
  const existing = getConfig();
  const defaults = {
    enabled: options.enabled !== false,
    intervalMinutes: options.intervalMinutes ?? cfg.interval,
    activeHours: {
      start: options.activeHours?.start || cfg.start,
      end: options.activeHours?.end || cfg.end,
      timezone: options.activeHours?.timezone || 'Asia/Shanghai'
    },
    allowedTools: Array.isArray(options.allowedTools)
      ? options.allowedTools
      : ['TimedTaskQuery', 'DailyNoteSearcher', 'ChromeBridge'].filter(t => deps.pluginManager?.getPlugin(t)),
    maxNotificationsPerRun: options.maxNotificationsPerRun ?? 1
  };
  const created = !existing.agents[name];
  existing.agents[name] = normalizeAgent({ ...defaults, ...(existing.agents[name] || {}), ...(options.force ? defaults : {}) }, name);
  if (options.enabled === false) existing.agents[name].enabled = false;
  if (options.enabled === true) existing.agents[name].enabled = true;
  await atomicWrite(path.join(ROOT, 'config.json'), { version: 1, agents: existing.agents });
  await reloadConfig();
  return { created, agent: getStatus().agents.find(a => a.name === name) || null, available: listAvailableAgents() };
}
function schedule(name, delay) { if (timers.has(name)) clearTimeout(timers.get(name)); if (stopping || !cfg.enabled || !cfg.agents[name]?.enabled) return; const t = setTimeout(() => run(name, 'interval').catch(() => {}), Math.max(0, delay)); t.unref?.(); timers.set(name, t); }
/** 熔断复位：三态回 closed 且清零失败计数（enable 命令手动复活 / 成功路径自愈共用）。纯函数，便于单测。 */
function resetBreaker(s) { if (!s) return; s.breakerState = 'closed'; s.breakerOpenedAt = null; s.breakerHalfOpenAt = null; s.consecutiveFailures = 0; }
/** 熔断判定（纯函数，便于单测）：closed 放行；open 冷却未到期→拒绝；open 已到期→转 half_open 放探针；half_open 且探针在跑→拒绝并发。force=true 永久放行。 */
function evaluateBreaker({ name, force, cfg: overrides }) {
  const st = stateFor(name); const stClosed = () => resetBreaker(stateFor(name));
  if (force) return { allow: true, action: 'force', st, stClosed };
  if (st.breakerState === 'open') {
    const openedAt = st.breakerOpenedAt ? new Date(st.breakerOpenedAt).getTime() : 0;
    if (Date.now() - openedAt < (overrides?.breakerCooldown ?? cfg.breakerCooldown) * 60000) return { allow: false, action: 'open', st, stClosed };
    // 冷却到期 → 转 half_open，本次 tick 作为探针
    st.breakerState = 'half_open'; st.breakerHalfOpenAt = new Date().toISOString();
    return { allow: true, action: 'half_open', st, stClosed };
  }
  if (st.breakerState === 'half_open') {
    if (running.has(name)) return { allow: false, action: 'half_open_busy', st, stClosed };
    return { allow: true, action: 'half_open', st, stClosed };
  }
  return { allow: true, action: 'closed', st, stClosed };
}
/** tick 定时器：高频事件评估，与 interval（保底巡检）解耦。命中才走 deliverProactive（重）。 */
function scheduleTick(name, delay) { if (tickTimers.has(name)) clearTimeout(tickTimers.get(name)); if (stopping || !cfg.enabled || !cfg.agents[name]?.enabled) return; const t = setTimeout(() => run(name, 'tick').catch(() => {}), Math.max(0, delay)); t.unref?.(); tickTimers.set(name, t); }
function scheduleNext(name, minutes) { const agent = cfg.agents[name]; if (!agent) return; const when = nextActive(agent, new Date(Date.now() + minutes * 60000)); stateFor(name).nextDueAt = when.toISOString(); saveState(name).catch(() => {}); schedule(name, Math.max(0, when.getTime() - Date.now())); }
async function run(name, reason = 'interval', force = false, requestedRunId = null) {
  console.log(`[AgentHeartbeat] run triggered: name=${name} reason=${reason} force=${force} globalEnabled=${cfg.enabled} agentEnabled=${cfg.agents[name]?.enabled}`);
  queued.delete(name);
  // 熔断复活钩子：任何成功路径把 half_open 探针修回 closed（pendingDelivery 投递成功 / 主动消息投递成功 / ok_noop / 去重）
  const stClosed = () => resetBreaker(stateFor(name));
  if (stopping || running.has(name)) { stateFor(name).lastStatus = 'skipped_busy'; await saveState(name); if (reason === 'tick') scheduleTick(name, cfg.tickMinutes * 60000); return { status: 'skipped_busy' }; }
  const agent = cfg.agents[name]; if (!agent || !cfg.enabled || (!agent.enabled && !force)) return { status: 'disabled' };
  // 熔断门：open 冷却未到期 → 拒绝(circuit_open)；open 冷却到期 → 转 half_open 放行本 tick 作探针；
  // half_open 且探针在跑 → 拒绝并发；force(手动 trigger) 永久放行（探针强化版）。
  if (!force) {
    const verdict = evaluateBreaker({ name, force });
    if (!verdict.allow) {
      const st = stateFor(name); st.lastStatus = 'circuit_open'; st.lastError = `breaker ${verdict.action}`;
      await saveState(name);
      if (reason === 'tick') scheduleTick(name, cfg.tickMinutes * 60000); else scheduleNext(name, cfg.retry);
      console.log(`[AgentHeartbeat] run blocked: name=${name} circuit ${verdict.action} (cooldown until ${st.breakerOpenedAt})`);
      return { status: 'circuit_open' };
    }
  }
  if (!force && !inActive(agent)) { console.log(`[AgentHeartbeat] run skipped: ${name} outside active hours (${agent.activeHours?.start}-${agent.activeHours?.end})`); if (reason === 'tick') scheduleTick(name, cfg.tickMinutes * 60000); else scheduleNext(name, 0); return { status: 'outside_active' }; }
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant'); if (!assistant) throw new Error('AgentAssistant service unavailable');
  const runId = requestedRunId || `hb-${Date.now()}-${hash(name).slice(0, 6)}`, started = Date.now(); running.add(name); let release;
  const state = stateFor(name); state.lastRunAt = new Date(started).toISOString();
  try {
    await fsp.mkdir(cfg.stateDir, { recursive: true }); const lock = path.join(cfg.stateDir, `.${name}.run.lock`); await fsp.appendFile(lock, ''); release = await lockfile.lock(lock, { retries: 0, stale: cfg.maxRun * 1000, realpath: false });
    // 批6-D 悄悄话沉淀：tick 内优先检查缓冲，独立于主动消息投递，失败不阻断心跳
    try { await flushWhisperSediment(name); } catch (flushErr) { console.error(`[AgentHeartbeat] flushWhisperSediment failed (non-fatal):`, flushErr); }
    if (state.pendingDelivery?.message) {
      try {
        // 批5-D：重试与正常投递同路径（话题注入），不再降级成通知条
        await pushProactive(name, state.pendingDelivery.message, { scenario: state.pendingDelivery.scenario, runId: state.pendingDelivery.runId });
        recordProactiveLog(name, { runId: state.pendingDelivery.runId, scenario: state.pendingDelivery.scenario, message: state.pendingDelivery.message });
      } catch (error) {
        error.deliveryFailure = true;
        throw error;
      }
      state.lastNotificationHash = state.pendingDelivery.hash;
      state.lastNotificationAt = new Date().toISOString();
      state.lastSummary = state.pendingDelivery.message;
      state.pendingDelivery = null;
      state.lastStatus = 'notified';
      state.consecutiveFailures = 0;
      state.lastError = null;
      stClosed();
    } else {
      // 事件驱动：评估命中哪类主动场景；未命中则静默（心跳本分就是不在不该打扰时打扰）
      // 手动触发（force=true）强制走 spontaneous，保证立即巡检必有输出。
      const event = evaluateEvents({ name, state, now: Date.now(), force });
      if (!event.scenario) {
        state.lastStatus = 'ok_noop';
        state.lastSummary = '';
        state.lastError = null;
        stClosed();
      } else {
        const { scenario, reason, context } = event;
        const result = await deliverProactive({ name, scenario, context, runId });
        const text = result.text;
        state.lastSummary = text;
        if (isOkNoop(text)) {
          state.lastStatus = 'ok_noop';
          state.lastError = null;
          stClosed();
        } else if (state.lastNotificationHash === hash(text)) {
          state.lastStatus = 'deduped';
          state.lastError = null;
          stClosed();
        } else {
          const message = trim(text, cfg.maxNotification);
          try {
            await pushProactive(name, message, { scenario, runId });
          } catch (error) {
            state.pendingDelivery = { message, hash: hash(text), scenario, runId, failedAt: new Date().toISOString() };
            error.deliveryFailure = true;
            throw error;
          }
          recordProactiveLog(name, { runId, scenario, message });
          const now = Date.now();
          state.lastNotificationHash = hash(text);
          state.lastNotificationAt = new Date(now).toISOString();
          state.lastProactiveAt = now;
          // 冷却键与 tryFire 的 coolKey 映射一致：mood_bright 写 mood_shift（共享冷却池）
          const firedKey = scenario === 'mood_bright' ? 'mood_shift' : scenario;
          state.lastScenarioFiredAt = { ...(state.lastScenarioFiredAt || {}), [firedKey]: now };
          if (scenario === 'reply_followup' && state.replyThreads?.[name]) {
            state.replyThreads[name].followUpSent = true;
          }
          const today = new Date(now).toDateString();
          if (state.proactiveDay !== today) { state.proactiveDay = today; state.proactiveCountToday = 0; }
          state.proactiveCountToday = (state.proactiveCountToday || 0) + 1;
          state.pendingDelivery = null;
          state.lastStatus = 'notified';
          state.consecutiveFailures = 0;
          state.lastError = null;
          stClosed();
        }
      }
    }
  } catch (e) {
    state.lastStatus = e.code === 'ELOCKED' ? 'skipped_busy' : (e.deliveryFailure ? 'delivery_failed' : 'failed'); state.lastError = String(e.message || e).slice(0, 500);
    if (!state.breakerState) state.breakerState = 'closed';
    if (state.breakerState === 'half_open') {
      // 半开探针失败（投递失败也算探针失败）→ 回 open，冷却重计；失败计数保留（半开态已是 open 的上限证据）。skip_busy 是锁竞争非服务故障，不理会。
      if (state.lastStatus !== 'skipped_busy') {
        state.breakerState = 'open'; state.breakerOpenedAt = new Date().toISOString(); state.breakerHalfOpenAt = null;
        console.log(`[AgentHeartbeat] half-open probe failed → OPEN: name=${name} status=${state.lastStatus}`);
      }
    } else if (state.lastStatus === 'failed') {
      // closed 态：仅"生成/执行失败"递增计数；delivery_failed(客户端不在线/通道断) 与 skipped_busy 不计——外部瞬时原因不该熔断心跳
      state.consecutiveFailures++;
      if (state.consecutiveFailures >= cfg.maxFailures) { state.breakerState = 'open'; state.breakerOpenedAt = new Date().toISOString(); state.breakerHalfOpenAt = null; console.log(`[AgentHeartbeat] circuit breaker OPEN: name=${name} failures=${state.consecutiveFailures} err=${state.lastError}`); }
    }
  }
  finally {
    const finished = Date.now(); state.runs = [{ runId, startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(), status: state.lastStatus, reason, durationMs: finished - started, summary: state.lastSummary, notificationSent: state.lastStatus === 'notified', error: state.lastError }, ...(state.runs || [])].slice(0, cfg.history); if (reason !== 'tick') { const failed = state.lastStatus === 'failed' || state.lastStatus === 'delivery_failed'; const baseMinutes = cfg.agents[name]?.intervalMinutes || cfg.interval; const delay = failed ? cfg.retry * Math.pow(2, Math.max(0, state.consecutiveFailures - 1)) : moodGatedInterval(name, baseMinutes); state.nextDueAt = new Date(Date.now() + delay * 60000).toISOString(); } await saveState(name); running.delete(name); if (release) await release().catch(() => {});
    if (cfg.agents[name]?.enabled) {
      if (state.breakerState === 'closed') {
        if (reason === 'tick') { scheduleTick(name, cfg.tickMinutes * 60000); } else { schedule(name, new Date(state.nextDueAt).getTime() - Date.now()); scheduleTick(name, cfg.tickMinutes * 60000); }
      } else {
        // 熔断中：只保 tick 探针（冷却后由门控转 half_open 试探自愈），不排 interval、不断链装死
        scheduleTick(name, Math.max(cfg.breakerCooldown, cfg.tickMinutes) * 60000);
      }
    }
  }
  return { runId, status: state.lastStatus };
}
async function reloadConfig() { for (const t of timers.values()) clearTimeout(t); timers.clear(); for (const t of tickTimers.values()) clearTimeout(t); tickTimers.clear(); readPluginConfig(); for (const name of Object.keys(cfg.agents)) { await loadState(name); const s = stateFor(name); const due = s.nextDueAt ? new Date(s.nextDueAt).getTime() : 0; schedule(name, due ? Math.max(0, due - Date.now()) : cfg.tickMinutes * 60000); scheduleTick(name, cfg.tickMinutes * 60000); } return getStatus(); }
function getStatus() { return { enabled: cfg.enabled, agents: Object.keys(cfg.agents).map(name => ({ name, config: cfg.agents[name], ...stateFor(name), running: running.has(name) })) }; }
async function initialize(config = {}, dependencies = {}) { deps = dependencies; injectedConfig = config; await reloadConfig();
  // 诊断日志：让初始化结果可见（此前静默，导致无法判断心跳是否挂载）
  const agentSummary = Object.keys(cfg.agents).map(n => {
    const s = stateFor(n); const a = cfg.agents[n];
    return `${n}(enabled=${a?.enabled}, interval=${a?.intervalMinutes}min, breaker=${s.breakerState || 'closed'}, nextDue=${s.nextDueAt || 'none'})`;
  });
  console.log(`[AgentHeartbeat] initialized: globalEnabled=${cfg.enabled}, agents=[${agentSummary.join('; ')}]`);
  if (!cfg.enabled) console.warn('[AgentHeartbeat] ⚠️ 全局开关未启用（HEARTBEAT_ENABLED 非 true）——定时器不会挂载，心跳永不执行。');
}
async function shutdown() { stopping = true; for (const t of timers.values()) clearTimeout(t); timers.clear(); for (const t of tickTimers.values()) clearTimeout(t); tickTimers.clear(); while (running.size) await new Promise(r => setTimeout(r, 50)); for (const n of states.keys()) await saveState(n); }
async function processToolCall(args = {}) { const command = String(args.command || args.action || 'status').toLowerCase(); const name = args.agentName || args.agent_name; if (command === 'status') return getStatus(); if (command === 'reload') return reloadConfig(); if (command === 'scenario' || command === 'get_scenario') return getScenarioConfig(); if (command === 'set_scenario') return setScenarioConfig(args.patch || args.config || {}); if (!name || !cfg.agents[name]) throw new Error('Unknown agent'); if (command === 'trigger') return run(name, args.reason || 'manual', true); if (command === 'enable' || command === 'disable') { const config = getConfig(); config.agents[name].enabled = command === 'enable'; await atomicWrite(path.join(ROOT, 'config.json'), config); await reloadConfig(); if (command === 'enable') { const s = stateFor(name); resetBreaker(s); await saveState(name); scheduleNext(name, cfg.agents[name].intervalMinutes); } return getStatus().agents.find(a => a.name === name); } throw new Error(`Unknown command: ${command}`); }
function triggerAsync(name, reason = 'manual', force = true) { if (running.has(name) || queued.has(name)) return null; const runId = `hb-${Date.now()}-${hash(name).slice(0, 6)}`; queued.add(name); setImmediate(() => run(name, reason, force, runId).catch(() => { queued.delete(name); })); return runId; }
function getConfig() { return { version: 1, agents: JSON.parse(JSON.stringify(cfg.agents)) }; }
async function writeConfig(value) {
  const agents = {};
  const known = knownAssistantNames();
  for (const [name, raw] of Object.entries(value?.agents || {})) {
    if (!isValidAgentName(name)) throw new Error(`Invalid agent name: ${name}`);
    if (!known.has(name)) throw new Error(`Unknown AgentAssistant agent: ${name}`);
    if (!Number.isFinite(Number(raw.intervalMinutes)) || Number(raw.intervalMinutes) < 5 || Number(raw.intervalMinutes) > 1440) throw new Error(`Invalid intervalMinutes for ${name}`);
    if (!validTime(raw.activeHours?.start) || !validTime(raw.activeHours?.end)) throw new Error(`Invalid active hours for ${name}`);
    try { new Intl.DateTimeFormat('en', { timeZone: raw.activeHours.timezone }).format(); } catch (_) { throw new Error(`Invalid timezone for ${name}`); }
    const item = normalizeAgent(raw, name);
    for (const tool of item.allowedTools) if (!deps.pluginManager?.getPlugin(tool)) throw new Error(`Unknown tool: ${tool}`);
    agents[name] = item;
  }
  await atomicWrite(path.join(ROOT, 'config.json'), { version: 1, agents });
  return reloadConfig();
}

/** 可通过管理端调参的事件引擎配置键（对应 config.env 的 HEARTBEAT_* 段）。 */
const SCENARIO_ENV_KEYS = {
  proactiveEnabled: 'HEARTBEAT_PROACTIVE_ENABLED',
  tickMinutes: 'HEARTBEAT_TICK_MINUTES',
  idleEnabled: 'HEARTBEAT_IDLE_ENABLED',
  idleThreshold: 'HEARTBEAT_IDLE_THRESHOLD_MINUTES',
  idleCooldown: 'HEARTBEAT_IDLE_COOLDOWN_MINUTES',
  timeNodeEnabled: 'HEARTBEAT_TIMENODE_ENABLED',
  timeNodes: 'HEARTBEAT_TIMENODES',
  moodShiftEnabled: 'HEARTBEAT_MOODSHIFT_ENABLED',
  moodShiftCooldown: 'HEARTBEAT_MOODSHIFT_COOLDOWN_MINUTES',
  spontaneousEnabled: 'HEARTBEAT_SPONTANEOUS_ENABLED',
  spontaneousInterval: 'HEARTBEAT_SPONTANEOUS_INTERVAL_MINUTES',
  maxProactivePerDay: 'HEARTBEAT_MAX_PROACTIVE_PER_DAY',
  minProactiveGap: 'HEARTBEAT_MIN_PROACTIVE_GAP_MINUTES',
  replyFollowUpEnabled: 'HEARTBEAT_REPLY_FOLLOWUP_ENABLED',
  replyFollowUpMinutes: 'HEARTBEAT_REPLY_FOLLOWUP_MINUTES',
  replyFollowUpCooldown: 'HEARTBEAT_REPLY_FOLLOWUP_COOLDOWN_MINUTES',
  moodBrightEnabled: 'HEARTBEAT_MOODBRIGHT_ENABLED',
  memoryFolder: 'HEARTBEAT_MEMORY_FOLDER',
  memoryBudgetMs: 'HEARTBEAT_MEMORY_BUDGET_MS',
};
const ENV_TO_SCENARIO = Object.fromEntries(Object.entries(SCENARIO_ENV_KEYS).map(([k, v]) => [v, k]));
function boolFromEnv(v, fallback) { return String(v ?? '').toLowerCase() === 'true' ? true : String(v ?? '').toLowerCase() === 'false' ? false : fallback; }
function numFromEnv(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }

/** 读取事件引擎可调配置（当前 cfg 生效值）。 */
function getScenarioConfig() {
  return {
    proactiveEnabled: cfg.proactiveEnabled,
    tickMinutes: cfg.tickMinutes,
    idleEnabled: cfg.idleEnabled,
    idleThreshold: cfg.idleThreshold,
    idleCooldown: cfg.idleCooldown,
    timeNodeEnabled: cfg.timeNodeEnabled,
    timeNodes: cfg.timeNodes,
    moodShiftEnabled: cfg.moodShiftEnabled,
    moodShiftCooldown: cfg.moodShiftCooldown,
    spontaneousEnabled: cfg.spontaneousEnabled,
    spontaneousInterval: cfg.spontaneousInterval,
    maxProactivePerDay: cfg.maxProactivePerDay,
    minProactiveGap: cfg.minProactiveGap,
    replyFollowUpEnabled: cfg.replyFollowUpEnabled,
    replyFollowUpMinutes: cfg.replyFollowUpMinutes,
    replyFollowUpCooldown: cfg.replyFollowUpCooldown,
    moodBrightEnabled: cfg.moodBrightEnabled,
    memoryFolder: cfg.memoryFolder,
    memoryBudgetMs: cfg.memoryBudgetMs,
  };
}

/**
 * 更新事件引擎调参（写插件级 config.env，原子，保留注释与其他键）。
 * @param {object} patch 形如 { proactiveEnabled: true, idleThreshold: 120, ... }
 * @returns {Promise<object>} 生效后的 getScenarioConfig()
 */
async function setScenarioConfig(patch = {}) {
  if (!patch || typeof patch !== 'object') throw new Error('Invalid scenario config patch');
  const envFile = path.join(ROOT, 'config.env');
  let existing = '';
  try { existing = await fsp.readFile(envFile, 'utf8'); } catch (_) { existing = ''; }
  const lines = existing.split(/\r?\n/);
  const out = [];
  const pending = new Map();
  for (const [k, v] of Object.entries(SCENARIO_ENV_KEYS)) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) pending.set(v, patch[k]);
  }
  const applied = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    const idx = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || idx <= 0) { out.push(line); continue; }
    const key = trimmed.slice(0, idx).trim();
    if (pending.has(key)) {
      const v = pending.get(key);
      out.push(`${key}=${typeof v === 'boolean' ? String(v) : v}`);
      applied.add(key);
    } else {
      out.push(line);
    }
  }
  for (const [key, v] of pending) {
    if (!applied.has(key)) out.push(`${key}=${typeof v === 'boolean' ? String(v) : v}`);
  }
  const tmp = `${envFile}.tmp-${process.pid}`;
  await fsp.mkdir(path.dirname(envFile), { recursive: true });
  await fsp.writeFile(tmp, out.join('\n') + '\n', 'utf8');
  await fsp.rename(tmp, envFile);
  // 把补丁同步进 injectedConfig（插件级 config.env 的注入源），reloadConfig 即读到新值；
  // 不依赖 pluginManager 的重新加载时机。
  for (const [k, v] of pending) injectedConfig[k] = typeof v === 'boolean' ? String(v) : v;
  await reloadConfig();
  return getScenarioConfig();
}
module.exports = {
  initialize, shutdown, processToolCall,
  triggerNow: (n, r) => run(n, r || 'manual', true), triggerAsync,
  isRunning: n => running.has(n) || queued.has(n),
  getStatus, getAgentStatus: n => getStatus().agents.find(a => a.name === n) || null,
  listRuns: (n, limit = 100) => (stateFor(n).runs || []).slice(0, limit),
  reloadConfig, getConfig, writeConfig,
  listAvailableAgents, ensureAgent, isValidAgentName,
  pushProactive,
  getPendingSince, onProactiveReply,
  getScenarioConfig, setScenarioConfig,
  appendWhisperTranscript,
  _test: { normalizeAgent, inActive, nextActive, isValidAgentName, isOkNoop, moodBriefForAgent, moodGatedInterval, pushToFrontend, pushProactive, evaluateEvents, buildScenarioPrompt, parseTimeNodes, minutesAgoLabel, openHerSnapshotFull, shadowFor, recordProactiveLog, getPendingSince, nextProactiveSeq, onProactiveReply, fetchMemoryBlock, evaluateBreaker, resetBreaker, run,
    // 测试隔离床：清空跨测试共享的单例状态，避免环境污染导致 mock 断言串味
    resetTestHarness: () => { states.clear(); running.clear(); queued.clear(); for (const t of timers.values()) clearTimeout(t); timers.clear(); for (const t of tickTimers.values()) clearTimeout(t); tickTimers.clear(); stopping = false; },
    setStateForTest: (name, state) => { states.set(name, state); }, getStateForTest: name => states.get(name) || null, setCfgForTest: patch => { Object.assign(cfg, patch || {}); }, setDepsForTest: d => { deps = d || {}; } }
};
