// modules/userPresence.js
//
// 用户在场探针（UserPresence）—— 心跳的「眼睛」（批 06-A / 06-user-presence）
// ----------------------------------------------------------------
// 为 AgentHeartbeat 提供真正的用户在场感知，取代「最后一次聊天时间」这种
// 把「专注工作两小时」误判成「闲」的假信号：
//
//   osIdleMs    —— 距上次键鼠输入（user32 GetLastInputInfo），最值钱的信号：
//                  区分「离开电脑」（idle 高）vs「人在但泡别的 app」（idle 低）
//   app/title   —— 前台窗口进程名 + 标题（GetForegroundWindow/GetWindowText）
//   dwellMs     —— 同一前台 app 的连续驻留时长（模块内滚动缓冲计算）
//   flowState   —— deep_flow / present / away / unknown 四态归纳
//
// 取径（红线安全）：child_process.execFile('pwsh', ['-NoProfile','-NonInteractive','-Command',
// FIXED_SCRIPT]) —— 固定脚本、零外部输入插值、禁 shell:true、用 pwsh 而非老旧 powershell
// （对齐 AGENTS.md「新增 shell 执行路径须严格约束」的 PowerShellExecutor 模式；pwsh 缺失时
// ENOENT 自动降级 powershell.exe 兜底）。S1 spike 已实跑验证：服务会话 SESSION_ID=1
// 可直采前台窗口与 OS 空闲（票据 06 §Spike）。
//
// 隐私（硬性）：
//   - HEARTBEAT_PRESENCE_ENABLED 默认 false，显式开（config.env.example 保持关）。
//   - denylist / allowlist 命中的 app，进程名与标题一律掩成「某个应用」，不透出。
//   - 标题清洗 + 截断（PRESENCE_TITLE_MAXLEN）。
//   - 原始标题只活在内存缓存里（下一次探测即被覆盖），绝不落盘、不进 memory/dailynote；
//     recent 滚动缓冲只存 app 名与 osIdleMs，不存标题。
//
// 优雅降级：探测失败 / Session 0（无前台窗口）/ 非 Windows / 未启用 → ok:false 或
// degraded:true，心跳侧读 null 语义，退回原 chat-idle 行为，绝不阻断心跳。

const { execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';

/** 默认心流 app（进程名小写）：写代码的编辑器/IDE/终端。可用 PRESENCE_FLOW_APPS 覆盖。 */
const DEFAULT_FLOW_APPS = 'code,devenv,intellij64,webstorm64,phpstorm64,pycharm64,goland64,rider64,rustrover64,windowsterminal,wt,conemu64,cmd,pwsh,powershell';

/**
 * 焦点 app/标题匹配（小写）：前台命中即视为「用户正盯着 VCP 窗口」。
 * 双通道：dev 模式 Electron 进程名是 electron，打包后是 vcpchat；窗口标题兜底。
 * 可用 PRESENCE_FOCUS_APPS / PRESENCE_FOCUS_TITLES 覆盖（逗号分隔）。
 */
const DEFAULT_FOCUS_APPS = ['vcpchat', 'electron'];
const DEFAULT_FOCUS_TITLES = ['vcpchat'];

/**
 * 固定无参 PowerShell 探针脚本。
 * ⚠️ 禁止把任何外部输入插值进此脚本（shell 红线）。
 * - [Console]::OutputEncoding=UTF8：防中文标题 GBK 乱码（S1 实测教训）。
 * - `if (-not ('U' -as [type]))` 守卫：Add-Type 重复定义会报错，进程内二次执行须跳过。
 * - ⚠️ DllImport 必须显式 EntryPoint：方法名是缩写（GF/GT/…），缺 EntryPoint 会报
 *   "Unable to find an entry point named 'GF' in DLL user32.dll"（实测踩坑）。
 * - GetLastInputInfo 的 dwTime 与 TickCount 同为 uint32，约 24.9 天回绕 → 负值兜底。
 * - $pid 是 PowerShell 保留自动变量，必须用 $pidWin。
 */
const PS_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "if (-not ('U' -as [type])) {",
  "  Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;",
  "public struct LASTINPUTINFO{public uint cbSize;public uint dwTime;}",
  "public class U{",
  " [DllImport(\"user32.dll\",EntryPoint=\"GetForegroundWindow\")]public static extern IntPtr GF();",
  " [DllImport(\"user32.dll\",EntryPoint=\"GetWindowText\",CharSet=CharSet.Unicode)]public static extern int GT(IntPtr h,System.Text.StringBuilder s,int n);",
  " [DllImport(\"user32.dll\",EntryPoint=\"GetWindowThreadProcessId\")]public static extern uint GTPID(IntPtr h,out uint p);",
  " [DllImport(\"user32.dll\",EntryPoint=\"GetLastInputInfo\")]public static extern bool GLII(ref LASTINPUTINFO x);}'",
  "}",
  "$hwnd = [U]::GF()",
  "$interactive = [bool]$hwnd",
  "$osIdleMs = -1",
  "$lii = New-Object LASTINPUTINFO",
  // ⚠️ SizeOf 必须传实例不能传 [type]（pwsh 重载选择报 RuntimeType cannot be marshaled，实测踩坑）
  "$lii.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($lii)",
  "if ([U]::GLII([ref]$lii)) {",
  "  $osIdleMs = [Environment]::TickCount - [int]$lii.dwTime",
  "  if ($osIdleMs -lt 0) { $osIdleMs = -1 }",
  "}",
  "$app = ''",
  "$title = ''",
  "if ($interactive) {",
  "  $sb = New-Object System.Text.StringBuilder 512",
  "  [void][U]::GT($hwnd, $sb, 512)",
  "  $title = $sb.ToString()",
  "  [uint32]$pidWin = 0",
  "  [void][U]::GTPID($hwnd, [ref]$pidWin)",
  "  $p = Get-Process -Id $pidWin",
  "  if ($p) { $app = $p.ProcessName }",
  "}",
  "@{ interactive = $interactive; app = $app; title = $title; osIdleMs = $osIdleMs } | ConvertTo-Json -Compress",
].join('\n');

const MAX_RECENT = 64;   // 滚动缓冲上限（5 分钟一拍 ≈ 5.3 小时，足够边沿检测）

let envSource = {};      // 注入的环境变量源（插件级 config.env 优先于 process.env）
let cache = null;        // { result, at } 成功结果短缓存，避免同 tick 重复 spawn
let inflight = null;     // 并发探测去重
let resolvedShell = null; // 探测成功过的 shell（pwsh 优先；ENOENT 时降级 powershell.exe）
const recent = [];       // 滚动缓冲：{ at, app(raw), osIdleMs } —— 只存 app 名不存标题
let shellProbeOverride = null; // 测试注入：替换真实 pwsh spawn，返回原始 JSON 字符串

/** 插件级 config.env 注入源：心跳 initialize/reloadConfig 时调用（injectedConfig 优先于 process.env）。 */
function setEnvSource(obj) { envSource = obj || {}; }
function readEnv(k) { return envSource[k] ?? process.env[k]; }
function envNum(key, fallback, min, max) {
  const n = Number(readEnv(key));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function parseList(raw, fallback) {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  return s.split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
}

/** 当前生效配置（每次调用现读，测试可直接改 process.env / setEnvSource）。 */
function conf() {
  return {
    enabled: String(readEnv('HEARTBEAT_PRESENCE_ENABLED') || '').toLowerCase() === 'true',
    idlePresentMs: envNum('PRESENCE_IDLE_PRESENT_MS', 30000, 1000, 86400000),
    awayMs: envNum('PRESENCE_AWAY_MS', 600000, 30000, 86400000),
    flowDwellMinMs: envNum('PRESENCE_FLOW_DWELL_MIN_MS', 25 * 60000, 60000, 43200000),
    titleMaxLen: envNum('PRESENCE_TITLE_MAXLEN', 60, 10, 240),
    cacheTtlMs: envNum('PRESENCE_CACHE_TTL_MS', 8000, 1000, 300000),
    probeTimeoutMs: envNum('PRESENCE_PROBE_TIMEOUT_MS', 6000, 1500, 30000),
    flowApps: parseList(readEnv('PRESENCE_FLOW_APPS'), DEFAULT_FLOW_APPS.split(',')),
    focusApps: parseList(readEnv('PRESENCE_FOCUS_APPS'), DEFAULT_FOCUS_APPS),
    focusTitles: parseList(readEnv('PRESENCE_FOCUS_TITLES'), DEFAULT_FOCUS_TITLES),
    allowlist: parseList(readEnv('PRESENCE_APP_ALLOWLIST'), []),
    denylist: parseList(readEnv('PRESENCE_APP_DENYLIST'), []),
  };
}

/** 标题清洗：去控制字符、剥 Windows 路径前缀（留 basename）、剥 URL 尾巴、截断。 */
function cleanTitle(raw, maxLen = 60) {
  let t = String(raw || '').replace(/[\x00-\x1f]+/g, ' ');
  // Windows 盘符路径：前面不能紧跟字母数字（否则 https:// 里的 "s:/" 会被误当成盘符咬掉）
  t = t.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\\/][^\s—–|]+/g, m => {
    const parts = m.split(/[\\\/]/);
    return parts[parts.length - 1] || '';
  });
  t = t.replace(/https?:\/\/[^\s]+/g, m => m.split(/[?#]/)[0]);
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > maxLen ? t.slice(0, maxLen).trim() : t;
}

/** app 是否应被完全掩码（denylist 命中，或 allowlist 非空且不在列）。掩码后 app/title 均不透出。 */
function isMaskedApp(app, c) {
  const a = String(app || '').toLowerCase();
  if (!a) return true;
  if (c.denylist.includes(a)) return true;
  if (c.allowlist.length > 0 && !c.allowlist.includes(a)) return true;
  return false;
}

/** 同一前台 app 的连续驻留时长（recent 尾部向前回溯；跨进程重启归零，宁可保守不误报心流）。 */
function computeDwell(appRaw, now) {
  if (!appRaw) return 0;
  let dwellStart = now;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recent[i].app === appRaw) dwellStart = recent[i].at;
    else break;
  }
  return now - dwellStart;
}

/** 四态归纳：deep_flow（心流 app+长驻留+人在）/ present / away / unknown（osIdle 缺失或落在灰区）。 */
function flowStateFor(appRaw, dwellMs, osIdleMs, c) {
  const idleKnown = Number.isFinite(osIdleMs) && osIdleMs >= 0;
  const present = idleKnown && osIdleMs <= c.idlePresentMs;
  if (appRaw && c.flowApps.includes(String(appRaw).toLowerCase()) && dwellMs >= c.flowDwellMinMs && (present || !idleKnown)) {
    return 'deep_flow';
  }
  if (idleKnown && osIdleMs >= c.awayMs) return 'away';
  if (present) return 'present';
  return 'unknown';
}

/** 记入滚动缓冲（只存 app 名 + osIdleMs，不存标题）。 */
function recordRecent(entry) {
  recent.push(entry);
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
}

/**
 * 原始 JSON → 归一化 presence 结果（纯后处理，与 shell 解耦，便于单测直喂）。
 * @returns {{ok:true, interactive:boolean, app:string|null, title:string, osIdleMs:number|null,
 *            dwellMs:number, flowState:string, ts:number, degraded:boolean}}
 */
function ingestRaw(raw, now = Date.now()) {
  const c = conf();
  const appRaw = String(raw && raw.app || '').trim();
  const interactive = !!(raw && raw.interactive);
  const masked = !appRaw || isMaskedApp(appRaw, c);
  const title = masked ? '' : cleanTitle(raw.title, c.titleMaxLen);
  // 焦点判定在掩码前用原始 appRaw 算布尔（不透出进程名，无隐私泄漏）；
  // 但被 denylist/allowlist 掩掉的 app 不做焦点判定（掩码语义 = 不想知道它）
  const focusApp = !masked && (
    c.focusApps.includes(appRaw.toLowerCase()) ||
    c.focusTitles.some(t => title.toLowerCase().includes(t))
  );
  const osIdleMs = Number.isFinite(Number(raw && raw.osIdleMs)) && Number(raw.osIdleMs) >= 0 ? Number(raw.osIdleMs) : null;
  recordRecent({ at: now, app: appRaw || null, osIdleMs });
  const dwellMs = computeDwell(appRaw || null, now);
  const flowState = interactive ? flowStateFor(appRaw || null, dwellMs, osIdleMs, c) : 'unknown';
  const result = {
    ok: true,
    interactive,
    app: masked ? null : appRaw,
    title,
    focusApp,
    osIdleMs,
    dwellMs,
    flowState,
    ts: now,
    degraded: !interactive, // Session 0 / 无前台窗口：数据可用但语义降级，心跳按 null 处理
  };
  if (!interactive) result.reason = 'non_interactive_session';
  return result;
}

/** 真实 shell 探测（execFile 固定参数；windowsHide 确保不抢前台）。测试可用 shellProbeOverride 替换。
 *  shell 优先级：PRESENCE_SHELL（显式覆盖）> pwsh（仓规默认）> powershell.exe（ENOENT 兜底）。 */
function runShellProbe() {
  if (shellProbeOverride) return shellProbeOverride();
  const c = conf();
  const overrideShell = readEnv('PRESENCE_SHELL');
  const shells = overrideShell ? [overrideShell] : (resolvedShell ? [resolvedShell] : ['pwsh', 'powershell.exe']);
  const attempt = idx => new Promise((resolve, reject) => {
    execFile(shells[idx], ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      { timeout: c.probeTimeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        resolvedShell = shells[idx];
        resolve(String(stdout || ''));
      });
  });
  if (shells.length > 1) return attempt(0).catch(err => (err.code === 'ENOENT' ? attempt(1) : Promise.reject(err)));
  return attempt(0);
}

async function doProbe(now = Date.now()) {
  try {
    const stdout = await runShellProbe();
    const raw = JSON.parse(stdout);
    const result = ingestRaw(raw, now);
    cache = { result, at: now }; // 仅成功结果入缓存（失败不缓存，下拍重试）
    return result;
  } catch (err) {
    return { ok: false, reason: 'probe_failed', detail: String(err.message || err).slice(0, 200), ts: now };
  }
}

/**
 * 探测一次用户在场状态。
 * - 未启用 / 非 Windows → { ok:false }（心跳退回 chat-idle 行为）。
 * - 短缓存（默认 8s）内重复调用直接返回上次结果；并发调用共享一次 spawn。
 * - force=true 绕过启用开关与缓存（管理端手动巡检用）。
 */
async function probePresence({ force = false } = {}) {
  if (!IS_WIN) return { ok: false, reason: 'unsupported_platform' };
  const c = conf();
  if (!force && !c.enabled) return { ok: false, reason: 'disabled' };
  if (!force && cache && (Date.now() - cache.at) < c.cacheTtlMs) return cache.result;
  if (inflight) return inflight;
  inflight = doProbe().finally(() => { inflight = null; });
  return inflight;
}

/** 用户是否在场：present/deep_flow → true；away → false；探针不可用/灰区 → null（调用方自行降级）。 */
async function isUserPresent() {
  const p = await probePresence();
  if (!p || !p.ok || p.degraded) return null;
  if (p.flowState === 'present' || p.flowState === 'deep_flow') return true;
  if (p.flowState === 'away') return false;
  return null;
}

/** 是否深度心流；探针不可用 → null。 */
async function isDeepFlow() {
  const p = await probePresence();
  if (!p || !p.ok || p.degraded) return null;
  return p.flowState === 'deep_flow';
}

/**
 * 边沿检测（基于 recent 缓冲）：returnedFromAway —— 上一拍 osIdle ≥ awayMs、这一拍 ≤ idlePresentMs。
 * 新鲜度守卫：两拍间隔超过 max(30min, 3×awayMs)（如重启后的陈旧基线）不算边沿，避免误报 welcome_back。
 */
function detectEdges() {
  const edges = { returnedFromAway: false };
  if (recent.length < 2) return edges;
  const prev = recent[recent.length - 2];
  const cur = recent[recent.length - 1];
  const c = conf();
  if (cur.at - prev.at > Math.max(30 * 60000, 3 * c.awayMs)) return edges;
  if (Number.isFinite(prev.osIdleMs) && Number.isFinite(cur.osIdleMs) &&
      prev.osIdleMs >= c.awayMs && cur.osIdleMs <= c.idlePresentMs) {
    edges.returnedFromAway = true;
  }
  return edges;
}

function durationLabel(ms) {
  const totalMin = Math.max(0, Math.floor((ms || 0) / 60000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  return `${h} 小时${totalMin % 60 ? ` ${totalMin % 60} 分钟` : ''}`;
}

/**
 * 一行中文在场摘要，供心跳注入 prompt（裸文本，括号由调用方包）。
 * 探针不可用/未启用 → ''。denylist/allowlist 掩码在 ingestRaw 已生效，此处天然不外泄。
 */
async function getPresenceSummary() {
  const p = await probePresence();
  if (!p || !p.ok || p.degraded) return '';
  if (p.flowState === 'away') {
    return `阿漂已经约 ${durationLabel(p.osIdleMs)} 没碰键盘鼠标了，似乎不在电脑前`;
  }
  const appLabel = p.app ? (p.title ? `${p.app}（${p.title}）` : p.app) : '某个应用';
  const dwell = p.dwellMs >= 60000 ? `，已经连续泡了约 ${durationLabel(p.dwellMs)}` : '';
  if (p.flowState === 'deep_flow') {
    return `阿漂正在用 ${appLabel}${dwell}，似乎进入了深度专注，别硬打断`;
  }
  return `阿漂正在用 ${appLabel}${dwell}`;
}

module.exports = {
  probePresence,
  getPresenceSummary,
  isUserPresent,
  isDeepFlow,
  detectEdges,
  cleanTitle,
  setEnvSource,
  _test: {
    resetForTest: () => { cache = null; inflight = null; recent.length = 0; shellProbeOverride = null; resolvedShell = null; envSource = {}; },
    ingestRaw,
    conf,
    recentSnapshot: () => recent.slice(),
    setShellProbeForTest: fn => { shellProbeOverride = fn; },
    setCacheForTest: v => { cache = v; },
  },
};
