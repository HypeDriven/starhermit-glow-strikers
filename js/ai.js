// Deterministic AI controller. Consumes the same legal-action/command API as
// human input; skill tunes reaction cadence, aim error and prediction depth.

import { TABLE_W, TABLE_H, MALLET_R, PUCK_R, GOAL_W, PARRY_MIN_SPEED, CHARGE_MAX, legalActions, malletBounds } from './rules.js';
import { RngStream } from './rng.js';

export function createAI({ skill = 0.5, player = 1, seed = 1, saved = null }) {
  // `saved` (from save()) resumes a controller exactly where it was: the
  // authoritative server script keeps no memory between invocations.
  const stream = new RngStream(seed ^ 0xA11CE, 7);
  let draws = 0;
  const rng = { float() { draws++; return stream.float(); } };
  const home = player === 1 ? TABLE_H * 0.82 : TABLE_H * 0.18;
  const goalY = player === 1 ? TABLE_H - MALLET_R : MALLET_R;
  let aimErrX = 0, aimErrY = 0, lastDecision = -1;
  if (saved) {
    for (let i = 0; i < (saved.draws | 0); i++) rng.float();
    aimErrX = +saved.aimErrX || 0;
    aimErrY = +saved.aimErrY || 0;
    lastDecision = Number.isFinite(saved.lastDecision) ? saved.lastDecision : -1;
  }

  // Lower skill = fewer decisions per second and larger aim error.
  const decisionInterval = Math.max(1, Math.round(12 - skill * 10)); // ticks
  const errorScale = (1 - skill) * 14;
  const prediction = 0.2 + skill * 0.6; // seconds of puck lead

  // Arcade extras: a timed parry on a fast incoming puck, held power-ups, and a
  // wind-up when the puck is close and drifting. Skill gates how often each fires.
  function arcadeExtras(state, legal) {
    const out = {};
    const m = state.mallets[player], puck = state.puck;
    const can = (type) => legal.actions.some(a => a.type === type);
    const coming = player === 1 ? puck.vy > 10 : puck.vy < -10;
    const near = Math.hypot(puck.x - m.x, puck.y - m.y);
    if (can('parry') && coming && Math.hypot(puck.vx, puck.vy) >= PARRY_MIN_SPEED && near < 26 && near > 14 && rng.float() < 0.25 + skill * 0.6) out.parry = true;
    if (can('power') && state.tick % 40 === 0 && rng.float() < 0.3 + skill * 0.4) out.power = true;
    const winding = state.mallets[player].charging;
    const want = skill > 0.55 && near < 40 && Math.hypot(puck.vx, puck.vy) < 60 && (player === 1 ? puck.y > TABLE_H / 2 : puck.y < TABLE_H / 2);
    if (want !== winding) out.charge = want;
    else if (winding && m.charge >= CHARGE_MAX * 0.7) out.charge = false;
    return Object.keys(out).length ? out : null;
  }

  return {
    player,
    /** A plain snapshot of the controller's memory (see `saved`). */
    save() { return { draws, aimErrX, aimErrY, lastDecision }; },
    /**
     * Returns a 'move' target {x,y}, or null when there is nothing to do. In
     * arcade matches the result may also carry `parry`, `power` and `charge`
     * (charge: true/false while a wind-up is wanted); a result with no x/y is
     * an extras-only answer.
     */
    update(state) {
      const legal = legalActions(state, player);
      if (!legal.actions.length) return null;
      const extras = state.arcade ? arcadeExtras(state, legal) : null;
      if (state.tick - lastDecision < decisionInterval) return extras;
      lastDecision = state.tick;

      // Re-roll aim error occasionally (deterministic stream).
      if (state.tick % 90 === 0) {
        aimErrX = (rng.float() - 0.5) * errorScale;
        aimErrY = (rng.float() - 0.5) * errorScale * 0.5;
      }

      const puck = state.puck;
      const myGoalSide = player === 1;
      const puckOnMySide = myGoalSide ? puck.y > TABLE_H / 2 : puck.y < TABLE_H / 2;
      const puckComing = myGoalSide ? puck.vy > 10 : puck.vy < -10;

      let tx, ty;
      if (puckOnMySide) {
        // Intercept: aim at where the puck will be, slightly behind it, so the
        // mallet's forward motion strikes toward the opponent's goal.
        const px = puck.x + puck.vx * prediction * (0.4 + 0.6 * skill);
        const py = puck.y + puck.vy * prediction * (0.4 + 0.6 * skill);
        const toOppX = TABLE_W / 2 - px;
        const toOppY = (myGoalSide ? 0 : TABLE_H) - py;
        const len = Math.hypot(toOppX, toOppY) || 1;
        const behind = MALLET_R + PUCK_R - 1;
        tx = px - (toOppX / len) * behind + aimErrX;
        ty = py - (toOppY / len) * behind + aimErrY;
      } else if (puckComing) {
        // Defensive positioning on the goal line, tracking puck x with lag.
        const guard = GOAL_W / 2 + MALLET_R - 2;
        tx = TABLE_W / 2 + Math.max(-guard, Math.min(guard, puck.x - TABLE_W / 2)) * (0.55 + skill * 0.4);
        ty = goalY;
      } else {
        // Idle: drift toward home, shading the puck's lane.
        tx = TABLE_W / 2 + (puck.x - TABLE_W / 2) * 0.3;
        ty = home;
      }

      const b = malletBounds(player);
      return {
        x: Math.min(b.maxX, Math.max(b.minX, tx)),
        y: Math.min(b.maxY, Math.max(b.minY, ty)),
        ...(extras || {}),
      };
    },
  };
}
