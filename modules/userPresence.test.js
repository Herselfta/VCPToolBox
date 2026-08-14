// modules/userPresence.test.js
//
// userPresence 单测（node:test）。与仓内 AgentHeartbeat.test.js 同款风格：
// 不真 spawn shell（_test.setShellProbeForTest 注入假壳 / ingestRaw 直喂），
// 每个用例 resetForTest 隔离。运行：node --test modules/userPresence.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.HEARTBEAT_PRESENCE_ENABLED = 'true';
const up = require('./userPresence');
const t = up._test;

function reset(envPatch = {}) {
  t.resetForTest();
  // 清掉上一个用例可能残留的环境键
  for (const k of Object.keys(process.env)) if (/^PRESENCE_/.test(k)) delete process.env[k];
  process.env.HEARTBEAT_PRESENCE_ENABLED = 'true';
  Object.assign(process.env, envPatch);
}

test('cleanTitle strips windows paths to basename, urls to origin path, control chars; truncates', () => {
  reset();
  assert.equal(up.cleanTitle('C:\\Users\\apiao\\secret\\heartbeat.js - VS Code'), 'heartbeat.js - VS Code');
  assert.equal(up.cleanTitle('E:/proj/notes.md - Obsidian v1'), 'notes.md - Obsidian v1');
  assert.equal(up.cleanTitle('github.com — https://github.com/x/y?tab=readme#top'), 'github.com — https://github.com/x/y');
  assert.equal(up.cleanTitle('a\x00b\x1fc'), 'a b c');
  assert.equal(up.cleanTitle('a\x00\x01\x02b'), 'a b'); // 相邻控制符合并为一个空格
  assert.equal(up.cleanTitle('x'.repeat(200), 60).length, 60);
  assert.equal(up.cleanTitle(''), '');
});

test('denylist app is fully masked: app/title never leak', () => {
  reset({ PRESENCE_APP_DENYLIST: 'wechat,telegram' });
  const p = t.ingestRaw({ interactive: true, app: 'WeChat', title: '秘密聊天 - 某人', osIdleMs: 100 });
  assert.equal(p.ok, true);
  assert.equal(p.app, null);
  assert.equal(p.title, '');
  assert.equal(p.flowState, 'present');
});

test('allowlist non-empty masks apps not listed', () => {
  reset({ PRESENCE_APP_ALLOWLIST: 'code' });
  const hidden = t.ingestRaw({ interactive: true, app: 'chrome', title: 'private browsing', osIdleMs: 100 });
  assert.equal(hidden.app, null);
  const shown = t.ingestRaw({ interactive: true, app: 'Code', title: 'main.js - proj', osIdleMs: 100 });
  assert.equal(shown.app, 'Code');
  assert.equal(shown.title, 'main.js - proj');
});

test('flowState: deep_flow needs flow app + long dwell; idle unknown falls to unknown', () => {
  reset({ PRESENCE_FLOW_APPS: 'code', PRESENCE_FLOW_DWELL_MIN_MS: String(25 * 60000) });
  // 第一拍：刚切到 code，dwell≈0 → present
  let p = t.ingestRaw({ interactive: true, app: 'Code', title: 'a.js', osIdleMs: 200 });
  assert.equal(p.flowState, 'present');
  assert.equal(p.dwellMs, 0);
  // 伪造历史：把缓冲整体推早 40 分钟（recentSnapshot 元素与内部缓冲同引用），再吃同 app 的一拍 → dwell≥40min → deep_flow
  for (const r of t.recentSnapshot()) r.at -= 40 * 60000;
  p = t.ingestRaw({ interactive: true, app: 'Code', title: 'a.js', osIdleMs: 200 });
  assert.ok(p.dwellMs >= 40 * 60000, `dwellMs should be ≥40min, got ${p.dwellMs}`);
  assert.equal(p.flowState, 'deep_flow');
});

test('flowState away / unknown transitions', () => {
  reset({ PRESENCE_AWAY_MS: '600000' });
  const away = t.ingestRaw({ interactive: true, app: 'chrome', title: 'x', osIdleMs: 900000 });
  assert.equal(away.flowState, 'away');
  const unknown = t.ingestRaw({ interactive: true, app: 'chrome', title: 'x', osIdleMs: 120000 }); // 灰区：>30s 但 <10min
  assert.equal(unknown.flowState, 'unknown');
  const noIdle = t.ingestRaw({ interactive: true, app: 'chrome', title: 'x', osIdleMs: -1 });
  assert.equal(noIdle.osIdleMs, null);
  assert.equal(noIdle.flowState, 'unknown');
});

test('dwell resets when foreground app switches', () => {
  reset();
  t.ingestRaw({ interactive: true, app: 'Code', title: 'a', osIdleMs: 100 });
  for (const r of t.recentSnapshot()) r.at -= 50 * 60000;
  const switched = t.ingestRaw({ interactive: true, app: 'chrome', title: 'b', osIdleMs: 100 });
  assert.equal(switched.dwellMs, 0);
});

test('detectEdges: returnedFromAway fires on away→present edge, not on stale baseline or single sample', () => {
  reset({ PRESENCE_AWAY_MS: '600000', PRESENCE_IDLE_PRESENT_MS: '30000' });
  assert.equal(up.detectEdges().returnedFromAway, false); // <2 拍
  t.ingestRaw({ interactive: true, app: 'code', title: '', osIdleMs: 900000 });
  t.ingestRaw({ interactive: true, app: 'code', title: '', osIdleMs: 500 });
  assert.equal(up.detectEdges().returnedFromAway, true);
  // 陈旧基线：两拍间隔 2 小时（> max(30min, 3×awayMs)=30min）→ 不算边沿
  t.resetForTest(); process.env.HEARTBEAT_PRESENCE_ENABLED = 'true';
  t.ingestRaw({ interactive: true, app: 'code', title: '', osIdleMs: 900000 });
  const buf = t.recentSnapshot(); buf[0].at -= 2 * 60 * 60000;
  t.ingestRaw({ interactive: true, app: 'code', title: '', osIdleMs: 500 });
  assert.equal(up.detectEdges().returnedFromAway, false);
});

test('probePresence: disabled → ok:false; non-interactive session → degraded', async () => {
  reset({ HEARTBEAT_PRESENCE_ENABLED: 'false' });
  const off = await up.probePresence();
  assert.equal(off.ok, false);
  assert.equal(off.reason, 'disabled');

  reset();
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: false, app: '', title: '', osIdleMs: 123 }));
  const p = await up.probePresence();
  assert.equal(p.ok, true);
  assert.equal(p.degraded, true);
  assert.equal(p.flowState, 'unknown');
  assert.equal(await up.isUserPresent(), null);
  assert.equal(await up.getPresenceSummary(), '');
});

test('probePresence caches success within ttl; failure not cached', async () => {
  reset();
  let calls = 0;
  t.setShellProbeForTest(async () => { calls++; return JSON.stringify({ interactive: true, app: 'code', title: 'x', osIdleMs: 100 }); });
  await up.probePresence();
  await up.probePresence();
  assert.equal(calls, 1); // 缓存命中
  t.setShellProbeForTest(async () => { throw new Error('boom'); });
  t.setCacheForTest(null);
  const failed = await up.probePresence();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'probe_failed');
  // 失败不缓存：恢复后下一拍立刻可用
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: true, app: 'code', title: 'x', osIdleMs: 100 }));
  const ok = await up.probePresence();
  assert.equal(ok.ok, true);
});

test('getPresenceSummary produces one-line context-appropriate summaries', async () => {
  reset({ PRESENCE_AWAY_MS: '600000' });
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: true, app: 'chrome', title: '', osIdleMs: 900000 }));
  assert.match(await up.getPresenceSummary(), /不在电脑前/);
  t.setCacheForTest(null);
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: true, app: 'zen', title: 'bilibili', osIdleMs: 500 }));
  assert.match(await up.getPresenceSummary(), /阿漂正在用 zen（bilibili）/);
});

test('isUserPresent / isDeepFlow tri-state (true/false/null)', async () => {
  reset({ PRESENCE_AWAY_MS: '600000' });
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: true, app: 'zen', title: '', osIdleMs: 500 }));
  assert.equal(await up.isUserPresent(), true);
  t.setCacheForTest(null);
  t.setShellProbeForTest(async () => JSON.stringify({ interactive: true, app: 'zen', title: '', osIdleMs: 900000 }));
  assert.equal(await up.isUserPresent(), false);
  assert.equal(await up.isDeepFlow(), false);
});
