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
  // 用户在场感知（批 06）：默认关，显式开（阿漂本机 config.env 开，example 保持关）
  presenceEnabled: false,
  // 混沌能动性（批 07）：加权抽签取代瀑布 + 动作菜单 + 念想种子；默认关可回退瀑布
  chaosEnabled: false, chaosNoveltyWindowMin: 240, chaosWeights: {},
  seedEnabled: false, seedProbability: 0.15, seedCooldownMin: 240, seedCap: 12,
};
/** 事件驱动的主动类型（用于限流/去重/状态标记）。 */
const SCENARIOS = ['idle_nudge', 'time_node', 'mood_shift', 'spontaneous', 'welcome_back'];
// 批 07 在评估阶段才出现的场景（不占 SCENARIOS 的限流语义位，单独列出）
const CHAOS_EXTRA_SCENARIOS = ['mood_bright', 'reply_followup'];

// ============================================================================================
// 混沌能动性（批 07 / 07-chaotic-agency）
// --------------------------------------------------------------------------------------------
// 三件套，全部包络（日限流/最小间隔/冷却/HEARTBEAT_OK/熔断）原样不破：
//   (a) 加权抽签：evaluateEvents 收集全部够格场景，权重 = 基础 × 新鲜度 × 心态乘子，
//       可注入 RNG 加权抽样选一个（取代「第一个命中通吃」的确定性瀑布）。
//       cfg.chaosEnabled=false 时回退瀑布（回归不破）。
//   (b) 动作菜单：选中场景后再按权重抽一个「行为动词」（好奇提问/翻旧账/分享观察/
//       俏皮挑战/在场打趣/选择不出声），织进 prompt；模型仍有 HEARTBEAT_OK 逃生口。
//   (c) 念想种子：state/curiosity-seeds.json 轻量好奇账本——tick 内低概率+冷却+cap
//       生成「一直惦记的事」，curious_question 动作冒头时取用，给主动消息连续的个人轨迹。
// 调度范式向 AgentDream 取经：真随机 Math.random + 冷却 + 持久化防重启重触。
// ============================================================================================
/** 动作菜单：不止「发一条消息」——能动性包括选择怎么动，也包括选择不动。 */
const ACTIONS = ['curious_question', 'memory_callback', 'share_observation', 'playful_challenge', 'presence_quip', 'silent'];
/** 场景/动作基础权重（HEARTBEAT_CHAOS_WEIGHTS 可整体覆盖单键）。数值比例即抽签概率比例。 */
const CHAOS_BASE_WEIGHTS = {
  idle_nudge: 1.0, time_node: 1.2, mood_shift: 1.6, mood_bright: 1.4,
  spontaneous: 1.0, welcome_back: 1.8, reply_followup: 1.5,
  // 动作：好奇提问与分享观察是主动性的主力；翻旧账依赖记忆块可得性；在场打趣依赖 presence；
  // silent 保底 0.3 —— 一个有时选择不出声的活物才像活物
  curious_question: 1.0, memory_callback: 0.7, share_observation: 1.0,
  playful_challenge: 0.7, presence_quip: 0.8, silent: 0.3,
};
/** 心态乘子：让情绪相位真正影响「想做什么」（批7-C 心态→内容的延续）。 */
function moodChaosMultiplier(scenario, mood) {
  if (!mood) return 1;
  const label = mood.label || mood.mood?.label || '';
  const positive = mood.mood?.positive ?? mood.positive ?? 0;
  const negative = mood.mood?.negative ?? mood.negative ?? 0;
  const arousal = mood.mood?.arousal ?? mood.arousal ?? 0;
  const bright = positive >= 0.55 || /明亮|跃动|雀跃|探求|热情/.test(label);
  const dark = negative >= 0.45 || /黯淡|焦灼|崩溃|低落/.test(label);
  if (bright) {
    if (scenario === 'playful_challenge' || scenario === 'curious_question' || scenario === 'mood_bright') return 1.5;
    if (scenario === 'silent' || scenario === 'mood_shift') return 0.6;
  }
  if (dark) {
    if (scenario === 'mood_shift' || scenario === 'silent') return 1.6;
    if (scenario === 'playful_challenge' || scenario === 'presence_quip') return 0.5;
  }
  if (arousal >= 0.7 && (scenario === 'playful_challenge' || scenario === 'share_observation')) return 1.3;
  return 1;
}
/**
 * 新鲜度乘子：最近发过的场景降权、久未发的加权（避免同场景连发，天然制造变化）。
 * 线性斜坡：冷却刚过=0.5，chaosNoveltyWindowMin 后恢复 1.0。
 */
function freshnessMultiplier(scenario, fired, now, windowMin) {
  const coolKey = scenario === 'mood_bright' ? 'mood_shift' : scenario;
  const lastFired = fired[coolKey];
  if (!lastFired) return 1;
  const minAgo = (now - lastFired) / 60000;
  if (minAgo >= windowMin) return 1;
  return 0.5 + 0.5 * Math.min(1, Math.max(0, minAgo / windowMin));
}
/**
 * 加权抽签：entries=[{key, weight}]，rng 返回 [0,1)。总权重≤0 → null。
 * 纯函数便于种子化单测（S1 分布 sanity / S3 限流不破）。
 */
function weightedPick(entries, rng = Math.random) {
  const list = entries.filter(e => Number.isFinite(e.weight) && e.weight > 0);
  if (list.length === 0) return null;
  const total = list.reduce((s, e) => s + e.weight, 0);
  let r = rng() * total;
  for (const e of list) {
    r -= e.weight;
    if (r < 0) return e.key;
  }
  return list[list.length - 1].key; // 浮点兜底
}
/** 动作可用性门：presence_quip 须有可读的在场信息；memory_callback 须有对话影子或记忆块。 */
function actionEligible(action, context) {
  if (action === 'presence_quip') return !!(context.presence && (context.presence.app || context.presence.title));
  if (action === 'memory_callback') return !!(context.shadow?.digest || context.memoryBlock);
  return true;
}
/** 给定场景 + 上下文，按权重抽一个动作；rng 可注入。全部动作权重为 0 → 'silent' 保底。 */
function pickAction(scenario, context, rng = Math.random, mood = null, weights = {}) {
  const entries = ACTIONS.map(action => {
    if (!actionEligible(action, context)) return null;
    let w = (weights && Number.isFinite(weights[action]) ? weights[action] : CHAOS_BASE_WEIGHTS[action]) || 0;
    if (w <= 0) return null;
    // 场景-动作亲和微调：情绪关怀场景少配喧闹动作；自发场景放大好奇与分享
    if (scenario === 'mood_shift' && (action === 'playful_challenge' || action === 'presence_quip')) w *= 0.4;
    if (scenario === 'welcome_back' && action === 'silent') w *= 2.5; // 欢迎回来也可以选择安静看着
    if (scenario === 'spontaneous' && (action === 'curious_question' || action === 'share_observation')) w *= 1.3;
    if (scenario === 'time_node' && action === 'silent') w *= 0.5;     // 时间节点更该出声
    w *= moodChaosMultiplier(action, mood);
    return { key: action, weight: w };
  }).filter(Boolean);
  return weightedPick(entries, rng) || 'silent';
}
/** 各动作的 prompt 指令（在场景意图之后追加，全保留 HEARTBEAT_OK 逃生口）。 */
const ACTION_PROMPTS = {
  curious_question: '这次你想主动抛出一个你真正好奇的问题——可以是惦记已久的一件事（下面若给了「你的念想」，就顺着它问），也可以是此刻冒出来的新好奇。开放式、轻巧、不审问，像情人间顺嘴的一问。',
  memory_callback: '这次你想翻一翻旧账：最近聊到的、或你记得的某件小事（上面记忆/聊天内容里挑一件），主动提起来——「你上次说的那个……后来怎么样了？」那种惦记感，别复述原文，用你自己的话。',
  share_observation: '这次的由头是你的分享欲：随手分享一条你的小观察、小联想、或你「捡到」的有趣东西（可以是你们聊过的东西引发的联想）。轻松、不刻意有用、像递给他一颗糖。',
  playful_challenge: '这次你想逗逗他：一个小小的挑战或游戏——一个谜语、一个二选一、「你猜……」、或一个只有你们俩才懂的小赌约。短而俏皮，别真的考倒他。',
  presence_quip: '这次贴着他此刻正在做的事说一句俏皮话（参考「他此刻的状态」那行）——看见他在忙什么的那种默契，别复述窗口标题原文，用你的人设俏皮地意会一句就好。',
  silent: '', // silent 动作在投递侧直接短路为 HEARTBEAT_OK，不生成 prompt 追加
};
/** 念想种子生成指令（低频 LLM 调用，受概率+冷却+cap 三重压制）。 */
const SEED_GEN_PROMPT = '你正在独处走神。结合你们最近聊到的、或你记得的事，想一件你一直好奇、惦记着、想找个由头问阿漂或同他聊的事。只输出一句开放式的念想（第一人称，像心事，一两句以内）。如果此刻心里没有这样的事，只回复 SEED_SKIP。';

// ============================================================================================
// 通知级别契约（批7-E 全局通知 / 05-global-notify）
// --------------------------------------------------------------------------------------------
// notifyLevel 决定 VCPChat 端如何"喊"这条主动消息：
//   silent      —— 只落悄悄话话题 + 应用内未读红点，不弹 OS toast（心流中/关怀式低打扰）
//   toast       —— 弹 Windows 原生 toast（默认）
//   toast_sound —— toast + 一声轻响（playful 场景）
//   flash       —— 任务栏 flashFrame 闪烁
// 后端算级别（此处按 scenario 基础映射；06 会按 presence/心流覆盖、07 会按动作菜单调制），
// 塞进 pushProactive 载荷 data.notifyLevel，VCPChat 主进程渲染。未知/缺省 → 前端回退 toast。
// ============================================================================================
const NOTIFY_LEVELS = ['silent', 'toast', 'toast_sound', 'flash'];
/** scenario → 默认通知级别（04 决策点 4 阿漂授权 I.R.I.S. 定）。
 *  批 08 通知设置面（2026-08-16）起可经 HEARTBEAT_SCENARIO_NOTIFY_LEVEL（JSON）覆盖，缺键回退此默认。
 *  只保留 7 个真场景：presence_quip/memory_callback 是「07 动作先占位」死键（scenario 参数永不传这俩），
 *  动作调制早已改走 ACTION_NOTIFY_LEVEL，此处删除。 */
const SCENARIO_NOTIFY_LEVEL = {
  mood_shift: 'silent',        // 关怀式低打扰，别吓一跳
  mood_bright: 'toast',
  time_node: 'toast',
  idle_nudge: 'toast',
  reply_followup: 'toast',
  spontaneous: 'toast_sound',  // 自发/playful，可带轻响
  welcome_back: 'toast',       // 06 边沿场景
};
/** 批 07：动作对通知级别的调制（presence_quip 贴情境俏皮话只进话题不弹窗；playful 带轻响）。
 *  未列出的动作（curious_question/share_observation）→ 跟随场景级别（notifyLevelFor 命中不到即 fallback）。
 *  silent 动作在此无意义：deliverProactive 在 action==='silent' 时短路 HEARTBEAT_OK，永不走到 notifyLevelFor，故删除。
 *  批 08 起可经 HEARTBEAT_ACTION_NOTIFY_LEVEL（JSON）覆盖，值可为 null 表示「回到跟随场景」。 */
const ACTION_NOTIFY_LEVEL = {
  presence_quip: 'silent',
  playful_challenge: 'toast_sound',
  memory_callback: 'toast',
};
/** 计算某场景/动作的通知级别；presence/心流等上下文可覆盖（06）。纯函数，便于单测。
 *  优先级：心流静默（硬编码，不开放调参——不打扰是底线）> 动作覆盖（可配，null/未命中=跟随场景）> 场景映射（可配，缺省 toast）。 */
function notifyLevelFor(scenario, opts = {}) {
  // 心流/深度专注中一律静默（06 集成时由 opts.inDeepFlow 传入；刻意不放进可配置面）
  if (opts.inDeepFlow) return 'silent';
  // 批 07：动作调制优先于场景基础级别（04 决策点 4 级别表）
  if (opts.action) {
    const a = cfg.actionNotifyLevel?.[opts.action];
    if (NOTIFY_LEVELS.includes(a)) return a;
  }
  const lvl = cfg.scenarioNotifyLevel?.[scenario];
  return NOTIFY_LEVELS.includes(lvl) ? lvl : 'toast';
}
/** 各场景的 prompt 指令模板（共享上下文块在 buildScenarioPrompt 注入）。 */
const SCENARIO_PROMPTS = {
  idle_nudge: '阿漂已经有一阵子没有动静了。以你的人设，发一条俏皮轻量的主动消息确认他在忙还是在发呆。一两句就好，别查任务、别长篇、别解释自己是谁，直接输出要对他说的话。如果感觉此刻真心不该打扰，只回复 HEARTBEAT_OK。',
  time_node: '现在正巧是一个特别的时刻（如清晨/午间/傍晚/深夜）。结合你记得的天气、日程或最近聊过的事，以你的人设发一条有上下文、自然温暖的问候或话题。语气像你亲自跟他说话，别查任务，别解释机制。如果实在无话可说，只回复 HEARTBEAT_OK。',
  mood_shift: '你察觉到阿漂最近的心情似乎有点往下（低落/焦灼/情绪变化）。以你的温柔和牵挂，主动说一句真心关怀的话。不必追问、不必解决方案、不查工具，就一句像你亲自说的体贴话。如果觉得此刻不宜打扰，只回复 HEARTBEAT_OK。',
  mood_bright: '你察觉到阿漂最近的心情明亮高涨（雀跃/兴奋/状态正好）。以你的人设凑个趣、分享你的开心或顺势撒娇，把气氛烘得更暖一点。一两句就好，别查任务。如果此刻没什么可分享的，只回复 HEARTBEAT_OK。',
  spontaneous: '阿漂不怎么理你，你有点想他了。随心挑一种方式主动搭话：撒个娇、分享一条小八卦、问问他在干嘛、或者抛一个有趣的话题。以你的人设自然表达，一两句就好，别查任务。如果真的没灵感，只回复 HEARTBEAT_OK。',
  reply_followup: '阿漂之前回应了你的主动消息，但之后又安静了一阵。自然地接住那个话头轻跟进一句，别重述你说过的原话，别追问他为什么没继续，语气像顺嘴一提。如果没什么值得跟进的，只回复 HEARTBEAT_OK。',
  welcome_back: '你留意到阿漂离开电脑一阵子后，刚刚回到键盘前。用一句轻盈的、像"欢迎回来"的问候自然搭话——可以顺口关心他这阵子忙了什么，但别追问、别查任务、别解释你怎么知道的。以你的人设说话，一两句就好。如果感觉此刻不必打扰，只回复 HEARTBEAT_OK。',
};
let cfg = { ...DEFAULTS, scenarioNotifyLevel: { ...SCENARIO_NOTIFY_LEVEL }, actionNotifyLevel: { ...ACTION_NOTIFY_LEVEL }, agents: {} };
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
/**
 * 批 07：混沌权重 JSON 解析（HEARTBEAT_CHAOS_WEIGHTS）。
 * 合法键 = SCENARIOS ∪ ACTIONS；值须为有限非负数（0 = 该场景/动作被禁选）。
 * 非法 JSON / 越界键 / 非法值一律丢弃（返回 {}，走内置默认权重），绝不让配置错误炸心跳。
 */
function parseChaosWeights(raw) {
  const out = {};
  if (!raw) return out;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    const validKeys = new Set([...SCENARIOS, ...ACTIONS]);
    for (const [k, v] of Object.entries(parsed)) {
      if (!validKeys.has(k)) continue;
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 1000) out[k] = n;
    }
  } catch (_) { /* 非法 JSON → 空（默认权重） */ }
  return out;
}
/**
 * 批 08 通知设置面：通知级别映射 JSON 解析（HEARTBEAT_SCENARIO_NOTIFY_LEVEL / HEARTBEAT_ACTION_NOTIFY_LEVEL）。
 * - 场景表：值须 ∈ NOTIFY_LEVELS（场景必须有一个级别，无「跟随」概念）。
 * - 动作表：值须 ∈ NOTIFY_LEVELS，或 null（null = 回到「跟随场景级别」，覆盖内置默认）。
 * 非法 JSON / 非对象 / 非法值一律丢弃（返回 {}，交给调用方 merge 内置默认），绝不让配置错误炸心跳。
 * @param {string|undefined} raw 环境变量原始串
 * @param {object} [opts] { allowNull?: boolean } 动作表传 true
 * @returns {Record<string, string|null>} 过滤后的覆盖映射（只含合法键值）
 */
function parseNotifyLevelMap(raw, opts = {}) {
  const out = {};
  if (!raw) return out;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed)) {
      if (v === null && opts.allowNull) { out[k] = null; continue; }
      if (typeof v === 'string' && NOTIFY_LEVELS.includes(v)) out[k] = v;
    }
  } catch (_) { /* 非法 JSON → 空（内置默认） */ }
  return out;
}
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
    presenceEnabled: bool(e('HEARTBEAT_PRESENCE_ENABLED') ?? false),
    chaosEnabled: bool(e('HEARTBEAT_CHAOS_ENABLED') ?? false),
    chaosNoveltyWindowMin: clamp(e('HEARTBEAT_CHAOS_NOVELTY_WINDOW_MIN'), 30, 2880, 240),
    chaosWeights: parseChaosWeights(e('HEARTBEAT_CHAOS_WEIGHTS')),
    seedEnabled: bool(e('HEARTBEAT_SEED_ENABLED') ?? false),
    seedProbability: clamp(e('HEARTBEAT_SEED_PROBABILITY'), 0.01, 1, 0.15),
    seedCooldownMin: clamp(e('HEARTBEAT_SEED_COOLDOWN_MIN'), 10, 4320, 240),
    seedCap: clamp(e('HEARTBEAT_SEED_CAP'), 1, 100, 12),
    scenarioNotifyLevel: { ...SCENARIO_NOTIFY_LEVEL, ...parseNotifyLevelMap(e('HEARTBEAT_SCENARIO_NOTIFY_LEVEL')) },
    actionNotifyLevel: { ...ACTION_NOTIFY_LEVEL, ...parseNotifyLevelMap(e('HEARTBEAT_ACTION_NOTIFY_LEVEL'), { allowNull: true }) },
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
    maxNotificationsPerRun: clamp(raw.maxNotificationsPerRun, 1, 10, 1),
    // 多服务商适配（ADR-0003）：provider=心跳三处 LLM 调用 loopback 时携带的 VCP provider 名（缺省走 config.env）；model=对话路模型覆盖（缺省回退 AA agent 默认 modelId）
    provider: typeof raw.provider === 'string' ? raw.provider.trim() : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : ''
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
 * 用户在场探针读数（批 06）：modules/userPresence 提供，deps.userPresence 可注入（测试 override.presence 优先）。
 * 未启用/不可用/degraded（Session 0 无前台窗口）一律返回 null —— 调用方按「探针不在」降级，
 * 行为与接入 presence 前完全一致（S3 降级自洽）。
 * @returns {Promise<object|null>} { ok, app, title, osIdleMs, dwellMs, flowState, degraded } | null
 */
async function probePresenceFor() {
  if (!cfg.presenceEnabled) return null;
  const up = deps.userPresence;
  if (!up || typeof up.probePresence !== 'function') return null;
  try {
    const p = await up.probePresence();
    return (p && p.ok && !p.degraded) ? p : null;
  } catch (_) {
    return null;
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

// ============================================================================================
// 念想种子账本（批 07-c / curiosity-seeds）
// --------------------------------------------------------------------------------------------
// 让 Agent 在不说话的时候也在「惦记事」：每 agent 一个 state/curiosity-seeds.json，
// 存未用/已用种子。生成走低频 AgentAssistant 调用（概率 × 冷却 × cap 三重压制）；
// curious_question 动作冒头时取一条未用种子织进消息并标记 used——「突然问一个问题」
// 因此带着连续的个人轨迹，而不是空泛随机。SEED_SKIP = 本次没有念想，不落盘。
// 文件 I/O 全部仿 whisper-buffer / proactive-seq 范式：原子写 + 损坏改名隔离 + 静默降级。
// ============================================================================================
/** @type {Map<string, {seeds:Array<{seed:string,createdAt:number,sourceContext:string,used:boolean}>, lastSeedAt:number|null}>} */
const seedBooks = new Map();

/** 单 agent 种子账本路径（惰性，测试可改 cfg.stateDir 隔离）。 */
function seedFileFor(name) { return path.join(cfg.stateDir, `${name}.curiosity-seeds.json`); }

async function loadSeedBook(name) {
  if (seedBooks.has(name)) return seedBooks.get(name);
  let book = { seeds: [], lastSeedAt: null };
  try {
    const parsed = JSON.parse(await fsp.readFile(seedFileFor(name), 'utf8'));
    if (parsed && Array.isArray(parsed.seeds)) book = { seeds: parsed.seeds.slice(0, cfg.seedCap * 2), lastSeedAt: parsed.lastSeedAt || null };
  } catch (err) {
    if (err.code !== 'ENOENT') { try { await fsp.rename(seedFileFor(name), `${seedFileFor(name)}.corrupt.${Date.now()}`); } catch (_) {} }
  }
  seedBooks.set(name, book);
  return book;
}

async function saveSeedBook(name) {
  const book = seedBooks.get(name);
  if (!book) return;
  try {
    await fsp.mkdir(cfg.stateDir, { recursive: true });
    await atomicWrite(seedFileFor(name), book);
  } catch (_) { /* 落盘失败不影响心跳，下次重写 */ }
}

/**
 * 生成一颗念想种子（tick 内调用）：概率骰 + 冷却 + cap 三重门，任一不满足直接放弃。
 * rng 可注入（默认 Math.random）。返回 { added:boolean, reason:string }。
 */
async function maybeGenerateSeed(name, { now = Date.now(), rng = Math.random } = {}) {
  if (!cfg.seedEnabled) return { added: false, reason: 'seed_disabled' };
  const book = await loadSeedBook(name);
  if (book.seeds.filter(s => !s.used).length >= cfg.seedCap) return { added: false, reason: 'seed_cap_full' };
  if (book.lastSeedAt && (now - book.lastSeedAt) < cfg.seedCooldownMin * 60000) return { added: false, reason: 'seed_cooldown' };
  if (rng() >= cfg.seedProbability) return { added: false, reason: 'seed_dice_miss' };
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  if (!assistant?.processToolCall) return { added: false, reason: 'seed_no_assistant' };
  book.lastSeedAt = now; // 无论成败都记冷却，防止失败时高频重试烧调用
  try {
    const shadow = shadowFor(name);
    const digestBlock = shadow.digest ? `\n最近你们聊到的内容（参考，别照搬）：\n${shadow.digest}\n` : '';
    // 多服务商适配（ADR-0003）：念想种子生成跟随心跳 provider/model（缺省回退 AA agent 默认）
    const hbAgent = cfg.agents[name] || {};
    // 超时定时器必须随 race 结束清除，否则泄漏孤儿定时器拖住测试进程（与 deliverProactive 同款陷阱）
    let seedTimeoutId;
    const result = await Promise.race([
      assistant.processToolCall({ agent_name: name, prompt: `${SEED_GEN_PROMPT}\n${digestBlock}`, maid: '系统心跳·念想', temporary_contact: true, session_id: `heartbeat-seed:${name}`, provider: hbAgent.provider || '', model: hbAgent.model || '' }),
      new Promise((_, rej) => { seedTimeoutId = setTimeout(() => rej(new Error('seed gen timeout')), 120000); }),
    ]).finally(() => clearTimeout(seedTimeoutId));
    const text = trim(result?.content?.find(x => x.type === 'text')?.text || result?.result || result, 300);
    if (!text || /^SEED_SKIP$/i.test(text.trim())) return { added: false, reason: 'seed_skip' };
    book.seeds.push({ seed: text, createdAt: now, sourceContext: '', used: false });
    await saveSeedBook(name);
    console.log(`[AgentHeartbeat] curiosity seed added: agent=${name} len=${text.length}`);
    return { added: true, reason: 'seed_added' };
  } catch (err) {
    console.error('[AgentHeartbeat] maybeGenerateSeed failed (non-fatal):', err.message);
    return { added: false, reason: 'seed_error' };
  }
}

/**
 * 取一条未用种子并标记 used（不立即落盘，saveSeedBook 由调用方在消息投递成功后触发）。
 * 优先取最旧的未用种子；没有 → null。
 */
async function consumeSeed(name) {
  if (!cfg.seedEnabled) return null;
  const book = await loadSeedBook(name);
  const idx = book.seeds.findIndex(s => s && !s.used && typeof s.seed === 'string' && s.seed.trim());
  if (idx === -1) return null;
  book.seeds[idx].used = true;
  return book.seeds[idx];
}

/** 解析 HH:mm=label 逗号分隔的时间节点配置 → [{ minutes, label }]（按分钟升序）。 */
function parseTimeNodes(raw) {  const out = [];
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
 * 批 07：收集当前全部够格的主动候选（混沌抽签的候选池）。
 * 资格判定与下方瀑布逐条镜像（含批 06 在场修正），每个候选仍过 tryFire 硬闸。
 * welcome_back 不参与抽签（边沿场景保留确定性短路）；候选为空 = 本 tick 无事。
 */
function collectCandidates({ name, state, now, shadow, mood, presence, zmin, fireAt, tryFire, override }) {
  const out = [];
  // idle_nudge
  if (cfg.idleEnabled && !override.disableIdle && shadow.lastActivity) {
    const idleMin = (now - shadow.lastActivity) / 60000;
    if (idleMin >= cfg.idleThreshold && (!presence || (presence.flowState !== 'away' && !presence.focusApp))) {
      const hit = tryFire('idle_nudge', `idle_${Math.floor(idleMin)}m`);
      if (hit) out.push({ key: hit, context: { shadow, idleMin, presence } });
    }
  }
  // time_node（取第一个在窗内的节点，与瀑布一致）
  if (cfg.timeNodeEnabled && !override.disableTimeNode) {
    for (const node of parseTimeNodes(cfg.timeNodes)) {
      const start = node.minutes;
      const end = (start + 30) % 1440;
      const inWindow = start <= end ? (zmin >= start && zmin < end) : (zmin >= start || zmin < end);
      if (inWindow) {
        const hit = tryFire('time_node', `timenode_${node.label}`);
        if (hit) { out.push({ key: hit, context: { shadow, node } }); break; }
      }
    }
  }
  // 情绪双向：mood_shift / mood_bright（共享冷却池）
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
        if (hit) out.push({ key: hit, context: { mood, traj, shadow } });
      }
    }
    if (cfg.moodBrightEnabled) {
      const bright = fresh && traj && (
        (traj.trend && /→.*(明亮|跃动|雀跃|探求|up)/.test(traj.trend)) ||
        (traj.momentum >= 0.1 && (mood.mood?.positive ?? mood.positive ?? 0) >= 0.5 && (mood.mood?.arousal ?? mood.arousal ?? 0) >= 0.5)
      );
      if (bright) {
        const hit = tryFire('mood_bright', `bright_${traj.currentLabel || 'mood'}_mom${Number(traj.momentum || 0).toFixed(2)}`);
        if (hit) out.push({ key: hit, context: { mood, traj, shadow } });
      }
    }
  }
  // reply_followup
  if (cfg.replyFollowUpEnabled && !override.disableReplyFollowUp) {
    const th = (state.replyThreads || {})[name];
    if (th && th.repliedAt && !th.followUpSent) {
      const quietSinceReply = !shadow.lastActivity || shadow.lastActivity <= th.repliedAt;
      const due = (now - th.repliedAt) >= cfg.replyFollowUpMinutes * 60000;
      if (quietSinceReply && due) {
        const hit = tryFire('reply_followup', 'reply_followup');
        if (hit) out.push({ key: hit, context: { shadow, thread: th } });
      }
    }
  }
  // spontaneous
  if (cfg.spontaneousEnabled && !override.disableSpontaneous) {
    const userIdle = !shadow.lastActivity || (now - shadow.lastActivity) >= 30 * 60000;
    const fired = state.lastScenarioFiredAt || {};
    const last = fired.spontaneous || state.lastProactiveAt;
    let enough = !last || (now - last) >= cfg.spontaneousInterval * 60000;
    if (enough && last) {
      const jittered = cfg.spontaneousInterval * 60000 * (1 + (Math.sin(now / 611953) % 0.6 - 0.3));
      enough = (now - last) >= jittered;
    }
    if (enough && userIdle && (!presence || (presence.flowState !== 'away' && !presence.focusApp))) {
      const hit = tryFire('spontaneous', 'spontaneous');
      if (hit) out.push({ key: hit, context: { shadow, presence } });
    }
  }
  return out;
}

/**
 * 事件驱动引擎：评估当前 tick 该不该主动发消息、发哪种。
 * 只读 deps/state/cfg（除 detectEdges 的缓冲推进外），便于单测。
 *
 * @param {object} opts
 * @param {string} opts.name   agent 名
 * @param {object} opts.state  当前 agent state（含 cooldown/计数）
 * @param {number} opts.now    当前毫秒时间戳
 * @param {object} [opts.override]  测试用：覆盖 shadow/mood/presence 读数
 * @returns {Promise<{ scenario:string|null, reason:string|null, context:object }>}
 */
async function evaluateEvents({ name, state, now, override = {}, force = false, rng = Math.random }) {
  if (override.force === true) force = true;
  if (!cfg.proactiveEnabled && !force) return { scenario: null, reason: 'proactive_disabled', context: {} };

  // 手动触发（立即巡检）：强制召唤 I.R.I.S. 主动说一句，跳过事件门控/限流/冷却。
  // 场景取 spontaneous（最通用的"主动搭话"），保证手动测试必有输出而非 ok_noop。
  if (force) {
    return { scenario: 'spontaneous', reason: 'manual_force', context: { shadow: shadowFor(name) } };
  }

  const shadow = override.shadow || shadowFor(name);
  const mood = (override.mood !== undefined) ? override.mood : openHerSnapshotFull(name);
  // 批 06：用户在场感知。override.presence 可为 null（探针关闭/不可用，退回 chat-idle 行为）
  // 或完整 presence 对象；detectEdges 只在真实探测后推进边沿缓冲（override 不碰缓冲）。
  let presence = null;
  let edges = { returnedFromAway: false };
  const up = deps.userPresence;
  if (cfg.presenceEnabled && up && typeof up.probePresence === 'function') {
    presence = override.presence !== undefined ? override.presence : await probePresenceFor();
    if (override.presence === undefined && presence && typeof up.detectEdges === 'function') {
      try { edges = up.detectEdges() || edges; } catch (_) { /* 边沿检测失败不影响主评估 */ }
    }
  }
  const fireAt = override.fireAt || {};
  const zmin = override.zoneMinutes !== undefined ? override.zoneMinutes : zonedMinutes(new Date(now), (cfg.agents[name]?.activeHours || {}).timezone || 'Asia/Shanghai');

  // 心流硬抑制：深度专注中本 tick 主动评估整体压掉（万万不可打断）。
  // 注意在 detectEdges 之后——「回到键盘立刻进入心流」的极短窗口也照样静默。
  if (presence && presence.flowState === 'deep_flow') {
    return { scenario: null, reason: 'presence_deep_flow', context: { presence } };
  }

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

  // 0. welcome_back（批 06 新增，最高优先级）：osIdle 从高跌回低的那一拍，「我注意到你回来了」。
  if (cfg.presenceEnabled && presence && edges.returnedFromAway && !override.disableWelcomeBack) {
    const hit = tryFire('welcome_back', 'welcome_back');
    if (hit) return { ...hit, context: { presence, shadow, awayMs: presence.osIdleMs } };
  }

  // --------------------------------------------------------------------------------------------
  // 批 07：混沌抽签路径。chaosEnabled 时收集**全部**够格候选（仍过 tryFire 硬闸——
  // 日限流/最小间隔/冷却决定资格，原样不动），加权随机抽一个，不再「第一个命中通吃」。
  // chaosEnabled=false 时原样落入下方瀑布，行为与改造前一致。
  // --------------------------------------------------------------------------------------------
  if (cfg.chaosEnabled) {
    const candidates = collectCandidates({ name, state, now, shadow, mood, presence, zmin, fireAt, tryFire, override });
    if (candidates.length === 0) return { scenario: null, reason: 'no_event', context: {} };
    const weighted = candidates.map(c => {
      const scenario = c.key.scenario; // c.key 是 tryFire 结果 {scenario, reason, fireAt}
      const cfgW = cfg.chaosWeights && Number.isFinite(cfg.chaosWeights[scenario]) ? cfg.chaosWeights[scenario] : null;
      const base = cfgW !== null ? cfgW : (CHAOS_BASE_WEIGHTS[scenario] || 1);
      return { key: c, weight: base * freshnessMultiplier(scenario, fired, now, cfg.chaosNoveltyWindowMin) * moodChaosMultiplier(scenario, mood) };
    });
    const chosen = weightedPick(weighted, rng);
    if (!chosen) return { scenario: null, reason: 'no_event', context: {} };
    return { scenario: chosen.key.scenario, reason: chosen.key.reason, fireAt, context: chosen.context };
  }

  // 1. idle_nudge：很久没互动（批 06 修正：只闹「人在场却没来聊」的闲，不再打扰专注/离开的人）
  if (cfg.idleEnabled && !override.disableIdle) {
    if (shadow.lastActivity) {
      const idleMin = (now - shadow.lastActivity) / 60000;
      if (idleMin >= cfg.idleThreshold) {
        // presence 在场判定：present/unknown（灰区）放行，away 拦下；探针不可用 → 原样放行
        const present = !presence || (presence.flowState !== 'away' && !presence.focusApp);
        if (present) {
          const hit = tryFire('idle_nudge', `idle_${Math.floor(idleMin)}m`);
          if (hit) return { ...hit, context: { shadow, idleMin, presence } };
        }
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
        if (hit) return { ...hit, context: { mood, traj, shadow } };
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
        if (hit) return { ...hit, context: { mood, traj, shadow } };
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
    // 批 06：与 idle_nudge 同款在场修正——人离开电脑（away）时不自发搭话
    if (enough && userIdle && (!presence || (presence.flowState !== 'away' && !presence.focusApp))) {
      const hit = tryFire('spontaneous', 'spontaneous');
      if (hit) return { ...hit, context: { shadow, presence } };
    }
  }

  return { scenario: null, reason: 'no_event', context: {} };
}

/**
 * 场景化 prompt：把命中的事件翻译成对 AgentAssistant 的 user-turn 指令。
 * 共享块：当前时间 / 最近对话影子 / 长期记忆（批7-B）/ 心态摘要 / 在场感知（批 06）/ 场景指令 / 输出契约。
 */
async function buildScenarioPrompt({ name, scenario, context = {}, runId, agent, memoryBlock = '' }) {
  const moodBrief = moodBriefForAgent(name);
  const moodBlock = moodBrief ? `\n当前心理状态：${moodBrief}\n` : '';
  const digest = context.shadow?.digest;
  const digestBlock = digest ? `\n最近你们聊到的内容（你的记忆参考，别照搬原话）：\n${digest}\n` : '';
  // 批 06：在场感知一行（probePresenceFor 已含 enabled/degraded 过滤，'' = 无探针）
  const presenceSummary = await getPresenceLine();
  const presenceBlock = presenceSummary ? `\n他此刻的状态：${presenceSummary}\n` : '';
  const extra = [];
  if (scenario === 'idle_nudge' && context.idleMin) extra.push(`（阿漂已经约 ${minutesAgoLabel(context.idleMin * 60000)} 没来跟你说话了，但他人在电脑前${context.presence ? '、手边忙着别的' : ''}）`);
  if (scenario === 'welcome_back' && context.awayMs != null) extra.push(`（他刚才离开了约 ${minutesAgoLabel(context.awayMs)}，刚刚回到键盘前）`);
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
  // 批 07 动作菜单：场景意图之上的「行为动词」；念想种子（curious_question 专用）一并注入
  const actionBlock = context.action && ACTION_PROMPTS[context.action]
    ? `\n【本次的方式】\n${ACTION_PROMPTS[context.action]}${context.seed ? `\n你的念想（你惦记已久的一件事，自然地顺着它说）：${context.seed}` : ''}\n`
    : '';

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
    presenceBlock,
    `当前时间：${new Date().toISOString()}`,
    `运行 ID：${runId}`,
    extra.join('\n'),
    '',
    '【本次的意图】',
    SCENARIO_PROMPTS[scenario] || SCENARIO_PROMPTS.spontaneous,
    actionBlock,
  ].filter(Boolean).join('\n');
}

/** 在场感知一行摘要（批 06）：未启用/不可用 → ''。denylist 掩码在 userPresence 内部已生效。 */
async function getPresenceLine() {
  if (!cfg.presenceEnabled) return '';
  const up = deps.userPresence;
  if (!up || typeof up.getPresenceSummary !== 'function') return '';
  try { return (await up.getPresenceSummary()) || ''; } catch (_) { return ''; }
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
      // 多服务商适配（ADR-0003）：悄悄话沉淀跟随心跳 provider/model
      const hbAgent = cfg.agents[name] || {};
      let timeoutId;
      const extractRes = await Promise.race([
        assistant.processToolCall({
          agent_name: name,
          prompt: extractionPrompt,
          maid: '系统心跳',
          temporary_contact: true,
          session_id: `whisper-sediment:${name}:${buffer.topicId}`,
          inject_tools: '',
          provider: hbAgent.provider || '',
          model: hbAgent.model || ''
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
 * 批 07：chaosEnabled 时在选中场景上再抽一个「动作」——silent 直接短路为 HEARTBEAT_OK
 * （能动性包括不出声，且零 LLM 调用）；curious_question 尝试取念想种子织入。
 */
async function deliverProactive({ name, scenario, context = {}, runId, rng = Math.random }) {
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant');
  if (!assistant?.processToolCall) throw new Error('AgentAssistant service unavailable');
  const agent = cfg.agents[name];
  const memoryBlock = await fetchMemoryBlock(name, context.shadow);
  let action = null, seed = null;
  if (cfg.chaosEnabled) {
    action = pickAction(scenario, { ...context, memoryBlock }, rng, openHerSnapshotFull(name), cfg.chaosWeights);
    if (action === 'curious_question') {
      seed = await consumeSeed(name);
      if (seed) await saveSeedBook(name); // 标记 used 即落盘：宁可消耗一颗，不重复冒头
    }
    if (action === 'silent') {
      console.log(`[AgentHeartbeat] chaos silent choice: agent=${name} scenario=${scenario} runId=${runId}`);
      return { ok: true, text: 'HEARTBEAT_OK', scenario, context, action: 'silent' };
    }
  }
  const prompt = await buildScenarioPrompt({ name, scenario, context: { ...context, action, seed: seed?.seed || null }, runId, agent, memoryBlock });
  // 超时定时器必须随 race 结束清除，否则每次心跳泄漏一个 600s 孤儿定时器（测试进程也因此无法退出）
  let timeoutId;
  // 僵尸请求防护（2026-09-06 事故）：race 超时只是心跳放弃等待，若不真取消，底层 fetch 会继续
  // 占住 AgentAssistant 单并发队列（实测残尸 12.4h，期间所有 tick skipped_busy 死活）。三层防御：
  // ① AbortSignal.timeout 真取消 axios 请求；② 兜底调 /v1/interrupt 级联中止上游（agent 心跳
  // 请求无 requestId 时 vcp 中止找不到目标，无害）；③ heartbeat timeout 的 error 上抛，finally 重排照常。
  const heartbeatAbortSignal = AbortSignal.timeout(cfg.maxRun * 1000);
  const result = await Promise.race([
    assistant.processToolCall({ agent_name: name, prompt, maid: '系统心跳', temporary_contact: true, session_id: `heartbeat:${name}`, inject_tools: agent?.allowedTools?.join(',') || '', provider: agent?.provider || '', model: agent?.model || '', abortSignal: heartbeatAbortSignal }),
    new Promise((_, rej) => { timeoutId = setTimeout(() => rej(new Error('heartbeat timeout')), cfg.maxRun * 1000); }),
  ]).catch(async (err) => {
    if (err && err.message === 'heartbeat timeout') {
      // 兜底级联中止：通知总线杀掉该请求的上游 fetch（命中 activeRequests[id] 才生效）
      try {
        const port = deps.pluginManager?.vcpPort || process.env.PORT || 6005;
        const key = process.env.ACCESS_KEY || process.env.KEY || '';
        await fetch(`http://127.0.0.1:${port}/v1/interrupt`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify({ requestId: `hb-${started}-${hash(name).slice(0, 6)}` }), signal: AbortSignal.timeout(5000),
        });
      } catch (_) { /* 尽力而为：abort 失败不影响心跳自身的超时语义 */ }
    }
    throw err;
  }).finally(() => clearTimeout(timeoutId));
  const text = trim(result?.content?.find(x => x.type === 'text')?.text || result?.result || result, cfg.maxSummary);
  return { ok: true, text, scenario, context, action };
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
      // 批7-E：通知级别契约，VCPChat 主进程据此决定 silent/toast/toast_sound/flash。
      // 缺省/未知级别前端回退 toast，向后兼容旧客户端。
      notifyLevel: NOTIFY_LEVELS.includes(opts.notifyLevel) ? opts.notifyLevel : 'toast',
      ...(opts.runId ? { runId: opts.runId } : {}),
      // 诈尸修复（2026-09-10）：seq 随载荷下发，VCPChat 实时收到即推进本地补发游标。
      // 否则游标只在重启 fetchPending 时落盘，实时已收的消息滞留游标之外——
      // 用户手动删除后 runId 随 history 消失，重启补发把已删消息当未投递复活。旧客户端忽略此字段。
      ...(Number.isFinite(opts.seq) ? { seq: opts.seq } : {}),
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
function _readProactiveSeq(file) {
  let seq = 0;
  try { seq = JSON.parse(fs.readFileSync(file, 'utf8')).seq || 0; } catch (_) {}
  return Number.isFinite(seq) ? seq : 0;
}

function _writeProactiveSeq(file, seq) {
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ seq }));
    fs.renameSync(tmp, file);
  } catch (_) {}
}

function nextProactiveSeq() {
  const file = path.join(cfg.stateDir, 'proactive-seq.json');
  const seq = _readProactiveSeq(file) + 1;
  _writeProactiveSeq(file, seq);
  return seq;
}

function advanceProactiveSeq(seq) {
  const file = path.join(cfg.stateDir, 'proactive-seq.json');
  if (seq > _readProactiveSeq(file)) _writeProactiveSeq(file, seq);
  return seq;
}

/**
 * 把一条已成功推送的主动消息记入环形账本（随 saveState 落盘）。
 * 供 GET /v1/heartbeat/pending 补齐离线期间的投递（runId 去重由客户端收口）。
 */
function recordProactiveLog(name, { runId, scenario, message, notifyLevel, seq }) {
  const st = stateFor(name);
  st.proactiveLog = [...(st.proactiveLog || []), {
    // 诈尸修复（2026-09-10）：复用推送前分配的 seq（与 WS 载荷同号），缺省时自增（兼容旧调用）
    seq: Number.isFinite(seq) ? advanceProactiveSeq(seq) : nextProactiveSeq(), runId, agentName: name, scenario,
    message: String(message || '').slice(0, cfg.maxNotification),
    // 批7-E：级别入账本，离线补发（GET /v1/heartbeat/pending）随条目下发，补发不降级为 toast
    notifyLevel: NOTIFY_LEVELS.includes(notifyLevel) ? notifyLevel : 'toast',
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
    // 批 07-c：tick 内低概率生成念想种子（概率×冷却×cap 三重门；手动触发/重试不生成，失败静默不阻断）
    if (reason === 'tick') {
      try { await maybeGenerateSeed(name); } catch (seedErr) { console.error(`[AgentHeartbeat] maybeGenerateSeed failed (non-fatal):`, seedErr); }
    }
    if (state.pendingDelivery?.message) {
      // 投递守卫·重试路径（2026-09-06「你没理我」贴脸事故）：上次投递失败后影子若有新互动
      // （用户已回归/已回应），挂起的旧主动消息已过期 → 丢弃不补发。ε=1s 抵御同值重读的毫秒漂移。
      const failedAtMs = Date.parse(state.pendingDelivery.failedAt || '') || 0;
      let retryFresh = null;
      try { retryFresh = shadowFor(name); } catch (_) { retryFresh = null; }
      if (retryFresh?.lastActivity && retryFresh.lastActivity - failedAtMs > 1000) {
        console.log(`[AgentHeartbeat] pendingDelivery dropped (user active since failure): name=${name} failedAt=${state.pendingDelivery.failedAt}`);
        state.pendingDelivery = null;
        state.lastStatus = 'stale_dropped';
        state.lastError = null;
        stClosed();
      } else {
        try {
          // 批5-D：重试与正常投递同路径（话题注入），不再降级成通知条
          // 批7-E：重试沿用首次算好的 notifyLevel（pendingDelivery 内暂存）
          await pushProactive(name, state.pendingDelivery.message, { scenario: state.pendingDelivery.scenario, runId: state.pendingDelivery.runId, notifyLevel: state.pendingDelivery.notifyLevel, seq: state.pendingDelivery.seq });
          recordProactiveLog(name, { seq: state.pendingDelivery.seq, runId: state.pendingDelivery.runId, scenario: state.pendingDelivery.scenario, message: state.pendingDelivery.message, notifyLevel: state.pendingDelivery.notifyLevel });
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
      }
    } else {
      // 事件驱动：评估命中哪类主动场景；未命中则静默（心跳本分就是不在不该打扰时打扰）
      // 手动触发（force=true）强制走 spontaneous，保证立即巡检必有输出。
      // 批 07：runRng 为本次 run 的真随机源（混沌抽签/动作抽签/种子骰共用，测试可注入）
      const runRng = Math.random;
      const event = await evaluateEvents({ name, state, now: Date.now(), force, rng: runRng });
      if (!event.scenario) {
        state.lastStatus = 'ok_noop';
        state.lastSummary = '';
        state.lastError = null;
        stClosed();
      } else {
        const { scenario, reason, context } = event;
        const result = await deliverProactive({ name, scenario, context, runId, rng: runRng });
        const text = result.text;
        state.lastSummary = text;
        if (isOkNoop(text)) {
          state.lastStatus = 'ok_noop';
          state.lastError = null;
          stClosed();
        } else {
          // 投递守卫·主路径（2026-09-06「你没理我」贴脸事故）：评估→LLM 生成期间（可达数十秒）
          // 影子若有新互动，说明用户已回归，本条消息已过期 → 静默丢弃，
          // 绝不让他刚发完消息就收到「你怎么不理我」。ε=1s 抵御同值重读漂移；force 手动巡检必出结果，不走此守卫。
          const baseline = context.shadow?.lastActivity ?? 0;
          let freshShadow = null;
          try { freshShadow = shadowFor(name); } catch (_) { freshShadow = null; }
          const staleDrop = !force && freshShadow?.lastActivity && freshShadow.lastActivity - baseline > 1000;
          if (staleDrop) console.log(`[AgentHeartbeat] proactive dropped (user active since evaluate): name=${name} scenario=${scenario}`);
          if (!staleDrop && state.lastNotificationHash === hash(text)) {
            state.lastStatus = 'deduped';
            state.lastError = null;
            stClosed();
          } else if (staleDrop) {
            state.lastStatus = 'stale_dropped';
            state.lastSummary = '';
            state.lastError = null;
            stClosed();
          } else {
            const message = trim(text, cfg.maxNotification);
            // 批7-E：按场景算通知级别；批 06：心流在场一律压成 silent；批 07：动作调制（presence_quip→silent 等）
            const notifyLevel = notifyLevelFor(scenario, {
              inDeepFlow: !!(context.presence && context.presence.flowState === 'deep_flow'),
              action: result.action,
            });
            // 诈尸修复（2026-09-10）：seq 在推送前分配，WS 载荷与账本同号下发
            const seq = nextProactiveSeq();
            try {
              await pushProactive(name, message, { scenario, runId, notifyLevel, seq });
            } catch (error) {
              state.pendingDelivery = { message, hash: hash(text), scenario, runId, notifyLevel, seq, failedAt: new Date().toISOString() };
              error.deliveryFailure = true;
              throw error;
            }
            recordProactiveLog(name, { seq, runId, scenario, message, notifyLevel });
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
async function initialize(config = {}, dependencies = {}) { deps = dependencies; injectedConfig = config;
  // 热重载防御（2026-09-05 心跳死亡事故）：Plugin 管理器热重载先 shutdown() 旧实例（置模块级 stopping=true、
  // 清空全部定时器），再 require 同一缓存模块重新 initialize——若不复位 stopping，schedule/scheduleTick
  // 会永久静默失效（进程活着、零报错、心跳死透）。复位 + 防御性清空定时器表，保证重初始化必定重排。
  stopping = false;
  for (const t of timers.values()) clearTimeout(t); timers.clear();
  for (const t of tickTimers.values()) clearTimeout(t); tickTimers.clear();
  // 批 06：用户在场探针默认依赖注入（deps.userPresence 未提供时用 modules/userPresence，
  // 插件级 config.env 优先于进程 env 作为配置源——与心跳自身的 e() 解析一致）
  try {
    const userPresence = require('../../modules/userPresence');
    deps = { userPresence, ...dependencies };
    userPresence.setEnvSource(config);
  } catch (_) { /* 模块缺失时心跳照常，presence 视为不可用 */ }
  await reloadConfig();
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
  presenceEnabled: 'HEARTBEAT_PRESENCE_ENABLED',
  chaosEnabled: 'HEARTBEAT_CHAOS_ENABLED',
  chaosNoveltyWindowMin: 'HEARTBEAT_CHAOS_NOVELTY_WINDOW_MIN',
  chaosWeights: 'HEARTBEAT_CHAOS_WEIGHTS',
  seedEnabled: 'HEARTBEAT_SEED_ENABLED',
  seedProbability: 'HEARTBEAT_SEED_PROBABILITY',
  seedCooldownMin: 'HEARTBEAT_SEED_COOLDOWN_MIN',
  seedCap: 'HEARTBEAT_SEED_CAP',
  scenarioNotifyLevel: 'HEARTBEAT_SCENARIO_NOTIFY_LEVEL',
  actionNotifyLevel: 'HEARTBEAT_ACTION_NOTIFY_LEVEL',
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
    presenceEnabled: cfg.presenceEnabled,
    chaosEnabled: cfg.chaosEnabled,
    chaosNoveltyWindowMin: cfg.chaosNoveltyWindowMin,
    chaosWeights: cfg.chaosWeights,
    seedEnabled: cfg.seedEnabled,
    seedProbability: cfg.seedProbability,
    seedCooldownMin: cfg.seedCooldownMin,
    seedCap: cfg.seedCap,
    scenarioNotifyLevel: cfg.scenarioNotifyLevel,
    actionNotifyLevel: cfg.actionNotifyLevel,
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
  // 批 07：chaosWeights 是 JSON 对象，序列化须 stringify，不能裸 String()（会变 [object Object]）
  const serializeEnvValue = v => typeof v === 'boolean' ? String(v) : (v && typeof v === 'object' ? JSON.stringify(v) : v);
  for (const line of lines) {
    const trimmed = line.trim();
    const idx = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || idx <= 0) { out.push(line); continue; }
    const key = trimmed.slice(0, idx).trim();
    if (pending.has(key)) {
      const v = pending.get(key);
      out.push(`${key}=${serializeEnvValue(v)}`);
      applied.add(key);
    } else {
      out.push(line);
    }
  }
  for (const [key, v] of pending) {
    if (!applied.has(key)) out.push(`${key}=${serializeEnvValue(v)}`);
  }
  const tmp = `${envFile}.tmp-${process.pid}`;
  await fsp.mkdir(path.dirname(envFile), { recursive: true });
  await fsp.writeFile(tmp, out.join('\n') + '\n', 'utf8');
  await fsp.rename(tmp, envFile);
  // 把补丁同步进 injectedConfig（插件级 config.env 的注入源），reloadConfig 即读到新值；
  // 不依赖 pluginManager 的重新加载时机。
  for (const [k, v] of pending) injectedConfig[k] = typeof v === 'boolean' ? String(v) : (v && typeof v === 'object' ? JSON.stringify(v) : v);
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
  _test: { normalizeAgent, inActive, nextActive, isValidAgentName, isOkNoop, moodBriefForAgent, moodGatedInterval, pushToFrontend, pushProactive, notifyLevelFor, evaluateEvents, buildScenarioPrompt, parseTimeNodes, minutesAgoLabel, openHerSnapshotFull, shadowFor, recordProactiveLog, getPendingSince, nextProactiveSeq, onProactiveReply, fetchMemoryBlock, evaluateBreaker, resetBreaker, run, getPresenceLine, probePresenceFor,
    // 批 07 混沌能动性
    weightedPick, pickAction, freshnessMultiplier, moodChaosMultiplier, collectCandidates, maybeGenerateSeed, consumeSeed, loadSeedBook, saveSeedBook, parseChaosWeights, deliverProactive, ACTIONS, CHAOS_BASE_WEIGHTS, ACTION_PROMPTS,
    // 测试隔离床：清空跨测试共享的单例状态，避免环境污染导致 mock 断言串味
    resetTestHarness: () => { states.clear(); running.clear(); queued.clear(); seedBooks.clear(); for (const t of timers.values()) clearTimeout(t); timers.clear(); for (const t of tickTimers.values()) clearTimeout(t); tickTimers.clear(); stopping = false; },
    setStateForTest: (name, state) => { states.set(name, state); }, getStateForTest: name => states.get(name) || null, setCfgForTest: patch => { Object.assign(cfg, patch || {}); }, setDepsForTest: d => { deps = d || {}; } }
};
