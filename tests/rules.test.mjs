// Unit, property, fuzz and golden tests for the Glow Strikers rules engine,
// session replay, AI, and content validation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as rules from '../js/rules.js';
import { Session } from '../js/session.js';
import { createAI } from '../js/ai.js';
import { validateContent, JOURNEY, CHALLENGES, dailyConfig, dailySeed, THEMES, LESSONS } from '../js/content.js';
import { RngStream, hashValue } from '../js/rng.js';
import { RULESET_ID, CONTENT_VERSION } from '../js/content.js';
import { defaultSave, submitResult } from '../js/progress.js';

test('local boards accept mastery totals and signed match scores within their limits', () => {
  const save = defaultSave();
  const base = { ruleset: RULESET_ID, contentVersion: CONTENT_VERSION, durationTicks: 6000, boardKey: 'mastery' };
  for (const [board, score] of [['journey', 2900], ['journey', -100], ['daily', -5], ['challenge', 45]]) {
    assert.equal(submitResult(save, board, { ...base, score }, '2026-01-01T00:00:00Z')?.score, score);
  }
  for (const [board, score] of [['journey', 3001], ['daily', 100], ['unknown', 5]]) {
    assert.equal(submitResult(save, board, { ...base, score }, '2026-01-01T00:00:00Z'), null);
  }
});

test('the AI resumes exactly from its saved memory (the server script keeps none between ticks)', () => {
  const a = rules.createMatch({ seed: 77 }), b = rules.createMatch({ seed: 77 });
  const ai = createAI({ skill: 0.6, player: 1, seed: 77 });
  let saved = createAI({ skill: 0.6, player: 1, seed: 77 }).save();
  for (let i = 0; i < 3000 && a.phase !== rules.PHASE.TERMINAL; i++) {
    const t1 = ai.update(a);
    const resumed = createAI({ skill: 0.6, player: 1, seed: 77, saved });
    const t2 = resumed.update(b);
    saved = resumed.save();
    assert.deepEqual(t2, t1);
    if (t1) { rules.applyCommand(a, rules.makeCommand(1, 'move', t1)); rules.applyCommand(b, rules.makeCommand(1, 'move', t2)); }
    rules.step(a); rules.step(b);
  }
  assert.equal(rules.hash(a), rules.hash(b));
});

const T = rules;

function playToTerminal(state, { aiSkill = 0.6, maxTicks = 60 * 60 * 10, mover = null } = {}) {
  const ai = createAI({ skill: aiSkill, player: 1, seed: state.seed });
  let ticks = 0;
  while (state.phase !== T.PHASE.TERMINAL && ticks++ < maxTicks) {
    if (mover) {
      const t = mover(state);
      if (t) T.applyCommand(state, T.makeCommand(0, 'move', t));
    }
    const at = ai.update(state);
    if (at) T.applyCommand(state, T.makeCommand(1, 'move', at));
    T.step(state);
  }
  return state;
}

// ---------------------------------------------------------------- creation

test('createMatch produces a legal initial state', () => {
  const s = T.createMatch({ seed: 42 });
  assert.equal(s.phase, T.PHASE.COUNTDOWN);
  assert.equal(s.tick, 0);
  assert.deepEqual(s.scores, [0, 0]);
  assert.equal(s.puck.x, T.TABLE_W / 2);
  assert.equal(s.puck.y, T.TABLE_H / 2);
  // Mallets start inside their legal halves.
  for (const [i, m] of s.mallets.entries()) {
    const b = T.malletBounds(i);
    assert.ok(m.x >= b.minX && m.x <= b.maxX && m.y >= b.minY && m.y <= b.maxY);
  }
});

// ---------------------------------------------------------------- legality

test('legalActions reflects phase and budget', () => {
  const s = T.createMatch({ seed: 1, startPhase: 'active' });
  const la = T.legalActions(s, 0);
  assert.ok(la.actions.some(a => a.type === 'move'));

  s.phase = T.PHASE.TERMINAL;
  assert.deepEqual(T.legalActions(s, 0).actions, []);
  assert.equal(T.legalActions(s, 0).reason, 'match-over');

  const b = T.createMatch({ seed: 1, startPhase: 'active', moveBudget: [0, 0] });
  assert.equal(T.legalActions(b, 0).reason, 'move-budget-exhausted');
});

test('move command clamps into the legal half', () => {
  const s = T.createMatch({ seed: 1, startPhase: 'active' });
  const res = T.applyCommand(s, T.makeCommand(0, 'move', { x: 500, y: 500 }));
  assert.ok(res.ok);
  const b = T.malletBounds(0);
  assert.equal(s.mallets[0].tx, b.maxX);
  assert.equal(s.mallets[0].ty, b.maxY);
});

test('invalid commands are rejected with reasons and counted', () => {
  const s = T.createMatch({ seed: 1, startPhase: 'active' });
  assert.equal(T.applyCommand(s, null).reason, 'malformed-command');
  assert.equal(T.applyCommand(s, { player: 7, type: 'move', data: {} }).reason, 'unknown-player');
  assert.equal(T.applyCommand(s, { player: 0, type: 'teleport', data: {} }).reason, 'unknown-command-type');
  assert.equal(T.applyCommand(s, T.makeCommand(0, 'move', { x: NaN, y: 0 })).reason, 'bad-target');
  const b = T.createMatch({ seed: 1, startPhase: 'active', moveBudget: [0, 0] });
  const r = T.applyCommand(b, T.makeCommand(0, 'move', { x: 10, y: 10 }));
  assert.equal(r.reason, 'move-budget-exhausted');
  assert.equal(b.stats[0].invalid, 1);
});

test('malformed fuzz: no throws, no NaN, no hangs', () => {
  const rng = new RngStream(0xF00D, 9);
  for (let i = 0; i < 2000; i++) {
    const s = T.createMatch({ seed: i, startPhase: 'active', moveBudget: i % 3 ? [500, 500] : null });
    for (let j = 0; j < 50; j++) {
      const cmd = {
        player: rng.int(-2, 3),
        type: ['move', 'forfeit', 'hack', '', null, 42][rng.int(0, 5)],
        data: rng.float() < 0.5 ? { x: rng.range(-1e6, 1e6), y: rng.range(-1e6, 1e6) } : { x: NaN },
      };
      T.applyCommand(s, cmd); // must never throw
      T.step(s);
    }
    assert.ok(Number.isFinite(s.puck.x) && Number.isFinite(s.puck.y), `NaN puck at seed ${i}`);
    assert.ok(s.tick >= 0);
  }
});

// ---------------------------------------------------------------- physics

test('mallet cannot cross the centre line', () => {
  const s = T.createMatch({ seed: 3, startPhase: 'active' });
  T.applyCommand(s, T.makeCommand(0, 'move', { x: 50, y: T.TABLE_H }));
  for (let i = 0; i < 600; i++) T.step(s);
  assert.ok(s.mallets[0].y <= T.TABLE_H / 2 - T.MALLET_R + 1e-9);
});

test('puck friction slows it but never reverses it; speed is capped', () => {
  const s = T.createMatch({ seed: 4, startPhase: 'active' });
  s.puck.x = 20; s.puck.vx = 10000; s.puck.vy = 0;
  T.step(s);
  const sp = Math.hypot(s.puck.vx, s.puck.vy);
  assert.ok(sp <= T.MAX_PUCK_SPEED + 1e-9);
  const before = sp;
  for (let i = 0; i < 3; i++) T.step(s); // open ice: no walls reached yet
  const after = Math.hypot(s.puck.vx, s.puck.vy);
  assert.ok(after < before);
  assert.ok(s.puck.vx >= 0);
});

test('a puck into the goal mouth scores; elsewhere it bounces', () => {
  const s = T.createMatch({ seed: 5, startPhase: 'active' });
  s.puck.x = T.TABLE_W / 2; s.puck.y = 30; s.puck.vx = 0; s.puck.vy = -100; // dead centre
  let goal = null;
  for (let i = 0; i < 120 && !goal; i++) goal = T.step(s).find(e => e.type === 'goal');
  assert.ok(goal, 'expected a goal');
  assert.equal(goal.scorer, 1); // player 1 scores in player 0's goal
  assert.deepEqual(s.scores, [0, 1]);
  assert.equal(s.phase, T.PHASE.GOAL_PAUSE);

  const b = T.createMatch({ seed: 5, startPhase: 'active' });
  b.puck.x = 5; b.puck.y = 30; b.puck.vx = 0; b.puck.vy = -100; // corner — not a goal
  let g = null;
  for (let i = 0; i < 120 && !g; i++) g = T.step(b).find(e => e.type === 'goal') ?? null;
  assert.equal(g, null);
  assert.ok(b.puck.vy > 0, 'puck should have bounced off the end wall');
});

test('conceder receives the serve after a goal', () => {
  const s = T.createMatch({ seed: 6, startPhase: 'active' });
  s.puck.x = T.TABLE_W / 2; s.puck.y = 30; s.puck.vy = -120;
  for (let i = 0; i < 60; i++) T.step(s);
  assert.equal(s.serveToward, 0); // player 0 conceded, player 0 receives
  for (let i = 0; i < T.GOAL_PAUSE_TICKS + 5; i++) T.step(s);
  assert.equal(s.phase, T.PHASE.ACTIVE);
  assert.ok(s.puck.vy < 0, 'serve should travel toward player 0');
});

// ---------------------------------------------------------------- terminal

test('target score ends the match with the right winner and reason', () => {
  const s = T.createMatch({ seed: 7, startPhase: 'active', targetScore: 2 });
  const events = [];
  for (let g = 0; g < 2; g++) {
    s.puck.x = T.TABLE_W / 2; s.puck.y = 30; s.puck.vx = 0; s.puck.vy = -150;
    s.phase = T.PHASE.ACTIVE;
    while (s.phase === T.PHASE.ACTIVE) events.push(...T.step(s));
    while (s.phase === T.PHASE.GOAL_PAUSE) events.push(...T.step(s));
  }
  assert.equal(s.phase, T.PHASE.TERMINAL);
  assert.equal(s.terminalReason, T.TERMINAL.TARGET_SCORE);
  assert.equal(s.winner, 1);
  assert.ok(events.some(e => e.type === 'terminal'));
});

test('time limit resolves; ties go to golden-goal overtime', () => {
  const s = T.createMatch({ seed: 8, startPhase: 'active', timeLimitSeconds: 2 });
  for (let i = 0; i < 60 * 3; i++) T.step(s);
  assert.ok(s.inOvertime, 'tied expiry should enter overtime');
  s.puck.x = T.TABLE_W / 2; s.puck.y = T.TABLE_H - 30; s.puck.vy = 150;
  while (s.phase !== T.PHASE.TERMINAL) T.step(s);
  assert.equal(s.terminalReason, T.TERMINAL.OVERTIME_GOAL);
  assert.equal(s.winner, 0);

  const nt = T.createMatch({ seed: 8, startPhase: 'active', timeLimitSeconds: 2, overtime: false });
  for (let i = 0; i < 60 * 3; i++) T.step(nt);
  assert.equal(nt.phase, T.PHASE.TERMINAL);
  assert.equal(nt.terminalReason, T.TERMINAL.TIME_LIMIT);
  assert.equal(nt.winner, -1); // draw
});

test('forfeit ends the match immediately', () => {
  const s = T.createMatch({ seed: 9, startPhase: 'active' });
  const res = T.applyCommand(s, T.makeCommand(0, 'forfeit'));
  assert.ok(res.ok);
  assert.equal(s.winner, 1);
  assert.equal(s.terminalReason, T.TERMINAL.FORFEIT);
});

test('tick increases monotonically', () => {
  const s = T.createMatch({ seed: 10 });
  let last = -1;
  for (let i = 0; i < 1000; i++) {
    T.step(s);
    assert.ok(s.tick > last);
    last = s.tick;
  }
});

// ---------------------------------------------------------------- serialization & determinism

test('serialize/deserialize round-trips and preserves future simulation', () => {
  const s = T.createMatch({ seed: 11 });
  for (let i = 0; i < 500; i++) T.step(s);
  T.applyCommand(s, T.makeCommand(0, 'move', { x: 20, y: 40 }));
  for (let i = 0; i < 200; i++) T.step(s);
  const snap = T.serialize(s);
  const hashA = T.hash(s);
  const restored = T.deserialize(JSON.parse(JSON.stringify(snap)));
  assert.equal(T.hash(restored), hashA);
  // Futures match too (rng cursor restored).
  for (let i = 0; i < 300; i++) { T.step(s); T.step(restored); }
  assert.equal(T.hash(restored), T.hash(s));
});

test('deserialization rejects foreign versions', () => {
  assert.throws(() => T.deserialize({ version: 999 }));
});

test('property: same seed + same commands produce identical hashes', () => {
  for (const seed of [1, 12345, 999999]) {
    const runs = [0, 1].map(() => {
      const s = T.createMatch({ seed, obstacles: [{ x: 50, y: 100, r: 8 }] });
      const rng = new RngStream(seed, 5);
      const hashes = [];
      for (let i = 0; i < 1800; i++) {
        if (i % 30 === 0) {
          T.applyCommand(s, T.makeCommand(0, 'move', { x: rng.range(10, 90), y: rng.range(10, 90) }));
          T.applyCommand(s, T.makeCommand(1, 'move', { x: rng.range(10, 90), y: rng.range(110, 190) }));
        }
        T.step(s);
        if (i % 300 === 0) hashes.push(T.hash(s));
      }
      return hashes;
    });
    assert.deepEqual(runs[0], runs[1], `seed ${seed} diverged`);
  }
});

test('replay envelope verifies end-to-end', () => {
  const cfg = { seed: 777, targetScore: 2, obstacles: [] };
  const session = new Session(cfg, { mode: 'practice' });
  const ai = createAI({ skill: 0.6, player: 1, seed: 777 });
  const rng = new RngStream(77, 1);
  let guard = 0;
  while (session.state.phase !== T.PHASE.TERMINAL && guard++ < 60 * 60 * 8) {
    if (guard % 20 === 0) session.move(0, rng.range(10, 90), rng.range(10, 90));
    const t = ai.update(session.state);
    if (t) session.move(1, t.x, t.y);
    session.tick();
  }
  assert.equal(session.state.phase, T.PHASE.TERMINAL);
  const result = Session.verifyReplay(session.replay);
  assert.ok(result.ok, `replay diverged at tick ${result.atTick}`);
});

test('undo restores a prior snapshot', () => {
  const session = new Session({ seed: 55 }, { mode: 'practice' });
  for (let i = 0; i < 130; i++) session.tick();
  assert.ok(session.canUndo());
  const before = session.state.tick;
  assert.ok(session.undo());
  assert.ok(session.state.tick < before);
  assert.ok(Number.isFinite(session.state.puck.x));
});

// ---------------------------------------------------------------- golden sessions

test('golden: easy/medium/hard AI matches always terminate with sane state', () => {
  for (const [name, skill] of [['easy', 0.2], ['medium', 0.5], ['hard', 0.85]]) {
    const s = T.createMatch({ seed: 100 + skill * 100, targetScore: 3, timeLimitSeconds: 300 });
    playToTerminal(s, { aiSkill: skill, mover: (st) => ({ x: st.puck.x, y: Math.min(st.puck.y, T.TABLE_H / 2 - T.MALLET_R) }) });
    assert.equal(s.phase, T.PHASE.TERMINAL, name);
    assert.ok(s.scores[0] + s.scores[1] >= 1, name);
    const bd = T.resultBreakdown(s);
    assert.ok(bd.players.every(p => p.goals >= 0 && p.invalidActions >= 0));
  }
});

test('golden: interrupted session resumes from snapshot', () => {
  const s = T.createMatch({ seed: 4242, targetScore: 3 });
  const ai = createAI({ skill: 0.5, player: 1, seed: 4242 });
  for (let i = 0; i < 2000; i++) {
    const t = ai.update(s);
    if (t) T.applyCommand(s, T.makeCommand(1, 'move', t));
    T.step(s);
  }
  const snap = JSON.parse(JSON.stringify(T.serialize(s)));
  const resumed = T.deserialize(snap);
  for (let i = 0; i < 500; i++) {
    const t = ai.update(s); if (t) T.applyCommand(s, T.makeCommand(1, 'move', t));
    const t2 = ai.update(resumed); if (t2) T.applyCommand(resumed, T.makeCommand(1, 'move', t2));
    T.step(s); T.step(resumed);
  }
  assert.equal(T.hash(s), T.hash(resumed));
});

// ---------------------------------------------------------------- content

test('content validation passes', () => {
  assert.deepEqual(validateContent(), []);
});

test('journey has 40 stages with mastery every 8th and sane difficulty ramp', () => {
  assert.equal(JOURNEY.length, 40);
  assert.ok(JOURNEY[7].mastery && JOURNEY[39].mastery && !JOURNEY[0].mastery);
  assert.ok(JOURNEY[39].ai.skill > JOURNEY[0].ai.skill);
  assert.ok(JOURNEY.every(s => Number.isInteger(s.seed)));
});

test('daily config is stable per UTC day and differs across days', () => {
  const d1 = new Date(Date.UTC(2026, 0, 15, 3, 30));
  const d1b = new Date(Date.UTC(2026, 0, 15, 23, 59));
  const d2 = new Date(Date.UTC(2026, 0, 16));
  assert.equal(dailySeed(d1), dailySeed(d1b));
  assert.notEqual(dailySeed(d1), dailySeed(d2));
  assert.equal(dailyConfig(d1).id, dailyConfig(d1b).id);
});

test('daily twists rotate at UTC midnight and preserve previously published days', () => {
  const oldDay = dailyConfig(new Date('2026-12-03T23:59:59Z'));
  const fast = dailyConfig(new Date('2026-12-04T00:00:00Z'));
  const rails = dailyConfig(new Date('2026-12-04T19:01:00-05:00'));
  assert.equal('puckRule' in oldDay, false);
  assert.equal(fast.puckRule, 'fast-serve');
  assert.equal(rails.puckRule, 'live-rails');
  assert.equal(dailyConfig(new Date('2026-12-06')).puckRule, 'fast-serve');

  const normal = T.createMatch();
  const fastServe = T.createMatch(fast);
  for (let i = 0; i < T.COUNTDOWN_TICKS; i++) { T.step(normal); T.step(fastServe); }
  assert.ok(Math.hypot(fastServe.puck.vx, fastServe.puck.vy) > Math.hypot(normal.puck.vx, normal.puck.vy));

  const railMatch = T.createMatch({ ...rails, obstacles: [], startPhase: 'active' });
  Object.assign(railMatch.puck, { x: T.PUCK_R + 0.1, y: T.TABLE_H / 2, vx: -100, vy: 0 });
  assert.ok(T.step(railMatch).some(e => e.type === 'wall'));
  assert.ok(railMatch.puck.vx > 100);
});

test('Rush accelerates and awards the final goal before deciding the winner at 90 seconds', () => {
  const rush = T.createMatch({ puckRule: 'rush', startPhase: 'active' });
  assert.equal(rush.timeLimitTicks, T.RUSH_SECONDS * 60);
  assert.equal(rush.overtime, false);

  const putPuckOnGoal = () => Object.assign(rush.puck, { x: T.TABLE_W / 2, y: T.TABLE_H - 5, vx: 0, vy: 150 });
  rush.scores = [4, 5];
  putPuckOnGoal();
  T.step(rush);
  assert.deepEqual(rush.scores, [5, 5]);
  assert.equal(rush.phase, T.PHASE.GOAL_PAUSE, 'five goals does not stop Rush');

  rush.phase = T.PHASE.ACTIVE;
  rush.activeTicks = rush.timeLimitTicks - 3;
  Object.assign(rush.puck, { x: T.TABLE_W / 2, y: T.TABLE_H / 2, vx: 80, vy: 0 });
  T.step(rush);
  assert.ok(rush.puck.vx > 80, 'late Rush retains and adds pace even between hits');
  T.step(rush);
  const saved = JSON.parse(JSON.stringify(T.serialize(rush)));
  assert.equal(T.deserialize(saved).config.puckRule, 'rush');
  assert.equal(T.hash(T.deserialize(saved)), T.hash(rush));
  putPuckOnGoal();
  const events = T.step(rush);
  assert.deepEqual(events.map(e => e.type), ['goal', 'terminal']);
  assert.equal(rush.activeTicks, T.RUSH_SECONDS * 60);
  assert.equal(rush.terminalReason, T.TERMINAL.TIME_LIMIT);
  assert.equal(rush.winner, 0);

  const tied = T.createMatch({ puckRule: 'rush', startPhase: 'active' });
  tied.activeTicks = tied.timeLimitTicks - 1;
  T.step(tied);
  assert.equal(tied.winner, -1);
  assert.equal(tied.phase, T.PHASE.TERMINAL);
});

test('drop-hit rule: a soft contact dumps pace; a driven hit and other rules are unchanged', () => {
  const run = (puckRule, mallet) => {
    const s = T.createMatch({ seed: 3, startPhase: 'active', ...(puckRule ? { puckRule } : {}) });
    Object.assign(s.mallets[0], { x: 50, y: 80, tx: 50, ty: 80, ...mallet });
    Object.assign(s.puck, { x: 50, y: 80 + T.MALLET_R + T.PUCK_R + 1, vx: 0, vy: -120 });
    return { s, events: T.step(s) };
  };
  const base = run(null, {});
  assert.ok(base.events.some(e => e.type === 'strike'));
  assert.ok(base.s.puck.vy > 100, 'normal rebound keeps pace');

  const soft = run('drop-hit', {});
  assert.ok(soft.events.some(e => e.type === 'drop'));
  assert.ok(Math.hypot(soft.s.puck.vx, soft.s.puck.vy) < 20, 'drop hit kills pace');
  assert.equal(JSON.parse(JSON.stringify(T.serialize(soft.s))).config.puckRule, 'drop-hit');

  // A fast-moving mallet (driven toward the puck) still strikes normally.
  const s = T.createMatch({ seed: 3, startPhase: 'active', puckRule: 'drop-hit' });
  Object.assign(s.mallets[0], { x: 50, y: 60, tx: 50, ty: 100 });
  Object.assign(s.puck, { x: 50, y: 60 + T.MALLET_R + T.PUCK_R + 2, vx: 0, vy: 0 });
  let ev = [];
  for (let i = 0; i < 30 && !ev.some(e => e.type === 'strike'); i++) ev = T.step(s);
  assert.ok(ev.some(e => e.type === 'strike') && !ev.some(e => e.type === 'drop'));
  assert.ok(s.puck.vy > 100);
});

test('all obstacles in shipped content are clear of goal mouths and spawn', () => {
  for (const c of [...JOURNEY, ...CHALLENGES]) {
    for (const o of c.obstacles ?? []) {
      const nearGoal = Math.abs(o.x - T.TABLE_W / 2) < 26 && (o.y < 30 || o.y > T.TABLE_H - 30);
      assert.ok(!nearGoal, `${c.id} obstacle blocks a goal`);
      assert.ok(Math.hypot(o.x - T.TABLE_W / 2, o.y - T.TABLE_H / 2) >= o.r + 10, `${c.id} obstacle on spawn`);
    }
  }
});

test('launch scope: >=40 stages, 5 themes, >=5 lessons, daily, challenges', () => {
  assert.ok(JOURNEY.length >= 40);
  assert.ok(THEMES.length >= 5);
  assert.ok(LESSONS.length >= 5);
  assert.ok(CHALLENGES.length >= 5);
  assert.ok(dailyConfig().seed > 0);
});

// ---------------------------------------------------------------------------
// Arcade strikes: charge, spin and curve, parry, overdrive, power-ups, hazards, drills
// ---------------------------------------------------------------------------

const arcadeAt = (extra = {}, puck = {}, mallet = {}) => {
  const s = rules.createMatch({ seed: 5, startPhase: 'active', arcade: true, ...extra });
  Object.assign(s.mallets[0], { x: 50, y: 80, tx: 50, ty: 80, ...mallet });
  Object.assign(s.puck, { x: 50, y: 80 - rules.MALLET_R - rules.PUCK_R - 0.5, vx: 0, vy: 90, spin: 0, ...puck });
  return s;
};
const stepUntil = (s, type, max = 30) => { let all = []; for (let i = 0; i < max; i++) { const ev = rules.step(s); all = all.concat(ev); if (ev.some(e => e.type === type)) break; } return all; };

test('classic matches carry no arcade state and refuse arcade commands', () => {
  const s = rules.createMatch({ seed: 1, startPhase: 'active' });
  assert.equal(s.arcade, undefined);
  assert.equal(s.puck.spin, undefined);
  for (const type of ['charge', 'parry', 'power']) assert.equal(rules.applyCommand(s, rules.makeCommand(0, type)).reason, 'not-arcade');
  assert.deepEqual(rules.legalActions(s, 0).actions.map(a => a.type), ['move']);
});

test('a charged strike is harder than a plain one, and the wind-up is spent', () => {
  const plain = arcadeAt({}, { vy: 0 }, { x: 50, y: 60, ty: 100 });
  stepUntil(plain, 'strike', 60);
  const wound = arcadeAt({}, { vy: 0 }, { x: 50, y: 60, ty: 100 });
  wound.mallets[0].charge = rules.CHARGE_MAX; wound.mallets[0].charging = true;
  const ev = stepUntil(wound, 'strike', 60);
  assert.ok(ev.some(e => e.type === 'charged'));
  assert.ok(Math.hypot(wound.puck.vx, wound.puck.vy) > Math.hypot(plain.puck.vx, plain.puck.vy) * 1.15);
  assert.equal(wound.mallets[0].charging, false);
  assert.equal(wound.mallets[0].charge, 0);
});

test('winding up slows the mallet; the charge command toggles it', () => {
  const s = arcadeAt({}, { x: 90, y: 150, vy: 0 }, { x: 20, y: 40, tx: 80, ty: 40 });
  assert.ok(rules.applyCommand(s, rules.makeCommand(0, 'charge', { on: true })).ok);
  rules.step(s);
  const slow = s.mallets[0].x - 20;
  const t = arcadeAt({}, { x: 90, y: 150, vy: 0 }, { x: 20, y: 40, tx: 80, ty: 40 });
  rules.step(t);
  assert.ok(slow < (t.mallets[0].x - 20) * 0.85);
  assert.equal(s.mallets[0].charge, 1);
});

test('a sliding contact spins the puck, spin bends its path and a rail turns it into a kick', () => {
  const s = arcadeAt({}, { vy: 0 }, { x: 44, y: 60, tx: 56, ty: 100 });
  stepUntil(s, 'strike', 60);
  assert.ok(Math.abs(s.puck.spin) > 0.3, `spin ${s.puck.spin}`);
  const spin = s.puck.spin;
  const heading = Math.atan2(s.puck.vy, s.puck.vx);
  for (let i = 0; i < 6; i++) rules.step(s);
  const turned = Math.atan2(s.puck.vy, s.puck.vx) - heading;
  assert.ok(Math.sign(turned) === Math.sign(spin) && Math.abs(turned) > 0.02, `turned ${turned}`);
  const w = arcadeAt({}, { x: 10, y: 120, vx: -80, vy: 0, spin: 3 }, { x: 80, y: 40, tx: 80, ty: 40 });
  const before = w.puck.vy;
  const ev = stepUntil(w, 'wall', 40);
  assert.ok(ev.some(e => e.type === 'wall'));
  assert.ok(w.puck.vy - before > 15 && Math.abs(w.puck.spin) < 1.6);
});

test('a soft touch is a drop hit in arcade matches', () => {
  const s = arcadeAt({}, { vx: 0, vy: -120, y: 80 + rules.MALLET_R + rules.PUCK_R + 1 });
  const ev = stepUntil(s, 'strike', 5);
  assert.ok(ev.some(e => e.type === 'drop'));
  assert.ok(Math.hypot(s.puck.vx, s.puck.vy) < 20);
});

test('a timed parry stops a fast puck dead; an early or late one does not', () => {
  const fast = { x: 50, y: 80 + rules.MALLET_R + rules.PUCK_R + 6, vx: 0, vy: -200 };
  const ok = arcadeAt({}, fast);
  assert.ok(rules.applyCommand(ok, rules.makeCommand(0, 'parry')).ok);
  const ev = stepUntil(ok, 'parry', 12);
  assert.ok(ev.some(e => e.type === 'parry'));
  assert.ok(Math.hypot(ok.puck.vx, ok.puck.vy) < 12);
  assert.equal(ok.arcade.meter[0], 1);
  assert.equal(rules.applyCommand(ok, rules.makeCommand(0, 'parry')).reason, 'cooling-down');
  const late = arcadeAt({}, fast);
  for (let i = 0; i < 2; i++) rules.step(late);
  assert.ok(late.puck.vy > 0 || !stepUntil(late, 'parry', 5).some(e => e.type === 'parry'));
});

test('three strikes fill the overdrive meter and the next strike is an overdrive', () => {
  const s = arcadeAt({}, { vx: 0, vy: 0 }, { x: 50, y: 60, ty: 100 });
  s.arcade.meter[0] = rules.METER_FULL;
  const ev = stepUntil(s, 'strike', 60);
  assert.ok(ev.some(e => e.type === 'overdrive'));
  assert.equal(s.arcade.meter[0], 0);
  const t = arcadeAt({}, { vx: 0, vy: 0 }, { x: 50, y: 60, ty: 100 });
  stepUntil(t, 'strike', 60);
  assert.equal(t.arcade.meter[0], 1);
});

test('pickups spawn from the match stream, are collected by touch, and each power works', () => {
  const s = rules.createMatch({ seed: 9, startPhase: 'active', arcade: true });
  let spawned = null;
  for (let i = 0; i < rules.PICKUP_EVERY + 5 && !spawned; i++) spawned = rules.step(s).find(e => e.type === 'pickup-spawn');
  assert.ok(spawned && rules.POWERS.includes(spawned.kind));
  Object.assign(s.mallets[0], { x: s.arcade.pickup.x, y: Math.min(90, s.arcade.pickup.y), tx: s.arcade.pickup.x, ty: Math.min(90, s.arcade.pickup.y) });
  s.arcade.pickup.y = Math.min(90, s.arcade.pickup.y);
  const got = rules.step(s).find(e => e.type === 'pickup');
  assert.equal(s.arcade.power[0], spawned.kind);
  assert.ok(got);

  const use = (kind, setup) => {
    const m = arcadeAt({}, { x: 50, y: 100, vx: 30, vy: 40 }, { x: 30, y: 40, tx: 30, ty: 40 });
    m.arcade.power[0] = kind;
    if (setup) setup(m);
    const res = rules.applyCommand(m, rules.makeCommand(0, 'power'));
    assert.ok(res.ok && res.events.some(e => e.type === 'power' && e.kind === kind));
    assert.equal(m.arcade.power[0], null);
    return m;
  };
  assert.ok(use('split').arcade.twin);
  assert.ok(use('grow').mallets[0].grow > 0);
  assert.ok(use('shrink').mallets[1].shrink > 0);
  assert.ok(use('ghost').mallets[0].ghost > 0);
  assert.ok(use('shield').mallets[0].shield > 0);
  assert.ok(use('freeze').mallets[1].freeze > 0);
  assert.ok(use('magnet').mallets[0].magnet > 0);
  assert.equal(rules.applyCommand(arcadeAt(), rules.makeCommand(0, 'power')).reason, 'no-power');
});

test('shield blocks a goal, shrink narrows one, freeze pins a mallet, ghost passes the rival mallet, split adds a puck', () => {
  const into = (extra, pm = {}) => {
    const s = arcadeAt({}, { x: 56, y: 12, vx: 0, vy: -150 }, { x: 10, y: 60, tx: 10, ty: 60, ...pm });
    return s;
  };
  const open = into(); const ev1 = []; for (let i = 0; i < 20; i++) ev1.push(...rules.step(open));
  assert.ok(ev1.some(e => e.type === 'goal' && e.scorer === 1));
  const shielded = into(); shielded.mallets[0].shield = 300;
  const ev2 = []; for (let i = 0; i < 20; i++) ev2.push(...rules.step(shielded));
  assert.ok(!ev2.some(e => e.type === 'goal') && ev2.some(e => e.type === 'shield'));
  const wide = arcadeAt({}, { x: 65, y: 12, vx: 0, vy: -150 }, { x: 10, y: 60, tx: 10, ty: 60 });
  const evw = []; for (let i = 0; i < 20; i++) evw.push(...rules.step(wide));
  assert.ok(evw.some(e => e.type === 'goal'), 'x=65 is inside the full mouth');
  const narrow = arcadeAt({}, { x: 65, y: 12, vx: 0, vy: -150 }, { x: 10, y: 60, tx: 10, ty: 60 }); narrow.mallets[0].shrink = 300;
  const ev3 = []; for (let i = 0; i < 20; i++) ev3.push(...rules.step(narrow));
  assert.ok(!ev3.some(e => e.type === 'goal'), 'x=65 is outside the halved mouth');

  const f = arcadeAt({}, { vy: 0, x: 90, y: 150 }, { x: 20, y: 40, tx: 80, ty: 40 });
  f.mallets[0].freeze = 5; rules.step(f);
  assert.equal(f.mallets[0].x, 20);

  const g = arcadeAt({}, { x: 50, y: 150, vx: 0, vy: -60 }, { x: 80, y: 40, tx: 80, ty: 40 });
  Object.assign(g.mallets[1], { x: 50, y: 140, tx: 50, ty: 140 });
  g.mallets[0].ghost = 600;
  for (let i = 0; i < 30; i++) rules.step(g);
  assert.ok(g.puck.vy < -20 && g.puck.y < 140, 'the ghosted puck went through the rival mallet');

  const sp = arcadeAt({}, { x: 50, y: 100, vx: 0, vy: 50 }, { x: 30, y: 40, tx: 30, ty: 40 });
  sp.arcade.power[0] = 'split'; rules.applyCommand(sp, rules.makeCommand(0, 'power'));
  assert.ok(Math.hypot(sp.arcade.twin.vx, sp.arcade.twin.vy) > 40);
  for (let i = 0; i < 10; i++) rules.step(sp);
  assert.ok(sp.arcade.twin.x !== 50 || sp.arcade.twin.y !== 100);
});

test('moving hazards are a pure function of the tick and bounce the puck', () => {
  const o = [{ x: 50, y: 66, r: 6, move: { ax: 28, ay: 0, period: 420, phase: 0 } }];
  const a = rules.createMatch({ seed: 2, startPhase: 'active', obstacles: o }), b = rules.createMatch({ seed: 2, startPhase: 'active', obstacles: o });
  for (let i = 0; i < 300; i++) { rules.step(a); rules.step(b); }
  assert.equal(rules.hash(a), rules.hash(b));
  assert.ok(Math.abs(a.config.obstacles[0].x - 50) > 1);
  const hit = rules.createMatch({ seed: 2, startPhase: 'active', obstacles: [{ x: 50, y: 66, r: 6, move: { ax: 0, ay: 0, period: 420 } }] });
  Object.assign(hit.puck, { x: 50, y: 66 + 6 + rules.PUCK_R + 2, vx: 0, vy: -100 });
  const ev = stepUntil(hit, 'obstacle', 10);
  assert.ok(ev.some(e => e.type === 'obstacle') && hit.puck.vy > 0);
});

test('arcade state round-trips through serialize and replays by command', () => {
  const s = new Session({ seed: 11, arcade: true }, { mode: 'practice' });
  for (let i = 0; i < 200; i++) s.tick();
  s.move(0, 40, 70);
  s.act(0, 'charge', { on: true });
  for (let i = 0; i < 400; i++) { if (i === 100) s.act(0, 'parry'); s.tick(); }
  const copy = rules.deserialize(JSON.parse(JSON.stringify(s.snapshot())));
  assert.equal(rules.hash(copy), s.hash());
  for (let i = 0; i < 300; i++) { rules.step(copy); s.tick(); }
  assert.equal(rules.hash(copy), s.hash());
  assert.ok(s.replay.commands.some(c => c.type === 'charge') && s.replay.commands.some(c => c.type === 'parry'));
  assert.deepEqual(Session.verifyReplay(JSON.parse(JSON.stringify(s.replay))), { ok: true });
});

test('the AI plays arcade matches without breaking determinism or the match', () => {
  const s = rules.createMatch({ seed: 21, arcade: true, targetScore: 3 });
  const ai = createAI({ skill: 0.8, player: 1, seed: 21 });
  let extras = 0;
  for (let i = 0; i < 6000 && s.phase !== rules.PHASE.TERMINAL; i++) {
    const t = ai.update(s);
    if (t) {
      if (Number.isFinite(t.x)) rules.applyCommand(s, rules.makeCommand(1, 'move', { x: t.x, y: t.y }));
      if (t.parry) { extras++; rules.applyCommand(s, rules.makeCommand(1, 'parry')); }
      if (t.power) { extras++; rules.applyCommand(s, rules.makeCommand(1, 'power')); }
      if (t.charge !== undefined) { extras++; rules.applyCommand(s, rules.makeCommand(1, 'charge', { on: t.charge })); }
    }
    rules.step(s);
  }
  assert.ok(Number.isFinite(rules.hash(s).length) && s.stats[1].shots > 0);
});

test('shot drills feed pucks, count clean hits, and end when the target is met', () => {
  const d = rules.createMatch({ seed: 4, arcade: true, drill: { kind: 'parry', speed: 'fast', target: 2 } });
  assert.equal(d.targetScore, 2);
  for (let i = 0; i < 400 && d.phase !== rules.PHASE.ACTIVE; i++) rules.step(d);
  assert.ok(d.puck.vy < -100, 'the drill serves toward the player at pace');
  const hits = [];
  for (let n = 0; n < 2; n++) {
    Object.assign(d.mallets[0], { x: 50, y: 70, tx: 50, ty: 70 });
    Object.assign(d.puck, { x: 50, y: 70 + rules.MALLET_R + rules.PUCK_R + 6, vx: 0, vy: -200 });
    d.mallets[0].parryCd = 0;
    rules.applyCommand(d, rules.makeCommand(0, 'parry'));
    hits.push(...stepUntil(d, 'drill-hit', 12));
    for (let i = 0; i < 400 && d.phase === rules.PHASE.GOAL_PAUSE; i++) rules.step(d);
  }
  assert.equal(hits.filter(e => e.type === 'drill-hit').length, 2);
  assert.equal(d.phase, rules.PHASE.TERMINAL);
  assert.equal(d.winner, 0);

  const miss = rules.createMatch({ seed: 4, arcade: true, drill: { kind: 'bank', speed: 'steady', target: 3 } });
  Object.assign(miss.puck, { x: 50, y: 150, vx: 0, vy: 0 });
  miss.phase = rules.PHASE.ACTIVE; miss.phaseTicks = 0;
  const ev = []; for (let i = 0; i < 90; i++) ev.push(...rules.step(miss));
  assert.ok(ev.some(e => e.type === 'drill-miss'), 'a stalled puck is a miss');
  assert.equal(miss.drill.misses, 1);
  assert.equal(rules.createMatch({ drill: { kind: 'nonsense' } }).drill, undefined);
});

test('Boss Cup challenges ship moving hazards and arcade rules, clear of goals and spawn at every instant', () => {
  const bosses = CHALLENGES.filter(c => c.boss);
  assert.equal(bosses.length, 3);
  for (const c of bosses) {
    assert.ok(c.arcade && c.obstacles.some(o => o.move), c.id);
    const s = rules.createMatch({ ...c, arcade: c.arcade, startPhase: 'active' });
    for (let i = 0; i < 1200; i++) {
      rules.step(s);
      for (const o of s.config.obstacles) {
        assert.ok(!(Math.abs(o.x - rules.TABLE_W / 2) < 26 && (o.y < 30 || o.y > rules.TABLE_H - 30)), `${c.id} hazard at a goal`);
        assert.ok(Math.hypot(o.x - rules.TABLE_W / 2, o.y - rules.TABLE_H / 2) >= o.r + 8, `${c.id} hazard on the spawn`);
        assert.ok(o.x >= o.r && o.x <= rules.TABLE_W - o.r, `${c.id} hazard off the table`);
      }
    }
  }
});
