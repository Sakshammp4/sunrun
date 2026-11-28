/* SunRun engine: sun position, building shadows, time-aware loop routing, run tracking.
   No DOM in here, so the same file runs in the browser and in Node (see ../pipeline/test_engine.cjs).

   Model: clear-sky geometry. A point is in shade when the straight line from it to the sun
   passes through a building prism (footprint x height). Trees, clouds, flyovers and terrain
   are not in the model.

   The street graph covers the whole area and is loaded once. Buildings come in square tiles
   (addTile) because the whole city is too much for a phone; shade is only known where the
   tiles around a point have been added. */
(function (root) {
  'use strict';

  const CELL = 40;            // m, spatial grid for buildings
  const SAMPLE = 10;          // m, spacing of sun samples along a path
  const CHUNK = 50;           // m, length of one classified route segment
  const MAX_RAY = 1500;       // m, longest shadow we follow
  const MIN_ALT = 2 * Math.PI / 180; // below this the sun is treated as not giving direct light
  const SLOT_MIN = 5;         // minutes, time bucket for cached street-level sun
  const SUNNY = 0.7, SHADED = 0.3; // direct-sun fraction thresholds (PRD 8.4, to be validated)
  const PRIVATE = 16;         // edge flag: inside a gated colony or society

  // how pleasant each road class is on foot, 0..1 (class ids come from pipeline/build.py)
  const PED_SCORE = [1.0, 0.85, 0.65, 0.55, 0.35, 0.15, 0.6];
  const CLASS_COST = [1.0, 1.0, 1.2, 1.3, 1.7, 2.3, 1.6];

  const MODES = {
    sun:      { lambda: 4.0, want: 1, w: { s: 0.60, p: 0.20, d: 0.10, u: 0.10 } },
    balanced: { lambda: 1.2, want: 1, w: { s: 0.40, p: 0.20, d: 0.30, u: 0.10 } },
    shade:    { lambda: 4.0, want: 0, w: { s: 0.60, p: 0.20, d: 0.10, u: 0.10 } },
  };

  function create(meta, gjson, SunCalc) {
    const O = meta.origin;
    const toLngLat = (x, y) => [O.lon0 + x / O.mx, O.lat0 + y / O.my];
    const toXY = (lng, lat) => [(lng - O.lon0) * O.mx, (lat - O.lat0) * O.my];
    const [S, W, N, E] = meta.bbox;
    const [minX, minY] = toXY(W, S), [maxX, maxY] = toXY(E, N);

    // ---------- buildings (grow as tiles arrive) ----------
    const bH = [], bSrc = [], bRing = [], bBox = [];
    let maxH = 0, version = 0;
    const gx0 = minX - 200, gy0 = minY - 200;
    const gw = Math.ceil((maxX - minX + 400) / CELL), gh = Math.ceil((maxY - minY + 400) / CELL);
    const cells = new Array(gw * gh), cellMaxH = new Float32Array(gw * gh);
    let seen = new Int32Array(1024), stamp = 0;
    const slotCache = new Map();

    function addTile(tjson) {
      const first = bH.length;
      for (const [h, src, flat] of tjson.b) {
        const i = bH.length;
        const r = new Float32Array(flat.length);
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
        for (let k = 0; k < flat.length; k += 2) {
          const x = flat[k] / 10, y = flat[k + 1] / 10;
          r[k] = x; r[k + 1] = y;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        bH.push(h); bSrc.push(src); bRing.push(r); bBox.push(x0, y0, x1, y1);
        if (h > maxH) maxH = h;
        const cx0 = Math.max(0, Math.floor((x0 - gx0) / CELL)), cx1 = Math.min(gw - 1, Math.floor((x1 - gx0) / CELL));
        const cy0 = Math.max(0, Math.floor((y0 - gy0) / CELL)), cy1 = Math.min(gh - 1, Math.floor((y1 - gy0) / CELL));
        for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
          const c = cy * gw + cx;
          (cells[c] || (cells[c] = [])).push(i);
          if (h > cellMaxH[c]) cellMaxH[c] = h;
        }
      }
      if (seen.length < bH.length) { const s2 = new Int32Array(Math.max(bH.length, seen.length * 2)); s2.set(seen); seen = s2; }
      slotCache.clear(); // street sun changes where the new buildings stand
      version++;
      return { first, count: bH.length - first };
    }

    // tiles: which exist, and which a box touches
    const T = meta.tiles || null;
    const tileHas = new Set(T ? T.list.map((t) => t[0] + '_' + t[1]) : []);
    const tileOf = (x, y) => T ? [Math.min(T.cols - 1, Math.max(0, Math.floor((x - T.x_min) / T.size_m))), Math.min(T.rows - 1, Math.max(0, Math.floor((y - T.y_min) / T.size_m)))] : [0, 0];
    function tilesIn(x0, y0, x1, y1) {
      if (!T) return [];
      const [a, b] = tileOf(x0, y0), [c, d] = tileOf(x1, y1), out = [];
      for (let j = b; j <= d; j++) for (let i = a; i <= c; i++) if (tileHas.has(i + '_' + j)) out.push(i + '_' + j);
      return out;
    }

    // ---------- sun ----------
    function sun(date) {
      const p = SunCalc.getPosition(date, O.lat0, O.lon0);
      const az = p.azimuth + Math.PI; // SunCalc measures from south, we want clockwise from north
      return { az, alt: p.altitude, dx: Math.sin(az), dy: Math.cos(az), up: p.altitude > MIN_ALT, tan: Math.tan(p.altitude) };
    }
    function sunTimes(date) {
      const t = SunCalc.getTimes(date, O.lat0, O.lon0);
      return { sunrise: t.sunrise, sunset: t.sunset, noon: t.solarNoon };
    }

    /* Is the ground point (px,py) shaded? Walks the grid cells along the ray toward the sun.
       A prism blocks the ray when the ray enters its footprint at distance t and h > t*tan(alt).
       Returns the index of the blocking building, or -1. */
    function blocker(px, py, s) {
      if (!s.up) return -2;
      const maxT = Math.min(MAX_RAY, maxH / s.tan);
      const dx = s.dx, dy = s.dy;
      let cx = Math.floor((px - gx0) / CELL), cy = Math.floor((py - gy0) / CELL);
      const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1;
      const tDX = dx !== 0 ? Math.abs(CELL / dx) : Infinity, tDY = dy !== 0 ? Math.abs(CELL / dy) : Infinity;
      let tMX = dx !== 0 ? ((gx0 + (cx + (dx > 0 ? 1 : 0)) * CELL) - px) / dx : Infinity;
      let tMY = dy !== 0 ? ((gy0 + (cy + (dy > 0 ? 1 : 0)) * CELL) - py) / dy : Infinity;
      let t = 0;
      stamp++;
      while (t <= maxT && cx >= 0 && cy >= 0 && cx < gw && cy < gh) {
        const c = cy * gw + cx;
        const list = cells[c];
        if (list && cellMaxH[c] > t * s.tan) {
          for (let k = 0; k < list.length; k++) {
            const i = list[k];
            if (seen[i] === stamp) continue;
            seen[i] = stamp;
            const h = bH[i];
            // slab test against the bounding box first
            const bx0 = bBox[i * 4], by0 = bBox[i * 4 + 1], bx1 = bBox[i * 4 + 2], by1 = bBox[i * 4 + 3];
            let t0 = 0, t1 = maxT;
            if (dx !== 0) { let a = (bx0 - px) / dx, b = (bx1 - px) / dx; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
            else if (px < bx0 || px > bx1) continue;
            if (dy !== 0) { let a = (by0 - py) / dy, b = (by1 - py) / dy; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
            else if (py < by0 || py > by1) continue;
            if (t0 > t1 || t0 * s.tan >= h) continue;
            // exact: nearest crossing of the ring, and parity to know if we started inside it
            const r = bRing[i], n = r.length;
            let tMin = Infinity, cross = 0;
            for (let a = 0; a < n; a += 2) {
              const b2 = (a + 2) % n;
              const ex = r[b2] - r[a], ey = r[b2 + 1] - r[a + 1];
              const den = dx * ey - dy * ex;
              if (den === 0) continue;
              const qx = r[a] - px, qy = r[a + 1] - py;
              const tt = (qx * ey - qy * ex) / den, u = (qx * dy - qy * dx) / den;
              if (tt > 1e-6 && u >= 0 && u < 1) { cross++; if (tt < tMin) tMin = tt; }
            }
            // odd crossings = the point sits inside this footprint (a path mapped through a
            // building); skip it instead of calling the whole path shaded by its own building
            if (cross & 1) continue;
            if (tMin < maxT && h > tMin * s.tan) return i;
          }
        }
        if (tMX < tMY) { t = tMX; tMX += tDX; cx += stepX; } else { t = tMY; tMY += tDY; cy += stepY; }
      }
      return -1;
    }
    const inSun = (px, py, s) => blocker(px, py, s) === -1;

    // ---------- street graph ----------
    const nn = gjson.nodes.length, ne = gjson.edges.length;
    const nx = new Float32Array(nn), ny = new Float32Array(nn);
    for (let i = 0; i < nn; i++) { nx[i] = gjson.nodes[i][0] / 10; ny[i] = gjson.nodes[i][1] / 10; }
    const eA = new Int32Array(ne), eB = new Int32Array(ne), eCls = new Uint8Array(ne), eFlag = new Uint8Array(ne), eName = new Int32Array(ne);
    const eLen = new Float32Array(ne), ePts = new Array(ne), eTile = new Array(ne);
    const sOff = new Int32Array(ne + 1); // sample offsets per edge
    const sxy = [];
    const adj = Array.from({ length: nn }, () => []);
    for (let e = 0; e < ne; e++) {
      const [a, b, cls, flag, name, flat] = gjson.edges[e];
      const p = new Float32Array(flat.length);
      for (let k = 0; k < flat.length; k++) p[k] = flat[k] / 10;
      let len = 0;
      for (let k = 2; k < p.length; k += 2) len += Math.hypot(p[k] - p[k - 2], p[k + 1] - p[k - 1]);
      eA[e] = a; eB[e] = b; eCls[e] = cls; eFlag[e] = flag; eName[e] = name; eLen[e] = len; ePts[e] = p;
      adj[a].push(e); adj[b].push(e);
      const n = Math.max(1, Math.round(len / SAMPLE));
      sOff[e] = sxy.length / 2;
      for (let i = 0; i < n; i++) { const q = along(p, (i + 0.5) / n * len); sxy.push(q[0], q[1]); }
      const mid = along(p, len / 2);
      eTile[e] = tileOf(mid[0], mid[1]).join('_');
    }
    sOff[ne] = sxy.length / 2;
    const samples = new Float32Array(sxy);

    function along(p, d) {
      for (let k = 2; k < p.length; k += 2) {
        const l = Math.hypot(p[k] - p[k - 2], p[k + 1] - p[k - 1]);
        if (d <= l || k === p.length - 2) { const f = l > 0 ? Math.min(1, d / l) : 0; return [p[k - 2] + (p[k] - p[k - 2]) * f, p[k - 1] + (p[k + 1] - p[k - 1]) * f]; }
        d -= l;
      }
      return [p[0], p[1]];
    }

    // public network: streets outside gated colonies. Its largest connected piece is where a
    // loop can go when the runner has not asked for colony roads.
    const comp = new Int32Array(nn);
    for (let i = 0; i < nn; i++) comp[i] = i;
    const findC = (x) => { while (comp[x] !== x) { comp[x] = comp[comp[x]]; x = comp[x]; } return x; };
    for (let e = 0; e < ne; e++) if (!(eFlag[e] & PRIVATE)) comp[findC(eA[e])] = findC(eB[e]);
    const compLen = new Map();
    for (let e = 0; e < ne; e++) if (!(eFlag[e] & PRIVATE)) { const c = findC(eA[e]); compLen.set(c, (compLen.get(c) || 0) + eLen[e]); }
    let mainPub = -1, mainLen = -1;
    for (const [c, l] of compLen) if (l > mainLen) { mainLen = l; mainPub = c; }
    const pubDeg = new Uint8Array(nn);
    for (let e = 0; e < ne; e++) if (!(eFlag[e] & PRIVATE)) { pubDeg[eA[e]]++; pubDeg[eB[e]]++; }
    const nodeOk = (i, allowPrivate) => allowPrivate || (pubDeg[i] > 0 && findC(i) === mainPub);
    const degree = (i, allowPrivate) => allowPrivate ? adj[i].length : pubDeg[i];

    // node lookup grid
    const NC = 120, ngw = Math.ceil((maxX - minX) / NC) + 1, ngh = Math.ceil((maxY - minY) / NC) + 1;
    const ncell = new Array(ngw * ngh);
    for (let i = 0; i < nn; i++) {
      const c = Math.floor((ny[i] - minY) / NC) * ngw + Math.floor((nx[i] - minX) / NC);
      (ncell[c] || (ncell[c] = [])).push(i);
    }
    function nearestNode(x, y, ok) {
      const cx = Math.floor((x - minX) / NC), cy = Math.floor((y - minY) / NC);
      let best = -1, bd = Infinity;
      for (let r = 0; r < 12; r++) {
        for (let yy = cy - r; yy <= cy + r; yy++) for (let xx = cx - r; xx <= cx + r; xx++) {
          if (Math.max(Math.abs(xx - cx), Math.abs(yy - cy)) !== r || xx < 0 || yy < 0 || xx >= ngw || yy >= ngh) continue;
          const list = ncell[yy * ngw + xx];
          if (!list) continue;
          for (const i of list) {
            if (ok && !ok(i)) continue;
            const d = (nx[i] - x) ** 2 + (ny[i] - y) ** 2;
            if (d < bd) { bd = d; best = i; }
          }
        }
        if (best >= 0 && Math.sqrt(bd) < r * NC) break;
      }
      return { node: best, dist: Math.sqrt(bd) };
    }
    const snap = (x, y, allowPrivate) => nearestNode(x, y, (i) => nodeOk(i, allowPrivate));

    // ---------- sun on streets, cached per 5-minute slot ----------
    const slotOf = (ms) => Math.round(ms / (SLOT_MIN * 60000));
    function slotArr(slot) {
      let a = slotCache.get(slot);
      if (!a) {
        if (slotCache.size > 60) slotCache.delete(slotCache.keys().next().value);
        a = { f: new Float32Array(ne).fill(-1), s: sun(new Date(slot * SLOT_MIN * 60000)) };
        slotCache.set(slot, a);
      }
      return a;
    }
    function edgeSun(e, slot) {
      const a = slotArr(slot);
      if (a.f[e] >= 0) return a.f[e];
      let v = 0;
      if (a.s.up && !(eFlag[e] & 2)) { // tunnels and covered ways never get direct sun
        let lit = 0;
        for (let i = sOff[e]; i < sOff[e + 1]; i++) if (inSun(samples[i * 2], samples[i * 2 + 1], a.s)) lit++;
        v = lit / (sOff[e + 1] - sOff[e]);
      }
      a.f[e] = v;
      return v;
    }
    /* Sun fraction of every street whose tile passes `ok`; -1 for the rest. */
    function networkSun(date, ok) {
      const slot = slotOf(date.getTime());
      for (let e = 0; e < ne; e++) if (!ok || ok(eTile[e])) edgeSun(e, slot);
      return slotArr(slot).f;
    }

    // ---------- shortest path ----------
    const dist = new Float64Array(nn), via = new Int32Array(nn), gen = new Int32Array(nn);
    let run = 0;
    /* Dijkstra from src. Stops at dst, or (dst < 0) when everything within `limit` cost is
       settled. dist/via are valid for nodes whose gen equals the current run. */
    function dijkstra(src, dst, cost, limit) {
      run++;
      const heap = [[0, src]];
      dist[src] = 0; gen[src] = run; via[src] = -1;
      while (heap.length) {
        const top = heap[0], last = heap.pop();
        if (heap.length) {
          heap[0] = last;
          let i = 0;
          for (;;) {
            const l = 2 * i + 1, r = l + 1; let m = i;
            if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
            if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
            if (m === i) break;
            const q = heap[i]; heap[i] = heap[m]; heap[m] = q; i = m;
          }
        }
        const d = top[0], u = top[1];
        if (d > dist[u]) continue;
        if (u === dst) break;
        if (limit && d > limit) break;
        const list = adj[u];
        for (let k = 0; k < list.length; k++) {
          const e = list[k];
          const v = eA[e] === u ? eB[e] : eA[e];
          const nd = d + cost(e);
          if (nd === Infinity) continue;
          if (gen[v] !== run || nd < dist[v]) {
            dist[v] = nd; via[v] = e; gen[v] = run;
            heap.push([nd, v]);
            let i = heap.length - 1;
            while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; const q = heap[i]; heap[i] = heap[p]; heap[p] = q; i = p; }
          }
        }
      }
      if (dst < 0 || gen[dst] !== run) return null;
      return pathTo(src, dst);
    }
    function pathTo(src, dst) {
      const path = [];
      for (let u = dst; u !== src;) { const e = via[u]; if (e < 0) return null; path.push(e); u = eA[e] === u ? eB[e] : eA[e]; }
      return path.reverse();
    }

    // ---------- loops ----------
    function clampIn(x, y) {
      const m = 60;
      return [Math.min(maxX - m, Math.max(minX + m, x)), Math.min(maxY - m, Math.max(minY + m, y))];
    }

    /* One loop: start -> 3 via points on a square of side r -> start. Each leg is a shortest
       path under `costOf`, and edges already used cost 4x so the loop does not retrace itself. */
    function loopOnce(start, bearing, r, costOf, turn, allowPrivate) {
      const sx = nx[start], sy = ny[start];
      const angs = [bearing - turn * Math.PI / 4, bearing, bearing + turn * Math.PI / 4];
      const rads = [r, r * Math.SQRT2, r];
      const stops = [start];
      for (let i = 0; i < 3; i++) {
        const [x, y] = clampIn(sx + Math.sin(angs[i]) * rads[i], sy + Math.cos(angs[i]) * rads[i]);
        const n = nearestNode(x, y, (k) => degree(k, allowPrivate) >= 3 && nodeOk(k, allowPrivate)).node;
        if (n < 0 || stops.includes(n)) return null;
        stops.push(n);
      }
      stops.push(start);
      const used = new Set();
      let edges = [];
      for (let leg = 0; leg < 4; leg++) {
        const path = dijkstra(stops[leg], stops[leg + 1], (e) => costOf(e, leg) * (used.has(e) ? 4 : 1));
        if (!path) return null;
        for (const e of path) used.add(e);
        edges = edges.concat(path);
      }
      // drop out-and-back spurs (an edge walked and immediately walked back)
      for (let i = 0; i < edges.length - 1;) {
        if (edges[i] === edges[i + 1]) { edges.splice(i, 2); if (i > 0) i--; } else i++;
      }
      let len = 0;
      for (const e of edges) len += eLen[e];
      return edges.length ? { edges, len } : null;
    }

    function buildLoop(start, bearing, target, costOf, turn, allowPrivate) {
      let r = target / 5.2, best = null;
      for (let it = 0; it < 6; it++) {
        const L = loopOnce(start, bearing, r, costOf, turn, allowPrivate);
        if (!L) { r *= 0.85; continue; }
        if (!best || Math.abs(L.len - target) < Math.abs(best.len - target)) best = L;
        if (Math.abs(L.len - target) / target < 0.03) break;
        r *= Math.min(1.6, Math.max(0.6, target / L.len));
      }
      return best;
    }

    /* Walk a path from `start` and stamp every sample with the time the runner reaches it. */
    function trace(edges, start, startMs, paceMinKm) {
      const msPerM = paceMinKm * 60000 / 1000;
      const coords = []; // x, y per vertex
      const pts = [];    // {x, y, d, sun, b}
      const nodeD = [0]; // distance at each graph node along the path
      let node = start, d = 0;
      const sunAt = new Map();
      const sunFor = (ms) => { const k = Math.round(ms / 60000); let s = sunAt.get(k); if (!s) { s = sun(new Date(k * 60000)); sunAt.set(k, s); } return s; };
      for (const e of edges) {
        const fwd = eA[e] === node;
        const p = ePts[e], n = p.length / 2;
        for (let i = 0; i < n; i++) {
          const k = (fwd ? i : n - 1 - i) * 2;
          if (coords.length === 0 || coords[coords.length - 2] !== p[k] || coords[coords.length - 1] !== p[k + 1]) coords.push(p[k], p[k + 1]);
        }
        const cnt = sOff[e + 1] - sOff[e];
        for (let i = 0; i < cnt; i++) {
          const j = sOff[e] + (fwd ? i : cnt - 1 - i);
          const dd = d + (i + 0.5) / cnt * eLen[e];
          const s = sunFor(startMs + dd * msPerM);
          const b = (eFlag[e] & 2) ? -3 : blocker(samples[j * 2], samples[j * 2 + 1], s);
          pts.push({ x: samples[j * 2], y: samples[j * 2 + 1], d: dd, sun: b === -1, b, e });
        }
        d += eLen[e];
        node = fwd ? eB[e] : eA[e];
        nodeD.push(d);
      }
      return { coords, pts, len: d, nodeD };
    }

    function measure(edges, start, startMs, paceMinKm) {
      const tr = trace(edges, start, startMs, paceMinKm);
      // segments of ~CHUNK metres, each classified by its direct-sun fraction
      const nChunks = Math.max(1, Math.round(tr.len / CHUNK)), size = tr.len / nChunks;
      const lit = new Float32Array(nChunks), tot = new Float32Array(nChunks);
      let litAll = 0;
      for (const p of tr.pts) { const c = Math.min(nChunks - 1, Math.floor(p.d / size)); tot[c]++; if (p.sun) { lit[c]++; litAll++; } }
      const chunks = [];
      const dist = { sunny: 0, partial: 0, shaded: 0 };
      let shadeRun = 0, longestShade = 0, longestSun = 0, sunRun = 0;
      for (let c = 0; c < nChunks; c++) {
        const f = tot[c] ? lit[c] / tot[c] : (c ? chunks[c - 1].f : 0);
        const cls = f >= SUNNY ? 'sunny' : f < SHADED ? 'shaded' : 'partial';
        chunks.push({ f, cls, d0: c * size, d1: (c + 1) * size });
        dist[cls] += size;
        if (cls === 'shaded') { shadeRun += size; longestShade = Math.max(longestShade, shadeRun); } else shadeRun = 0;
        if (cls === 'sunny') { sunRun += size; longestSun = Math.max(longestSun, sunRun); } else sunRun = 0;
      }
      // pedestrian mix and data quality
      let ped = 0, major = 0, foot = 0, priv = 0;
      const byName = new Map();
      for (const e of edges) {
        ped += PED_SCORE[eCls[e]] * eLen[e];
        if (eCls[e] >= 4) major += eLen[e];
        if (eCls[e] === 0) foot += eLen[e];
        if (eFlag[e] & PRIVATE) priv += eLen[e];
        if (eName[e]) byName.set(eName[e], (byName.get(eName[e]) || 0) + eLen[e]);
      }
      const uniq = new Set(edges);
      let uniqLen = 0;
      for (const e of uniq) uniqLen += eLen[e];
      // confidence from the height source of the buildings that decide the answer near the route
      const q = [0, 0, 0, 0, 0];
      const near = new Set();
      for (let i = 0; i < tr.pts.length; i += 3) {
        const p = tr.pts[i];
        const cx = Math.floor((p.x - gx0) / CELL), cy = Math.floor((p.y - gy0) / CELL);
        for (let yy = cy - 1; yy <= cy + 1; yy++) for (let xx = cx - 1; xx <= cx + 1; xx++) {
          const list = (xx >= 0 && yy >= 0 && xx < gw && yy < gh) ? cells[yy * gw + xx] : null;
          if (list) for (const b of list) near.add(b);
        }
      }
      for (const b of near) q[bSrc[b]]++;
      // tag, levels, satellite height on a mapped footprint, default guess, satellite block
      const nq = q[0] + q[1] + q[2] + q[3] + q[4];
      const quality = nq ? (q[0] * 1.0 + q[1] * 0.9 + q[2] * 0.7 + q[3] * 0.2 + q[4] * 0.5) / nq : 0.3;
      const midSun = sun(new Date(startMs + tr.len * paceMinKm * 30));
      let level = quality >= 0.85 ? 2 : quality >= 0.55 ? 1 : 0;
      const lowSun = midSun.alt < 8 * Math.PI / 180;
      if (lowSun && level > 0) level--; // long shadows multiply any height error
      const topName = [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map((x) => gjson.names[x[0]]);
      const L = tr.len || 1;
      return {
        edges, start, coords: tr.coords, pts: tr.pts, chunks, nodeD: tr.nodeD,
        len: tr.len, durationS: tr.len * paceMinKm * 60 / 1000,
        sunShare: tr.pts.length ? litAll / tr.pts.length : 0,
        dist, longestShade, longestSun,
        ped: ped / L, majorShare: major / L, footShare: foot / L, privateShare: priv / L,
        overlap: 1 - uniqLen / L,
        quality, confidence: ['low', 'medium', 'high'][level], lowSun,
        heightMix: { tagged: q[0] + q[1], raster: q[2], default: q[3], block: q[4] },
        roads: topName,
      };
    }

    function overlapShare(a, b) {
      const sa = new Set(a.edges);
      let both = 0;
      for (const e of new Set(b.edges)) if (sa.has(e)) both += eLen[e];
      return both / Math.min(a.len, b.len);
    }

    const roadCost = (opt) => (e) => {
      if ((eFlag[e] & PRIVATE) && !opt.allowPrivate) return Infinity;
      let c = CLASS_COST[eCls[e]];
      if (opt.avoidMajor && eCls[e] >= 4) c *= 2.5;
      if (opt.preferFootpaths) c *= eCls[e] === 0 ? 0.8 : (eFlag[e] & 1 ? 0.9 : 1.1);
      if (eFlag[e] & PRIVATE) c *= 1.15; // colony roads are allowed, public ones still come first
      return eLen[e] * c;
    };

    /* Generate, score and rank loops. Returns { routes: [best first], plain, stats }.
       The caller must have added the building tiles around the start first (see needBox). */
    function findRoutes(opt) {
      const t0 = Date.now();
      const mode = MODES[opt.mode] || MODES.sun;
      const target = opt.distanceM, startMs = opt.start.getTime();
      const sn = snap(opt.x, opt.y, opt.allowPrivate);
      if (sn.node < 0 || sn.dist > 400) return { error: 'No mapped street within 400 m of that point. Pick a start closer to a road.' };
      const start = sn.node;
      const totalMs = target * opt.paceMinKm * 60;
      // each of the 4 legs is costed with the sun as it will be when the runner is on that leg
      const legSlot = [0.125, 0.375, 0.625, 0.875].map((f) => slotOf(startMs + totalMs * f));
      const road = roadCost(opt);
      const sunny = (e, leg) => {
        const c = road(e);
        if (c === Infinity) return c;
        const f = edgeSun(e, legSlot[leg]);
        return c * (1 + mode.lambda * (mode.want ? 1 - f : f));
      };
      const cands = [];
      const add = (L, kind) => {
        if (!L) return;
        const m = measure(L.edges, start, startMs, opt.paceMinKm);
        m.kind = kind;
        cands.push(m);
      };
      for (let k = 0; k < 16; k++) for (const turn of [1, -1]) add(buildLoop(start, k * Math.PI / 8, target, sunny, turn, opt.allowPrivate), 'sun');
      for (let k = 0; k < 12; k++) add(buildLoop(start, k * Math.PI / 6, target, road, 1, opt.allowPrivate), 'plain');
      if (!cands.length) return { error: 'Could not build a loop from here. Try a start on a bigger street' + (opt.allowPrivate ? '.' : ', or allow colony roads.') };

      const w = mode.w;
      for (const m of cands) {
        m.devShare = Math.abs(m.len - target) / target;
        const s = mode.want ? m.sunShare : 1 - m.sunShare;
        m.goalShare = s;
        m.score = w.s * s + w.p * m.ped - w.d * Math.min(1, m.devShare / 0.1) - w.u * (1 - m.quality) - 0.3 * m.overlap;
        m.fits = m.devShare <= 0.1 && m.overlap <= 0.3;
      }
      const pool = cands.filter((m) => m.fits);
      const usable = pool.length ? pool : cands.slice().sort((a, b) => a.devShare - b.devShare).slice(0, 6);
      usable.sort((a, b) => b.score - a.score);
      const routes = [];
      for (const m of usable) {
        if (routes.every((r) => overlapShare(r, m) < 0.6)) routes.push(m);
        if (routes.length === 3) break;
      }
      // "most sun" and "most shade" promise an order by that one thing, so show it that way
      if (opt.mode !== 'balanced') routes.sort((a, b) => b.goalShare - a.goalShare);
      // the comparison: loops built the same way but blind to the sun. One loop would be luck,
      // so we report the middle one and the range.
      const plains = usable.filter((m) => m.kind === 'plain').sort((a, b) => a.sunShare - b.sunShare);
      const plain = plains.length ? plains[Math.floor((plains.length - 1) / 2)] : null;
      const plainRange = plains.length ? [plains[0].sunShare, plains[plains.length - 1].sunShare, plains.length] : null;
      return {
        routes, plain, plainRange, start, snapDist: sn.dist,
        distanceOff: !pool.length,
        stats: { ms: Date.now() - t0, candidates: cands.length, fit: pool.length },
      };
    }

    /* The box of ground whose buildings can matter for a loop of this length from (x, y):
       a loop never gets further than half its length from the start, plus room for shadows. */
    function needBox(x, y, distanceM) {
      const r = Math.min(distanceM * 0.5, distanceM * 0.36 + 300) + 500;
      return [x - r, y - r, x + r, y + r];
    }

    // ---------- following a run ----------
    /* Nearest point of a route to (x, y). Looks first in a window around the last known
       progress so that a loop passing close to itself does not make the dot jump. */
    function locate(m, x, y, hintD) {
      const c = m.coords;
      if (!m.cum) { m.cum = [0]; for (let i = 2; i < c.length; i += 2) m.cum.push(m.cum[m.cum.length - 1] + Math.hypot(c[i] - c[i - 2], c[i + 1] - c[i - 1])); }
      const cum = m.cum;
      const scan = (lo, hi) => {
        let best = null;
        for (let i = 1; i < cum.length; i++) {
          if (cum[i] < lo || cum[i - 1] > hi) continue;
          const ax = c[i * 2 - 2], ay = c[i * 2 - 1], bx = c[i * 2], by = c[i * 2 + 1];
          const ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey;
          const f = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * ex + (y - ay) * ey) / l2)) : 0;
          const qx = ax + ex * f, qy = ay + ey * f, off = Math.hypot(x - qx, y - qy);
          if (!best || off < best.off) best = { off, d: cum[i - 1] + (cum[i] - cum[i - 1]) * f, x: qx, y: qy, bearing: Math.atan2(ex, ey) };
        }
        return best;
      };
      const local = hintD == null ? null : scan(hintD - 60, hintD + 350);
      return local && local.off <= 40 ? local : (scan(-1, Infinity) || local);
    }

    /* Turns along a route: places where the path bends by 40 degrees or more at a junction. */
    function turns(m) {
      const out = [];
      let node = m.start;
      const dirOf = (e, from, atEnd) => {
        // direction of travel over the last (atEnd) or first 15 m of edge e, entered at `from`
        const p = ePts[e], fwd = eA[e] === from, len = eLen[e];
        const d0 = atEnd ? Math.max(0, len - 15) : 0, d1 = atEnd ? len : Math.min(len, 15);
        const a = along(p, fwd ? d0 : len - d0), b = along(p, fwd ? d1 : len - d1);
        return Math.atan2(b[0] - a[0], b[1] - a[1]);
      };
      for (let i = 0; i < m.edges.length - 1; i++) {
        const e = m.edges[i], nxt = m.edges[i + 1];
        const mid = eA[e] === node ? eB[e] : eA[e];
        if (adj[mid].length >= 3) {
          let turn = (dirOf(nxt, mid, false) - dirOf(e, node, true)) * 180 / Math.PI;
          turn = ((turn + 540) % 360) - 180;
          const a = Math.abs(turn);
          if (a >= 40) out.push({ d: m.nodeD[i + 1], deg: turn, kind: a > 150 ? 'u-turn' : (a > 110 ? 'sharp ' : a < 60 ? 'slight ' : '') + (turn < 0 ? 'left' : 'right'), name: gjson.names[eName[nxt]] || '' });
        }
        node = mid;
      }
      return out;
    }

    /* The runner has left the route at (x, y) with `d` metres of it done. Find the shortest
       way back onto the part still ahead and return that path plus the rest, measured from now. */
    function rejoin(m, x, y, d, nowMs, opt) {
      const cur = snap(x, y, true);
      if (cur.node < 0) return null;
      const walk = (e) => eLen[e] * ((eFlag[e] & PRIVATE) && !opt.allowPrivate ? 3 : 1);
      dijkstra(cur.node, -1, walk, 4000);
      // nodes of the route in order: node k sits at m.nodeD[k]
      let node = m.start, bestK = -1, bestCost = Infinity;
      const seq = [node];
      for (const e of m.edges) { node = eA[e] === node ? eB[e] : eA[e]; seq.push(node); }
      for (let k = 0; k < seq.length; k++) {
        if (m.nodeD[k] < d - 30 || gen[seq[k]] !== run) continue;
        // a little weight on distance skipped, so we do not cut out half the loop for 20 m saved
        const c = dist[seq[k]] + 0.15 * Math.max(0, m.nodeD[k] - d);
        if (c < bestCost) { bestCost = c; bestK = k; }
      }
      if (bestK < 0) return null;
      const back = pathTo(cur.node, seq[bestK]);
      if (!back) return null;
      const edges = back.concat(m.edges.slice(bestK));
      if (!edges.length) return null;
      return measure(edges, cur.node, nowMs, opt.paceMinKm);
    }

    /* Shadow outlines for drawing: for each building, its footprint slid along the shadow
       vector plus one quad per edge that faces away from the sun. Together they cover exactly
       the area the prism shades (the footprint itself sits under the building). */
    function shadowPolys(s, view) {
      const out = [];
      if (!s.up) return out;
      for (let i = 0; i < bH.length; i++) {
        const b = i * 4;
        const L = Math.min(MAX_RAY, bH[i] / s.tan);
        // skip a building only when even its full shadow length cannot reach the view
        if (view && (bBox[b + 2] + L < view[0] || bBox[b] - L > view[2] || bBox[b + 3] + L < view[1] || bBox[b + 1] - L > view[3])) continue;
        const vx = -s.dx * L, vy = -s.dy * L;
        const r = bRing[i], n = r.length;
        const polys = [];
        const moved = [];
        for (let k = 0; k < n; k += 2) moved.push(toLngLat(r[k] + vx, r[k + 1] + vy));
        moved.push(moved[0]);
        polys.push([moved]);
        for (let k = 0; k < n; k += 2) {
          const k2 = (k + 2) % n;
          const ex = r[k2] - r[k], ey = r[k2 + 1] - r[k + 1];
          if (ey * vx - ex * vy <= 0) continue; // outward normal (ey,-ex) must point along the shadow
          const a = toLngLat(r[k], r[k + 1]), c = toLngLat(r[k2], r[k2 + 1]);
          polys.push([[a, c, toLngLat(r[k2] + vx, r[k2 + 1] + vy), toLngLat(r[k] + vx, r[k + 1] + vy), a]]);
        }
        out.push(polys);
      }
      return out;
    }

    return {
      meta, toLngLat, toXY, bounds: [minX, minY, maxX, maxY],
      addTile, tilesIn, needBox,
      sun, sunTimes, inSun, blocker, networkSun, nearestNode, snap, findRoutes, measure, shadowPolys, slotOf,
      locate, turns, rejoin,
      buildings: { h: bH, src: bSrc, ring: bRing, count: () => bH.length, version: () => version },
      graph: { nn, ne, nx, ny, eA, eB, eCls, eFlag, eLen, ePts, eName, eTile, names: gjson.names, classes: gjson.classes },
      K: { SUNNY, SHADED, CHUNK, SAMPLE, MIN_ALT, PRIVATE },
    };
  }

  root.SunRunEngine = { create };
})(typeof window !== 'undefined' ? window : globalThis);
