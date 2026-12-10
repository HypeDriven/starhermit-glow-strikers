// Glow Strikers rules engine — pure, deterministic, renderer-independent.
//
// Table coordinates: x in [0, TABLE_W], y in [0, TABLE_H]. Player 0 defends the
// goal on the y=0 edge and may move in y in (0, TABLE_H/2); player 1 mirrors.
// The puck is low-friction; mallets are velocity-limited toward a target point.
//
// Contract:
//  - legalActions(state, player) enumerates what a player may do right now.
//  - applyCommand(state, cmd) validates + applies a command, returning a result
//    with an explicit invalid reason. It never throws on malformed input.
//  - step(state) advances exactly one fixed tick and returns logical events.
//  - serialize/deserialize produce a stable, quantized, versioned snapshot.
//  - hash(state) is identical for identical logical states (replay testing).
//  - state.tick increases monotonically; terminal states carry a reason.

import { RngStream, hashValue } from './rng.js';

export const RULES_VERSION = 1;
export const DT = 1 / 60;                 // fixed simulation step (seconds)
export const TABLE_W = 100;
export const TABLE_H = 200;
export const MALLET_R = 7;
export const PUCK_R = 4;
export const GOAL_W = 44;
export const WALL_REST = 0.92;            // wall restitution
export const MALLET_REST = 1.06;          // mallet strike liveliness
export const DROP_MALLET_SPEED = 30;      // mallet speed (u/s) below which a hit is a drop hit
export const DROP_REST = 0.05;            // drop-hit restitution: nearly all pace is absorbed
export const PUCK_FRICTION = 0.9985;      // per-tick velocity retention
export const MAX_PUCK_SPEED = 300;        // units/second
export const DEFAULT_MALLET_SPEED = 150;  // units/second
export const COUNTDOWN_TICKS = 180;       // 3 s
export const GOAL_PAUSE_TICKS = 90;       // 1.5 s between goal and serve
export const SERVE_SPEED = 70;
export const DEFAULT_TARGET_SCORE = 5;
export const RUSH_SECONDS = 90;

// Arcade strikes (opt-in per match: options.arcade). Classic matches carry none of this state.
export const CHARGE_MAX = 60;             // ticks of holding for a full charge
export const CHARGE_MIN = 20;             // ticks before a hit counts as charged
export const CHARGE_BOOST = 0.45;         // extra pace on a fully charged hit
export const CHARGE_SLOW = 0.8;           // mallet speed while winding up
export const ARCADE_MAX_SPEED = 380;      // charged and overdrive strikes may pass the usual cap
export const SPIN_GAIN = 0.045;           // spin per unit of sliding speed at contact
export const SPIN_MAX = 4;
export const SPIN_DECAY = 0.992;          // per tick
export const SPIN_BANK = 11;              // rail kick per unit of spin (u/s)
export const CURVE_RATE = 0.4;            // radians per second of heading turn per unit of spin
export const CURVE_MIN = 1.2;             // spin that counts as a curve shot in drills
export const PARRY_TICKS = 10;            // block window
export const PARRY_COOLDOWN = 70;
export const PARRY_MIN_SPEED = 110;       // slower pucks are not parried, just hit
export const METER_FULL = 3;              // overdrive meter
export const OVERDRIVE_REST = 1.5;
export const GROW_SCALE = 1.5;
export const POWER_TICKS = 480;
export const GHOST_TICKS = 180;
export const SHIELD_TICKS = 300;
export const FREEZE_TICKS = 120;
export const TWIN_TICKS = 480;
export const MAGNET_PULL = 150;           // u/s²
export const PICKUP_R = 6;
export const PICKUP_EVERY = 480;          // ticks of play between pickups
export const PICKUP_TTL = 900;
export const DROP_ZONE = 40;              // a drop shot dies this far past centre
export const POWERS = Object.freeze(['split', 'grow', 'shrink', 'ghost', 'shield', 'freeze', 'magnet']);
export const DRILLS = Object.freeze(['curve', 'charge', 'drop', 'parry', 'bank', 'overdrive']);
export const DRILL_SPEEDS = Object.freeze({ slow: 70, steady: 110, fast: 160 });

export const PHASE = Object.freeze({
  COUNTDOWN: 'countdown',
  ACTIVE: 'active',
  GOAL_PAUSE: 'goalPause',
  TERMINAL: 'terminal',
});

export const TERMINAL = Object.freeze({
  TARGET_SCORE: 'target-score',
  TIME_LIMIT: 'time-limit',
  OVERTIME_GOAL: 'overtime-goal',
  FORFEIT: 'forfeit',
  MOVE_LIMIT: 'move-limit',
});

// ---------------------------------------------------------------------------
// Match creation
// ---------------------------------------------------------------------------

/**
 * options: {
 *   seed, targetScore, timeLimitSeconds (0 = none),
 *   obstacles: [{x,y,r}], malletSpeeds: [s0, s1],
 *   moveBudget: [b0, b1] | null  (total mallet travel units, challenge rule),
 *   startPhase: 'countdown' | 'active' (active used by tutorials),
 *   overtime: bool (golden goal when time expires tied; default true),
 *   puckRule: 'rush' | 'fast-serve' | 'live-rails' | 'drop-hit' (optional),
 *   arcade: bool (charge, spin and curve, drop hits, parry, overdrive, power-ups),
 *   obstacles may carry move: {ax, ay, period, phase} (a hazard orbiting its x, y),
 *   drill: {kind: DRILLS[i], speed: 'slow'|'steady'|'fast', target} (shot drills; implies arcade),
 * }
 */
export function createMatch(options = {}) {
  const seed = (options.seed ?? 1) >>> 0;
  const rng = new RngStream(seed, 0);
  const puckRule = options.puckRule;
  const rush = puckRule === 'rush';
  const drill = options.drill && DRILLS.includes(options.drill.kind) ? options.drill : null;
  const arcade = !!(options.arcade || drill);
  const state = {
    version: RULES_VERSION,
    seed,
    tick: 0,
    phase: options.startPhase === 'active' ? PHASE.ACTIVE : PHASE.COUNTDOWN,
    phaseTicks: options.startPhase === 'active' ? 0 : COUNTDOWN_TICKS,
    terminalReason: null,
    winner: -1,
    targetScore: drill ? Math.max(1, drill.target | 0 || 5) : (options.targetScore ?? DEFAULT_TARGET_SCORE),
    timeLimitTicks: Math.round((rush ? RUSH_SECONDS : (options.timeLimitSeconds ?? 0)) / DT),
    overtime: !rush && options.overtime !== false,
    inOvertime: false,
    config: {
      obstacles: (options.obstacles ?? []).map(makeObstacle),
      malletSpeeds: options.malletSpeeds ?? [DEFAULT_MALLET_SPEED, DEFAULT_MALLET_SPEED],
      ...(puckRule ? { puckRule } : {}),
      ...(arcade ? { arcade: true } : {}),
    },
    puck: { x: TABLE_W / 2, y: TABLE_H / 2, vx: 0, vy: 0, ...(arcade ? { spin: 0 } : {}) },
    mallets: [
      { x: TABLE_W / 2, y: TABLE_H * 0.22, tx: TABLE_W / 2, ty: TABLE_H * 0.22, vx: 0, vy: 0 },
      { x: TABLE_W / 2, y: TABLE_H * 0.78, tx: TABLE_W / 2, ty: TABLE_H * 0.78, vx: 0, vy: 0 },
    ],
    scores: [0, 0],
    stats: [
      { goals: 0, shots: 0, saves: 0, steals: 0, invalid: 0, wallBounces: 0, maxPuckSpeed: 0 },
      { goals: 0, shots: 0, saves: 0, steals: 0, invalid: 0, wallBounces: 0, maxPuckSpeed: 0 },
    ],
    moveBudget: options.moveBudget ? [options.moveBudget[0], options.moveBudget[1]] : null,
    serveToward: -1,      // set during goal pause
    servePending: false,  // puck is centered, waiting to be served
    lastTouch: -1,
    activeTicks: 0,       // authoritative elapsed time (ticks in active play)
    rngCursor: 0,         // number of draws consumed; rng rebuilt from seed+cursor
  };
  if (arcade) {
    for (const m of state.mallets) Object.assign(m, { charge: 0, charging: false, parry: 0, parryCd: 0, grow: 0, freeze: 0, ghost: 0, shield: 0, shrink: 0, magnet: 0 });
    state.arcade = { meter: [0, 0], power: [null, null], pickup: null, nextPickup: PICKUP_EVERY, spawned: 0, twin: null };
  }
  if (drill) {
    state.drill = { kind: drill.kind, speed: DRILL_SPEEDS[drill.speed] ? drill.speed : 'steady', target: state.targetScore, done: 0, misses: 0, still: 0, watch: null, strike: null };
    state.overtime = false;
  }
  // Keep a live stream alongside the cursor (same draws, deterministic).
  state._rng = rng;
  return state;
}

function makeObstacle(o) {
  if (!o.move) return { x: o.x, y: o.y, r: o.r };
  return { x: o.x, y: o.y, r: o.r, bx: o.x, by: o.y, vx: 0, vy: 0, move: { ax: o.move.ax || 0, ay: o.move.ay || 0, period: o.move.period || 600, phase: o.move.phase || 0 } };
}

function rngDraw(state) {
  state.rngCursor++;
  return state._rng.float();
}

// ---------------------------------------------------------------------------
// Legality
// ---------------------------------------------------------------------------

export function malletBounds(player) {
  const half = TABLE_H / 2;
  return player === 0
    ? { minX: MALLET_R, maxX: TABLE_W - MALLET_R, minY: MALLET_R, maxY: half - MALLET_R }
    : { minX: MALLET_R, maxX: TABLE_W - MALLET_R, minY: half + MALLET_R, maxY: TABLE_H - MALLET_R };
}

/**
 * Enumerate legal actions for a player. Tutorials and hints consume this same
 * API; nothing about legality is duplicated elsewhere.
 * Returns { actions: [...], reason? } — reason explains why actions is empty.
 */
export function legalActions(state, player) {
  if (state.phase === PHASE.TERMINAL) {
    return { actions: [], reason: 'match-over' };
  }
  if (state.phase === PHASE.COUNTDOWN) {
    return { actions: [{ type: 'move', bounds: malletBounds(player) }], reason: null };
  }
  if (state.phase === PHASE.GOAL_PAUSE) {
    return { actions: [{ type: 'move', bounds: malletBounds(player) }], reason: null };
  }
  // ACTIVE
  if (state.moveBudget && state.moveBudget[player] <= 0) {
    return { actions: [], reason: 'move-budget-exhausted' };
  }
  const actions = [{ type: 'move', bounds: malletBounds(player) }];
  if (state.arcade) {
    actions.push({ type: 'charge' });
    if (state.mallets[player].parryCd <= 0) actions.push({ type: 'parry' });
    if (state.arcade.power[player]) actions.push({ type: 'power', kind: state.arcade.power[player] });
  }
  return { actions, reason: null };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

let cmdSeq = 0;
export function makeCommand(player, type, data = {}, id = null) {
  return { id: id ?? `c${++cmdSeq}`, player, type, data };
}

/**
 * Validate and apply one command. Returns { ok, reason?, events? }.
 * Invalid commands are counted against the issuing player (fair-play metric)
 * and never mutate puck/score state.
 */
export function applyCommand(state, cmd) {
  if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
    return { ok: false, reason: 'malformed-command' };
  }
  const p = cmd.player;
  if (p !== 0 && p !== 1) return { ok: false, reason: 'unknown-player' };
  if (state.phase === PHASE.TERMINAL) return { ok: false, reason: 'match-over' };

  switch (cmd.type) {
    case 'move': {
      const { x, y } = cmd.data ?? {};
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: 'bad-target' };
      if (state.phase === PHASE.ACTIVE && state.moveBudget && state.moveBudget[p] <= 0) {
        state.stats[p].invalid++;
        return { ok: false, reason: 'move-budget-exhausted' };
      }
      const b = malletBounds(p);
      const m = state.mallets[p];
      m.tx = Math.min(b.maxX, Math.max(b.minX, x));
      m.ty = Math.min(b.maxY, Math.max(b.minY, y));
      return { ok: true };
    }
    case 'charge': {
      if (!state.arcade) return { ok: false, reason: 'not-arcade' };
      state.mallets[p].charging = !!(cmd.data && cmd.data.on);
      return { ok: true };
    }
    case 'parry': {
      if (!state.arcade) return { ok: false, reason: 'not-arcade' };
      if (state.phase !== PHASE.ACTIVE) return { ok: false, reason: 'not-active' };
      const m = state.mallets[p];
      if (m.parryCd > 0 || m.parry > 0) return { ok: false, reason: 'cooling-down' };
      m.parry = PARRY_TICKS; m.parryCd = PARRY_COOLDOWN;
      return { ok: true };
    }
    case 'power': {
      if (!state.arcade) return { ok: false, reason: 'not-arcade' };
      if (state.phase !== PHASE.ACTIVE) return { ok: false, reason: 'not-active' };
      if (!state.arcade.power[p]) return { ok: false, reason: 'no-power' };
      const events = [];
      usePower(state, p, events);
      return { ok: true, events };
    }
    case 'forfeit': {
      state.winner = 1 - p;
      state.phase = PHASE.TERMINAL;
      state.terminalReason = TERMINAL.FORFEIT;
      return { ok: true, events: [{ type: 'terminal', reason: TERMINAL.FORFEIT, winner: state.winner }] };
    }
    default:
      return { ok: false, reason: 'unknown-command-type' };
  }
}

// ---------------------------------------------------------------------------
// Simulation step
// ---------------------------------------------------------------------------

function clampSpeed(vx, vy, max) {
  const s = Math.hypot(vx, vy);
  if (s > max) { const k = max / s; return [vx * k, vy * k]; }
  return [vx, vy];
}

function endMatch(state, winner, reason, events) {
  state.winner = winner;
  state.phase = PHASE.TERMINAL;
  state.terminalReason = reason;
  events.push({ type: 'terminal', reason, winner });
}

function checkTerminal(state, events) {
  const [a, b] = state.scores;
  if (state.config.puckRule !== 'rush' && (a >= state.targetScore || b >= state.targetScore)) {
    endMatch(state, a > b ? 0 : 1, state.inOvertime ? TERMINAL.OVERTIME_GOAL : TERMINAL.TARGET_SCORE, events);
    return;
  }
  if (state.timeLimitTicks > 0 && state.activeTicks >= state.timeLimitTicks && !state.inOvertime) {
    if (a !== b || !state.overtime) {
      endMatch(state, a === b ? -1 : (a > b ? 0 : 1), TERMINAL.TIME_LIMIT, events);
    } else {
      state.inOvertime = true;
      events.push({ type: 'overtime' });
    }
  }
}

export function step(state) {
  const events = [];
  if (state.phase === PHASE.TERMINAL) return events;
  state.tick++;

  if (state.phase === PHASE.COUNTDOWN) {
    if (--state.phaseTicks <= 0) {
      state.phase = PHASE.ACTIVE;
      serve(state, state.drill ? 0 : state.serveToward >= 0 ? state.serveToward : (rngDraw(state) < 0.5 ? 0 : 1), events);
    } else if (state.phaseTicks % 60 === 0) {
      events.push({ type: 'countdown', remaining: state.phaseTicks / 60 });
    }
  } else if (state.phase === PHASE.GOAL_PAUSE) {
    if (--state.phaseTicks <= 0) {
      state.phase = PHASE.ACTIVE;
      serve(state, state.serveToward, events);
    }
  } else if (state.phase === PHASE.ACTIVE) {
    state.activeTicks++;
    stepActive(state, events);
    if (state.phase === PHASE.ACTIVE || (state.config.puckRule === 'rush' && state.phase === PHASE.GOAL_PAUSE)) {
      checkTerminal(state, events);
    }
  }
  return events;
}

export function rushProgress(state) {
  return state.config.puckRule === 'rush' ? Math.min(1, state.activeTicks / state.timeLimitTicks) : 0;
}

function serve(state, toward, events) {
  const p = state.puck;
  p.x = TABLE_W / 2; p.y = TABLE_H / 2;
  // Seeded serve angle: biased toward the player who receives the serve.
  const angle = (rngDraw(state) - 0.5) * (Math.PI / 3);
  const dir = toward === 0 ? -1 : 1; // toward player 0 = negative y
  let speed = state.config.puckRule === 'fast-serve' ? 110 : SERVE_SPEED + 65 * rushProgress(state);
  if (state.drill) {
    speed = DRILL_SPEEDS[state.drill.speed];
    if (state.drill.kind === 'parry') speed = Math.max(speed, PARRY_MIN_SPEED + 30);
  }
  p.vx = Math.sin(angle) * speed;
  p.vy = Math.cos(angle) * speed * dir;
  state.servePending = false;
  state.serveToward = -1;
  events.push({ type: 'serve', toward });
}

function malletR(m) { return m.grow > 0 ? MALLET_R * GROW_SCALE : MALLET_R; }

/** One tick of the arcade timers: charge, parry, effects, pickups, hazards. */
function stepArcade(state, events) {
  const a = state.arcade;
  for (let i = 0; i < 2; i++) {
    const m = state.mallets[i];
    m.charge = m.charging ? Math.min(CHARGE_MAX, m.charge + 1) : Math.max(0, m.charge - 3);
    if (m.parry > 0) m.parry--;
    if (m.parryCd > 0) m.parryCd--;
    for (const k of ['grow', 'freeze', 'ghost', 'shield', 'shrink', 'magnet']) if (m[k] > 0) m[k]--;
  }
  if (a.twin && --a.twin.ttl <= 0) { a.twin = null; events.push({ type: 'twin-end' }); }
  // Pickups: one at a time, alternating halves, drawn from the match's own stream.
  if (a.pickup) {
    if (--a.pickup.ttl <= 0) { a.pickup = null; a.nextPickup = state.activeTicks + PICKUP_EVERY; }
    else for (let i = 0; i < 2; i++) {
      const m = state.mallets[i];
      if (a.power[i] === null && Math.hypot(m.x - a.pickup.x, m.y - a.pickup.y) < malletR(m) + PICKUP_R) {
        a.power[i] = a.pickup.kind;
        events.push({ type: 'pickup', player: i, kind: a.pickup.kind, x: a.pickup.x, y: a.pickup.y });
        a.pickup = null;
        a.nextPickup = state.activeTicks + PICKUP_EVERY;
        break;
      }
    }
  } else if (state.activeTicks >= a.nextPickup && !state.drill) {
    const side = a.spawned++ % 2;
    a.pickup = {
      x: 20 + rngDraw(state) * 60,
      y: side === 0 ? 45 + rngDraw(state) * 45 : 110 + rngDraw(state) * 45,
      kind: POWERS[Math.floor(rngDraw(state) * POWERS.length)],
      ttl: PICKUP_TTL,
    };
    events.push({ type: 'pickup-spawn', kind: a.pickup.kind, x: a.pickup.x, y: a.pickup.y });
  }
}

function usePower(state, p, events) {
  const a = state.arcade;
  const kind = a.power[p];
  const m = state.mallets[p], o = state.mallets[1 - p];
  a.power[p] = null;
  switch (kind) {
    case 'split': {
      const s = Math.hypot(state.puck.vx, state.puck.vy);
      const ang = Math.atan2(state.puck.vy, state.puck.vx) + 0.45;
      const sp = Math.max(60, s);
      a.twin = { x: state.puck.x, y: state.puck.y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, spin: 0, ttl: TWIN_TICKS };
      break;
    }
    case 'grow': m.grow = POWER_TICKS; break;
    case 'shrink': state.mallets[1 - p].shrink = POWER_TICKS; break;     // the rival's goal narrows
    case 'ghost': m.ghost = GHOST_TICKS; break;
    case 'shield': m.shield = SHIELD_TICKS; break;
    case 'freeze': o.freeze = FREEZE_TICKS; break;
    case 'magnet': m.magnet = POWER_TICKS; break;
  }
  events.push({ type: 'power', player: p, kind });
}

/** Moving hazards (boss arenas): position from the tick, so replays agree. */
function moveHazards(state) {
  for (const o of state.config.obstacles) {
    if (!o.move) continue;
    const t = (state.activeTicks / o.move.period) * Math.PI * 2 + (o.move.phase || 0);
    const nx = o.bx + o.move.ax * Math.sin(t), ny = o.by + o.move.ay * Math.cos(t);
    o.vx = (nx - o.x) / DT; o.vy = (ny - o.y) / DT;
    o.x = nx; o.y = ny;
  }
}

function drillResolve(state, ok, events) {
  const d = state.drill;
  if (ok) { d.done++; state.scores[0] = d.done; } else d.misses++;
  events.push({ type: ok ? 'drill-hit' : 'drill-miss', done: d.done });
  d.watch = null; d.still = 0; d.strike = null;
  const p = state.puck;
  p.x = TABLE_W / 2; p.y = TABLE_H / 2; p.vx = 0; p.vy = 0; p.spin = 0;
  state.lastTouch = -1;
  if (d.done >= d.target) { endMatch(state, 0, TERMINAL.TARGET_SCORE, events); return; }
  state.serveToward = 0;
  state.phase = PHASE.GOAL_PAUSE;
  state.phaseTicks = 40;
}

function drillGoalOk(state, scorer) {
  const d = state.drill, st = d.strike;
  if (scorer !== 0 || !st) return false;
  switch (d.kind) {
    case 'curve': return Math.abs(st.spin) >= CURVE_MIN;
    case 'charge': return st.charged;
    case 'bank': return st.bounces >= 1;
    case 'overdrive': return st.overdrive;
    default: return false;
  }
}

function stepActive(state, events) {
  const arcade = state.arcade;
  if (arcade) { stepArcade(state, events); }
  moveHazards(state);

  // --- mallets move toward their targets, speed-limited ---
  for (let i = 0; i < 2; i++) {
    const m = state.mallets[i];
    let maxStep = state.config.malletSpeeds[i] * DT;
    if (arcade) {
      if (m.freeze > 0 || (state.drill && i === 1)) maxStep = 0;
      else if (m.charging) maxStep *= CHARGE_SLOW;
    }
    let dx = m.tx - m.x, dy = m.ty - m.y;
    const dist = Math.hypot(dx, dy);
    let stepLen = Math.min(dist, maxStep);
    if (state.moveBudget) {
      const remaining = state.moveBudget[i];
      if (remaining <= 0) stepLen = 0;
      else if (stepLen > remaining) stepLen = remaining;
      state.moveBudget[i] -= stepLen;
      if (state.moveBudget[i] <= 0 && remaining > 0) {
        state.moveBudget[i] = 0;
        events.push({ type: 'budget-exhausted', player: i });
      }
    }
    const ox = m.x, oy = m.y;
    if (dist > 1e-9 && stepLen > 0) {
      m.x += (dx / dist) * stepLen;
      m.y += (dy / dist) * stepLen;
    }
    m.vx = (m.x - ox) / DT;
    m.vy = (m.y - oy) / DT;
  }

  const pucks = arcade && arcade.twin ? [state.puck, arcade.twin] : [state.puck];
  for (const puck of pucks) {
    const scorer = stepPuck(state, puck, puck !== state.puck, events);
    if (scorer >= 0) return goal(state, scorer, events);
    if (state.phase !== PHASE.ACTIVE) return undefined;
  }

  if (state.drill) {
    const d = state.drill, puck = state.puck, speed = Math.hypot(puck.vx, puck.vy);
    if (d.watch === 'drop' && speed < 8) {
      return drillResolve(state, puck.y > TABLE_H / 2 && puck.y < TABLE_H / 2 + DROP_ZONE, events);
    }
    if (speed < 6) { if (++d.still > 60) return drillResolve(state, false, events); } else d.still = 0;
  }

  // Move-limit terminal check (challenge rule): both budgets spent and puck slow.
  // Re-measure after collision resolution so the terminal reason is not based on
  // a stale pre-collision speed (mallets/obstacles/walls may accelerate the puck).
  const finalSpeed = Math.hypot(state.puck.vx, state.puck.vy);
  if (state.moveBudget && state.moveBudget[0] <= 0 && state.moveBudget[1] <= 0 && finalSpeed < 5) {
    const [a, b] = state.scores;
    endMatch(state, a === b ? -1 : (a > b ? 0 : 1), TERMINAL.MOVE_LIMIT, events);
  }
  return undefined;
}

/** Advance one puck a tick; returns the scoring seat, or -1. */
function stepPuck(state, puck, isTwin, events) {
  const arcade = state.arcade;
  // --- puck integration (clamp before integrating to prevent tunnelling) ---
  const retention = PUCK_FRICTION + 0.007 * rushProgress(state);
  puck.vx *= retention;
  puck.vy *= retention;
  if (arcade) {
    if (puck.spin) {            // curve: the spin turns the velocity
      const w = puck.spin * CURVE_RATE * DT, c = Math.cos(w), s = Math.sin(w);
      const vx = puck.vx * c - puck.vy * s;
      puck.vy = puck.vx * s + puck.vy * c; puck.vx = vx;
      puck.spin *= SPIN_DECAY;
      if (Math.abs(puck.spin) < 0.02) puck.spin = 0;
    }
    for (let i = 0; i < 2; i++) {
      const m = state.mallets[i];
      if (m.magnet > 0) {
        const dx = m.x - puck.x, dy = m.y - puck.y, d = Math.hypot(dx, dy) || 1;
        puck.vx += (dx / d) * MAGNET_PULL * DT;
        puck.vy += (dy / d) * MAGNET_PULL * DT;
      }
    }
  }
  [puck.vx, puck.vy] = clampSpeed(puck.vx, puck.vy, arcade ? ARCADE_MAX_SPEED : MAX_PUCK_SPEED);
  puck.x += puck.vx * DT;
  puck.y += puck.vy * DT;
  const speed = Math.hypot(puck.vx, puck.vy);
  if (state.lastTouch >= 0 && speed > state.stats[state.lastTouch].maxPuckSpeed) {
    state.stats[state.lastTouch].maxPuckSpeed = speed;
  }

  // --- mallet <-> puck collision (stable order: player 0 then 1) ---
  for (let i = 0; i < 2; i++) {
    const m = state.mallets[i];
    if (arcade && state.mallets[1 - i].ghost > 0) continue;   // a ghosted puck passes through this mallet
    const dx = puck.x - m.x, dy = puck.y - m.y;
    const rr = malletR(m) + PUCK_R;
    const d2 = dx * dx + dy * dy;
    if (d2 < rr * rr && d2 > 1e-12) {
      const d = Math.sqrt(d2);
      const nx = dx / d, ny = dy / d;
      puck.x = m.x + nx * rr; // depenetrate
      puck.y = m.y + ny * rr;
      const rvx = puck.vx - m.vx, rvy = puck.vy - m.vy;
      const vn = rvx * nx + rvy * ny;
      if (vn < 0) {
        const inVy = puck.vy; // pre-collision velocity (the puck's incoming direction)
        let parried = false, charged = false, overdrive = false;
        let drop = state.config.puckRule === 'drop-hit' && Math.hypot(m.vx, m.vy) < DROP_MALLET_SPEED;
        let rest = MALLET_REST;
        if (arcade) {
          if (m.parry > 0 && Math.hypot(rvx, rvy) >= PARRY_MIN_SPEED) parried = true;
          drop = Math.hypot(m.vx, m.vy) < DROP_MALLET_SPEED && m.charge < 10;
          charged = m.charge >= CHARGE_MIN;
          if (charged) drop = false;
          if (arcade.meter[i] >= METER_FULL && !drop && !parried) { overdrive = true; rest = OVERDRIVE_REST; arcade.meter[i] = 0; }
        }
        if (drop && !parried) rest = DROP_REST;
        if (parried) {
          // A timed block: the puck dies against the mallet, ready for a placed reply.
          puck.vx = nx * 6 + m.vx * 0.1;
          puck.vy = ny * 6 + m.vy * 0.1;
          puck.spin = 0;
          m.parry = 0; m.parryCd = PARRY_COOLDOWN;
          arcade.meter[i] = Math.min(METER_FULL, arcade.meter[i] + 1);
          const wasThreat = i === 0 ? (inVy < 0 && puck.y < TABLE_H / 2) : (inVy > 0 && puck.y > TABLE_H / 2);
          if (wasThreat) state.stats[i].saves++;
          state.lastTouch = i;
          events.push({ type: 'parry', player: i, x: puck.x, y: puck.y });
          if (state.drill && state.drill.kind === 'parry' && i === 0) { drillResolve(state, true, events); return -1; }
          continue;
        }
        puck.vx -= (1 + rest) * vn * nx;
        puck.vy -= (1 + rest) * vn * ny;
        if (charged) { const k = 1 + CHARGE_BOOST * (m.charge / CHARGE_MAX); puck.vx *= k; puck.vy *= k; }
        [puck.vx, puck.vy] = clampSpeed(puck.vx, puck.vy, charged || overdrive ? ARCADE_MAX_SPEED : MAX_PUCK_SPEED);
        if (arcade) {
          // Off-centre contact: the mallet's sliding speed across the puck becomes spin.
          const slide = rvx * -ny + rvy * nx;
          puck.spin = Math.max(-SPIN_MAX, Math.min(SPIN_MAX, (drop ? 0 : slide * SPIN_GAIN)));
          if (charged) { m.charge = 0; m.charging = false; }   // one wind-up per press
        }
        if (drop) events.push({ type: 'drop', player: i, speed: Math.hypot(puck.vx, puck.vy) });
        if (charged) events.push({ type: 'charged', player: i, speed: Math.hypot(puck.vx, puck.vy) });
        if (overdrive) events.push({ type: 'overdrive', player: i, speed: Math.hypot(puck.vx, puck.vy) });
        // Stats: a strike toward the opponent's goal.
        const towardOpp = i === 0 ? puck.vy > 0 : puck.vy < 0;
        if (towardOpp) {
          state.stats[i].shots++;
          if (arcade && !overdrive) arcade.meter[i] = Math.min(METER_FULL, arcade.meter[i] + 1);
          // Save: intercepted a puck heading for own goal while deep in own half.
          // The puck's incoming (pre-collision) direction decides whether it was
          // a threat; its position at the intercept decides whether it was deep.
          const wasThreat = i === 0 ? (inVy < 0 && puck.y < TABLE_H / 3) : (inVy > 0 && puck.y > TABLE_H * 2 / 3);
          if (wasThreat) state.stats[i].saves++;
        } else if (state.lastTouch === 1 - i) {
          state.stats[i].steals++;
        }
        state.lastTouch = i;
        if (state.drill && i === 0 && !isTwin) {
          const d = state.drill;
          d.strike = { spin: puck.spin || 0, charged, overdrive, bounces: 0 };
          d.watch = drop && d.kind === 'drop' ? 'drop' : null;
        }
        events.push({ type: 'strike', player: i, speed: Math.hypot(puck.vx, puck.vy) });
      }
    }
  }

  // --- static and moving obstacles ---
  for (const o of state.config.obstacles) {
    const dx = puck.x - o.x, dy = puck.y - o.y;
    const rr = o.r + PUCK_R;
    const d2 = dx * dx + dy * dy;
    if (d2 < rr * rr && d2 > 1e-12) {
      const d = Math.sqrt(d2);
      const nx = dx / d, ny = dy / d;
      puck.x = o.x + nx * rr;
      puck.y = o.y + ny * rr;
      const ovx = o.vx || 0, ovy = o.vy || 0;
      const vn = (puck.vx - ovx) * nx + (puck.vy - ovy) * ny;
      if (vn < 0) {
        puck.vx -= 2 * vn * nx;
        puck.vy -= 2 * vn * ny;
        events.push({ type: 'obstacle', x: o.x, y: o.y });
      }
    }
  }

  // --- walls and goals ---
  const wallRestitution = state.config.puckRule === 'live-rails' ? 1.04 : WALL_REST;
  const kick = (tx, ty) => {      // spin turns into a sideways kick off the rail, and is mostly spent
    if (arcade && puck.spin) { puck.vx += tx * puck.spin * SPIN_BANK; puck.vy += ty * puck.spin * SPIN_BANK; puck.spin *= 0.5; }
  };
  const bump = () => { if (state.drill && state.drill.strike && !isTwin) state.drill.strike.bounces++; bounce(state, events); };
  // Side walls
  if (puck.x < PUCK_R) { puck.x = PUCK_R; if (puck.vx < 0) { puck.vx = -puck.vx * wallRestitution; kick(0, 1); bump(); } }
  else if (puck.x > TABLE_W - PUCK_R) { puck.x = TABLE_W - PUCK_R; if (puck.vx > 0) { puck.vx = -puck.vx * wallRestitution; kick(0, -1); bump(); } }
  // End walls / goal mouths (player 0 defends y = 0, player 1 y = TABLE_H)
  const half0 = arcade && state.mallets[0].shrink > 0 ? GOAL_W / 4 : GOAL_W / 2;
  const half1 = arcade && state.mallets[1].shrink > 0 ? GOAL_W / 4 : GOAL_W / 2;
  if (puck.y < PUCK_R) {
    const open = Math.abs(puck.x - TABLE_W / 2) < half0 && puck.vy < 0;
    if (open && arcade && state.mallets[0].shield > 0) events.push({ type: 'shield', player: 0 });
    if (open && !(arcade && state.mallets[0].shield > 0)) return 1;
    if (puck.vy < 0) { puck.y = PUCK_R; puck.vy = -puck.vy * wallRestitution; kick(-1, 0); bump(); }
  } else if (puck.y > TABLE_H - PUCK_R) {
    const open = Math.abs(puck.x - TABLE_W / 2) < half1 && puck.vy > 0;
    if (open && arcade && state.mallets[1].shield > 0) events.push({ type: 'shield', player: 1 });
    if (open && !(arcade && state.mallets[1].shield > 0)) return 0;
    if (puck.vy > 0) { puck.y = TABLE_H - PUCK_R; puck.vy = -puck.vy * wallRestitution; kick(1, 0); bump(); }
  }
  if (wallRestitution > 1) [puck.vx, puck.vy] = clampSpeed(puck.vx, puck.vy, MAX_PUCK_SPEED);
  return -1;
}

function bounce(state, events) {
  if (state.lastTouch >= 0) state.stats[state.lastTouch].wallBounces++;
  events.push({ type: 'wall', x: state.puck.x, y: state.puck.y });
}

function goal(state, scorer, events) {
  if (state.drill) { drillResolve(state, drillGoalOk(state, scorer), events); return; }
  if (state.arcade) {
    state.arcade.twin = null;
    state.arcade.meter[1 - scorer] = 0;
    for (const m of state.mallets) { m.charge = 0; m.parry = 0; }
  }
  state.scores[scorer]++;
  state.stats[scorer].goals++;
  state.lastTouch = -1;
  const p = state.puck;
  p.x = TABLE_W / 2; p.y = TABLE_H / 2; p.vx = 0; p.vy = 0;
  if (state.arcade) p.spin = 0;
  events.push({ type: 'goal', scorer, scores: [...state.scores] });
  if (state.inOvertime || (state.config.puckRule !== 'rush' && state.scores[scorer] >= state.targetScore)) {
    endMatch(state, scorer, state.inOvertime ? TERMINAL.OVERTIME_GOAL : TERMINAL.TARGET_SCORE, events);
    return;
  }
  // Conceder receives the serve.
  state.serveToward = 1 - scorer;
  state.phase = PHASE.GOAL_PAUSE;
  state.phaseTicks = GOAL_PAUSE_TICKS;
}

// ---------------------------------------------------------------------------
// Serialization / hashing (quantized, versioned, stable)
// ---------------------------------------------------------------------------

export function serialize(state) {
  return {
    version: state.version,
    seed: state.seed,
    tick: state.tick,
    phase: state.phase,
    phaseTicks: state.phaseTicks,
    terminalReason: state.terminalReason,
    winner: state.winner,
    targetScore: state.targetScore,
    timeLimitTicks: state.timeLimitTicks,
    overtime: state.overtime,
    inOvertime: state.inOvertime,
    // Positions/velocities are stored as exact simulation units (JSON
    // round-trips doubles exactly); scores and counters are integers.
    // Values are formatted only in presentation.
    config: {
      obstacles: state.config.obstacles.map(o => ({ ...o, ...(o.move ? { move: { ...o.move } } : {}) })),
      malletSpeeds: [...state.config.malletSpeeds],
      ...(state.config.puckRule ? { puckRule: state.config.puckRule } : {}),
      ...(state.config.arcade ? { arcade: true } : {}),
    },
    puck: { ...state.puck },
    mallets: state.mallets.map(m => ({ ...m })),
    scores: [...state.scores],
    stats: state.stats.map(s => ({ ...s })),
    moveBudget: state.moveBudget ? [...state.moveBudget] : null,
    ...(state.arcade ? { arcade: copyArcade(state.arcade) } : {}),
    ...(state.drill ? { drill: { ...state.drill, strike: state.drill.strike ? { ...state.drill.strike } : null } } : {}),
    serveToward: state.serveToward,
    servePending: state.servePending,
    lastTouch: state.lastTouch,
    activeTicks: state.activeTicks,
    rngCursor: state.rngCursor,
  };
}

function copyArcade(a) {
  return { meter: [...a.meter], power: [...a.power], pickup: a.pickup ? { ...a.pickup } : null, nextPickup: a.nextPickup, spawned: a.spawned, twin: a.twin ? { ...a.twin } : null };
}

export function deserialize(snap) {
  if (!snap || snap.version !== RULES_VERSION) {
    throw new Error(`unsupported snapshot version: ${snap && snap.version}`);
  }
  const state = {
    ...snap,
    config: {
      obstacles: snap.config.obstacles.map(o => ({ ...o, ...(o.move ? { move: { ...o.move } } : {}) })),
      malletSpeeds: [...snap.config.malletSpeeds],
      ...(snap.config.puckRule ? { puckRule: snap.config.puckRule } : {}),
      ...(snap.config.arcade ? { arcade: true } : {}),
    },
    puck: { ...snap.puck },
    mallets: snap.mallets.map(m => ({ ...m })),
    scores: [...snap.scores],
    stats: snap.stats.map(s => ({ ...s })),
    moveBudget: snap.moveBudget ? [...snap.moveBudget] : null,
    ...(snap.arcade ? { arcade: copyArcade(snap.arcade) } : {}),
    ...(snap.drill ? { drill: { ...snap.drill, strike: snap.drill.strike ? { ...snap.drill.strike } : null } } : {}),
  };
  // Rebuild the rng stream and fast-forward to the cursor.
  state._rng = new RngStream(state.seed, 0);
  for (let i = 0; i < state.rngCursor; i++) state._rng.float();
  return state;
}

/** Stable hash of the logical state (used by replay verification). */
export function hash(state) {
  return hashValue(serialize(state));
}

/** Score breakdown for the results screen — components, not one total. */
export function resultBreakdown(state) {
  return {
    winner: state.winner,
    reason: state.terminalReason,
    players: [0, 1].map(i => ({
      player: i,
      goals: state.stats[i].goals,
      shots: state.stats[i].shots,
      saves: state.stats[i].saves,
      steals: state.stats[i].steals,
      invalidActions: state.stats[i].invalid,
      wallBounces: state.stats[i].wallBounces,
      maxPuckSpeed: Math.round(state.stats[i].maxPuckSpeed),
      elapsedTicks: state.activeTicks,
    })),
  };
}
