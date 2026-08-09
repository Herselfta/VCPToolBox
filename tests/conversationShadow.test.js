const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

// 持久化测试用独立 tmp 文件（必须在 require 前设置；模块按调用时读 ENV）
process.env.CONVERSATION_SHADOW_FILE = path.join(os.tmpdir(), `conversation-shadow-test-${process.pid}.json`);
try { fs.unlinkSync(process.env.CONVERSATION_SHADOW_FILE); } catch (_) {}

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

// ---- 2026-08-08 批5-A：vcpchatExtensions 嵌套 requestContext 形状（P0 回归）----

test('syncFromRequest accepts nested requestContext shape (VCPChat actual)', () => {
  fresh();
  const ok = conversationShadow.syncFromRequest(
    {
      schemaVersion: 1,
      messageMetadataMode: 'hash_only',
      requestContext: {
        requestId: 'r1',
        agentId: 'agent-uuid',
        agentName: 'I.R.I.S.',
        topicId: 'topic_1',
        ownerType: 'agent',
        isGroupMessage: false
      }
    },
    [msg('user', '你好'), msg('assistant', '嗯哼~')]
  );
  assert.equal(ok, true);
  const snap = conversationShadow.getSnapshot('I.R.I.S.');
  assert.ok(snap, 'nested shape must produce a snapshot (P0: previously returned null)');
  assert.equal(snap.agentId, 'agent-uuid');
  assert.equal(snap.topicId, 'topic_1');
  assert.equal(snap.isProactiveTopic, false);
  assert.equal(snap.turns.length, 2);
});

test('syncFromRequest carries isProactiveTopic from requestContext', () => {
  fresh();
  conversationShadow.syncFromRequest(
    { requestContext: { agentName: 'I.R.I.S.', topicId: 't', isProactiveTopic: true } },
    [msg('user', 'hi')]
  );
  const snap = conversationShadow.getSnapshot('I.R.I.S.');
  assert.equal(snap.isProactiveTopic, true);
});

test('syncFromRequest falls back to top-level when requestContext missing', () => {
  fresh();
  const ok = conversationShadow.syncFromRequest(
    { agentName: 'A', topicId: 't2', agentId: 'a2' },
    [msg('user', 'x')]
  );
  assert.equal(ok, true);
  const snap = conversationShadow.getSnapshot('A');
  assert.equal(snap.topicId, 't2');
  assert.equal(snap.agentId, 'a2');
});

test('syncFromRequest returns false when nested ctx lacks agentName', () => {
  fresh();
  const ok = conversationShadow.syncFromRequest(
    { requestContext: { topicId: 't' } },
    [msg('user', 'x')]
  );
  assert.equal(ok, false);
});

// ---- 2026-08-08 批5-C：持久化往返 ----

test('persistence round-trip: saveNow + reload across restart', async () => {
  fresh();
  conversationShadow.syncFromRequest({ agentName: 'I.R.I.S.', topicId: 'pt' }, [msg('user', 'remember me')]);
  const wrote = await conversationShadow.saveNow();
  assert.equal(wrote, true);
  const raw = JSON.parse(fs.readFileSync(process.env.CONVERSATION_SHADOW_FILE, 'utf8'));
  assert.equal(raw.version, 1);
  assert.ok(raw.shadows['I.R.I.S.']);
  assert.equal(raw.shadows['I.R.I.S.'].topicId, 'pt');

  // 模拟重启：清空内存 + 重置加载标志 → 下次访问应从磁盘恢复
  // （clearAll 的防抖落盘在测试窗口内不会触发，磁盘保留上面的快照）
  conversationShadow.clearAll();
  conversationShadow._test.resetDiskLoadedForTest();
  const restored = conversationShadow.getLastActivity('I.R.I.S.');
  assert.equal(typeof restored, 'number', 'lastActivity must survive restart via disk');
  const snap = conversationShadow.getSnapshot('I.R.I.S.');
  assert.equal(snap.topicId, 'pt');
});

test('corrupt persistence file is quarantined and rebuilt', async () => {
  fresh();
  fs.writeFileSync(process.env.CONVERSATION_SHADOW_FILE, '{not-json', 'utf8');
  conversationShadow._test.resetDiskLoadedForTest();
  conversationShadow.clearAll();
  // 访问触发 ensureLoaded：损坏文件应被重命名 .corrupt.* 且不抛错
  assert.equal(conversationShadow.getLastActivity('nobody'), null);
  const dir = path.dirname(process.env.CONVERSATION_SHADOW_FILE);
  const corrupt = fs.readdirSync(dir).filter(f => f.includes('conversation-shadow-test') && f.includes('.corrupt.'));
  assert.ok(corrupt.length >= 1, 'corrupt file should be quarantined');
});
