// First-time phone player, 390×844. Reads How to Play, then a Quick Match
// with a thumb, no arcade (they have not found that checkbox yet).
import { boot, has, rallyTouch } from './lib.mjs';

const viewport = { width: 390, height: 844 };
const g = await boot({ out: 'out/playtest/phone', viewport, mobile: true });
const go = async (re, label, until) => {
  const ok = await g.activate(re, label, until);
  if (!ok) throw new Error(`could not reach ${label}`);
};
try {
  await g.shot('title');
  await g.ui('title');
  await go(/how to play/i, 'How to Play', has('heading:How to Play'));
  await g.shot('help');
  await g.ui('help');
  await g.page.mouse.wheel(0, 500);
  await g.page.waitForTimeout(400);
  await g.shot('help-scrolled');
  await go(/^back$/i, 'Back', has('button:Play'));
  await g.shot('title-again');
  await go(/^play$/i, 'Play', has('button:Start'));
  await g.shot('setup');
  await g.ui('setup');
  await go(/^start$/i, 'Start', has('button:Pause game'));
  await g.wake();
  await g.page.waitForTimeout(3500);
  await g.shot('live');
  await g.ui('live');
  await rallyTouch(g.page, g.cdp, viewport, 22000, { shot: g.shot });
  await g.shot('after-rally');
  await g.ui('after-rally');
  await go(/pause game/i, 'Pause', has('button:Resume'));
  await g.shot('pause');
  await g.ui('pause');
  await go(/how to play/i, 'pause help', has('heading:How to Play'));
  await g.shot('pause-help');
  await go(/^back$/i, 'help back', has('button:Resume'));
  await go(/^resume$/i, 'Resume', has('button:Pause game'));
  await g.page.waitForTimeout(600);
  await rallyTouch(g.page, g.cdp, viewport, 12000, { shot: g.shot });
  await g.shot('later');
  await g.ui('later');
  await go(/pause game/i, 'Pause2', has('button:Leave Match'));
  await go(/leave match/i, 'Leave', has('button:Play'));
  await g.shot('left');
  await g.ui('left');
  console.log('PHONE DONE', g.problems.length ? g.problems.join(' ;; ') : 'no console problems');
} catch (e) {
  console.log('FAIL', e?.stack || e?.message || e);
  try { await g.shot('fail'); } catch {}
  process.exitCode = 1;
} finally {
  await g.close();
}
