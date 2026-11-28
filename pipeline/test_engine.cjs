// Checks the engine against hand-worked cases and the real data.  node test_engine.cjs
const fs = require('fs');
const path = require('path');
const app = path.join(__dirname, '..', 'app');
const SunCalc = require(path.join(app, 'vendor', 'suncalc.js'));
require(path.join(app, 'engine.js'));
const load = (f) => JSON.parse(fs.readFileSync(path.join(app, 'data', f)));

let fails = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!cond) fails++; };
const deg = (r) => r * 180 / Math.PI;

// --- 1. one 20 m box, sun due south at 30 degrees: shadow must reach 34.6 m north of it
{
  const meta = { origin: { lat0: 28.5, lon0: 77.1, mx: 97800, my: 110574 }, bbox: [28.49, 77.09, 28.51, 77.11] };
  const g = { nodes: [[0, 0], [10, 0]], edges: [[0, 1, 1, 0, 0, [0, 0, 10, 0]]], names: [''], classes: [] };
  const E = SunRunEngine.create(meta, g, SunCalc);
  E.addTile({ b: [[20, 0, [-50, -50, 50, -50, 50, 50, -50, 50]]], names: {} }); // 10 x 10 m at the origin, decimetres
  const alt = 30 * Math.PI / 180;
  const south = { dx: 0, dy: -1, tan: Math.tan(alt), up: true };
  const reach = 20 / Math.tan(alt); // 34.64
  ok('shadow covers 30 m north of the box', !E.inSun(0, 5 + 30, south));
  ok('shadow ends by 36 m north', E.inSun(0, 5 + 36, south), 'ideal length ' + reach.toFixed(2) + ' m');
  ok('south side is lit', E.inSun(0, -20, south));
  ok('7 m to the side is lit', E.inSun(7, 20, south));
  const polys = E.shadowPolys(south);
  let far = -Infinity;
  for (const mp of polys) for (const p of mp) for (const [lng, lat] of p[0]) far = Math.max(far, E.toXY(lng, lat)[1]);
  ok('drawn shadow reaches the same distance', Math.abs(far - (5 + reach)) < 0.05, far.toFixed(2) + ' m');
}

// --- 2. real data
const E = SunRunEngine.create(load('meta.json'), load('graph.json'), SunCalc);
const loaded = new Set();
const ensure = (box) => { for (const k of E.tilesIn(...box)) if (!loaded.has(k)) { loaded.add(k); E.addTile(load('t_' + k + '.json')); } };
const ist = (y, m, d, hh, mm) => new Date(Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000);
{
  const t = E.sunTimes(ist(2026, 12, 5, 12, 0));
  const hm = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(11, 16);
  console.log('     5 Dec 2026 sunrise', hm(t.sunrise), 'sunset', hm(t.sunset), 'IST');
  const noon = E.sun(t.noon);
  // at solar noon in December the sun is due south at 90 - lat - 22.4 = about 39 degrees
  ok('solar noon is due south', Math.abs(deg(noon.az) - 180) < 1, deg(noon.az).toFixed(2));
  ok('solar noon altitude about 39 degrees', Math.abs(deg(noon.alt) - 39.2) < 1, deg(noon.alt).toFixed(2));
}

const STARTS = { 'Cyber City': [77.088, 28.494], 'Sector 43': [77.0859, 28.4549], 'Sector 67': [77.0598, 28.3864], 'Palam Vihar': [77.0365, 28.5116], 'Sector 36': [76.9889, 28.4193] };
for (const [name, [lng, lat]] of Object.entries(STARTS)) {
  const [x, y] = E.toXY(lng, lat);
  for (const km of [3, 5, 10]) {
    const t0 = Date.now();
    ensure(E.needBox(x, y, km * 1000));
    const loadMs = Date.now() - t0;
    const opt = { x, y, distanceM: km * 1000, start: ist(2026, 12, 5, 8, 0), paceMinKm: 6.5, mode: 'sun', avoidMajor: true, preferFootpaths: false, allowPrivate: false };
    const r = E.findRoutes(opt);
    if (r.error) { ok(name + ' ' + km + ' km', false, r.error); continue; }
    const b = r.routes[0], p = r.plain;
    ok(`${name} ${km} km`, r.routes.length >= 2 && !r.distanceOff,
      `${r.routes.length} routes | best ${(b.len / 1000).toFixed(2)} km sun ${(b.sunShare * 100).toFixed(0)}% conf ${b.confidence}` +
      ` | typical ${p ? (p.sunShare * 100).toFixed(0) + '%' : '-'} | ${r.stats.candidates} cands, ${r.stats.fit} fit, ${r.stats.ms} ms (+${loadMs} ms tiles, ${loaded.size} loaded, ${E.buildings.count()} buildings)`);
    const c = b.coords;
    ok('  closes', Math.hypot(c[0] - c[c.length - 2], c[1] - c[c.length - 1]) < 1);
    if (km !== 5) continue;

    // following a run: a point 300 m along the loop is found at 300 m, and turns come in order
    const cum = [0];
    for (let i = 2; i < c.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(c[i] - c[i - 2], c[i + 1] - c[i - 1]));
    let k = cum.findIndex((v) => v >= 300), f = (300 - cum[k - 1]) / (cum[k] - cum[k - 1]);
    const px = c[k * 2 - 2] + (c[k * 2] - c[k * 2 - 2]) * f, py = c[k * 2 - 1] + (c[k * 2 + 1] - c[k * 2 - 1]) * f;
    const loc = E.locate(b, px + 4, py - 3, 250);
    ok('  locate finds 300 m', Math.abs(loc.d - 300) < 8 && loc.off < 6, `d ${loc.d.toFixed(1)} off ${loc.off.toFixed(1)}`);
    const turns = E.turns(b);
    ok('  turns are in order', turns.length > 2 && turns.every((t, i) => !i || t.d >= turns[i - 1].d), turns.length + ' turns, first: ' + turns.slice(0, 3).map((t) => `${t.kind} at ${Math.round(t.d)} m`).join(', '));
    // leave the loop 120 m sideways at the 1 km mark, then ask for the way back
    k = cum.findIndex((v) => v >= 1000);
    const ex = c[k * 2] - c[k * 2 - 2], ey = c[k * 2 + 1] - c[k * 2 - 1], el = Math.hypot(ex, ey) || 1;
    const back = E.rejoin(b, c[k * 2] - ey / el * 120, c[k * 2 + 1] + ex / el * 120, 1000, opt.start.getTime() + 400000, opt);
    ok('  rejoin gives a way back', !!back && back.len > 500 && back.len < b.len + 800, back ? `${(back.len / 1000).toFixed(2)} km left of ${((b.len - 1000) / 1000).toFixed(2)} km` : 'none');
    if (back) { const bc = back.coords; ok('  rejoin ends at the start', Math.hypot(bc[bc.length - 2] - c[0], bc[bc.length - 1] - c[1]) < 1); }
    // colony roads: allowed loops may use them, default loops never do
    ok('  default loops stay on public roads', r.routes.every((m) => m.privateShare === 0));
  }
}
process.exit(fails ? 1 : 0);
