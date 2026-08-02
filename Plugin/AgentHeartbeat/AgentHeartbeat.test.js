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
