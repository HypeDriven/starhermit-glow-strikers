// Competitive desktop player, 1440×900. Practice vs Legend with arcade
// strikes: charge, parry, power, then a look at the Boss Cup.
import { boot, has, rallyMouse } from './lib.mjs';

const viewport = { width: 1440, height: 900 };
const g = await boot({ out: 'out/playtest/desktop', viewport });
try {
  await g.shot('title');
  await g.ui('title');
  if (!(await g.activate(/^practice$/i, 'Practice', has('button:Start')))) throw new Error('no practice setup');
  await g.shot('practice-setup');
  await g.ui('practice-setup');
  if (await g.activate(/difficulty/i, 'Difficulty', has('option:Legend'))) {
    if (!(await g.activate(/^legend$/i, 'Legend', (t) => t.includes('combobox:Difficulty') && t.includes('{Legend}')))) {
      console.log('legend option did not stick');
    }
  } else console.log('difficulty list did not open');
  await g.ui('difficulty');
  if (!(await g.activate(/arcade strikes/i, 'Arcade', has('[checked=true]')))) console.log('arcade checkbox missed');
  await g.shot('arcade-on');
  await g.ui('arcade-on');
  if (!(await g.activate(/^start$/i, 'Start', has('button:Pause game')))) throw new Error('no match');
  await g.page.waitForTimeout(2500);
  await g.shot('live');
  await g.ui('live');
  await rallyMouse(g.page, viewport, 36000, { arcade: true, shot: g.shot });
  await g.shot('after-rally');
  await g.ui('after-rally');
  if (!(await g.activate(/pause game/i, 'Pause', has('heading:Paused')))) console.log('pause missed');
  await g.shot('pause');
  await g.ui('pause');
  if (!(await g.activate(/^resume$/i, 'Resume', has('button:Pause game')))) console.log('resume missed');
  await rallyMouse(g.page, viewport, 14000, { arcade: true, shot: g.shot });
  await g.shot('later');
  await g.ui('later');
  if (!(await g.activate(/pause game/i, 'Pause2', has('heading:Paused')))) console.log('pause2 missed');
  if (!(await g.activate(/leave match/i, 'Leave', has('button:Practice')))) console.log('leave missed');
  await g.shot('title2');
  if (!(await g.activate(/^challenges$/i, 'Challenges', has('heading:Challenges')))) throw new Error('no challenges');
  await g.shot('challenges');
  await g.ui('challenges');
  await g.page.mouse.wheel(0, 900);
  await g.page.waitForTimeout(500);
  await g.shot('challenges-scrolled');
  if (!(await g.activate(/the sweeper/i, 'Boss', has('button:Start')))) console.log('boss missed');
  await g.shot('boss-setup');
  await g.ui('boss-setup');
  if (!(await g.activate(/^start$/i, 'Boss start', has('button:Pause game')))) console.log('boss did not start');
  await g.page.waitForTimeout(2000);
  await g.shot('boss-live');
  await rallyMouse(g.page, viewport, 16000, { arcade: true, shot: g.shot });
  await g.shot('boss-later');
  await g.ui('boss-later');
  console.log('DESKTOP DONE', g.problems.length ? g.problems.join(' ;; ') : 'no console problems');
} catch (e) {
  console.log('FAIL', e?.stack || e?.message || e);
  try { await g.shot('fail'); } catch {}
  process.exitCode = 1;
} finally {
  await g.close();
}
