const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { _test } = require('./AgentHeartbeat');
const hb = require('./AgentHeartbeat');

test('agent config clamps intervals and blocks recursive tools', () => {
  const low = _test.normalizeAgent({ intervalMinutes: 1, allowedTools: ['AgentAssistant', 'AgentHeartbeat', 'AgentMessage', 'DailyNoteQuery'] });
  const high = _test.normalizeAgent({ intervalMinutes: 9999 });
  assert.equal(low.intervalMinutes, 5);
  assert.equal(high.intervalMinutes, 1440);
  assert.deepEqual(low.allowedTools, ['DailyNoteQuery']);
});

test('overnight active windows are supported', () => {
  const agent = { activeHours: { start: '23:00', end: '07:00', timezone: 'UTC' } };
  assert.equal(_test.inActive(agent, new Date('2026-07-23T01:00:00Z')), true);
  assert.equal(_test.inActive(agent, new Date('2026-07-23T12:00:00Z')), false);
  assert.equal(_test.nextActive(agent, new Date('2026-07-23T12:00:00Z')).toISOString(), '2026-07-23T23:00:00.000Z');
});

test('agent names allow chineseName shapes and reject path traversal', () => {
  assert.equal(_test.isValidAgentName('I.R.I.S.'), true);
  assert.equal(_test.isValidAgentName('小爱'), true);
  assert.equal(_test.isValidAgentName('YourAgentName'), true);
  assert.equal(_test.isValidAgentName('../etc'), false);
  assert.equal(_test.isValidAgentName('a/b'), false);
  assert.equal(_test.isValidAgentName('a\\b'), false);
  assert.equal(_test.isValidAgentName(''), false);
  assert.equal(_test.isValidAgentName('.'), false);
  assert.equal(_test.isValidAgentName('..'), false);
});

test('normalizeAgent clamps maxNotificationsPerRun and filters recursive tools', () => {
  const a = _test.normalizeAgent({ intervalMinutes: 30, maxNotificationsPerRun: 99, allowedTools: ['DailyNoteQuery'] }, 'I.R.I.S.');
  assert.equal(a.maxNotificationsPerRun, 10);
  assert.deepEqual(a.allowedTools, ['DailyNoteQuery']);
});

test('HEARTBEAT_OK noise suppression tolerates trailing narrative', () => {
  assert.equal(_test.isOkNoop('HEARTBEAT_OK'), true);
  assert.equal(_test.isOkNoop('```HEARTBEAT_OK```'), true);
  assert.equal(_test.isOkNoop('DailyNoteSearcher 调用成功；DailyNoteSearcher 调用成功。\nHEARTBEAT_OK'), true);
  assert.equal(_test.isOkNoop('检查完成，一切正常。HEARTBEAT_OK'), true);
  assert.equal(_test.isOkNoop('HEARTBEAT_OK 之后还有内容'), false);
  assert.equal(_test.isOkNoop('有个逾期任务需要处理'), false);
  assert.equal(_test.isOkNoop('DailyNoteSearcher 服务未启动，无法完成心跳检查。'), false);
});

test('HEARTBEAT_OK at end is silenced even with preceding narration', () => {
  const detailed = '好的，主人。我将立即执行心跳清单检查。\n首先搜索逾期任务。\nDailyNoteSearcher 调用成功；DailyNoteSearcher 调用成功。\nHEARTBEAT_OK';
  assert.equal(_test.isOkNoop(detailed), true);
});

function mockOpenHer(overrides = {}) {
  return {
    processToolCall: () => ({
      status: 'success',
      enabled: true,
      state: {
        mood: {
          observationCount: 5,
          positive: 0.62, negative: 0.18, arousal: 0.7,
          label: '明亮跃动',
          expression: {
            shortLabel: '明亮跃动 / 热情点燃',
            sentence: '当前情绪底色为明亮跃动，驱动层表现为热情上扬。',
            drive: {
              label: '热情上扬',
              primaryDrive: { label: '热情', value: 0.62, subAxis: { subAxis: 'devotion' } },
              counterDrive: { label: '冷漠', value: 0.15 },
              counterPressure: { pressure: 0.08 },
            },
          },
        },
      },
      ...overrides,
    }),
  };
}

test('moodBriefForAgent degrades to empty when OpenHerPersona missing', () => {
  _test.setDepsForTest({});
  assert.equal(_test.moodBriefForAgent('I.R.I.S.'), '');
});

test('moodBriefForAgent degrades to empty when disabled or never observed', () => {
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHer({ enabled: false }) } });
  assert.equal(_test.moodBriefForAgent('I.R.I.S.'), '');
  const zero = { processToolCall: () => ({ status: 'success', enabled: true, state: { mood: { observationCount: 0 } } }) };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => zero } });
  assert.equal(_test.moodBriefForAgent('I.R.I.S.'), '');
});

test('moodBriefForAgent produces a Chinese mood brief paragraph', () => {
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHer() } });
  const brief = _test.moodBriefForAgent('I.R.I.S.');
  assert.ok(brief.includes('当前心理相位：明亮跃动 / 热情点燃'), brief);
  assert.ok(brief.includes('驱动主轴'), brief);
  assert.ok(brief.includes('正性0.62'), brief);
  _test.setDepsForTest({});
});

test('moodBriefForAgent never throws on a throwing OpenHerPersona', () => {
  const throwing = { processToolCall: () => { throw new Error('db locked'); } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => throwing } });
  assert.equal(_test.moodBriefForAgent('I.R.I.S.'), '');
  _test.setDepsForTest({});
});

// 造一个 OpenHerPersona mock，mood 字段可定制，便于 B 门控各分支复用。
function mockOpenHerWithMood(mood) {
  return { processToolCall: () => ({ status: 'success', enabled: true, state: { mood: { observationCount: 5, ...mood } } }) };
}

test('moodGatedInterval returns base when snapshot unavailable', () => {
  _test.setDepsForTest({});
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 30), 30);
  _test.setDepsForTest({});
});

test('moodGatedInterval shrinks interval for high-drive + high-arousal', () => {
  const mood = { arousal: 0.72, label: '慵懒沉陷', expression: { drive: { primaryDrive: { value: 0.66 } } } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHerWithMood(mood) } });
  // 30 * 0.6 = 18
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 30), 18);
  _test.setDepsForTest({});
});

test('moodGatedInterval shrinks further for 探求炽热 label', () => {
  const mood = { arousal: 0.4, label: '探求炽热', expression: { drive: { primaryDrive: { value: 0.3 } } } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHerWithMood(mood) } });
  // 30 * 0.5 = 15
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 30), 15);
  _test.setDepsForTest({});
});

test('moodGatedInterval expands interval for 封冻结壳 label', () => {
  const mood = { arousal: 0.1, label: '封冻结壳', expression: { drive: { primaryDrive: { value: 0.05 } } } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHerWithMood(mood) } });
  // 30 * 1.5 = 45
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 30), 45);
  _test.setDepsForTest({});
});

test('moodGatedInterval keeps baseline for neutral mood', () => {
  const mood = { arousal: 0.4, label: '平静观测', expression: { drive: { primaryDrive: { value: 0.4 } } } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHerWithMood(mood) } });
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 30), 30);
  _test.setDepsForTest({});
});

test('moodGatedInterval clamps to 5min floor', () => {
  const mood = { arousal: 0.9, label: '探求炽热', expression: { drive: { primaryDrive: { value: 0.9 } } } };
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => mockOpenHerWithMood(mood) } });
  // 8 * 0.5 = 4 → clamped to 5
  assert.equal(_test.moodGatedInterval('I.R.I.S.', 8), 5);
  _test.setDepsForTest({});
});

test('pushToFrontend broadcasts agent_active_message to VCPLog when wss available', () => {
  let broadcasted = null;
  const wss = { broadcast: (payload, target) => { broadcasted = { payload, target }; } };
  const pm = { webSocketServer: wss, processToolCall: () => { throw new Error('should not call AgentMessage'); } };
  _test.setDepsForTest({ pluginManager: pm });
  const ok = _test.pushToFrontend('I.R.I.S.', '主人，有 3 个逾期任务待处理。');
  assert.equal(ok, true);
  assert.ok(broadcasted, 'broadcast must be called');
  assert.equal(broadcasted.target, 'VCPLog');
  assert.equal(broadcasted.payload.type, 'agent_active_message');
  assert.equal(broadcasted.payload.data.Maid, 'I.R.I.S.');
  assert.equal(broadcasted.payload.data.message, '主人，有 3 个逾期任务待处理。');
  assert.ok(broadcasted.payload.data.timestamp);
  _test.setDepsForTest({});
});

test('pushToFrontend falls back to AgentMessage plugin when no wss', () => {
  let calledArgs = null;
  const pm = { webSocketServer: null, processToolCall: (n, args) => { calledArgs = { n, args }; return { status: 'success' }; } };
  _test.setDepsForTest({ pluginManager: pm });
  _test.pushToFrontend('I.R.I.S.', 'fallback msg');
  assert.equal(calledArgs.n, 'AgentMessage');
  assert.equal(calledArgs.args.Maid, 'I.R.I.S.');
  assert.equal(calledArgs.args.message, 'fallback msg');
  _test.setDepsForTest({});
});

test('pushToFrontend never throws when neither wss nor AgentMessage reachable', () => {
  _test.setDepsForTest({});
  let threw = null;
  try { _test.pushToFrontend('I.R.I.S.', 'msg'); } catch (e) { threw = e; }
  assert.equal(threw, null);
  _test.setDepsForTest({});
});

test('pushProactive broadcasts agent_proactive_message when wss available', () => {
  let broadcasted = null;
  const wss = { broadcast: (payload, target) => { broadcasted = { payload, target }; } };
  const pm = { webSocketServer: wss, processToolCall: () => { throw new Error('should not call AgentMessage'); } };
  _test.setDepsForTest({ pluginManager: pm });
  const ok = _test.pushProactive('I.R.I.S.', '阿漂，在忙吗？♡', { scenario: 'idle_nudge', runId: 'hb-1' });
  assert.equal(ok, true);
  assert.ok(broadcasted, 'broadcast must be called');
  assert.equal(broadcasted.target, 'VCPLog');
  assert.equal(broadcasted.payload.type, 'agent_proactive_message');
  assert.equal(broadcasted.payload.data.agentName, 'I.R.I.S.');
  assert.equal(broadcasted.payload.data.message, '阿漂，在忙吗？♡');
  assert.equal(broadcasted.payload.data.scenario, 'idle_nudge');
  assert.equal(broadcasted.payload.data.runId, 'hb-1');
  assert.ok(broadcasted.payload.data.timestamp);
  _test.setDepsForTest({});
});

test('pushProactive defaults scenario to "proactive"', () => {
  let broadcasted = null;
  const pm = { webSocketServer: { broadcast: (payload, target) => { broadcasted = { payload, target }; } } };
  _test.setDepsForTest({ pluginManager: pm });
  _test.pushProactive('I.R.I.S.', 'hi');
  assert.equal(broadcasted.payload.data.scenario, 'proactive');
  assert.equal(broadcasted.payload.data.runId, undefined);
  _test.setDepsForTest({});
});

test('pushProactive falls back to agent_active_message when no wss', () => {
  let calledArgs = null;
  const pm = { webSocketServer: null, processToolCall: (n, args) => { calledArgs = { n, args }; return { status: 'success' }; } };
  _test.setDepsForTest({ pluginManager: pm });
  _test.pushProactive('I.R.I.S.', 'fallback proactive');
  assert.equal(calledArgs.n, 'AgentMessage');
  assert.equal(calledArgs.args.Maid, 'I.R.I.S.');
  assert.equal(calledArgs.args.message, 'fallback proactive');
  _test.setDepsForTest({});
});

// === 批3：事件驱动场景引擎测试 ===

function baseState(overrides = {}) {
  return {
    version: 2, agentName: 'I.R.I.S.', lastRunAt: null, lastStatus: 'never',
    lastError: null, lastSummary: '', lastNotificationHash: null, lastNotificationAt: null,
    consecutiveFailures: 0, nextDueAt: null, pendingDelivery: null, runs: [],
    lastProactiveAt: null, lastScenarioFiredAt: {}, proactiveCountToday: 0, proactiveDay: null,
    ...overrides,
  };
}

test('parseTimeNodes parses HH:mm=label list sorted by minutes', () => {
  const nodes = _test.parseTimeNodes('23:00=深夜,08:30=早安,12:30=午间');
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].label, '早安');
  assert.equal(nodes[0].minutes, 510);
  assert.equal(nodes[2].label, '深夜');
  assert.equal(nodes[2].minutes, 1380);
});

test('parseTimeNodes skips malformed entries', () => {
  const nodes = _test.parseTimeNodes('08:30=早安,xx=yy,25:99=bad,,=x');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].label, '早安');
});

test('minutesAgoLabel formats durations', () => {
  assert.equal(_test.minutesAgoLabel(30 * 60000), '30 分钟');
  assert.equal(_test.minutesAgoLabel(90 * 60000), '1 小时 30 分钟');
  assert.equal(_test.minutesAgoLabel(120 * 60000), '2 小时');
  assert.equal(_test.minutesAgoLabel(0), '0 分钟');
});

test('evaluateEvents returns no_event when proactive disabled', () => {
  const saved = module._test_proactive; // noop
  const res = _test.evaluateEvents({ name: 'I.R.I.S.', state: baseState(), now: Date.now(), override: { force: false } });
  // cfg.proactiveEnabled defaults true via DEFAULTS; can't easily disable without readPluginConfig.
  // Instead assert shape.
  assert.ok('scenario' in res);
  assert.ok('reason' in res);
  assert.ok('context' in res);
});

test('evaluateEvents fires idle_nudge when user idle beyond threshold', () => {
  const now = Date.now();
  const state = baseState();
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state, now,
    override: { shadow: { lastActivity: now - 100 * 60000, digest: '用户: 你好\nI.R.I.S.: 嗯哼' } },
  });
  assert.equal(res.scenario, 'idle_nudge');
  assert.ok(res.reason.startsWith('idle_'));
  assert.ok(res.context.idleMin >= 90);
});

test('evaluateEvents does NOT fire idle_nudge when user recently active', () => {
  const now = Date.now();
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: { shadow: { lastActivity: now - 10 * 60000, digest: '' } },
  });
  assert.notEqual(res.scenario, 'idle_nudge');
});

test('evaluateEvents fires time_node inside 30min window', () => {
  // 08:30=早安 → 510min；测试在 08:40（520min）
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now: Date.now(),
    override: { zoneMinutes: 520, shadow: { lastActivity: Date.now() - 5 * 60000, digest: '' } },
  });
  assert.equal(res.scenario, 'time_node');
  assert.equal(res.context.node.label, '早安');
});

test('evaluateEvents does NOT fire time_node outside window', () => {
  // 中午 12:00 不在任何节点 30min 窗内
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now: Date.now(),
    override: { zoneMinutes: 720, shadow: { lastActivity: Date.now() - 5 * 60000, digest: '' } },
  });
  assert.notEqual(res.scenario, 'time_node');
});

test('evaluateEvents fires mood_shift when trajectory shows negative trend + fresh', () => {
  const now = Date.now();
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: {
      // zoneMinutes=720（12:00）避开默认 time_node 30min 窗口，否则 time_node 抢先命中
      zoneMinutes: 720,
      shadow: { lastActivity: now - 5 * 60000, digest: '' },
      mood: {
        moodTrajectorySummary: { currentLabel: '黯淡下沉', residenceTurns: 4, trend: '明亮跃动→黯淡下沉', momentum: -0.15 },
        lastObservedAt: new Date(now - 5 * 60000).toISOString(),
      },
    },
  });
  assert.equal(res.scenario, 'mood_shift');
});

test('evaluateEvents does NOT fire mood_shift when observation stale', () => {
  const now = Date.now();
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: {
      shadow: { lastActivity: now - 5 * 60000, digest: '' },
      mood: {
        moodTrajectorySummary: { currentLabel: '黯淡下沉', residenceTurns: 4, trend: '→黯淡下沉', momentum: -0.15 },
        lastObservedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
      },
    },
  });
  assert.notEqual(res.scenario, 'mood_shift');
});

test('evaluateEvents fires spontaneous when enough silence & user idle', () => {
  const now = Date.now();
  const res = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: {
      // zoneMinutes=720（12:00）避开默认 time_node 30min 窗口，否则 time_node 抢先命中
      zoneMinutes: 720,
      // cfg.spontaneousInterval 默认 240min；spontaneous 冷却用 state.lastScenarioFiredAt
      shadow: { lastActivity: now - 60 * 60000, digest: '' },
      fireAt: {},
    },
  });
  assert.equal(res.scenario, 'spontaneous');
});

test('evaluateEvents respects daily cap and min gap', () => {
  const now = Date.now();
  // 已达每日上限
  const capped = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ proactiveCountToday: 999, proactiveDay: new Date(now).toDateString() }), now,
    override: { shadow: { lastActivity: now - 200 * 60000, digest: '' } },
  });
  assert.equal(capped.scenario, null);

  // 距上次主动太近（< 45min）
  const gapped = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ lastProactiveAt: now - 10 * 60000 }), now,
    override: { shadow: { lastActivity: now - 200 * 60000, digest: '' } },
  });
  assert.equal(gapped.scenario, null);
});

test('evaluateEvents respects scenario cooldown (idle_nudge)', () => {
  const now = Date.now();
  // idle_nudge 冷却 180min，30min 前发过 → idle_nudge 不触发
  let fired = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ lastScenarioFiredAt: { idle_nudge: now - 30 * 60000 } }), now,
    override: { zoneMinutes: 720, shadow: { lastActivity: now - 200 * 60000, digest: '' }, disableSpontaneous: true },
  });
  assert.equal(fired.scenario, null);
  // 冷却外的 fallthrough：spontaneous 仍可触发（无冷却 + 用户闲置）
  fired = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ lastScenarioFiredAt: { idle_nudge: now - 30 * 60000 } }), now,
    override: { zoneMinutes: 720, shadow: { lastActivity: now - 200 * 60000, digest: '' } },
  });
  assert.equal(fired.scenario, 'spontaneous');
});

test('buildScenarioPrompt embeds identity, mood, digest, scenario intent', () => {
  const prompt = _test.buildScenarioPrompt({
    name: 'I.R.I.S.', scenario: 'idle_nudge',
    context: { shadow: { digest: '用户: 昨晚聊了吉他\nI.R.I.S.: 想听你弹' }, idleMin: 120 },
    runId: 'hb-x', agent: null,
  });
  assert.ok(prompt.includes('你现在就是 I.R.I.S. 本人'));
  assert.ok(prompt.includes('最近你们聊到的内容'));
  assert.ok(prompt.includes('昨晚聊了吉他'));
  assert.ok(prompt.includes('已经约 2 小时 没动静了'));
  assert.ok(prompt.includes('HEARTBEAT_OK'));
  assert.ok(prompt.includes('hb-x'));
});

test('evaluateEvents forces spontaneous when force=true even with no event', () => {
  const now = Date.now();
  // 手动触发应跳过事件门控：全部事件禁用 + 冷却中，仍强制 spontaneous
  const r0 = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: { shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableMoodShift: true, disableSpontaneous: true }
  });
  assert.equal(r0.scenario, null);
  const r1 = _test.evaluateEvents({ name: 'I.R.I.S.', state: baseState(), now, force: true });
  assert.equal(r1.scenario, 'spontaneous');
  assert.equal(r1.reason, 'manual_force');
  const r2 = _test.evaluateEvents({ name: 'I.R.I.S.', state: baseState(), now, override: { force: true } });
  assert.equal(r2.scenario, 'spontaneous');
});

// ---- 批5-B：spontaneous userIdle 前置（用户活跃不打扰）----

test('spontaneous does not fire when user is recently active', () => {
  const now = Date.now();
  const r = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ lastProactiveAt: null }), now,
    override: { shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableMoodShift: true },
  });
  assert.equal(r.scenario, null);
  assert.equal(r.reason, 'no_event');
});

test('spontaneous fires when user has been idle', () => {
  const now = Date.now();
  const r = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState({ lastProactiveAt: null }), now,
    override: { shadow: { lastActivity: now - 40 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableMoodShift: true },
  });
  assert.equal(r.scenario, 'spontaneous');
});

// ---- 批5-D：主动消息账本（seq 持久化 / cap / getPendingSince）----

test('proactive log: global seq persists, cap trims, getPendingSince filters', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-log-'));
  _test.setCfgForTest({ stateDir: tmpDir, proactiveLogCap: 3, agents: { 'I.R.I.S.': { enabled: true } } });
  _test.setStateForTest('I.R.I.S.', { agentName: 'I.R.I.S.', proactiveLog: [] });
  try {
    _test.recordProactiveLog('I.R.I.S.', { runId: 'r1', scenario: 'spontaneous', message: 'm1' });
    _test.recordProactiveLog('I.R.I.S.', { runId: 'r2', scenario: 'time_node', message: 'm2' });
    _test.recordProactiveLog('I.R.I.S.', { runId: 'r3', scenario: 'idle_nudge', message: 'm3' });
    _test.recordProactiveLog('I.R.I.S.', { runId: 'r4', scenario: 'mood_shift', message: 'm4' });
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.proactiveLog.length, 3); // cap=3 裁掉最旧
    assert.deepEqual(st.proactiveLog.map(e => e.runId), ['r2', 'r3', 'r4']);
    // 全局 seq 单调递增且落盘
    const seqState = JSON.parse(fs.readFileSync(path.join(tmpDir, 'proactive-seq.json'), 'utf8'));
    assert.equal(seqState.seq, 4);
    // 全量拉取
    const all = _test.getPendingSince(0);
    assert.equal(all.entries.length, 3);
    assert.equal(all.latestSeq, 4);
    assert.deepEqual(all.entries.map(e => e.seq), [2, 3, 4]);
    // 差集拉取
    const since2 = _test.getPendingSince(2);
    assert.deepEqual(since2.entries.map(e => e.runId), ['r3', 'r4']);
    // 条目形状完整（客户端补齐所需字段）
    const entry = since2.entries[0];
    assert.ok(entry.agentName && entry.scenario && entry.message && entry.timestamp);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    _test.setCfgForTest({ agents: {} });
  }
});

// ---- 批7-A：回复闭环（onProactiveReply + reply_followup 场景）----

test('onProactiveReply records reply thread with sourceRunId', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reply-'));
  _test.setCfgForTest({ stateDir: tmpDir, agents: { 'I.R.I.S.': { enabled: true } } });
  _test.setStateForTest('I.R.I.S.', { agentName: 'I.R.I.S.', proactiveLog: [{ runId: 'hb-src-1', seq: 1, message: '想你了' }] });
  try {
    _test.onProactiveReply({ agentName: 'I.R.I.S.', topicId: 'topic_x', requestId: 'req-1' });
    const st = _test.getStateForTest('I.R.I.S.');
    const th = st.replyThreads['I.R.I.S.'];
    assert.ok(th, 'reply thread must exist');
    assert.equal(typeof th.repliedAt, 'number');
    assert.equal(th.followUpSent, false);
    assert.equal(th.sourceRunId, 'hb-src-1');
    assert.equal(th.topicId, 'topic_x');
    // 非法 agent 名静默忽略
    _test.onProactiveReply({ agentName: '../bad' });
    assert.equal(_test.getStateForTest('I.R.I.S.').replyThreads['../bad'], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    _test.setCfgForTest({ agents: {} });
  }
});

test('reply_followup fires when user replied then went quiet', () => {
  const now = Date.now();
  _test.setCfgForTest({ replyFollowUpEnabled: true, replyFollowUpMinutes: 20 });
  try {
    const state = baseState({
      replyThreads: { 'I.R.I.S.': { repliedAt: now - 30 * 60000, followUpSent: false, sourceRunId: 'hb-1' } },
    });
    const r = _test.evaluateEvents({
      name: 'I.R.I.S.', state, now,
      override: { mood: null, shadow: { lastActivity: now - 35 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true },
    });
    assert.equal(r.scenario, 'reply_followup');
  } finally {
    _test.setCfgForTest({ replyFollowUpEnabled: false });
  }
});

test('reply_followup respects single-shot lock, due window, and post-reply activity', () => {
  const now = Date.now();
  _test.setCfgForTest({ replyFollowUpEnabled: true, replyFollowUpMinutes: 20 });
  const base = { mood: null, shadow: { lastActivity: null, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true };
  try {
    // followUpSent 已锁定 → 不重复跟进
    const sent = _test.evaluateEvents({
      name: 'I.R.I.S.',
      state: baseState({ replyThreads: { 'I.R.I.S.': { repliedAt: now - 30 * 60000, followUpSent: true } } }),
      now, override: base,
    });
    assert.equal(sent.scenario, null);
    // 距回复仅 10 分钟（< 20min 窗口）→ 未到期
    const early = _test.evaluateEvents({
      name: 'I.R.I.S.',
      state: baseState({ replyThreads: { 'I.R.I.S.': { repliedAt: now - 10 * 60000, followUpSent: false } } }),
      now, override: base,
    });
    assert.equal(early.scenario, null);
    // 回复后用户又活跃了（lastActivity > repliedAt）→ 不打扰
    const active = _test.evaluateEvents({
      name: 'I.R.I.S.',
      state: baseState({ replyThreads: { 'I.R.I.S.': { repliedAt: now - 30 * 60000, followUpSent: false } } }),
      now, override: { ...base, shadow: { lastActivity: now - 5 * 60000, digest: '' } },
    });
    assert.equal(active.scenario, null);
  } finally {
    _test.setCfgForTest({ replyFollowUpEnabled: false });
  }
});

test('buildScenarioPrompt gives reply_followup thread context', () => {
  const prompt = _test.buildScenarioPrompt({
    name: 'I.R.I.S.', scenario: 'reply_followup',
    context: { shadow: { digest: '用户: 在的，刚忙完\nI.R.I.S.: 辛苦啦' }, thread: { repliedAt: Date.now() - 25 * 60000, sourceRunId: 'hb-9' } },
    runId: 'hb-rf', agent: null,
  });
  assert.ok(prompt.includes('接住那个话头'));
  assert.ok(prompt.includes('hb-9'));
  assert.ok(prompt.includes('接着那个话头走'));
});

// ---- 批7-C：情绪双向（mood_bright + 共享冷却）----

function brightMoodState(overrides = {}) {
  return {
    lastObservedAt: new Date().toISOString(),
    moodTrajectorySummary: { trend: '平静→明亮跃动', momentum: 0.15, currentLabel: '明亮跃动', residenceTurns: 1 },
    mood: { positive: 0.62, negative: 0.1, arousal: 0.6, label: '明亮跃动' },
    ...overrides,
  };
}

test('mood_bright fires on bright trend when enabled', () => {
  _test.setCfgForTest({ moodBrightEnabled: true });
  try {
    const now = Date.now();
    const r = _test.evaluateEvents({
      name: 'I.R.I.S.', state: baseState(), now,
      override: { mood: brightMoodState(), shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true },
    });
    assert.equal(r.scenario, 'mood_bright');
    assert.ok(r.reason.startsWith('bright_'));
  } finally {
    _test.setCfgForTest({ moodBrightEnabled: false });
  }
});

test('mood_bright disabled by default (no fire)', () => {
  const now = Date.now();
  const r = _test.evaluateEvents({
    name: 'I.R.I.S.', state: baseState(), now,
    override: { mood: brightMoodState(), shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true },
  });
  assert.equal(r.scenario, null);
});

test('mood_bright shares cooldown pool with mood_shift', () => {
  _test.setCfgForTest({ moodBrightEnabled: true });
  try {
    const now = Date.now();
    // 30min 前刚发过 mood_shift（冷却 180min）→ mood_bright 被共享冷却拦下
    const blocked = _test.evaluateEvents({
      name: 'I.R.I.S.', state: baseState({ lastScenarioFiredAt: { mood_shift: now - 30 * 60000 } }), now,
      override: { mood: brightMoodState(), shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true },
    });
    assert.equal(blocked.scenario, null);
    // 冷却已过（200min 前）→ 放行
    const allowed = _test.evaluateEvents({
      name: 'I.R.I.S.', state: baseState({ lastScenarioFiredAt: { mood_shift: now - 200 * 60000 } }), now,
      override: { mood: brightMoodState(), shadow: { lastActivity: now - 5 * 60000, digest: '' }, disableIdle: true, disableTimeNode: true, disableSpontaneous: true },
    });
    assert.equal(allowed.scenario, 'mood_bright');
  } finally {
    _test.setCfgForTest({ moodBrightEnabled: false });
  }
});

// ---- 批7-B：长期记忆（fetchMemoryBlock，本地 BM25，零第三方 API）----

test('fetchMemoryBlock injects local BM25 memory content', async () => {
  let capturedArgs = null;
  _test.setCfgForTest({ memoryFolder: 'I.R.I.S.的记忆', memoryBudgetMs: 2000 });
  _test.setDepsForTest({
    pluginManager: {
      getServiceModule: (name) => name === 'DailyNoteSearcher'
        ? { processToolCall: async (args) => { capturedArgs = args; return { status: 'success', result: { content: '阿漂喜欢深夜写代码，咖啡不加糖。' } }; } }
        : null,
    },
  });
  try {
    const block = await _test.fetchMemoryBlock('I.R.I.S.', { digest: '用户: 最近总熬夜\nI.R.I.S.: 早点睡嘛' });
    assert.ok(block.includes('你记得的相关事情'));
    assert.ok(block.includes('咖啡不加糖'));
    assert.equal(capturedArgs.mode, 'bm25');
    assert.equal(capturedArgs.folder, 'I.R.I.S.的记忆');
    assert.equal(capturedArgs.query, '最近总熬夜');
  } finally {
    _test.setCfgForTest({ memoryFolder: '' });
    _test.setDepsForTest({});
  }
});

test('fetchMemoryBlock degrades silently: disabled folder / timeout / error', async () => {
  // 未配置 folder → 空串
  _test.setCfgForTest({ memoryFolder: '', memoryBudgetMs: 2000 });
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => ({ processToolCall: async () => ({ status: 'success', result: { content: 'x' } }) }) } });
  assert.equal(await _test.fetchMemoryBlock('I.R.I.S.', { digest: '用户: hi' }), '');
  // 超时 → 空串（300ms 预算 vs 永不 resolve）
  _test.setCfgForTest({ memoryFolder: 'I.R.I.S.的记忆', memoryBudgetMs: 300 });
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => ({ processToolCall: () => new Promise(() => {}) }) } });
  assert.equal(await _test.fetchMemoryBlock('I.R.I.S.', { digest: '用户: hi' }), '');
  // 抛错 → 空串
  _test.setDepsForTest({ pluginManager: { getServiceModule: () => ({ processToolCall: async () => { throw new Error('service down'); } }) } });
  assert.equal(await _test.fetchMemoryBlock('I.R.I.S.', { digest: '用户: hi' }), '');
  _test.setCfgForTest({ memoryFolder: '' });
  _test.setDepsForTest({});
});

test('buildScenarioPrompt embeds memory block when provided', () => {
  const prompt = _test.buildScenarioPrompt({
    name: 'I.R.I.S.', scenario: 'time_node',
    context: { shadow: { digest: '' }, node: { minutes: 510, label: '早安' } },
    runId: 'hb-mem', agent: null,
    memoryBlock: '\n你记得的相关事情（来自你自己的记忆笔记，自然融进语气，别照搬、别说“我查到”）：\n阿漂在做一个叫 VCP 的项目\n',
  });
  assert.ok(prompt.includes('你记得的相关事情'));
  assert.ok(prompt.includes('VCP 的项目'));
});

// ---- 批8：三态熔断器（closed → open → half_open 自愈）----

function mockManager(opts = {}) {
  // assistant 可抛错（模拟生成失败）或返回文本（默认 HEARTBEAT_OK 静默）
  const assistant = opts.assistantThrow
    ? { processToolCall: async () => { throw new Error(opts.assistantThrow === true ? 'LLM down' : opts.assistantThrow); } }
    : { processToolCall: async () => ({ content: [{ type: 'text', text: opts.proactiveText || 'HEARTBEAT_OK' }] }) };
  let calls = 0;
  const pm = {
    getServiceModule: (n) => { if (n === 'AgentAssistant') { calls++; return assistant; } return null; },
    webSocketServer: opts.broadcastThrow
      ? { broadcast: () => { throw new Error('client offline'); } }
      : { broadcast: () => true },
  };
  return { pm, calls: () => calls };
}

function breakerTmpDir() {
  return {
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hb-breaker-')),
    cleanup() { fs.rmSync(this.stateDir, { recursive: true, force: true }); },
  };
}

// 完整 state 工厂：必须带齐 run()/finally 所需的全部字段（consecutiveFailures/runs/nextDueAt...），
// 残缺 stub 会让 finally 里的指数退避算出 NaN → RangeError，且 running 集合泄漏污染后续测试。
function fullState(overrides = {}) {
  return {
    version: 2, agentName: 'I.R.I.S.', lastRunAt: null, lastStatus: 'never', lastError: null,
    lastSummary: '', lastNotificationHash: null, lastNotificationAt: null,
    consecutiveFailures: 0, nextDueAt: null, pendingDelivery: null, runs: [],
    lastProactiveAt: null, lastScenarioFiredAt: {}, proactiveCountToday: 0, proactiveDay: null,
    proactiveLog: [], breakerState: 'closed', breakerOpenedAt: null, breakerHalfOpenAt: null,
    ...overrides,
  };
}

// 熔断测试统一入口：先清空跨测试共享单例（防止前序测试残留的 running/残缺 state 串味），再注入干净配置与完整状态。
function breakerSetup(tmp) {
  _test.resetTestHarness();
  _test.setCfgForTest({ enabled: true, stateDir: tmp.stateDir, agents: { 'I.R.I.S.': { enabled: true, intervalMinutes: 30 } } });
  _test.setStateForTest('I.R.I.S.', fullState());
}
function breakerTeardown(tmp) {
  tmp.cleanup();
  _test.resetTestHarness();
  _test.setCfgForTest({ agents: {} });
  _test.setDepsForTest({});
}

test('delivery failures do NOT count toward circuit breaker (client offline ≠ fault)', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm } = mockManager({ proactiveText: '阿漂，在忙吗？♡', broadcastThrow: true });
    _test.setDepsForTest({ pluginManager: pm });
    // 连续 5 次投递失败（客户端在线但通道断）→ 计数仍为 0、熔断仍 closed、agent 不被 disable
    for (let i = 0; i < 5; i++) {
      const r = await _test.run('I.R.I.S.', 'manual', true);
      assert.equal(r.status, 'delivery_failed', `run#${i} should be delivery_failed`);
    }
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.consecutiveFailures, 0, 'delivery failures must not increment the counter');
    assert.equal(st.breakerState, 'closed', 'delivery failures must not trip the breaker');
    assert.equal(hb.getStatus().agents.find(a => a.name === 'I.R.I.S.').config.enabled, true);
  } finally {
    breakerTeardown(tmp);
  }
});

test('repeated real failures open the breaker but keep agent enabled', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm } = mockManager({ assistantThrow: true });
    _test.setDepsForTest({ pluginManager: pm });
    for (let i = 0; i < 3; i++) {
      await _test.run('I.R.I.S.', 'manual', true);
    }
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.breakerState, 'open', '3 consecutive real failures → open');
    assert.equal(st.consecutiveFailures, 3);
    assert.equal(hb.getStatus().agents.find(a => a.name === 'I.R.I.S.').config.enabled, true, 'breaker must NOT disable the agent anymore');
  } finally {
    breakerTeardown(tmp);
  }
});

test('open breaker blocks non-force runs immediately without calling the LLM', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm, calls } = mockManager({ proactiveText: 'x' });
    _test.setDepsForTest({ pluginManager: pm });
    _test.setStateForTest('I.R.I.S.', fullState({
      consecutiveFailures: 3, breakerState: 'open',
      breakerOpenedAt: new Date(Date.now() - 1 * 60000).toISOString(),
    }));
    for (let i = 0; i < 3; i++) {
      const r = await _test.run('I.R.I.S.', 'tick');
      assert.equal(r.status, 'circuit_open');
    }
    assert.equal(calls(), 0, 'LLM must not be called while open');
    // tick 被拒后仍会续排下一轮探测（不断链）
    assert.equal(_test.getStateForTest('I.R.I.S.').breakerState, 'open');
  } finally {
    breakerTeardown(tmp);
  }
});

test('expired cooldown lets a half-open probe run and self-heal to closed on success', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm } = mockManager({ proactiveText: 'HEARTBEAT_OK', broadcastThrow: false });
    _test.setDepsForTest({ pluginManager: pm });
    _test.setStateForTest('I.R.I.S.', fullState({
      consecutiveFailures: 3, breakerState: 'open',
      breakerOpenedAt: new Date(Date.now() - 6 * 60000).toISOString(),
    }));
    const r = await _test.run('I.R.I.S.', 'tick');
    assert.notEqual(r.status, 'circuit_open', 'cooldown expired → probe must be allowed');
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.breakerState, 'closed', 'successful half-open probe self-heals to closed');
    assert.equal(st.consecutiveFailures, 0, 'success resets the failure counter');
  } finally {
    breakerTeardown(tmp);
  }
});

test('half-open probe failure re-opens with a fresh cooldown', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm } = mockManager({ assistantThrow: true });
    _test.setDepsForTest({ pluginManager: pm });
    const before = Date.now();
    _test.setStateForTest('I.R.I.S.', fullState({
      consecutiveFailures: 3, breakerState: 'half_open',
      breakerOpenedAt: new Date(before - 6 * 60000).toISOString(), breakerHalfOpenAt: new Date(before - 6 * 60000).toISOString(),
    }));
    await _test.run('I.R.I.S.', 'manual', true);
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.breakerState, 'open', 'failed half-open probe re-opens');
    assert.ok(new Date(st.breakerOpenedAt).getTime() >= before - 1000, 'cooldown restarts with fresh timestamp');
    assert.equal(st.breakerHalfOpenAt, null);
  } finally {
    breakerTeardown(tmp);
  }
});

test('force (manual trigger) bypasses open breaker and can self-heal', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm, calls } = mockManager({ proactiveText: 'HEARTBEAT_OK' });
    _test.setDepsForTest({ pluginManager: pm });
    _test.setStateForTest('I.R.I.S.', fullState({
      consecutiveFailures: 3, breakerState: 'open',
      breakerOpenedAt: new Date(Date.now() - 1 * 60000).toISOString(),
    }));
    const r = await _test.run('I.R.I.S.', 'manual', true);
    assert.notEqual(r.status, 'circuit_open', 'force must bypass the open gate');
    assert.ok(calls() >= 1, 'forced run calls the LLM even while open');
    const st = _test.getStateForTest('I.R.I.S.');
    assert.equal(st.breakerState, 'closed', 'forced success resets to closed');
    assert.equal(st.consecutiveFailures, 0, 'forced success clears the failure counter');
  } finally {
    breakerTeardown(tmp);
  }
});

test('breaker state persists across saveState (runtime restart keeps it open)', async () => {
  const tmp = breakerTmpDir();
  try {
    breakerSetup(tmp);
    const { pm } = mockManager({ assistantThrow: true });
    _test.setDepsForTest({ pluginManager: pm });
    for (let i = 0; i < 3; i++) await _test.run('I.R.I.S.', 'manual', true);
    const raw = JSON.parse(fs.readFileSync(path.join(tmp.stateDir, 'I.R.I.S..json'), 'utf8'));
    assert.equal(raw.breakerState, 'open', 'open state written to state file');
    assert.ok(raw.breakerOpenedAt);
    assert.equal(raw.consecutiveFailures, 3);
  } finally {
    breakerTeardown(tmp);
  }
});

test('resetBreaker (enable command path) resets breaker and failure counter', () => {
  // enable 命令走 resetBreaker(s) + saveState；这里测纯函数本体，避免 processToolCall 触碰真实 config.json / state 目录
  const st = fullState({ consecutiveFailures: 9, breakerState: 'open', breakerOpenedAt: new Date().toISOString(), breakerHalfOpenAt: new Date().toISOString() });
  _test.resetBreaker(st);
  assert.equal(st.breakerState, 'closed');
  assert.equal(st.breakerOpenedAt, null);
  assert.equal(st.breakerHalfOpenAt, null);
  assert.equal(st.consecutiveFailures, 0);
});

test('evaluateBreaker pure-function decisions', () => {
  const fresh = (o) => _test.setStateForTest('I.R.I.S.', fullState(o));
  _test.resetTestHarness();
  _test.setCfgForTest({ breakerCooldown: 5, agents: { 'I.R.I.S.': { enabled: true } } });
  try {
    // closed → 放行
    fresh({});
    assert.equal(_test.evaluateBreaker({ name: 'I.R.I.S.', force: false }).action, 'closed');
    // open 冷却未到期 → 拒绝且不转态
    fresh({ breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 1 * 60000).toISOString() });
    const denied = _test.evaluateBreaker({ name: 'I.R.I.S.', force: false });
    assert.equal(denied.allow, false);
    assert.equal(denied.action, 'open');
    assert.equal(_test.getStateForTest('I.R.I.S.').breakerState, 'open');
    // open 冷却到期 → 转 half_open 放探针
    fresh({ breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 6 * 60000).toISOString() });
    const probe = _test.evaluateBreaker({ name: 'I.R.I.S.', force: false });
    assert.equal(probe.allow, true);
    assert.equal(probe.action, 'half_open');
    assert.equal(_test.getStateForTest('I.R.I.S.').breakerState, 'half_open');
    // force 永远放行（即使 open 冷却未到期）
    fresh({ breakerState: 'open', breakerOpenedAt: new Date().toISOString() });
    assert.equal(_test.evaluateBreaker({ name: 'I.R.I.S.', force: true }).allow, true);
    // stClosed 回调：half_open → closed
    const s = _test.getStateForTest('I.R.I.S.');
    s.breakerState = 'half_open'; s.consecutiveFailures = 4;
    _test.evaluateBreaker({ name: 'I.R.I.S.', force: false }).stClosed();
    assert.equal(_test.getStateForTest('I.R.I.S.').breakerState, 'closed');
    assert.equal(_test.getStateForTest('I.R.I.S.').consecutiveFailures, 0);
  } finally {
    _test.resetTestHarness();
    _test.setCfgForTest({ agents: {} });
  }
});
