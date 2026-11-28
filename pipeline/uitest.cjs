// Drives the real app in Chrome: search, a loop far from the first tiles, the run demo.
//   node uitest.cjs <out dir> [--mobile]
// Needs the app running on http://127.0.0.1:8790 (double-click ../run.command first).
const { execSync } = require('child_process');
const path = require('path');
const { chromium } = require(path.join(execSync('npm root -g').toString().trim(), 'playwright'));

(async () => {
  const out = process.argv[2], mobile = process.argv.includes('--mobile');
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, deviceScaleFactor: mobile ? 2 : 1 });
  let fails = 0;
  const ok = (name, cond, extra) => { console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!cond) fails++; };
  page.on('console', (m) => { if (m.type() === 'error') { console.log('ERR', m.text()); fails++; } });
  page.on('pageerror', (e) => { console.log('PAGE', e.message); fails++; });
  const ready = () => page.waitForFunction(() => window.sunrun && window.sunrun.st.result && !document.getElementById('btn-find').disabled, null, { timeout: 60000 });
  const state = () => page.evaluate(() => { const r = sunrun.st.result; return { start: document.getElementById('start-text').textContent, routes: r && r.routes.map((m) => [Math.round(m.len), Math.round(m.sunShare * 100)]), status: document.getElementById('status').textContent, buildings: sunrun.E.buildings.count() }; });
  const shot = (name) => page.screenshot({ path: path.join(out, name + (mobile ? '-phone' : '') + '.png') });

  await page.goto('http://127.0.0.1:8790/index.html#28.49400,77.08800,5,2026-12-05T08:00,sun,6.5');
  await ready();
  let s = await state();
  ok('first loop at Cyber City', s.routes.length >= 2, JSON.stringify(s));

  // search moves the start to another part of the city and loads its buildings
  await page.fill('#search', 'sector 43');
  await page.waitForSelector('#search-results li[data-i]');
  const hits = await page.$$eval('#search-results li[data-i]', (els) => els.map((e) => e.textContent));
  ok('search lists places', hits.length > 0, hits.slice(0, 3).join(' | '));
  await page.evaluate(() => { sunrun.st.result = null; });
  await page.locator('#search-results li[data-i]').first().dispatchEvent('mousedown');
  await ready();
  s = await state();
  ok('loop from the searched place', s.routes.length >= 2 && /43|Near|In/.test(s.start), JSON.stringify(s));
  await page.waitForTimeout(3500);
  await page.waitForFunction(() => sunrun.map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => {});
  await shot('10-sector-43');

  // labels: how many place names are on screen
  const labels = await page.evaluate(() => sunrun.map.queryRenderedFeatures({ layers: sunrun.map.getStyle().layers.filter((l) => l.id.startsWith('pl-') && !l.id.endsWith('-dot')).map((l) => l.id) }).map((f) => f.properties.n));
  ok('place names are drawn', labels.length > 3, labels.length + ' labels, e.g. ' + [...new Set(labels)].slice(0, 6).join(', '));

  // run demo: the dot follows the loop, the panel counts up, a sun check is recorded
  await page.locator('.card.on [data-act=demo]').click();
  await page.waitForTimeout(6000);
  let nav = await page.evaluate(() => ({ done: document.getElementById('nav-done').textContent, left: document.getElementById('nav-left').textContent, turn: document.getElementById('nav-turn-main').textContent, sub: document.getElementById('nav-turn-sub').textContent, sun: document.getElementById('nav-sun').textContent, hidden: document.getElementById('nav').hidden }));
  ok('run panel is live', !nav.hidden && +nav.done > 0.1, JSON.stringify(nav));
  await page.click('.nav-check button[data-obs=sunny]');
  await page.click('.nav-check button[data-obs=shaded]');
  const score = await page.textContent('#nav-score');
  ok('sun checks are scored', /of 2/.test(score), score);
  await page.waitForTimeout(1500);
  await shot('11-run');
  await page.click('#nav-end');
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => ({ hidden: document.getElementById('nav').hidden, status: document.getElementById('status').textContent, run: document.body.classList.contains('run') }));
  ok('ending the run restores the planner', after.hidden && !after.run && /Run ended|Loop done/.test(after.status), after.status);

  // colony roads option still gives loops
  await page.evaluate(() => { sunrun.st.result.old = true; });
  await page.check('#allow-private');
  await page.waitForFunction(() => sunrun.st.result && !sunrun.st.result.old, null, { timeout: 60000 });
  s = await state();
  ok('loops with colony roads allowed', s.routes.length >= 2, JSON.stringify(s.routes));
  await browser.close();
  process.exit(fails ? 1 : 0);
})();
