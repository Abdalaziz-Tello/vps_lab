// Smoke test of the built element in a real browser: `npm run build` first, then `npm run smoke`.
// Serves dist/ with `vite preview` on a free port and drives the installed Google Chrome (puppeteer-core, headless).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DIST = new URL('../../dist/vps-lab.js', import.meta.url);

let failures = 0;
const ok = (cond, what) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`);
  if (!cond) failures++;
};

// ---- the bundle: no portfolio leftovers ----
const bundle = readFileSync(DIST, 'utf8');
// `rive` as a whole word / the runtime package (the bare substring is in words like "driver" and "derive").
ok(!/\brive\b|@rive-app/i.test(bundle), 'bundle has no Rive (`rive` as a word, @rive-app)');
for (const s of ['/api/lab', 'telegram']) ok(!bundle.toLowerCase().includes(s), `bundle has no "${s}"`);

const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const preview = spawn(process.execPath, [`${ROOT}node_modules/vite/bin/vite.js`, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
let previewOut = '';
preview.stdout.on('data', (d) => { previewOut += d; });
preview.stderr.on('data', (d) => { previewOut += d; });
const stopPreview = () => { if (preview.exitCode === null) preview.kill('SIGTERM'); };
process.on('exit', stopPreview);

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(origin + '/')).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`vite preview did not start:\n${previewOut}`);
}

let browser;
try {
  await waitForServer();
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });

  const consoleErrors = [];
  const foreign = [];
  const watch = (page) => {
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${m.text()} (${m.location()?.url ?? ''})`); });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));
    page.on('request', (r) => {
      const u = r.url();
      if (u.startsWith('data:') || u.startsWith('blob:')) return;
      if (new URL(u).origin !== origin) foreign.push(u);
    });
  };

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  watch(page);

  /** Runs `fn(shadowRoot, ...args)` in the page for the <vps-lab> with this id. */
  const inLab = (id, fn, ...args) => page.evaluate((id, src, args) => {
    const root = document.getElementById(id).shadowRoot;
    return new Function('root', 'args', `return (${src})(root, ...args)`)(root, args);
  }, id, fn.toString(), args);
  const waitLab = (id, fn, what, ...args) => page.waitForFunction((id, src, args) => {
    const root = document.getElementById(id)?.shadowRoot;
    return !!root && new Function('root', 'args', `return (${src})(root, ...args)`)(root, args);
  }, { timeout: 15000 }, id, fn.toString(), args).catch(() => { throw new Error(`timed out waiting for ${id}: ${what}`); });

  const booted = (id) => waitLab(id, (root) => !!root.querySelector('.xterm-rows') && !!root.querySelector('.lab-step'), 'boot');
  const stepDone = (id, step) => inLab(id, (root, step) => !!root.querySelector(`.lab-step.done[data-step="${step}"]`), step);
  const termText = (id) => inLab(id, (root) => root.querySelector('.xterm-rows')?.textContent ?? '');
  const type = async (id, line) => {
    const ta = await page.$(`#${id} >>> .xterm-helper-textarea`);
    await ta.focus();
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  };

  // ---- both labs boot ----
  await page.goto(origin + '/', { waitUntil: 'load' });
  await booted('lab-1');
  await booted('lab-2');
  ok(await inLab('lab-1', (r) => r.querySelectorAll('.xterm').length === 1), 'lab-1 renders one terminal');
  ok(await inLab('lab-2', (r) => r.querySelectorAll('.xterm').length === 1), 'lab-2 renders one terminal');

  // ---- a command in the first lab ticks the first step ----
  await type('lab-1', 'sudo apt update');
  await waitLab('lab-1', (r) => (r.querySelector('.xterm-rows')?.textContent ?? '').includes('Reading package lists... Done'), 'apt update output');
  ok((await termText('lab-1')).includes('Reading package lists... Done'), 'sudo apt update prints "Reading package lists... Done"');
  await waitLab('lab-1', (r) => !!r.querySelector('.lab-step.done[data-step="s1.update"]'), 's1.update done');
  ok(await stepDone('lab-1', 's1.update'), 'lab-1: s1.update done');

  // ---- reload: saved per storage key ----
  await page.reload({ waitUntil: 'load' });
  await booted('lab-1');
  await booted('lab-2');
  ok(await stepDone('lab-1', 's1.update'), 'after reload, lab-1 still has s1.update done');
  ok(!(await stepDone('lab-2', 's1.update')), 'after reload, lab-2 does not have s1.update done');

  // ---- Reset in the first lab leaves the second alone ----
  await type('lab-2', 'sudo apt update');
  await waitLab('lab-2', (r) => !!r.querySelector('.lab-step.done[data-step="s1.update"]'), 'lab-2 s1.update done');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 1500))); // the debounced save of lab-2
  const saved2 = await page.evaluate(() => localStorage.getItem('vps-lab-ar'));
  ok(!!saved2, 'lab-2 is saved under its own key');
  await inLab('lab-1', (r) => r.getElementById('lab-reset').click());
  await waitLab('lab-1', (r) => { const o = r.querySelector('.lab-app > .lab-overlay'); return !!o && !o.hidden; }, 'reset dialog');
  await inLab('lab-1', (r) => r.querySelector('.lab-app > .lab-overlay .lab-btn.primary').click());
  await waitLab('lab-1', (r) => !r.querySelector('.lab-step.done[data-step="s1.update"]'), 's1.update not done after reset');
  ok(!(await stepDone('lab-1', 's1.update')), 'Reset in lab-1: s1.update not done');
  ok(await stepDone('lab-2', 's1.update'), 'Reset in lab-1: lab-2 still has s1.update done');
  ok((await page.evaluate(() => localStorage.getItem('vps-lab-ar'))) === saved2, 'Reset in lab-1: lab-2 saved copy untouched');
  await page.reload({ waitUntil: 'load' });
  await booted('lab-1');
  ok(!(await stepDone('lab-1', 's1.update')), 'after Reset and reload, lab-1 is still fresh (nothing resurrected)');

  // ---- lang change: one terminal, panel RTL, state kept ----
  await type('lab-1', 'sudo apt update');
  await waitLab('lab-1', (r) => !!r.querySelector('.lab-step.done[data-step="s1.update"]'), 's1.update done again');
  await page.click('#toggle-lang');
  await waitLab('lab-1', (r) => r.getElementById('lab-panel')?.dir === 'rtl' && !!r.querySelector('.lab-step'), 'panel rtl');
  ok(await inLab('lab-1', (r) => r.querySelectorAll('.xterm').length === 1), 'lang=ar: exactly one .xterm in lab-1');
  ok(await inLab('lab-1', (r) => r.getElementById('lab-panel').getAttribute('dir') === 'rtl'), 'lang=ar: panel dir="rtl"');
  ok(await inLab('lab-1', (r) => r.getElementById('lab-terminal').getAttribute('dir') === 'ltr'), 'lang=ar: terminal stays LTR');
  ok(await stepDone('lab-1', 's1.update'), 'lang=ar: s1.update still done');
  // Quick flips and a remove/re-add: still one terminal and one panel.
  await page.evaluate(() => {
    const lab = document.getElementById('lab-1');
    lab.setAttribute('lang', 'en'); lab.setAttribute('lang', 'ar');
    const parent = lab.parentNode; lab.remove(); parent.append(lab);
  });
  await page.evaluate(() => new Promise((r) => setTimeout(r, 800)));
  await booted('lab-1');
  ok(await inLab('lab-1', (r) => r.querySelectorAll('.xterm').length === 1 && r.querySelectorAll('#lab-panel').length === 1),
    'after quick lang flips and remove/re-add: one terminal, one panel');
  ok(await stepDone('lab-1', 's1.update'), 'after remove/re-add: s1.update still done');

  // ---- dialogs: Escape closes, focus stays inside the component ----
  const insideFocus = (id) => inLab(id, (r) => !!r.activeElement && r.contains(r.activeElement));
  await inLab('lab-1', (r) => r.getElementById('lab-reset').click());
  await waitLab('lab-1', (r) => { const o = r.querySelector('.lab-app > .lab-overlay'); return !!o && !o.hidden; }, 'reset dialog open');
  ok(await inLab('lab-1', (r) => r.activeElement?.closest('.lab-overlay') !== null), 'reset dialog takes focus');
  await page.keyboard.press('Escape');
  ok(await inLab('lab-1', (r) => r.querySelector('.lab-app > .lab-overlay').hidden), 'Escape closes the reset dialog');
  ok(await insideFocus('lab-1'), 'after Escape, shadowRoot.activeElement is inside the component');
  ok(await inLab('lab-1', (r) => r.activeElement?.id === 'lab-reset'), 'focus returns to the Reset button');
  ok(await stepDone('lab-1', 's1.update'), 'Escape did not reset');

  await inLab('lab-1', (r) => r.querySelector('.lab-cards-btn').click());
  await waitLab('lab-1', (r) => [...r.querySelectorAll('.lab-modal')].some((m) => !m.hidden), 'cards library open');
  ok(await inLab('lab-1', (r) => !!r.activeElement?.closest('.lab-modal')), 'cards library takes focus');
  await page.keyboard.press('Tab');
  ok(await inLab('lab-1', (r) => !!r.activeElement?.closest('.lab-modal')), 'Tab stays in the cards library');
  await page.keyboard.press('Escape');
  ok(await inLab('lab-1', (r) => [...r.querySelectorAll('.lab-modal')].every((m) => m.hidden)), 'Escape closes the cards library');
  ok(await inLab('lab-1', (r) => r.activeElement?.classList.contains('lab-cards-btn')), 'focus returns to the Learning cards button');

  // ---- hostile page CSS changes nothing inside ----
  const measure = (p) => p.evaluate(() => {
    const root = document.getElementById('lab-2').shadowRoot;
    const cs = (sel) => getComputedStyle(root.querySelector(sel));
    const row = root.querySelector('.xterm-rows > div');
    return {
      termFont: cs('.xterm-rows').fontSize,
      termFamily: cs('.xterm-rows').fontFamily,
      rowHeight: row.getBoundingClientRect().height,
      screenWidth: root.querySelector('.xterm-screen').getBoundingClientRect().width,
      panelFont: cs('.lab-panel').fontSize,
      buttonPadding: cs('#lab-reset').padding,
      buttonBg: cs('#lab-reset').backgroundColor,
      hostHeight: document.getElementById('lab-2').getBoundingClientRect().height,
    };
  });
  await page.goto(origin + '/?hostile', { waitUntil: 'load' });
  await booted('lab-2');
  ok(await page.evaluate(() => !!document.getElementById('hostile')), '?hostile page has the hostile CSS');
  const hostile = await measure(page);
  const plainPage = await browser.newPage();
  await plainPage.setViewport({ width: 1280, height: 900 });
  watch(plainPage);
  await plainPage.goto(origin + '/', { waitUntil: 'load' });
  await plainPage.waitForFunction(() => !!document.getElementById('lab-2')?.shadowRoot?.querySelector('.xterm-rows > div'), { timeout: 15000 });
  ok(await plainPage.evaluate(() => !document.getElementById('hostile')), 'the default page has no hostile CSS');
  const plain = await measure(plainPage);
  console.log('     hostile:', JSON.stringify(hostile));
  console.log('     plain:  ', JSON.stringify(plain));
  ok(hostile.termFont === '14px' && hostile.termFont === plain.termFont, `terminal font size unchanged by hostile CSS (${hostile.termFont})`);
  ok(JSON.stringify(hostile) === JSON.stringify(plain), 'terminal cells, panel font, buttons and height identical with and without hostile CSS');
  await plainPage.close();

  ok(foreign.length === 0, `no requests outside ${origin}${foreign.length ? ': ' + foreign.join(', ') : ''}`);
  ok(consoleErrors.length === 0, `no console errors${consoleErrors.length ? ': ' + consoleErrors.join(' | ') : ''}`);
} catch (e) {
  failures++;
  console.error('FAIL', e instanceof Error ? e.stack : e);
} finally {
  await browser?.close();
  stopPreview();
}

console.log(failures ? `\nsmoke: ${failures} failure(s)` : '\nsmoke: all passed');
process.exit(failures ? 1 : 0);
