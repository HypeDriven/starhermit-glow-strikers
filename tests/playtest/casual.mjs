// Casual player who has about two minutes. Hits Play, starts, rallies,
// and leaves when the two minutes are up. Laptop window 1366×768.
import { boot, has, rallyMouse } from './lib.mjs';

const viewport = { width: 1366, height: 768 };
const g = await boot({ out: 'out/playtest/casual', viewport });
const t0 = Date.now();
const left = () => 120000 - (Date.now() - t0);
try {
  await g.shot('title');
  await g.ui('title');
  if (!(await g.activate(/^play$/i, 'Play', has('button:Start')))) throw new Error('no setup');
  await g.shot('setup');
  await g.ui('setup');
  if (!(await g.activate(/^start$/i, 'Start', has('button:Pause game')))) throw new Error('no match');
  await g.page.waitForTimeout(2000);
  await g.shot('live');
  await g.ui('live');
  const playFor = Math.max(20000, Math.min(70000, left() - 15000));
  await rallyMouse(g.page, viewport, playFor, { arcade: false, shot: g.shot });
  await g.shot('minute');
  await g.ui('minute');
  if (left() > 8000) await rallyMouse(g.page, viewport, Math.min(20000, left() - 4000), { shot: g.shot });
  await g.shot('end');
  await g.ui('end');
  console.log('CASUAL DONE', `elapsed ${((Date.now() - t0) / 1000).toFixed(0)}s`, g.problems.length ? g.problems.join(' ;; ') : 'no console problems');
} catch (e) {
  console.log('FAIL', e?.stack || e?.message || e);
  try { await g.shot('fail'); } catch {}
  process.exitCode = 1;
} finally {
  await g.close();
}
