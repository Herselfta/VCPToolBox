const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const lockfile = require('proper-lockfile');

const ROOT = __dirname;
const BLOCKED_TOOLS = new Set(['AgentAssistant', 'AgentHeartbeat', 'AgentMessage']);
const DEFAULTS = { enabled: false, interval: 30, start: '08:00', end: '23:00', maxRun: 600, maxSummary: 1200, maxNotification: 1200, retry: 5, maxFailures: 3, history: 100 };
const DEFAULT_CHECKLIST = '# 心跳清单\n\n<!-- 仅标题/注释不会触发模型调用；在下方添加真实巡检条目后再启用 -->\n';
let cfg = { ...DEFAULTS, agents: {} };
let deps = {};
let timers = new Map();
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
const heartbeatsRoot = () => path.resolve(ROOT, 'heartbeats');
function resolveHeartbeatFile(name) {
  if (!isValidAgentName(name)) throw Object.assign(new Error('Invalid agent name'), { status: 400 });
  const file = path.resolve(heartbeatsRoot(), `${name}.md`);
  if (!file.startsWith(heartbeatsRoot() + path.sep)) throw Object.assign(new Error('Invalid path'), { status: 400 });
  return file;
}
const parseMinutes = v => { const [h, m] = v.split(':').map(Number); return h * 60 + m; };
const isChecklistEmpty = value => !String(value || '').replace(/^\s*#.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '').trim();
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
function stateFor(name) { return states.get(name) || { version: 1, agentName: name, lastRunAt: null, lastStatus: 'never', lastError: null, lastSummary: '', lastNotificationHash: null, lastNotificationAt: null, consecutiveFailures: 0, nextDueAt: null, pendingDelivery: null, runs: [] }; }
async function loadState(name) {
  const file = path.join(cfg.stateDir, `${name}.json`);
  try { states.set(name, { ...stateFor(name), ...JSON.parse(await fsp.readFile(file, 'utf8')) }); }
  catch (e) { if (e.code !== 'ENOENT') { try { await fsp.rename(file, `${file}.corrupt.${Date.now()}`); } catch (_) {} } states.set(name, stateFor(name)); }
}
async function saveState(name) { await fsp.mkdir(cfg.stateDir, { recursive: true }); await atomicWrite(path.join(cfg.stateDir, `${name}.json`), stateFor(name)); }
function readPluginConfig() {
  let json = {}; try { json = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch (_) {}
  const e = k => injectedConfig[k] ?? process.env[k];
  cfg = { ...DEFAULTS, enabled: bool(e('HEARTBEAT_ENABLED') ?? DEFAULTS.enabled), interval: clamp(e('HEARTBEAT_DEFAULT_INTERVAL_MINUTES'), 5, 1440, 30), start: e('HEARTBEAT_DEFAULT_ACTIVE_START') || DEFAULTS.start, end: e('HEARTBEAT_DEFAULT_ACTIVE_END') || DEFAULTS.end, maxRun: clamp(e('HEARTBEAT_MAX_RUN_SECONDS'), 1, 86400, 600), maxSummary: clamp(e('HEARTBEAT_MAX_SUMMARY_CHARS'), 100, 10000, 1200), maxNotification: clamp(e('HEARTBEAT_MAX_NOTIFICATION_CHARS'), 100, 10000, 1200), retry: clamp(e('HEARTBEAT_RETRY_MINUTES'), 1, 1440, 5), maxFailures: clamp(e('HEARTBEAT_MAX_CONSECUTIVE_FAILURES'), 1, 100, 3), history: clamp(e('HEARTBEAT_RUN_HISTORY_LIMIT'), 1, 1000, 100), stateDir: path.resolve(ROOT, e('HEARTBEAT_STATE_DIR') || 'state'), agents: {} };
  for (const [name, raw] of Object.entries(json.agents || {})) {
    if (!isValidAgentName(name)) continue;
    cfg.agents[name] = normalizeAgent(raw, name);
  }
}
function normalizeAgent(raw = {}, name = '') {
  const tools = [...new Set((raw.allowedTools || []).filter(t => /^[A-Za-z0-9_-]+$/.test(t) && !BLOCKED_TOOLS.has(t)))];
  return {
    enabled: raw.enabled !== false,
    heartbeatFile: (isValidAgentName(name) ? `heartbeats/${name}.md` : (raw.heartbeatFile || '')),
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
  const file = resolveHeartbeatFile(name);
  await fsp.mkdir(heartbeatsRoot(), { recursive: true });
  try { await fsp.access(file); }
  catch (_) { await fsp.writeFile(file, DEFAULT_CHECKLIST.replace('# 心跳清单', `# ${name} 心跳清单`), 'utf8'); }
  await reloadConfig();
  return { created, agent: getStatus().agents.find(a => a.name === name) || null, available: listAvailableAgents() };
}
function schedule(name, delay) { if (timers.has(name)) clearTimeout(timers.get(name)); if (stopping || !cfg.enabled || !cfg.agents[name]?.enabled) return; const t = setTimeout(() => run(name, 'interval').catch(() => {}), Math.max(0, delay)); t.unref?.(); timers.set(name, t); }
function scheduleNext(name, minutes) { const agent = cfg.agents[name]; if (!agent) return; const when = nextActive(agent, new Date(Date.now() + minutes * 60000)); stateFor(name).nextDueAt = when.toISOString(); saveState(name).catch(() => {}); schedule(name, Math.max(0, when.getTime() - Date.now())); }
async function run(name, reason = 'interval', force = false, requestedRunId = null) {
  console.log(`[AgentHeartbeat] run triggered: name=${name} reason=${reason} force=${force} globalEnabled=${cfg.enabled} agentEnabled=${cfg.agents[name]?.enabled}`);
  queued.delete(name);
  if (stopping || running.has(name)) { stateFor(name).lastStatus = 'skipped_busy'; await saveState(name); return { status: 'skipped_busy' }; }
  const agent = cfg.agents[name]; if (!agent || !cfg.enabled || (!agent.enabled && !force)) { console.warn(`[AgentHeartbeat] run aborted: agent=${name} disabled or global off`); return { status: 'disabled' }; }
  if (!force && !inActive(agent)) { console.log(`[AgentHeartbeat] run skipped: ${name} outside active hours (${agent.activeHours?.start}-${agent.activeHours?.end})`); scheduleNext(name, 0); return { status: 'outside_active' }; }
  const assistant = deps.pluginManager?.getServiceModule('AgentAssistant'); if (!assistant) throw new Error('AgentAssistant service unavailable');
  const runId = requestedRunId || `hb-${Date.now()}-${hash(name).slice(0, 6)}`, started = Date.now(); running.add(name); let release;
  const state = stateFor(name); state.lastRunAt = new Date(started).toISOString();
  try {
    await fsp.mkdir(cfg.stateDir, { recursive: true }); const lock = path.join(cfg.stateDir, `.${name}.run.lock`); await fsp.appendFile(lock, ''); release = await lockfile.lock(lock, { retries: 0, stale: cfg.maxRun * 1000, realpath: false });
    if (state.pendingDelivery?.message) {
      try {
        await pushToFrontend(name, state.pendingDelivery.message);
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
    } else {
    const file = path.resolve(ROOT, agent.heartbeatFile); const root = path.resolve(ROOT, 'heartbeats'); if (!file.startsWith(root + path.sep)) throw new Error('Invalid heartbeat file path');
    let checklist = ''; try { checklist = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (isChecklistEmpty(checklist)) { state.lastStatus = 'skipped_empty'; state.lastSummary = ''; }
    else {
      const moodBrief = moodBriefForAgent(name);
      const moodBlock = moodBrief ? `\n当前心理状态：${moodBrief}\n` : '';
      const prompt = [
        '你正在执行一次系统心跳巡检。',
        '读取指定的心跳清单，并严格按清单检查。只能使用本次提供的工具。',
        '',
        '【输出格式——极其重要】',
        '- 如需调工具查询，必须使用 VCP 标准协议块 <<<[TOOL_REQUEST]>>> ... <<<[END_TOOL_REQUEST]>>>，用「始」「末」包裹参数值。系统会执行工具并把结果回填给你，你继续推理。',
        '- 禁止输出 <｜DSML｜...>、JSON function-call 等任何其它工具语法——它们不会被系统执行，会被原样当作最终回复。',
        '- 工具循环结束后，如果确实有需要用户知道的事，用一句自然语言提醒（像你亲自跟主人说话），不要包含任何工具协议块。',
        '- 如果没有需要用户知道的事，只回复 HEARTBEAT_OK。',
        '- 不要解释心跳机制。不要调用 AgentAssistant、AgentHeartbeat 或 AgentMessage。',
        moodBlock ? `当前心理状态：${moodBrief}` : '',
        '',
        '心跳清单：',
        checklist,
        '',
        `最近摘要：${state.lastSummary || '[无]'}`,
        `当前时间：${new Date().toISOString()}`,
        `运行 ID：${runId}`,
        `允许工具：${agent.allowedTools.join(', ') || '[无]'}`,
      ].filter(Boolean).join('\n');
      const result = await Promise.race([assistant.processToolCall({ agent_name: name, prompt, maid: '系统心跳', temporary_contact: true, session_id: `heartbeat:${name}`, inject_tools: agent.allowedTools.join(',') }), new Promise((_, reject) => setTimeout(() => reject(new Error('heartbeat timeout')), cfg.maxRun * 1000))]);
      const text = trim(result?.content?.find(x => x.type === 'text')?.text || result?.result || result, cfg.maxSummary); state.lastSummary = text;
      if (isOkNoop(text)) state.lastStatus = 'ok_noop';
      else if (state.lastNotificationHash === hash(text)) state.lastStatus = 'deduped';
      else { const message = trim(text, cfg.maxNotification); try { await pushToFrontend(name, message); } catch (error) { state.pendingDelivery = { message, hash: hash(text), failedAt: new Date().toISOString() }; error.deliveryFailure = true; throw error; } state.lastNotificationHash = hash(text); state.lastNotificationAt = new Date().toISOString(); state.pendingDelivery = null; state.lastStatus = 'notified'; }
      state.consecutiveFailures = 0; state.lastError = null;
    }
    }
  } catch (e) { state.lastStatus = e.code === 'ELOCKED' ? 'skipped_busy' : (e.deliveryFailure ? 'delivery_failed' : 'failed'); state.lastError = String(e.message || e).slice(0, 500); state.consecutiveFailures++; if (state.consecutiveFailures >= cfg.maxFailures) { if (cfg.agents[name]) cfg.agents[name].enabled = false; } }
  finally { const finished = Date.now(); state.runs = [{ runId, startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(), status: state.lastStatus, reason, durationMs: finished - started, summary: state.lastSummary, notificationSent: state.lastStatus === 'notified', error: state.lastError }, ...(state.runs || [])].slice(0, cfg.history); const failed = state.lastStatus === 'failed' || state.lastStatus === 'delivery_failed'; const baseMinutes = cfg.agents[name]?.intervalMinutes || cfg.interval; const delay = failed ? cfg.retry * Math.pow(2, Math.max(0, state.consecutiveFailures - 1)) : moodGatedInterval(name, baseMinutes); state.nextDueAt = new Date(Date.now() + delay * 60000).toISOString(); await saveState(name); running.delete(name); if (release) await release().catch(() => {}); if (cfg.agents[name]?.enabled) schedule(name, new Date(state.nextDueAt).getTime() - Date.now()); }
  return { runId, status: state.lastStatus };
}
async function reloadConfig() { for (const t of timers.values()) clearTimeout(t); timers.clear(); readPluginConfig(); for (const name of Object.keys(cfg.agents)) { await loadState(name); const s = stateFor(name); const due = s.nextDueAt ? new Date(s.nextDueAt).getTime() : 0; schedule(name, due ? Math.max(0, due - Date.now()) : cfg.agents[name].intervalMinutes * 60000); } return getStatus(); }
function getStatus() { return { enabled: cfg.enabled, agents: Object.keys(cfg.agents).map(name => ({ name, config: cfg.agents[name], ...stateFor(name), running: running.has(name) })) }; }
async function initialize(config = {}, dependencies = {}) { deps = dependencies; injectedConfig = config; await reloadConfig();
  // 诊断日志：让初始化结果可见（此前静默，导致无法判断心跳是否挂载）
  const agentSummary = Object.keys(cfg.agents).map(n => {
    const s = stateFor(n); const a = cfg.agents[n];
    return `${n}(enabled=${a?.enabled}, interval=${a?.intervalMinutes}min, nextDue=${s.nextDueAt || 'none'})`;
  });
  console.log(`[AgentHeartbeat] initialized: globalEnabled=${cfg.enabled}, agents=[${agentSummary.join('; ')}]`);
  if (!cfg.enabled) console.warn('[AgentHeartbeat] ⚠️ 全局开关未启用（HEARTBEAT_ENABLED 非 true）——定时器不会挂载，心跳永不执行。');
}
async function shutdown() { stopping = true; for (const t of timers.values()) clearTimeout(t); timers.clear(); while (running.size) await new Promise(r => setTimeout(r, 50)); for (const n of states.keys()) await saveState(n); }
async function processToolCall(args = {}) { const command = String(args.command || args.action || 'status').toLowerCase(); const name = args.agentName || args.agent_name; if (command === 'status') return getStatus(); if (command === 'reload') return reloadConfig(); if (!name || !cfg.agents[name]) throw new Error('Unknown agent'); if (command === 'trigger') return run(name, args.reason || 'manual', true); if (command === 'enable' || command === 'disable') { const config = getConfig(); config.agents[name].enabled = command === 'enable'; await atomicWrite(path.join(ROOT, 'config.json'), config); await reloadConfig(); if (command === 'enable') { stateFor(name).consecutiveFailures = 0; scheduleNext(name, cfg.agents[name].intervalMinutes); } return getStatus().agents.find(a => a.name === name); } throw new Error(`Unknown command: ${command}`); }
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
module.exports = {
  initialize, shutdown, processToolCall,
  triggerNow: (n, r) => run(n, r || 'manual', true), triggerAsync,
  isRunning: n => running.has(n) || queued.has(n),
  getStatus, getAgentStatus: n => getStatus().agents.find(a => a.name === n) || null,
  listRuns: (n, limit = 100) => (stateFor(n).runs || []).slice(0, limit),
  reloadConfig, getConfig, writeConfig,
  listAvailableAgents, ensureAgent, isValidAgentName,
  _test: { normalizeAgent, isChecklistEmpty, inActive, nextActive, isValidAgentName, isOkNoop, moodBriefForAgent, moodGatedInterval, pushToFrontend, setDepsForTest: d => { deps = d || {}; } }
};
