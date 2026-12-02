// Screenshots of the running app, to judge the real render.
//   node shots.cjs <out dir> [name=url-hash ...] [--mobile] [--eval "js"]
// Needs the app running on http://127.0.0.1:8790 (double-click ../run.command first),
// or set SUNRUN_URL to test another copy, such as the hosted one.
const { execSync } = require('child_process');
const path = require('path');
const { chromium } = require(path.join(execSync('npm root -g').toString().trim(), 'playwright'));

(async () => {
  const args = process.argv.slice(2);
  const out = args.shift();
  const mobile = args.includes('--mobile');
  const ev = args.includes('--eval') ? args[args.indexOf('--eval') + 1] : null;
  const shots = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--eval');
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, deviceScaleFactor: mobile ? 2 : 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGE ' + e.message));
  for (const s of shots.length ? shots : ['home=']) {
    const [name, hash] = s.split('=');
    await page.goto((process.env.SUNRUN_URL || 'http://127.0.0.1:8790/index.html') + (hash ? '#' + hash : ''), { waitUntil: 'load' });
    await page.waitForFunction(() => window.sunrun && window.sunrun.st.result !== null && window.sunrun.map.loaded(), null, { timeout: 60000 }).catch(() => errors.push('timeout waiting for app'));
    if (ev) await page.evaluate(ev);
    await page.waitForTimeout(2500);
    await page.waitForFunction(() => window.sunrun && window.sunrun.map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(out, name + '.png'), fullPage: mobile });
    const info = await page.evaluate(() => {
      const r = window.sunrun && window.sunrun.st.result;
      return r ? { routes: r.routes.map((m) => [Math.round(m.len), Math.round(m.sunShare * 100), m.confidence]), plain: r.plain && Math.round(r.plain.sunShare * 100), ms: r.stats.ms, status: document.getElementById('status').textContent } : null;
    });
    console.log(name, JSON.stringify(info));
  }
  if (errors.length) console.log('ERRORS\n' + [...new Set(errors)].join('\n'));
  await browser.close();
})();
