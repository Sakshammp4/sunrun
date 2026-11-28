// Checks the engine against hand-worked cases and the real pilot data.  node test_engine.cjs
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
  const box = { b: [[20, 0, [-50, -50, 50, -50, 50, 50, -50, 50]]], names: {} }; // 10 x 10 m at the origin, decimetres
  const g = { nodes: [[0, 0], [10, 0]], edges: [[0, 1, 1, 0, 0, [0, 0, 10, 0]]], names: [''], classes: [] };
  const E = SunRunEngine.create(meta, box, g, SunCalc);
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
const E = SunRunEngine.create(load('meta.json'), load('buildings.json'), load('graph.json'), SunCalc);
const ist = (y, m, d, hh, mm) => new Date(Date.UTC(y, m - 1, d, hh, mm) - 330 * 60000);
{
  const t = E.sunTimes(ist(2026, 12, 5, 12, 0));
  const hm = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(11, 16);
  console.log('     5 Dec 2026 sunrise', hm(t.sunrise), 'sunset', hm(t.sunset), 'IST');
  for (const h of [7, 8, 9, 12, 16, 17]) {
    const s = E.sun(ist(2026, 12, 5, h, 0));
    console.log('     %s:00  azimuth %s  altitude %s', String(h).padStart(2), deg(s.az).toFixed(1), deg(s.alt).toFixed(1));
  }
  const noon = E.sun(t.noon);
  // at solar noon in December the sun is due south at 90 - lat - 22.4 = about 39 degrees
  ok('solar noon is due south', Math.abs(deg(noon.az) - 180) < 1, deg(noon.az).toFixed(2));
  ok('solar noon altitude about 39 degrees', Math.abs(deg(noon.alt) - 39.1) < 1, deg(noon.alt).toFixed(2));
}
{
  for (const h of [8, 10, 12, 16]) {
    const t0 = Date.now();
    const f = E.networkSun(ist(2026, 12, 5, h, 0));
    let lit = 0, len = 0;
    for (let e = 0; e < E.graph.ne; e++) { lit += f[e] * E.graph.eLen[e]; len += E.graph.eLen[e]; }
    console.log('     %s:00  %s%% of street length in direct sun  (%d ms for %d streets)', String(h).padStart(2), (lit / len * 100).toFixed(0), Date.now() - t0, E.graph.ne);
  }
  const t0 = Date.now();
  const n = E.shadowPolys(E.sun(ist(2026, 12, 5, 8, 0))).length;
  console.log('     shadow outlines for %d buildings in %d ms', n, Date.now() - t0);
}
{
  const [x, y] = E.toXY(77.088, 28.494);
  for (const mode of ['sun', 'balanced', 'shade']) for (const km of [3, 5, 10]) {
    const r = E.findRoutes({ x, y, distanceM: km * 1000, start: ist(2026, 12, 5, 8, 0), paceMinKm: 6.5, mode, avoidMajor: true, preferFootpaths: false });
    if (r.error) { ok(mode + ' ' + km + ' km', false, r.error); continue; }
    const b = r.routes[0], p = r.plain;
    ok(`${mode} ${km} km`, r.routes.length >= 2 && !r.distanceOff,
      `${r.routes.length} routes | best ${(b.len / 1000).toFixed(2)} km sun ${(b.sunShare * 100).toFixed(0)}% ped ${b.ped.toFixed(2)} overlap ${(b.overlap * 100).toFixed(0)}% conf ${b.confidence}` +
      ` | plain median ${p ? (p.sunShare * 100).toFixed(0) + '%' : '-'} range ${r.plainRange ? r.plainRange.slice(0, 2).map((v) => (v * 100).toFixed(0)).join('-') + '% of ' + r.plainRange[2] : '-'} | ${r.stats.candidates} cands, ${r.stats.fit} fit, ${r.stats.ms} ms`);
    // a loop must come back to where it started
    const c = b.coords;
    ok('  closes', Math.hypot(c[0] - c[c.length - 2], c[1] - c[c.length - 1]) < 1);
  }
}
process.exit(fails ? 1 : 0);
