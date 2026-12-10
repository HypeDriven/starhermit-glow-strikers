// Shared browser boot for persona playtests. Serves the game on loopback,
// launches the cluster Chrome, and drives the engine's real accessibility
// widgets (the same buttons a player sees).
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

const dir = resolve('.');

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('no playwright');
}

const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.ts': 'text/plain', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.opus': 'audio/ogg', '.ogg': 'audio/ogg',
};

export const has = (s) => (t) => t.includes(s);

export async function boot({ out, viewport, mobile = false, query = '' }) {
  mkdirSync(out, { recursive: true });
  const { chromium } = findPlaywright();
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
    if (path === 'api/v1/time') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() }));
      return;
    }
    const parts = path.split('/');
    if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules', 'out'].includes(parts[0])) {
      res.writeHead(404).end();
      return;
    }
    const file = join(dir, path);
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/${query}`;
  const { launchChrome } = await import(join(homedir(), 'games/tools/gpu-chrome.mjs'));
  const { browser, gpu, close } = await launchChrome(chromium);
  console.log('chrome', gpu);
  const ctx = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1,
  });
  const page = await ctx.newPage();
  const problems = [];
  page.on('console', (m) => {
    if (['error', 'warning'].includes(m.type()) && !/GL Driver Message|Automatic fallback to software WebGL|No available adapters/.test(m.text())) {
      const line = `${m.type()}: ${m.text().slice(0, 240)}`;
      problems.push(line);
      console.log('CONSOLE', line);
    }
  });
  page.on('pageerror', (e) => { problems.push(`pageerror: ${e.message}`); console.log('PAGEERROR', e.message); });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit ?? ''), null, { timeout: 120000 });
  await page.getByRole('button', { name: 'Play', exact: true }).first().waitFor({ timeout: 150000 });
  await page.waitForTimeout(800);
  // A hidden page only pumps access clicks, so the match never ticks. A key
  // shows it (the runtime treats the key as the player bringing the window
  // forward) even when the document stays hidden.
  const wake = async () => {
    await page.bringToFront().catch(() => {});
    await page.keyboard.down('Shift');
    await page.keyboard.up('Shift');
  };
  await wake();
  await page.waitForTimeout(400);
  console.log('visibility', await page.evaluate(() => document.visibilityState));
  const cdp = await ctx.newCDPSession(page);
  let n = 0;
  const shot = async (label) => {
    const f = `${out}/${String(++n).padStart(2, '0')}-${label.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.png`;
    const grabbed = await page.evaluate(async () => {
      const renderer = globalThis.starhermit?.renderer;
      if (!renderer?.captureFrame) return '';
      try {
        let { width, height, pixels } = await renderer.captureFrame();
        const src = new OffscreenCanvas(width, height);
        src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
        const maxW = 900;
        const scale = width > maxW ? maxW / width : 1;
        const w2 = Math.max(1, Math.round(width * scale));
        const h2 = Math.max(1, Math.round(height * scale));
        const dst = scale === 1 ? src : new OffscreenCanvas(w2, h2);
        if (scale !== 1) dst.getContext('2d').drawImage(src, 0, 0, w2, h2);
        const blob = await dst.convertToBlob({ type: 'image/png' });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let bright = 0;
        const step = Math.max(4, (pixels.length / 4 / 4000 | 0) * 4);
        for (let i = 0; i < pixels.length; i += step) bright += pixels[i] + pixels[i + 1] + pixels[i + 2];
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return `${btoa(s)}|${width}x${height}|${bright}`;
      } catch (e) { return `ERR ${e.message || e}`; }
    }).catch((e) => `ERR ${e.message || e}`);
    let best = null;
    if (grabbed.startsWith('ERR') || !grabbed) console.log('capture', label, grabbed || 'empty');
    else {
      const [b64, size, bright] = grabbed.split('|');
      best = Buffer.from(b64, 'base64');
      console.log('capture', label, size, 'bright', bright, 'png', best.length);
    }
    if (!best || best.length < 4000) {
      try {
        const r = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: false });
        const b = Buffer.from(r.data, 'base64');
        if (!best || b.length > best.length) best = b;
      } catch (e) { console.log('cdp shot', e.message.split('\n')[0]); }
    }
    if (!best) throw new Error('screenshot failed');
    writeFileSync(f, best);
    console.log('SHOT', f, label, best.length);
    return f;
  };
  const tree = () => page.evaluate(() => [...document.querySelectorAll('[data-access-id]')].map((e) => {
    const role = e.getAttribute('role') || e.dataset.kind || '';
    const label = (e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
    const text = (e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const name = (label || text).slice(0, 70);
    const pressed = e.getAttribute('aria-pressed');
    const checked = e.getAttribute('aria-checked');
    const expanded = e.getAttribute('aria-expanded');
    let extra = pressed != null ? `[pressed=${pressed}]` : checked != null ? `[checked=${checked}]` : '';
    if (expanded != null) extra += `[expanded=${expanded}]`;
    if (text && label && text !== label) extra += `{${text.slice(0, 40)}}`;
    return name ? `${role}:${name}${extra}` : '';
  }).filter(Boolean).join(' | '));
  const ui = async (tag) => {
    const t = await tree();
    console.log('UI', tag, t.slice(0, 1800));
    return t;
  };
  // element.click() is what the access layer turns into a widget activation.
  // A real pointer click on the mirror is swallowed. Wait until the tree
  // matches `until` (or just changes) so a slow frame is not mistaken for a miss.
  const activate = async (re, label = String(re), until = null) => {
    const before = await tree();
    const roles = ['button', 'checkbox', 'switch', 'combobox', 'option', 'link', 'tab', 'radio', 'menuitem'];
    let clicked = false;
    for (const role of roles) {
      const loc = page.getByRole(role, { name: re }).first();
      if (!(await loc.count())) continue;
      try {
        await loc.evaluate((node) => node.click());
        console.log('activated', role, label);
        clicked = true;
        break;
      } catch (e) {
        console.log('activate miss', label, e.message.split('\n')[0]);
      }
    }
    if (!clicked) { console.log('NOT FOUND', label); return false; }
    const want = (t) => (until ? until(t) : t !== before);
    const deadline = Date.now() + 35000;
    while (Date.now() < deadline) {
      const now = await tree();
      if (want(now)) { console.log('landed', label); return true; }
      await page.waitForTimeout(300);
    }
    console.log('NO LANDING', label);
    return false;
  };
  return {
    page, ctx, cdp, shot, ui, activate, wake, problems, viewport,
    close: async () => { await close(); server.close(); },
  };
}

/** Mouse follow across the near half of the table (desktop, Hold to aim off). */
export async function rallyMouse(page, viewport, ms, { arcade = false, shot = null } = {}) {
  const end = Date.now() + ms;
  let i = 0;
  let lastShot = Date.now();
  while (Date.now() < end) {
    const t = i / 6;
    const x = viewport.width * (0.38 + 0.24 * Math.sin(t) + (i % 19 === 0 ? 0.1 : 0));
    const y = viewport.height * (0.58 + 0.14 * Math.cos(t * 0.8) + (i % 13 < 4 ? -0.06 : 0.08));
    await page.mouse.move(Math.max(8, x), Math.max(8, Math.min(viewport.height - 8, y)), { steps: 4 });
    if (arcade && i % 10 === 0) {
      await page.keyboard.down('Space');
      await page.waitForTimeout(200);
      await page.keyboard.up('Space');
    }
    if (arcade && i % 15 === 0) await page.keyboard.press('f');
    if (arcade && i % 18 === 0) await page.keyboard.press('e');
    await page.waitForTimeout(90);
    i++;
    if (shot && Date.now() - lastShot > 12000) { lastShot = Date.now(); await shot(`rally-${i}`); }
  }
}

/** Finger drags on the near half (phone). */
export async function rallyTouch(page, cdp, viewport, ms, { shot = null } = {}) {
  const end = Date.now() + ms;
  let i = 0;
  let lastShot = Date.now();
  const W = viewport.width, H = viewport.height;
  while (Date.now() < end) {
    const x0 = (0.22 + (i % 5) * 0.1) * W;
    const x1 = (0.78 - (i % 4) * 0.09) * W;
    const y0 = (i % 2 === 0 ? 0.7 : 0.78) * H;
    const y1 = (i % 3 === 0 ? 0.55 : 0.74) * H;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
    for (let s = 1; s <= 8; s++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + (x1 - x0) * s / 8, y: y0 + (y1 - y0) * s / 8 }] });
      await page.waitForTimeout(28);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(70);
    i++;
    if (shot && Date.now() - lastShot > 10000) { lastShot = Date.now(); await shot(`rally-${i}`); }
  }
}
