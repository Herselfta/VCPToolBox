const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { _test } = require('../Plugin/OpenHerPersona/OpenHerPersona.js');
const { summarizeMoodTrajectory, pushMoodTrajectory, ensureOpenHerAxisStateColumns, MOOD_TRAJECTORY_CAP } = _test;

function mkState(traj = []) { return { moodTrajectory: traj, lastObservedAt: '2026-08-01T00:00:00.000Z', lastInputHash: 'h0' }; }
function mood(label, arousal = 0.5, extra = {}) {
  return { label, positive: 0.5, negative: 0.3, arousal, archetypes: { primary: { label } }, ...extra };
}

test('summarizeMoodTrajectory on empty trajectory returns nulls', () => {
  const s = summarizeMoodTrajectory(mkState([]));
  assert.equal(s.currentLabel, null);
  assert.equal(s.residenceTurns, 0);
  assert.equal(s.trend, null);
  assert.equal(s.momentum, 0);
});

test('summarizeMoodTrajectory single frame has residenceTurns=1 and no trend', () => {
  const s = summarizeMoodTrajectory(mkState([{ label: '明亮跃动', arousal: 0.7 }]));
  assert.equal(s.currentLabel, '明亮跃动');
  assert.equal(s.residenceTurns, 1);
  assert.equal(s.trend, null);
  assert.equal(s.momentum, 0);
});

test('residenceTurns counts consecutive same-label frames from the end', () => {
  const traj = [
    { label: '明亮跃动', arousal: 0.6 },
    { label: '封冻结壳', arousal: 0.2 },
    { label: '封冻结壳', arousal: 0.15 },
    { label: '封冻结壳', arousal: 0.1 },
  ];
  const s = summarizeMoodTrajectory(mkState(traj));
  assert.equal(s.residenceTurns, 3);
  assert.equal(s.currentLabel, '封冻结壳');
});

test('trend shows last-two-frame direction', () => {
  const traj = [
    { label: '明亮跃动', arousal: 0.6 },
    { label: '焦灼受压', arousal: 0.8 },
  ];
  const s = summarizeMoodTrajectory(mkState(traj));
  assert.equal(s.trend, '明亮跃动→焦灼受压');
  assert.equal(s.momentum, 0.2);
});

test('momentum is negative when arousal drops', () => {
  const traj = [
    { label: '焦灼受压', arousal: 0.8 },
    { label: '黯淡下沉', arousal: 0.3 },
  ];
  const s = summarizeMoodTrajectory(mkState(traj));
  assert.equal(s.momentum, -0.5);
});

test('summarizeMoodTrajectory never throws on null state', () => {
  const s = summarizeMoodTrajectory(null);
  assert.equal(s.currentLabel, null);
  assert.equal(s.residenceTurns, 0);
});

test('pushMoodTrajectory appends and caps at MOOD_TRAJECTORY_CAP', () => {
  const state = mkState([]);
  for (let i = 0; i < MOOD_TRAJECTORY_CAP + 5; i += 1) pushMoodTrajectory(state, mood(`L${i}`, 0.4));
  assert.equal(state.moodTrajectory.length, MOOD_TRAJECTORY_CAP);
  // oldest dropped, latest is L(cap+4)
  assert.equal(state.moodTrajectory[state.moodTrajectory.length - 1].label, `L${MOOD_TRAJECTORY_CAP + 4}`);
});

test('pushMoodTrajectory stores lightweight fields, not full mood object', () => {
  const state = mkState([]);
  pushMoodTrajectory(state, mood('探求炽热', 0.9, { expression: { sentence: 'huge' }, archetypes: { primary: { label: '探求炽热' } } }));
  const entry = state.moodTrajectory[0];
  assert.equal(entry.label, '探求炽热');
  assert.equal(entry.archetype, '探求炽热');
  assert.equal(entry.arousal, 0.9);
  assert.equal(entry.at, state.lastObservedAt);
  assert.equal(entry.inputHash, 'h0');
  assert.ok(!entry.expression, 'must not store full mood object');
});

test('pushMoodTrajectory no-ops on falsy mood', () => {
  const state = mkState([]);
  pushMoodTrajectory(state, null);
  assert.equal(state.moodTrajectory.length, 0);
});

test('ensureOpenHerAxisStateColumns adds mood_trajectory_json and is idempotent', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE openher_axis_state (
    agent_key TEXT PRIMARY KEY,
    agent_label TEXT NOT NULL,
    psy_gender REAL NOT NULL,
    cognitive_json TEXT NOT NULL,
    affective_json TEXT NOT NULL,
    drive_json TEXT NOT NULL,
    coupling_json TEXT NOT NULL,
    observation_count INTEGER NOT NULL DEFAULT 0,
    last_observed_at TEXT,
    last_input_hash TEXT,
    last_observation_json TEXT,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  ensureOpenHerAxisStateColumns(db);
  const cols = () => new Set(db.prepare("PRAGMA table_info(openher_axis_state)").all().map(c => c.name));
  const after1 = cols();
  assert.ok(after1.has('gender_json'), 'gender_json added');
  assert.ok(after1.has('baseline_json'), 'baseline_json added');
  assert.ok(after1.has('mood_trajectory_json'), 'mood_trajectory_json added');
  // run again — must not throw (PRAGMA guard) and no duplicate column
  ensureOpenHerAxisStateColumns(db);
  const after2 = cols();
  assert.equal(after2.size, after1.size);
  // default value is [] so a fresh row reads back as a JSON array
  db.prepare("INSERT INTO openher_axis_state (agent_key, agent_label, psy_gender, cognitive_json, affective_json, drive_json, coupling_json, updated_at, created_at) VALUES ('k','l',0.5,'{}','{}','{}','{}','t','t')").run();
  const row = db.prepare("SELECT mood_trajectory_json FROM openher_axis_state WHERE agent_key='k'").get();
  assert.deepEqual(JSON.parse(row.mood_trajectory_json), []);
  db.close();
});
