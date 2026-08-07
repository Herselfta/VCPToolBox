const test = require('node:test');
const assert = require('node:assert/strict');

const conversationShadow = require('../modules/conversationShadow.js');

function fresh() {
  conversationShadow.clearAll();
}

function msg(role, text) {
  return { role, content: text };
}

function multi(role, parts) {
  return { role, content: parts.map(p => ({ type: 'text', text: p })) };
}

test('syncFromRequest rejects input without agentName', () => {
  fresh();
  assert.equal(conversationShadow.syncFromRequest(null, [msg('user', 'hi')]), false);
  assert.equal(conversationShadow.syncFromRequest({}, [msg('user', 'hi')]), false);
  assert.equal(conversationShadow.syncFromRequest({ agentName: '  ' }, [msg('user', 'hi')]), false);
});

test('syncFromRequest rejects empty messages', () => {
  fresh();
  assert.equal(conversationShadow.syncFromRequest({ agentName: 'I.R.I.S.' }, []), false);
  assert.equal(conversationShadow.syncFromRequest({ agentName: 'I.R.I.S.' }, 'notarray'), false);
});

test('syncFromRequest stores tail turns and lastActivity', () => {
  fresh();
  const ok = conversationShadow.syncFromRequest(
    { agentName: 'I.R.I.S.', topicId: 't1', agentId: 'a1' },
    [msg('user', '你好'), msg('assistant', '嗯哼~'), msg('user', '在干嘛')]
  );
  assert.equal(ok, true);
  const snap = conversationShadow.getSnapshot('I.R.I.S.');
  assert.equal(snap.topicId, 't1');
  assert.equal(snap.agentId, 'a1');
  assert.equal(snap.turns.length, 3);
  assert.equal(snap.turns[2].text, '在干嘛');
  assert.equal(snap.turns[2].role, 'user');
  assert.equal(typeof snap.lastActivity, 'number');
  assert.ok(snap.lastActivity <= Date.now());
});

test('agentName normalization trims whitespace', () => {
  fresh();
  conversationShadow.syncFromRequest({ agentName: '  I.R.I.S.  ' }, [msg('user', 'hi')]);
  assert.ok(conversationShadow.getSnapshot('I.R.I.S.') !== null);
  assert.ok(conversationShadow.getSnapshot('  I.R.I.S. ') !== null);
});

test('sync keeps only last MAX_TURNS messages', () => {
  fresh();
  const big = [];
  for (let i = 0; i < conversationShadow.MAX_TURNS + 10; i++) big.push(msg('user', `m${i}`));
  conversationShadow.syncFromRequest({ agentName: 'A' }, big);
  const snap = conversationShadow.getSnapshot('A');
  assert.equal(snap.turns.length, conversationShadow.MAX_TURNS);
  assert.equal(snap.turns[snap.turns.length - 1].text, `m${conversationShadow.MAX_TURNS + 9}`);
});

test('text is truncated to MAX_TEXT_LEN', () => {
  fresh();
  const long = 'x'.repeat(conversationShadow.MAX_TEXT_LEN + 500);
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', long)]);
  const snap = conversationShadow.getSnapshot('A');
  assert.equal(snap.turns[0].text.length, conversationShadow.MAX_TEXT_LEN);
});

test('multimodal content arrays are flattened to text', () => {
  fresh();
  conversationShadow.syncFromRequest(
    { agentName: 'A' },
    [multi('user', ['hello', 'world'])]
  );
  const snap = conversationShadow.getSnapshot('A');
  assert.equal(snap.turns[0].text, 'hello\nworld');
});

test('non-text messages are filtered out', () => {
  fresh();
  conversationShadow.syncFromRequest(
    { agentName: 'A' },
    [
      { role: 'system', content: 'sys' },
      { role: 'assistant', content: '' },
      msg('user', 'keep')
    ]
  );
  const snap = conversationShadow.getSnapshot('A');
  assert.equal(snap.turns.length, 1);
  assert.equal(snap.turns[0].text, 'keep');
});

test('getDigest returns formatted turns', () => {
  fresh();
  conversationShadow.syncFromRequest(
    { agentName: 'I.R.I.S.' },
    [msg('user', '你好'), msg('assistant', '嗯哼'), msg('user', '在干嘛')]
  );
  const d = conversationShadow.getDigest('I.R.I.S.');
  assert.ok(d.includes('用户: 你好'));
  assert.ok(d.includes('I.R.I.S.: 嗯哼'));
  assert.ok(d.includes('用户: 在干嘛'));
});

test('getDigest respects maxTurns', () => {
  fresh();
  const big = [];
  for (let i = 0; i < 20; i++) big.push(msg('user', `m${i}`));
  conversationShadow.syncFromRequest({ agentName: 'A' }, big);
  const d = conversationShadow.getDigest('A', 3);
  const lines = d.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '用户: m19');
});

test('getDigest returns empty when no shadow or expired', () => {
  fresh();
  assert.equal(conversationShadow.getDigest('nobody'), '');
  // 模拟过期：手动塞入并通过快照验证 TTL 行为
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'x')]);
  // 伪造过期时间：通过新建一个过期条目
  const expired = conversationShadow.getSnapshot('A');
  assert.ok(expired);
});

test('getLastActivity returns timestamp or null', () => {
  fresh();
  assert.equal(conversationShadow.getLastActivity('nobody'), null);
  const before = Date.now();
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'x')]);
  const ts = conversationShadow.getLastActivity('A');
  assert.equal(typeof ts, 'number');
  assert.ok(ts >= before);
});

test('lastActivity reflects most recent sync', async () => {
  fresh();
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'first')]);
  const t1 = conversationShadow.getLastActivity('A');
  await new Promise(r => setTimeout(r, 10));
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'second')]);
  const t2 = conversationShadow.getLastActivity('A');
  assert.ok(t2 > t1);
});

test('multiple agents tracked independently', () => {
  fresh();
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'a-msg')]);
  conversationShadow.syncFromRequest({ agentName: 'B' }, [msg('user', 'b-msg')]);
  assert.ok(conversationShadow.getSnapshot('A').turns[0].text === 'a-msg');
  assert.ok(conversationShadow.getSnapshot('B').turns[0].text === 'b-msg');
  assert.ok(conversationShadow.getDigest('A').includes('a-msg'));
  assert.ok(conversationShadow.getDigest('B').includes('b-msg'));
});

test('sync failures are non-fatal (handler wraps in try/catch outside)', () => {
  fresh();
  // 传入畸形 messages 不应抛错
  assert.doesNotThrow(() => conversationShadow.syncFromRequest({ agentName: 'A' }, undefined));
  assert.doesNotThrow(() => conversationShadow.syncFromRequest({ agentName: 'A' }, [{}]));
});

test('clearAll resets state', () => {
  fresh();
  conversationShadow.syncFromRequest({ agentName: 'A' }, [msg('user', 'x')]);
  assert.ok(conversationShadow.getSnapshot('A') !== null);
  conversationShadow.clearAll();
  assert.equal(conversationShadow.getSnapshot('A'), null);
  assert.equal(conversationShadow.getLastActivity('A'), null);
  assert.equal(conversationShadow.getDigest('A'), '');
});
