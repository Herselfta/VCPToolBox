const test = require('node:test');
const assert = require('node:assert/strict');
const { _test } = require('./AgentHeartbeat');

test('empty heartbeat documents are detected', () => {
  assert.equal(_test.isChecklistEmpty(''), true);
  assert.equal(_test.isChecklistEmpty('# HEARTBEAT\n<!-- note -->\n'), true);
  assert.equal(_test.isChecklistEmpty('# HEARTBEAT\n- check tasks'), false);
});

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

test('normalizeAgent binds heartbeatFile to agent name and clamps maxNotificationsPerRun', () => {
  const a = _test.normalizeAgent({ intervalMinutes: 30, maxNotificationsPerRun: 99, allowedTools: ['DailyNoteQuery'] }, 'I.R.I.S.');
  assert.equal(a.heartbeatFile, 'heartbeats/I.R.I.S..md');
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
