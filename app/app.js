/* SunRun UI: map, controls, results, run mode. All the maths lives in engine.js. */
(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const IST = 330; // minutes ahead of UTC; the area is in Asia/Kolkata whatever the viewer's clock says
  const MODEL = 'shadow-v1';

  const [meta, gjson, pjson] = await Promise.all(['meta', 'graph', 'places'].map((n) => fetch('data/' + n + '.json').then((r) => r.json())));
  const E = SunRunEngine.create(meta, gjson, SunCalc);
  const [S, W, N, EAST] = meta.bbox;

  // ---------- time helpers (everything shown is IST) ----------
  const parts = (d) => { const z = new Date(d.getTime() + IST * 60000); return { y: z.getUTCFullYear(), m: z.getUTCMonth(), d: z.getUTCDate(), min: z.getUTCHours() * 60 + z.getUTCMinutes() }; };
  const mk = (y, m, d, min) => new Date(Date.UTC(y, m, d, 0, min) - IST * 60000);
  const hm = (d) => { const p = parts(d); return String(Math.floor(p.min / 60)).padStart(2, '0') + ':' + String(p.min % 60).padStart(2, '0'); };
  const isoDate = (d) => { const p = parts(d); return p.y + '-' + String(p.m + 1).padStart(2, '0') + '-' + String(p.d).padStart(2, '0'); };
  const dayName = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(d);
  const round5 = (d) => new Date(Math.round(d.getTime() / 300000) * 300000);
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- state ----------
  const st = {
    x: 0, y: 0, km: 5, t: null, view: null, pace: 6.5, mode: 'sun', avoidMajor: true, preferFoot: false, allowPrivate: false,
    result: null, sel: 0, shadows: true, streets: false, d3: true, source: false, dark: false, anim: null,
  };
  [st.x, st.y] = E.toXY(77.088, 28.494); // DLF Cyber City, the PRD's example origin

  function defaultTime() {
    const now = new Date(), t = E.sunTimes(now);
    if (now > new Date(t.sunrise.getTime() + 20 * 60000) && now < new Date(t.sunset.getTime() - 60 * 60000)) return round5(now);
    // dark outside: plan the next morning run, 08:00
    const p = parts(now);
    const eight = mk(p.y, p.m, p.d, 8 * 60);
    return eight > now ? eight : mk(p.y, p.m, p.d + 1, 8 * 60);
  }
  st.t = st.view = defaultTime();
  readHash();

  // ---------- places: labels on the map, search, "near ..." ----------
  const KINDS = pjson.kinds;
  const places = pjson.p.map((p) => ({ name: p[0], low: p[0].toLowerCase(), kind: p[1], x: p[2] / 10, y: p[3] / 10, z: p[4] }));
  const areas = places.filter((p) => p.kind === 0);
  const PG = 300, pgrid = new Map();
  for (const p of places) {
    if (p.kind === 0 || p.z > 15.5) continue; // landmarks only: things you can see from the street
    const k = Math.floor(p.x / PG) + '_' + Math.floor(p.y / PG);
    (pgrid.get(k) || pgrid.set(k, []).get(k)).push(p);
  }
  function areaOf(x, y) {
    let best = null, bd = 2500 ** 2;
    for (const a of areas) { const d = (a.x - x) ** 2 + (a.y - y) ** 2; if (d < bd) { bd = d; best = a; } }
    return best ? best.name : '';
  }
  function nearText(x, y) {
    const cx = Math.floor(x / PG), cy = Math.floor(y / PG);
    let best = null, bd = 350 ** 2;
    for (let j = cy - 1; j <= cy + 1; j++) for (let i = cx - 1; i <= cx + 1; i++) for (const p of pgrid.get(i + '_' + j) || []) {
      const d = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (d < bd) { bd = d; best = p; }
    }
    const area = areaOf(x, y);
    if (best) return 'Near ' + best.name + (area && area !== best.name ? ', ' + area : '');
    return area ? 'In ' + area : '';
  }

  // ---------- map look ----------
  const LOOK = {
    day: {
      bg: '#f1ebdd', green: '#cfe0b6', water: '#bcd5e8', road: '#ffffff', major: '#ffeebf', rail: '#c9c1b0', label: '#5f594c', halo: '#f7f3ea',
      bldLo: '#fffdf7', bldHi: '#ffffff', block: '#ebe5d8', shadow: '#14224d', shadowOp: 0.4, outside: '#efe9dc',
      sunny: '#f0a800', partial: '#c9b98a', shaded: '#3f5c9a', casing: '#1b1a17', alt: '#8b8577', done: '#1b1a17',
    },
    dark: {
      bg: '#26262b', green: '#28312a', water: '#17222e', road: '#34343a', major: '#42424a', rail: '#3b3b42', label: '#b6b1a3', halo: '#17171a',
      bldLo: '#3a3a41', bldHi: '#5b5b66', block: '#33333a', shadow: '#000000', shadowOp: 0.5, outside: '#17171a',
      sunny: '#ffc533', partial: '#9b8c5c', shaded: '#6f8fe0', casing: '#f5f1e6', alt: '#8d897e', done: '#f5f1e6',
    },
  };
  const look = () => LOOK[st.dark ? 'dark' : 'day'];
  const zw = (a, b) => ['interpolate', ['exponential', 1.6], ['zoom'], 11, a, 18, b];
  const KIND_DOT = ['match', ['get', 'k'], 1, '#6a4fb3', 2, '#b3562f', 3, '#3f8f58', 4, '#c0392b', 5, '#2f6fa8', 7, '#b8860b', '#7d7669'];

  function baseStyle() {
    const L = look();
    const road = (id, classes, color, a, b) => ({ id, type: 'line', source: 'omt', 'source-layer': 'transportation', filter: ['in', ['get', 'class'], ['literal', classes]], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': zw(a, b) } });
    return {
      version: 8,
      glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      sources: {
        omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet', attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> Data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · Heights: Google Open Buildings 2.5D' },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': L.bg } },
        { id: 'green', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['in', ['get', 'class'], ['literal', ['grass', 'wood']]], paint: { 'fill-color': L.green } },
        { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: { 'fill-color': L.green } },
        { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': L.water } },
        road('road-minor', ['minor', 'service', 'track', 'path'], L.road, 0.4, 9),
        road('road-major', ['tertiary', 'secondary', 'primary', 'trunk', 'motorway'], L.major, 1.2, 20),
        { id: 'rail', type: 'line', source: 'omt', 'source-layer': 'transportation', filter: ['in', ['get', 'class'], ['literal', ['rail', 'transit']]], paint: { 'line-color': L.rail, 'line-width': 1.2, 'line-dasharray': [3, 2] } },
      ],
    };
  }

  const map = new maplibregl.Map({
    container: 'map', style: baseStyle(), center: E.toLngLat(st.x, st.y), zoom: 15.3, pitch: 58, bearing: -18,
    maxBounds: [[W - 0.08, S - 0.08], [EAST + 0.08, N + 0.08]], minZoom: 10.5, maxPitch: 70, attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  window.sunrun = { map, E, st }; // handy in the console and for the screenshot tests
  await new Promise((res) => map.on('load', res));

  const fc = (features) => ({ type: 'FeatureCollection', features });
  const empty = fc([]);
  const labelLayers = [];

  function addLayers() {
    const L = look();
    // dim everything outside the covered box and outline it
    const box = [[W, S], [EAST, S], [EAST, N], [W, N], [W, S]];
    map.addSource('mask', { type: 'geojson', data: fc([
      { type: 'Feature', properties: { k: 'out' }, geometry: { type: 'Polygon', coordinates: [[[60, 10], [95, 10], [95, 40], [60, 40], [60, 10]], box] } },
      { type: 'Feature', properties: { k: 'edge' }, geometry: { type: 'LineString', coordinates: box } },
    ]) });
    map.addLayer({ id: 'outside', type: 'fill', source: 'mask', filter: ['==', ['get', 'k'], 'out'], paint: { 'fill-color': L.outside, 'fill-opacity': 0.72 } });
    map.addLayer({ id: 'edge', type: 'line', source: 'mask', filter: ['==', ['get', 'k'], 'edge'], paint: { 'line-color': L.label, 'line-width': 1.2, 'line-dasharray': [4, 3] } });

    map.addSource('shadow', { type: 'geojson', data: empty });
    // a flat extrusion, not a fill: MapLibre colours each pixel of a see-through extrusion layer
    // once, so where two shadows overlap the ground does not get darker twice
    map.addLayer({ id: 'shadow', type: 'fill-extrusion', source: 'shadow', paint: { 'fill-extrusion-color': L.shadow, 'fill-extrusion-opacity': L.shadowOp, 'fill-extrusion-height': 0, 'fill-extrusion-vertical-gradient': false } });

    // every street, coloured by sun at the viewed time. 61,868 lines are heavy for a phone, so
    // the source stays empty until the street sun map is switched on (see fillNet)
    map.addSource('net', { type: 'geojson', data: empty });
    map.addLayer({ id: 'net', type: 'line', source: 'net', minzoom: 12.5, layout: { visibility: 'none', 'line-cap': 'round' }, paint: {
      'line-color': netColor(), 'line-width': zw(0.6, 5), 'line-opacity': ['match', ['coalesce', ['feature-state', 'c'], -1], 2, 0.9, 1, 0.7, 0, 0.5, 0],
    } });

    map.addSource('alts', { type: 'geojson', data: empty });
    map.addLayer({ id: 'alts', type: 'line', source: 'alts', filter: ['==', ['get', 'plain'], 0], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': L.alt, 'line-width': zw(1.5, 6), 'line-opacity': 0.75 } });
    map.addLayer({ id: 'alts-plain', type: 'line', source: 'alts', filter: ['==', ['get', 'plain'], 1], paint: { 'line-color': L.alt, 'line-width': zw(1.5, 6), 'line-opacity': 0.75, 'line-dasharray': [1, 1.6] } });

    map.addSource('route', { type: 'geojson', data: empty });
    map.addSource('route-line', { type: 'geojson', data: empty });
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route-line', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': L.casing, 'line-width': zw(4.5, 17) } });
    const seg = (id, cls, color, dash) => map.addLayer({ id, type: 'line', source: 'route', filter: ['==', ['get', 'cls'], cls], layout: { 'line-cap': dash ? 'butt' : 'round', 'line-join': 'round' }, paint: Object.assign({ 'line-color': color, 'line-width': zw(2.6, 11) }, dash ? { 'line-dasharray': dash } : {}) });
    seg('route-shaded', 'shaded', L.shaded, [1.1, 0.9]);
    seg('route-partial', 'partial', L.partial, [2.2, 0.7]);
    seg('route-sunny', 'sunny', L.sunny);
    // run mode: the part already covered, and the real GPS track
    map.addSource('done', { type: 'geojson', data: empty });
    map.addLayer({ id: 'done', type: 'line', source: 'done', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': L.done, 'line-width': zw(4.5, 17), 'line-opacity': 0.9 } });
    map.addSource('trail', { type: 'geojson', data: empty });
    map.addLayer({ id: 'trail', type: 'line', source: 'trail', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#2f6fed', 'line-width': zw(1.2, 5) } });

    map.addSource('km', { type: 'geojson', data: empty });
    map.addLayer({ id: 'km-dot', type: 'circle', source: 'km', paint: { 'circle-radius': 9, 'circle-color': '#ffffff', 'circle-stroke-color': '#1b1a17', 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: 'km-text', type: 'symbol', source: 'km', layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true }, paint: { 'text-color': '#1b1a17' } });

    map.addLayer({ id: 'road-name', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 13.5, layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 13.5, 10, 17, 13] }, paint: { 'text-color': L.label, 'text-halo-color': L.halo, 'text-halo-width': 1.4 } });
    labelLayers.push('road-name');

    // named places, one pair of layers per "first shown at zoom z" so busy areas fill in as you zoom
    map.addSource('places', { type: 'geojson', data: fc(places.map((p) => ({ type: 'Feature', properties: { n: p.name, k: p.kind, z: p.z }, geometry: { type: 'Point', coordinates: E.toLngLat(p.x, p.y) } }))) });
    for (const z of [...new Set(places.map((p) => p.z))].sort((a, b) => a - b)) {
      const id = 'pl-' + z;
      map.addLayer({ id: id + '-dot', type: 'circle', source: 'places', minzoom: z, filter: ['all', ['==', ['get', 'z'], z], ['!=', ['get', 'k'], 0]], paint: { 'circle-radius': 3.2, 'circle-color': KIND_DOT, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1 } });
      map.addLayer({ id, type: 'symbol', source: 'places', minzoom: z, filter: ['==', ['get', 'z'], z], layout: {
        'text-field': ['get', 'n'], 'symbol-sort-key': ['get', 'k'],
        'text-font': ['case', ['==', ['get', 'k'], 0], ['literal', ['Noto Sans Italic']], ['literal', ['Noto Sans Regular']]],
        'text-size': ['case', ['==', ['get', 'k'], 0], 13.5, ['<=', ['get', 'k'], 3], 12, 11],
        'text-letter-spacing': ['case', ['==', ['get', 'k'], 0], 0.05, 0],
        'text-offset': ['case', ['==', ['get', 'k'], 0], ['literal', [0, 0]], ['literal', [0, 0.75]]],
        'text-anchor': ['case', ['==', ['get', 'k'], 0], 'center', 'top'], 'text-max-width': 8, 'text-padding': 4,
      }, paint: { 'text-color': L.label, 'text-halo-color': L.halo, 'text-halo-width': 1.6 } });
      labelLayers.push(id);
    }
  }
  const netColor = () => { const L = look(); return ['match', ['coalesce', ['feature-state', 'c'], -1], 2, L.sunny, 1, L.partial, L.shaded]; };

  function bldColor() {
    const L = look();
    if (st.source) return ['match', ['get', 's'], 0, '#3f9a63', 1, '#3f9a63', 3, '#c8604d', 4, '#8f86b5', L.bldHi];
    return ['case', ['==', ['get', 's'], 4], L.block, ['interpolate', ['linear'], ['get', 'h'], 0, L.bldLo, 60, L.bldHi]];
  }
  addLayers();

  // ---------- building tiles ----------
  const tileJobs = new Map(), tileReady = new Set(), bldLayers = [];
  function loadTile(key) {
    if (tileJobs.has(key)) return tileJobs.get(key);
    const job = fetch('data/t_' + key + '.json').then((r) => r.json()).then((tj) => {
      const { first, count } = E.addTile(tj);
      const feats = [];
      for (let i = first; i < first + count; i++) {
        const r = E.buildings.ring[i], c = [];
        for (let k = 0; k < r.length; k += 2) c.push(E.toLngLat(r[k], r[k + 1]));
        c.push(c[0]);
        feats.push({ type: 'Feature', properties: { h: E.buildings.h[i], s: E.buildings.src[i], n: tj.names[i - first] || '' }, geometry: { type: 'Polygon', coordinates: [c] } });
      }
      const id = 'bld-' + key;
      map.addSource(id, { type: 'geojson', data: fc(feats) });
      // under the km markers and labels, over the route
      map.addLayer({ id, type: 'fill-extrusion', source: id, minzoom: 12.5, paint: { 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-color': bldColor(), 'fill-extrusion-opacity': 0.92, 'fill-extrusion-vertical-gradient': true } }, 'km-dot');
      bldLayers.push(id);
      tileReady.add(key);
    }).catch(() => { tileJobs.delete(key); });
    tileJobs.set(key, job);
    return job;
  }
  /* Make sure the buildings for a box of ground are loaded. Resolves true when something new arrived. */
  async function ensure(box) {
    const need = E.tilesIn(box[0], box[1], box[2], box[3]).filter((k) => !tileReady.has(k));
    if (!need.length) return false;
    await Promise.all(need.map(loadTile));
    return true;
  }

  // ---------- markers ----------
  const pinEl = Object.assign(document.createElement('div'), { className: 'pin', title: 'Start. Drag to move.' });
  const pin = new maplibregl.Marker({ element: pinEl, draggable: true }).setLngLat(E.toLngLat(st.x, st.y)).addTo(map);
  pin.on('dragend', () => { const p = pin.getLngLat(); setStart(p.lng, p.lat); });
  const runner = new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'runner' }) });
  const me = new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'me' }) });
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10 });

  map.on('click', (ev) => { if (!st.anim && !nav.on) setStart(ev.lngLat.lng, ev.lngLat.lat); });
  const SRC_TEXT = ['height tagged in OpenStreetMap', 'floors tagged in OpenStreetMap, 3.5 m each', 'height estimated from satellite (Google Open Buildings)', 'height unknown, default used', 'not mapped in OpenStreetMap: box from satellite data'];
  let hoverAt = 0;
  map.on('mousemove', (ev) => {
    if (performance.now() - hoverAt < 60 || !bldLayers.length) return;
    hoverAt = performance.now();
    const f = map.queryRenderedFeatures(ev.point, { layers: bldLayers })[0];
    if (!f) return popup.remove();
    popup.setLngLat(ev.lngLat).setHTML((f.properties.n ? '<b>' + esc(f.properties.n) + '</b><br>' : '') + 'about ' + Math.round(f.properties.h) + ' m<br><span style="color:#6f6a60">' + SRC_TEXT[f.properties.s] + '</span>').addTo(map);
  });

  // ---------- sun, shadows, street map ----------
  let shadowMin = -1, shadowBox = null, shadowVer = -1, shadowTimer = 0;
  function drawShadows(force) {
    if (!st.shadows) return;
    if (map.getZoom() < 13.3) { if (shadowBox) { shadowBox = null; map.getSource('shadow').setData(empty); } return; }
    const s = E.sun(st.view), b = map.getBounds();
    const [x0, y0] = E.toXY(b.getWest(), b.getSouth()), [x1, y1] = E.toXY(b.getEast(), b.getNorth());
    const min = Math.round(st.view.getTime() / 60000);
    // shadows are drawn for the view plus a 500 m rim, and redrawn only when the minute changes,
    // new buildings arrive or the view leaves that rim, so panning does not rebuild them every frame
    const inside = shadowBox && x0 >= shadowBox[0] && y0 >= shadowBox[1] && x1 <= shadowBox[2] && y1 <= shadowBox[3];
    if (min === shadowMin && inside && shadowVer === E.buildings.version() && !force) return;
    shadowMin = min; shadowVer = E.buildings.version();
    shadowBox = [x0 - 500, y0 - 500, x1 + 500, y1 + 500];
    map.getSource('shadow').setData(fc(E.shadowPolys(s, shadowBox).map((mp) => ({ type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: mp } }))));
  }
  function queueShadows() { if (!shadowTimer) shadowTimer = setTimeout(() => { shadowTimer = 0; drawShadows(); }, 60); }

  // buildings follow the view once you are close enough to see them
  let viewTimer = 0;
  map.on('moveend', () => {
    queueShadows();
    clearTimeout(viewTimer);
    viewTimer = setTimeout(async () => {
      if (map.getZoom() < 13.6) return;
      const b = map.getBounds();
      const [x0, y0] = E.toXY(b.getWest(), b.getSouth()), [x1, y1] = E.toXY(b.getEast(), b.getNorth());
      // a tilted view sees far; load the near part only
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, r = Math.min(3200, Math.max(x1 - x0, y1 - y0) / 2);
      if (await ensure([cx - r, cy - r, cx + r, cy + r])) { drawShadows(true); drawStreets(); }
    }, 250);
  });

  const netClass = new Int8Array(E.graph.ne).fill(-1);
  let netFilled = false;
  function fillNet() {
    if (netFilled) return;
    netFilled = true;
    const net = [];
    for (let e = 0; e < E.graph.ne; e++) {
      const p = E.graph.ePts[e], c = [];
      for (let k = 0; k < p.length; k += 2) c.push(E.toLngLat(p[k], p[k + 1]));
      net.push({ type: 'Feature', id: e, properties: {}, geometry: { type: 'LineString', coordinates: c } });
    }
    map.getSource('net').setData(fc(net));
  }
  function drawStreets() {
    if (!st.streets) return;
    fillNet();
    const f = E.networkSun(st.view, (key) => tileReady.has(key));
    for (let e = 0; e < E.graph.ne; e++) {
      const c = !tileReady.has(E.graph.eTile[e]) ? -1 : f[e] >= E.K.SUNNY ? 2 : f[e] < E.K.SHADED ? 0 : 1;
      if (c !== netClass[e]) { netClass[e] = c; map.setFeatureState({ source: 'net', id: e }, { c }); }
    }
  }

  function drawSun() {
    const s = E.sun(st.view), alt = s.alt * 180 / Math.PI, az = ((s.az * 180 / Math.PI) % 360 + 360) % 360;
    $('clock').textContent = hm(st.view);
    const up = alt > 0;
    $('sun-text').textContent = dayName(st.view) + ' · ' + (up ? 'sun ' + Math.round(alt) + '° up, from the ' + COMPASS[Math.round(az / 45) % 8] : 'sun is below the horizon');
    const r = 26 * Math.cos(Math.max(0, s.alt)), cx = 32 + Math.sin(s.az) * r, cy = 32 - Math.cos(s.az) * r;
    $('dial-sun').setAttribute('cx', cx); $('dial-sun').setAttribute('cy', cy);
    $('dial-ray').setAttribute('x2', cx); $('dial-ray').setAttribute('y2', cy);
    $('dial').classList.toggle('down', !up);
    // the light comes from the sun's side; its height is held between 25 and 55 degrees from
    // overhead so roofs stay readable when the real sun is low
    map.setLight({ anchor: 'map', position: [1.5, az, Math.min(55, Math.max(25, 90 - alt))], color: up ? '#fff4dc' : '#9fb0d8', intensity: up ? 0.5 : 0.12 });
    const banner = $('banner');
    if (banner.dataset.sticky === '1') return;
    if (!s.up) { banner.hidden = false; banner.textContent = up ? 'The sun is only just above the horizon at this time, so everything counts as shade.' : 'The sun is down at this time. Pick a time between sunrise and sunset.'; }
    else banner.hidden = true;
  }

  function setView(d) { st.view = d; drawSun(); queueShadows(); drawStreets(); }

  function setTime(d, opts) {
    st.t = d;
    const p = parts(d);
    $('date').value = isoDate(d);
    $('time').value = hm(d);
    const t = E.sunTimes(mk(p.y, p.m, p.d, 720));
    const lo = Math.floor((parts(t.sunrise).min - 20) / 5) * 5, hi = Math.ceil((parts(t.sunset).min + 20) / 5) * 5;
    const sl = $('slider');
    sl.min = lo; sl.max = hi; sl.value = Math.min(hi, Math.max(lo, p.min));
    $('t-rise').textContent = 'sunrise ' + hm(t.sunrise);
    $('t-noon').textContent = 'noon';
    $('t-set').textContent = 'sunset ' + hm(t.sunset);
    setView(d);
    if (!opts || opts.recalc !== false) changed(false);
  }

  // ---------- routes ----------
  let findTimer = 0, findSeq = 0;
  // a new time or preference keeps the camera where it is; a new start or distance reframes
  function changed(fit) { writeHash(); if (st.result && !nav.on) { clearTimeout(findTimer); findTimer = setTimeout(() => find(fit === true), 120); } }

  function setStart(lng, lat, quiet) {
    if (lng < W || lng > EAST || lat < S || lat > N) return flash('That point is outside the covered area (the dashed box).');
    const [x, y] = E.toXY(lng, lat);
    const near = E.snap(x, y, st.allowPrivate);
    if (near.node < 0 || near.dist > 400) return flash('No street to start from within 400 m of that point. Tap closer to a road' + (st.allowPrivate ? '.' : ', or tick "Use colony roads".'));
    // the loop starts on a street, so put the pin on that street
    st.x = E.graph.nx[near.node]; st.y = E.graph.ny[near.node];
    pin.setLngLat(E.toLngLat(st.x, st.y));
    $('start-text').textContent = (nearText(st.x, st.y) || 'Start set') + '. Tap the map or drag the pin to move it.';
    writeHash();
    if (!quiet) find(true);
  }

  async function find(fit) {
    const seq = ++findSeq, btn = $('btn-find'), status = $('status');
    stopAnim();
    btn.disabled = true;
    status.classList.remove('err');
    const box = E.needBox(st.x, st.y, st.km * 1000);
    if (E.tilesIn(box[0], box[1], box[2], box[3]).some((k) => !tileReady.has(k))) status.textContent = 'Loading the buildings around the start…';
    const fresh = await ensure(box);
    if (seq !== findSeq) return;
    if (fresh) { drawShadows(true); drawStreets(); }
    const r = E.findRoutes({ x: st.x, y: st.y, distanceM: st.km * 1000, start: st.t, paceMinKm: st.pace, mode: st.mode, avoidMajor: st.avoidMajor, preferFootpaths: st.preferFoot, allowPrivate: st.allowPrivate });
    btn.disabled = false;
    status.classList.toggle('err', !!r.error);
    if (r.error) { status.textContent = r.error; st.result = false; $('results').innerHTML = ''; drawRoute(); return; }
    st.result = r; st.sel = 0;
    const sunNow = E.sun(st.t);
    status.textContent = !sunNow.up ? 'No direct sun at this start time, so every loop reads 0%. Pick a later time.' :
      r.distanceOff ? 'No loop within 10% of ' + st.km + ' km could be built from here. These are the closest.' :
      r.stats.candidates + ' loops checked in ' + r.stats.ms + ' ms.';
    renderCards();
    drawRoute(fit !== false);
  }

  const pct = (v) => Math.round(v * 100);
  const kmText = (m) => (m / 1000).toFixed(m < 9950 ? 1 : 0) + ' km';
  const minText = (s) => Math.round(s / 60) + ' min';

  function why(m, r) {
    const out = [];
    const want = st.mode === 'shade' ? 'shade' : 'sun';
    const mine = want === 'sun' ? m.sunShare : 1 - m.sunShare;
    if (r.plain && m !== r.plain) {
      const base = want === 'sun' ? r.plain.sunShare : 1 - r.plain.sunShare;
      const diff = pct(mine) - pct(base);
      out.push(diff >= 3 ? diff + ' points more ' + want + ' than a typical loop from here.' : diff <= -3 ? (-diff) + ' points less ' + want + ' than a typical loop, but it scores better on street type and distance.' : 'About the same ' + want + ' as a typical loop from here.');
    }
    const streets = m.footShare > 0.3 ? 'A lot of it is footpath' : m.majorShare > 0.25 ? pct(m.majorShare) + '% is on main roads' : 'Mostly smaller streets';
    out.push(streets + (m.roads.length ? ', along ' + m.roads.map(esc).join(' and ') : '') + '.');
    if (m.privateShare > 0.03) out.push(pct(m.privateShare) + '% is inside gated colonies.');
    if (want === 'sun' && m.longestShade >= 100) out.push('Longest shaded stretch: ' + Math.round(m.longestShade / 10) * 10 + ' m.');
    if (want === 'shade' && m.longestSun >= 100) out.push('Longest stretch in full sun: ' + Math.round(m.longestSun / 10) * 10 + ' m.');
    return out.join(' ');
  }

  const CONF_TEXT = {
    high: 'Heights near this loop come mostly from OpenStreetMap tags.',
    medium: 'Most building heights near this loop are satellite estimates.',
    low: 'Building data near this loop is thin, or the sun is very low, so shadows are long and height errors matter more.',
  };

  function card(m, i, r) {
    const isPlain = m === r.plain && !r.routes.includes(m);
    const names = st.mode === 'shade' ? ['Shadiest loop', 'Option 2', 'Option 3'] : st.mode === 'balanced' ? ['Best balance', 'Option 2', 'Option 3'] : ['Sunniest loop', 'Option 2', 'Option 3'];
    const tot = m.dist.sunny + m.dist.partial + m.dist.shaded;
    const el = document.createElement('div');
    el.className = 'card' + (isPlain ? ' plain' : '') + (i === st.sel ? ' on' : '');
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.innerHTML =
      '<div class="card-top"><span class="rank">' + (isPlain ? '·' : i + 1) + '</span><span class="name">' + (isPlain ? 'Typical loop (ignores the sun)' : names[i]) + '</span>' +
      '<span class="pct">' + (st.mode === 'shade' ? pct(1 - m.sunShare) + '%<small>in shade</small>' : pct(m.sunShare) + '%<small>in sun</small>') + '</span></div>' +
      '<div class="bar" title="sunny / part shade / shaded distance"><i class="sunny" style="width:' + (m.dist.sunny / tot * 100) + '%"></i><i class="partial" style="width:' + (m.dist.partial / tot * 100) + '%"></i><i class="shaded" style="width:' + (m.dist.shaded / tot * 100) + '%"></i></div>' +
      '<div class="facts"><span><b>' + kmText(m.len) + '</b></span><span><b>' + minText(m.durationS) + '</b></span>' +
      '<span>sunny <b>' + kmText(m.dist.sunny) + '</b></span><span>shaded <b>' + kmText(m.dist.shaded) + '</b></span>' +
      '<span class="conf ' + m.confidence + '" title="' + CONF_TEXT[m.confidence] + (m.lowSun ? ' The sun is low for this run, which lowers confidence one step.' : '') + '">confidence: ' + m.confidence + '</span></div>' +
      (isPlain ? '<p class="why">The middle one of ' + r.plainRange[2] + ' loops built the same way without looking at the sun. They range from ' + pct(r.plainRange[0]) + '% to ' + pct(r.plainRange[1]) + '% in sun.</p>' : '<p class="why">' + why(m, r) + '</p>') +
      '<div class="detail"><div class="strip">' + m.chunks.map((c) => '<i class="' + c.cls + '"></i>').join('') + '<span class="cursor"></span></div>' +
      '<div class="strip-labels"><span>' + hm(st.t) + ' start</span><span>sun along the loop, at your pace</span><span>' + hm(new Date(st.t.getTime() + m.durationS * 1000)) + '</span></div>' +
      '<div class="actions"><button class="btn fill" data-act="go" type="button">Start run</button><button class="btn" data-act="run" type="button">Preview</button><button class="btn" data-act="fit" type="button">Whole loop</button></div>' +
      '<p class="fb">Start run follows your GPS, so it needs a phone and the https link. <button class="link" data-act="demo" type="button">Try it without GPS</button></p>' +
      '<div class="fb">Ran it? Tell the model how it really was:<br><button class="btn" data-fb="sunny" type="button">Mostly sunny</button><button class="btn" data-fb="mixed" type="button">Mixed</button><button class="btn" data-fb="shaded" type="button">Mostly shaded</button></div></div>';
    el.addEventListener('click', (ev) => {
      const act = ev.target.dataset.act, fb = ev.target.dataset.fb;
      if (act === 'go') return startRun(false);
      if (act === 'demo') return startRun(true);
      if (act === 'run') return playRun();
      if (act === 'fit') return fitRoute();
      if (fb) return saveFeedback(m, fb, ev.target);
      if (st.sel !== i) { st.sel = i; stopAnim(); renderCards(); drawRoute(true); }
    });
    el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target === el) el.click(); });
    return el;
  }

  const shown = () => { const r = st.result; if (!r) return []; return r.plain && !r.routes.includes(r.plain) ? r.routes.concat([r.plain]) : r.routes; };

  function renderCards() {
    const box = $('results'), r = st.result;
    box.innerHTML = '';
    if (!r) return;
    const best = r.routes[0];
    if (r.plain && best && E.sun(st.t).up) {
      const d = pct(best.sunShare) - pct(r.plain.sunShare);
      const c = document.createElement('div');
      c.className = 'compare';
      c.innerHTML = st.mode === 'shade'
        ? 'Best loop: <b>' + pct(1 - best.sunShare) + '% in shade</b>. A typical ' + st.km + ' km loop from here: ' + pct(1 - r.plain.sunShare) + '%.'
        : 'Best loop: <b>' + pct(best.sunShare) + '% in direct sun</b>. A typical ' + st.km + ' km loop from here: ' + pct(r.plain.sunShare) + '%' + (d >= 3 ? ', so <b>+' + d + ' points</b>.' : '.');
      box.appendChild(c);
    }
    shown().forEach((m, i) => box.appendChild(card(m, i, r)));
  }

  // cut a piece [d0, d1] out of a polyline given as flat x,y
  function slice(coords, cum, d0, d1) {
    const out = [];
    for (let i = 1; i < cum.length; i++) {
      if (cum[i] < d0) continue;
      const a = cum[i - 1], b = cum[i], ax = coords[i * 2 - 2], ay = coords[i * 2 - 1], bx = coords[i * 2], by = coords[i * 2 + 1];
      const at = (d) => { const f = b > a ? (d - a) / (b - a) : 0; return E.toLngLat(ax + (bx - ax) * f, ay + (by - ay) * f); };
      if (!out.length) out.push(at(Math.max(d0, a)));
      if (b >= d1) { out.push(at(d1)); break; }
      out.push(E.toLngLat(bx, by));
    }
    return out;
  }
  function cumulative(m) {
    if (m.cum) return m.cum;
    const c = m.coords, cum = [0];
    for (let i = 2; i < c.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(c[i] - c[i - 2], c[i + 1] - c[i - 1]));
    return (m.cum = cum);
  }
  function pointAt(m, d) {
    const cum = cumulative(m);
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
    const f = cum[hi] > cum[lo] ? (d - cum[lo]) / (cum[hi] - cum[lo]) : 0;
    return [m.coords[lo * 2] + (m.coords[hi * 2] - m.coords[lo * 2]) * f, m.coords[lo * 2 + 1] + (m.coords[hi * 2 + 1] - m.coords[lo * 2 + 1]) * f];
  }
  const lineOf = (m) => { const c = []; for (let i = 0; i < m.coords.length; i += 2) c.push(E.toLngLat(m.coords[i], m.coords[i + 1])); return c; };

  function paintRoute(m, others) {
    const cum = cumulative(m);
    map.getSource('route').setData(fc(m.chunks.map((c) => ({ type: 'Feature', properties: { cls: c.cls }, geometry: { type: 'LineString', coordinates: slice(m.coords, cum, c.d0, c.d1 + 0.5) } }))));
    map.getSource('route-line').setData(fc([{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: lineOf(m) } }]));
    map.getSource('alts').setData(fc((others || []).map((o) => ({ type: 'Feature', properties: { plain: st.result && o === st.result.plain ? 1 : 0 }, geometry: { type: 'LineString', coordinates: lineOf(o) } }))));
    const kms = [];
    for (let k = 1; k * 1000 < m.len - 200; k++) { const p = pointAt(m, k * 1000); kms.push({ type: 'Feature', properties: { n: String(k) }, geometry: { type: 'Point', coordinates: E.toLngLat(p[0], p[1]) } }); }
    map.getSource('km').setData(fc(kms));
  }

  function drawRoute(fit) {
    const list = shown(), m = list[st.sel];
    if (!m) { for (const s of ['route', 'route-line', 'alts', 'km']) map.getSource(s).setData(empty); $('legend-note').textContent = ''; return; }
    paintRoute(m, list.filter((o) => o !== m));
    $('legend-note').textContent = 'Loop colours show the sun at the minute you reach each part.';
    if (fit) fitRoute();
  }

  function fitRoute() {
    const m = shown()[st.sel];
    if (!m) return;
    const b = new maplibregl.LngLatBounds();
    for (const c of lineOf(m)) b.extend(c);
    const small = window.innerWidth < 860;
    map.fitBounds(b, { padding: small ? { top: 80, bottom: 130, left: 30, right: 30 } : { top: 110, bottom: 150, left: 70, right: 70 }, pitch: st.d3 ? 50 : 0, bearing: map.getBearing(), duration: 900 });
  }

  // ---------- preview animation ----------
  function stopAnim() {
    if (!st.anim) return;
    cancelAnimationFrame(st.anim.raf);
    const was = st.anim; st.anim = null;
    runner.remove();
    document.querySelectorAll('.strip .cursor').forEach((c) => (c.style.display = 'none'));
    document.querySelectorAll('[data-act=run]').forEach((b) => (b.textContent = 'Preview'));
    $('play-icon').setAttribute('d', 'M7 4.5v15l13-7.5z');
    if (was.kind === 'day') setTime(st.view); else setView(st.t);
  }

  function playRun() {
    if (st.anim) { const k = st.anim.kind; stopAnim(); if (k === 'run') return; }
    const m = shown()[st.sel];
    if (!m) return;
    const total = Math.min(26000, Math.max(12000, m.len * 2.4)), t0 = performance.now();
    const cursor = document.querySelector('.card.on .strip .cursor');
    document.querySelectorAll('.card.on [data-act=run]').forEach((b) => (b.textContent = 'Stop'));
    if (cursor) cursor.style.display = 'block';
    runner.setLngLat(E.toLngLat(m.coords[0], m.coords[1])).addTo(map);
    map.easeTo({ center: E.toLngLat(m.coords[0], m.coords[1]), zoom: 16.4, pitch: st.d3 ? 62 : 0, duration: 700 });
    const bearing0 = map.getBearing();
    let lastMin = -1;
    const step = (now) => {
      const f = Math.min(1, (now - t0) / total), d = f * m.len;
      const p = pointAt(m, d), ll = E.toLngLat(p[0], p[1]);
      runner.setLngLat(ll);
      if (cursor) cursor.style.left = f * 100 + '%';
      const when = new Date(st.t.getTime() + d * st.pace * 60);
      const min = Math.floor(when.getTime() / 60000);
      if (min !== lastMin) { lastMin = min; setView(when); }
      if (now - t0 > 700) map.jumpTo({ center: ll, bearing: bearing0 + f * 50 });
      if (f < 1) st.anim.raf = requestAnimationFrame(step); else setTimeout(() => { stopAnim(); fitRoute(); }, 600);
    };
    st.anim = { kind: 'run', raf: requestAnimationFrame(step) };
  }

  function playDay() {
    if (st.anim) { const k = st.anim.kind; stopAnim(); if (k === 'day') return; }
    const sl = $('slider'), lo = +sl.min, hi = +sl.max, p = parts(st.t);
    const from = +sl.value >= hi - 10 ? lo : +sl.value;
    const total = (hi - from) / (hi - lo) * 24000, t0 = performance.now();
    $('play-icon').setAttribute('d', 'M6 5h4.5v14H6zM13.5 5H18v14h-4.5z');
    let last = -1;
    const step = (now) => {
      const f = Math.min(1, (now - t0) / total), min = Math.round((from + (hi - from) * f) / 5) * 5;
      if (min !== last) { last = min; sl.value = min; setView(mk(p.y, p.m, p.d, min)); }
      if (f < 1) st.anim.raf = requestAnimationFrame(step); else stopAnim();
    };
    st.anim = { kind: 'day', raf: requestAnimationFrame(step) };
  }

  // ---------- run mode: follow the runner along the loop ----------
  const nav = { on: false };
  const OFF_M = 35; // further than this from the loop counts as off it

  function startRun(sim) {
    const picked = shown()[st.sel];
    if (!picked || nav.on) return;
    if (!sim && !navigator.geolocation) return flash('This browser does not share location. Use "Try it without GPS" to see how it works.');
    if (!sim && !window.isSecureContext) return flash('GPS only works on the https link. Use "Try it without GPS" here.');
    stopAnim();
    // a real run starts now, whatever time the plan was made for; the demo keeps the planned time
    const startMs = sim ? st.t.getTime() : Date.now();
    if (!sim) setTime(new Date(Math.round(startMs / 60000) * 60000), { recalc: false });
    const m = E.measure(picked.edges, picked.start, startMs, st.pace);
    Object.assign(nav, {
      on: true, sim, m, turns: E.turns(m), t0: startMs, real0: performance.now(), base: 0, d: 0, off: 0, pos: null, follow: true,
      trail: [], checks: [], lastMeasure: startMs, started: false, watch: null, timer: 0, tick: 0, bearing: map.getBearing(), simD: 0, lastBearing: null,
    });
    document.body.classList.add('run');
    $('nav').hidden = false;
    map.resize();
    paintRoute(m, []);
    map.getSource('done').setData(empty); map.getSource('trail').setData(empty);
    $('nav-score').textContent = '';
    wake(true);
    if (sim) {
      // 20x speed along the loop, with a few metres of wobble like a real GPS
      nav.timer = setInterval(() => {
        const d = Math.min(nav.m.len, (nav.simD || 0) + 1000 / (st.pace * 60) * 20 * 0.25);
        nav.simD = d;
        const p = pointAt(nav.m, d), w = Math.sin(d / 23) * 3;
        const ll = E.toLngLat(p[0] + w, p[1] - w);
        onFix(ll[0], ll[1], 6);
      }, 250);
    } else {
      nav.watch = navigator.geolocation.watchPosition(
        (pos) => onFix(pos.coords.longitude, pos.coords.latitude, pos.coords.accuracy),
        (err) => flash(err.code === 1 ? 'Location permission was refused. Allow it for this site and press Start run again.' : 'No GPS fix yet. Step outside, away from tall buildings.'),
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
      );
      flash('Waiting for GPS…');
    }
    nav.tick = setInterval(navHud, 1000);
    navHud();
  }

  // run-mode clock: real time on a real run; on the demo, the time the runner would be at this point
  const navNow = () => nav.sim ? nav.t0 + (nav.base + nav.d) * st.pace * 60 : Date.now();

  function onFix(lng, lat, acc) {
    if (!nav.on) return;
    if (lng < W || lng > EAST || lat < S || lat > N) return flash('You are outside the covered area, so the run cannot be followed here.');
    const [x, y] = E.toXY(lng, lat);
    const loc = E.locate(nav.m, x, y, nav.d);
    nav.pos = { x, y, lng, lat, acc };
    nav.off = loc.off;
    const onLoop = loc.off <= Math.max(OFF_M, Math.min(60, acc || 0));
    if (onLoop) { nav.d = loc.d; nav.started = true; nav.lastBearing = loc.bearing * 180 / Math.PI; }
    const last = nav.trail[nav.trail.length - 1];
    if (!last || Math.hypot(last[2] - x, last[3] - y) > 4) {
      nav.trail.push([lng, lat, x, y]);
      if (nav.trail.length > 1) map.getSource('trail').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: nav.trail.map((t) => [t[0], t[1]]) } });
    }
    me.setLngLat([lng, lat]).addTo(map);
    if (nav.d > 1) map.getSource('done').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: slice(nav.m.coords, cumulative(nav.m), 0, nav.d) } });
    if (nav.follow) {
      // course up: turn the map only when the heading has really changed, so it does not twitch
      if (nav.lastBearing != null && Math.abs(((nav.lastBearing - nav.bearing + 540) % 360) - 180) > 12) nav.bearing = nav.lastBearing;
      map.easeTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 16.6), bearing: nav.bearing, pitch: st.d3 ? 60 : 0, duration: 900, easing: (t) => t });
    }
    // keep the clock, the shadows and the sun along the rest of the loop honest as time passes
    const now = navNow();
    if (Math.floor(now / 60000) !== Math.floor(st.view.getTime() / 60000)) setView(new Date(now));
    if (!nav.sim && now - nav.lastMeasure > 60000 && onLoop) {
      nav.lastMeasure = now;
      const m2 = E.measure(nav.m.edges, nav.m.start, now - nav.d * st.pace * 60, st.pace);
      nav.m = m2; nav.turns = E.turns(m2);
      paintRoute(m2, []);
    }
    ensure([x - 900, y - 900, x + 900, y + 900]).then((fresh) => { if (fresh) drawShadows(true); });
    navHud();
    if (nav.started && nav.d >= nav.m.len - 20 && nav.base + nav.d > 300) endRun(true);
  }

  const clockText = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  function navHud() {
    if (!nav.on) return;
    const m = nav.m, d = nav.d, done = nav.base + d;
    const elapsed = nav.sim ? done * st.pace * 60 : (nav.started ? Date.now() - nav.t0 : 0);
    $('nav-done').textContent = (done / 1000).toFixed(2);
    $('nav-left').textContent = (Math.max(0, m.len - d) / 1000).toFixed(2);
    $('nav-time').textContent = clockText(elapsed);
    $('nav-pace').textContent = done > 150 ? clockText(elapsed / (done / 1000)) : '-';
    // next turn
    const t = nav.turns.find((u) => u.d > d + 8);
    const arrow = $('nav-arrow');
    if (!nav.started) {
      $('nav-turn-main').textContent = nav.pos ? 'Go to the loop' : 'Waiting for GPS';
      $('nav-turn-sub').textContent = nav.pos ? Math.round(nav.off) + ' m away. The dark pin is the start.' : 'Stand outside for a clear fix.';
      arrow.style.transform = 'rotate(0deg)';
    } else if (t) {
      const gap = t.d - d;
      $('nav-turn-main').textContent = gap < 25 ? 'Turn ' + t.kind + ' now' : cap(t.kind) + ' in ' + (gap < 950 ? Math.round(gap / 10) * 10 + ' m' : (gap / 1000).toFixed(1) + ' km');
      $('nav-turn-sub').textContent = (t.name ? 'onto ' + t.name : 'at the junction') + (nav.pos ? ' · ' + (nearText(nav.pos.x, nav.pos.y) || '').replace(/^Near/, 'near').replace(/^In/, 'in') : '');
      arrow.style.transform = 'rotate(' + Math.max(-150, Math.min(150, t.deg)) + 'deg)';
    } else {
      $('nav-turn-main').textContent = 'Straight to the finish';
      $('nav-turn-sub').textContent = Math.round(Math.max(0, m.len - d)) + ' m to go';
      arrow.style.transform = 'rotate(0deg)';
    }
    // sun here and over the next 500 m
    const here = m.chunks.find((c) => d < c.d1) || m.chunks[m.chunks.length - 1];
    let lit = 0, n = 0;
    for (const c of m.chunks) if (c.d0 >= d && c.d0 < d + 500) { lit += c.f; n++; }
    const el = $('nav-sun');
    el.className = 'nav-sun ' + here.cls;
    el.textContent = ({ sunny: 'In the sun now', partial: 'Part shade now', shaded: 'In shade now' })[here.cls] + (n ? ' · next 500 m: ' + pct(lit / n) + '% sun' : '');
    // off the loop
    const off = nav.started && nav.off > Math.max(OFF_M, Math.min(60, (nav.pos && nav.pos.acc) || 0));
    $('nav-off').hidden = !off;
    if (off) $('nav-off-text').textContent = 'You are ' + Math.round(nav.off) + ' m off the loop.';
    $('nav-recenter').classList.toggle('wanted', !nav.follow);
  }
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function reroute() {
    if (!nav.on || !nav.pos) return;
    const m2 = E.rejoin(nav.m, nav.pos.x, nav.pos.y, nav.d, navNow(), { paceMinKm: st.pace, allowPrivate: st.allowPrivate });
    if (!m2) return flash('Could not find a way back to the loop from here.');
    nav.base += nav.d; nav.d = 0; nav.m = m2; nav.turns = E.turns(m2); nav.simD = 0; nav.lastMeasure = navNow();
    paintRoute(m2, []);
    map.getSource('done').setData(empty);
    flash('New way back to the loop: ' + kmText(m2.len) + ' to the finish.');
    navHud();
  }

  /* One tap = one field check: what the runner sees against what the model says for this exact
     spot and minute. This is the validation data the model does not have yet. */
  function check(observed, btn) {
    if (!nav.on || !nav.pos) return flash('No position yet.');
    const now = navNow(), s = E.sun(new Date(now));
    const predicted = E.inSun(nav.pos.x, nav.pos.y, s) ? 'sunny' : 'shaded';
    const rec = { saved: new Date().toISOString(), model: MODEL, demo: !!nav.sim, time: new Date(now).toISOString(), at: [+nav.pos.lng.toFixed(5), +nav.pos.lat.toFixed(5)], accuracyM: Math.round(nav.pos.acc || 0), sunAltDeg: +(s.alt * 180 / Math.PI).toFixed(1), predicted, observed };
    nav.checks.push(rec);
    if (!nav.sim) store('sunrun.checks', rec);
    const right = nav.checks.filter((c) => c.predicted === c.observed).length;
    $('nav-score').textContent = 'model right ' + right + ' of ' + nav.checks.length;
    btn.classList.add('hit');
    setTimeout(() => btn.classList.remove('hit'), 500);
  }

  function endRun(finished) {
    if (!nav.on) return;
    const done = nav.base + nav.d, elapsed = nav.sim ? done * st.pace * 60 : Date.now() - nav.t0;
    if (nav.watch != null) navigator.geolocation.clearWatch(nav.watch);
    clearInterval(nav.timer); clearInterval(nav.tick);
    const right = nav.checks.filter((c) => c.predicted === c.observed).length;
    const summary = (finished ? 'Loop done: ' : 'Run ended: ') + (done / 1000).toFixed(2) + ' km in ' + clockText(elapsed) +
      (nav.checks.length ? ' · model right on ' + right + ' of ' + nav.checks.length + ' sun checks' : '') + (nav.sim ? ' (demo)' : '') + '.';
    nav.on = false;
    wake(false);
    document.body.classList.remove('run');
    $('nav').hidden = true;
    me.remove();
    map.resize();
    for (const s of ['done', 'trail']) map.getSource(s).setData(empty);
    setView(st.t);
    drawRoute(true);
    $('status').textContent = summary;
    flash(summary, 9000);
  }

  let wakeLock = null;
  async function wake(on) {
    try {
      if (on && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
      else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { /* the screen may sleep; the run still tracks when it wakes */ }
  }
  document.addEventListener('visibilitychange', () => { if (nav.on && document.visibilityState === 'visible') wake(true); });
  map.on('dragstart', () => { if (nav.on) { nav.follow = false; navHud(); } });
  $('nav-recenter').addEventListener('click', () => { nav.follow = true; if (nav.pos) map.easeTo({ center: [nav.pos.lng, nav.pos.lat], zoom: 16.8, bearing: nav.bearing, duration: 500 }); navHud(); });
  $('nav-end').addEventListener('click', () => endRun(false));
  $('nav-rejoin').addEventListener('click', reroute);
  document.querySelectorAll('.nav-check button').forEach((b) => b.addEventListener('click', () => check(b.dataset.obs, b)));

  // ---------- feedback (kept in this browser only) ----------
  function store(key, rec) {
    try { const all = JSON.parse(localStorage.getItem(key) || '[]'); all.push(rec); localStorage.setItem(key, JSON.stringify(all)); return true; }
    catch (e) { return false; }
  }
  function saveFeedback(m, answer, btn) {
    const ll = E.toLngLat(st.x, st.y);
    const rec = { saved: new Date().toISOString(), model: MODEL, start: [+ll[0].toFixed(5), +ll[1].toFixed(5)], startTime: st.t.toISOString(), km: +(m.len / 1000).toFixed(2), mode: st.mode, pace: st.pace, predictedSunShare: +m.sunShare.toFixed(3), confidence: m.confidence, observed: answer };
    if (!store('sunrun.feedback', rec)) return flash('Could not save: this browser is blocking storage.');
    btn.parentNode.querySelectorAll('.btn').forEach((b) => b.classList.toggle('on', b === btn));
    flash('Saved on this device. Thank you.');
  }
  $('btn-export').addEventListener('click', () => {
    const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch (e) { return []; } };
    const data = JSON.stringify({ loops: read('sunrun.feedback'), sunChecks: read('sunrun.checks') }, null, 1);
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([data], { type: 'application/json' })), download: 'sunrun-feedback.json' });
    a.click();
  });

  let flashTimer = 0;
  function flash(text, ms) {
    const b = $('banner');
    b.textContent = text; b.hidden = false; b.dataset.sticky = '1';
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { b.dataset.sticky = ''; b.hidden = true; drawSun(); }, ms || 3800);
  }

  // ---------- link state ----------
  function writeHash() {
    const ll = E.toLngLat(st.x, st.y);
    history.replaceState(null, '', '#' + [ll[1].toFixed(5), ll[0].toFixed(5), st.km, isoDate(st.t) + 'T' + hm(st.t), st.mode, st.pace, st.allowPrivate ? 1 : 0].join(','));
  }
  function readHash() {
    const h = location.hash.slice(1).split(',');
    if (h.length < 6) return;
    const lat = +h[0], lng = +h[1], km = +h[2], m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(h[3]);
    if (lat >= S && lat <= N && lng >= W && lng <= EAST) [st.x, st.y] = E.toXY(lng, lat);
    if (km >= 1 && km <= 15) st.km = km;
    if (m) st.t = st.view = mk(+m[1], +m[2] - 1, +m[3], +m[4] * 60 + +m[5]);
    if (['sun', 'balanced', 'shade'].includes(h[4])) st.mode = h[4];
    if (+h[5] >= 3 && +h[5] <= 15) st.pace = +h[5];
    st.allowPrivate = h[6] === '1';
  }
  // our own updates use replaceState, which does not fire this; a pasted link does
  window.addEventListener('hashchange', () => location.reload());

  // ---------- search ----------
  const searchBox = $('search'), searchList = $('search-results');
  let hits = [], hitOn = -1;
  function search(q) {
    q = q.trim().toLowerCase();
    if (q.length < 2) return [];
    const words = q.split(/\s+/);
    const out = [];
    for (const p of places) {
      if (!words.every((w) => p.low.includes(w))) continue;
      // exact, then starts-with, then a word starts with it, then anywhere; big places first
      const rank = p.low === q ? 0 : p.low.startsWith(q) ? 1 : p.low.includes(' ' + q) ? 2 : 3;
      out.push([rank * 100 + p.z * 2 + p.low.length / 50, p]);
    }
    return out.sort((a, b) => a[0] - b[0]).slice(0, 8).map((x) => x[1]);
  }
  function showHits() {
    hits = search(searchBox.value); hitOn = -1;
    searchList.hidden = searchBox.value.trim().length < 2;
    searchList.innerHTML = hits.length ? hits.map((p, i) => { const a = areaOf(p.x, p.y); return '<li role="option" data-i="' + i + '"><b>' + esc(p.name) + '</b><span>' + esc(KINDS[p.kind]) + (a && a !== p.name ? ' · ' + esc(a) : '') + '</span></li>'; }).join('')
      : '<li class="none">Nothing with that name in OpenStreetMap here. Tap the map instead.</li>';
  }
  function pick(p) {
    if (!p) return;
    searchList.hidden = true;
    searchBox.value = p.name;
    searchBox.blur();
    const ll = E.toLngLat(p.x, p.y);
    setStart(ll[0], ll[1]);
  }
  searchBox.addEventListener('input', showHits);
  searchBox.addEventListener('focus', () => { if (searchBox.value.trim().length >= 2) showHits(); });
  searchBox.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      hitOn = Math.max(0, Math.min(hits.length - 1, hitOn + (ev.key === 'ArrowDown' ? 1 : -1)));
      searchList.querySelectorAll('li').forEach((li, i) => li.classList.toggle('on', i === hitOn));
    } else if (ev.key === 'Enter') pick(hits[Math.max(0, hitOn)]);
    else if (ev.key === 'Escape') searchList.hidden = true;
  });
  searchList.addEventListener('mousedown', (ev) => { const li = ev.target.closest('li[data-i]'); if (li) { ev.preventDefault(); pick(hits[+li.dataset.i]); } });
  document.addEventListener('click', (ev) => { if (!ev.target.closest('.search')) searchList.hidden = true; });

  // ---------- controls ----------
  function segmented(id, get, set) {
    const box = $(id);
    const paint = () => box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(get())));
    box.addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (!b) return; set(b.dataset.v); paint(); });
    paint();
    return paint;
  }
  const paintDist = segmented('dist', () => st.km, (v) => { st.km = +v; $('dist-custom').value = ''; $('dist-custom').classList.remove('on'); changed(true); });
  $('dist-custom').addEventListener('change', (ev) => {
    const v = Math.min(15, Math.max(1, +ev.target.value || 0));
    if (!v) return;
    st.km = v; ev.target.value = v; ev.target.classList.add('on'); paintDist(); changed(true);
  });
  if (![3, 5, 10].includes(st.km)) { $('dist-custom').value = st.km; $('dist-custom').classList.add('on'); }
  segmented('mode', () => st.mode, (v) => { st.mode = v; $('btn-find').textContent = v === 'shade' ? 'Find shady routes' : 'Find sunny routes'; changed(); });
  $('btn-find').textContent = st.mode === 'shade' ? 'Find shady routes' : 'Find sunny routes';
  $('pace').value = String(st.pace);
  if ($('pace').value !== String(st.pace)) $('pace').value = '6.5';
  $('pace').addEventListener('change', (ev) => { st.pace = +ev.target.value; changed(); });
  $('avoid-major').addEventListener('change', (ev) => { st.avoidMajor = ev.target.checked; changed(); });
  $('prefer-foot').addEventListener('change', (ev) => { st.preferFoot = ev.target.checked; changed(); });
  $('allow-private').checked = st.allowPrivate;
  $('allow-private').addEventListener('change', (ev) => { st.allowPrivate = ev.target.checked; changed(); });
  $('btn-find').addEventListener('click', () => find(true));
  $('btn-now').addEventListener('click', () => { stopAnim(); setTime(round5(new Date())); });
  const fromInputs = () => {
    const d = /^(\d{4})-(\d\d)-(\d\d)$/.exec($('date').value), t = /^(\d\d):(\d\d)/.exec($('time').value);
    if (d && t) { stopAnim(); setTime(mk(+d[1], +d[2] - 1, +d[3], +t[1] * 60 + +t[2])); }
  };
  $('date').addEventListener('change', fromInputs);
  $('time').addEventListener('change', fromInputs);
  $('slider').addEventListener('input', (ev) => {
    if (st.anim) stopAnim();
    const p = parts(st.t);
    st.t = mk(p.y, p.m, p.d, +ev.target.value);
    $('time').value = hm(st.t);
    setView(st.t);
  });
  $('slider').addEventListener('change', () => changed(false));
  $('btn-play').addEventListener('click', playDay);

  $('btn-locate').addEventListener('click', () => {
    if (!navigator.geolocation) return flash('This browser does not share location. Search or tap the map instead.');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { longitude: lng, latitude: lat } = pos.coords;
        if (lng < W || lng > EAST || lat < S || lat > N) return flash('You are outside the covered area for now. Search a place or tap the map inside the dashed box.');
        setStart(lng, lat);
      },
      () => flash('Location was not shared. Search a place or tap the map to set the start.'),
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });

  const eachBld = (fn) => bldLayers.forEach(fn);
  const toggle = (id, key, fn) => { const b = $(id); b.classList.toggle('on', st[key]); b.addEventListener('click', () => { st[key] = !st[key]; b.classList.toggle('on', st[key]); fn(); }); };
  toggle('l-shadows', 'shadows', () => { map.setLayoutProperty('shadow', 'visibility', st.shadows ? 'visible' : 'none'); drawShadows(true); });
  toggle('l-streets', 'streets', () => { map.setLayoutProperty('net', 'visibility', st.streets ? 'visible' : 'none'); drawStreets(); });
  toggle('l-3d', 'd3', () => map.easeTo({ pitch: st.d3 ? 58 : 0, duration: 700 }));
  toggle('l-source', 'source', () => {
    eachBld((id) => map.setPaintProperty(id, 'fill-extrusion-color', bldColor()));
    if (st.source) flash('Green: height from an OpenStreetMap tag. Plain: satellite estimate. Purple: seen by satellite, not mapped. Red: unknown.');
  });
  toggle('l-theme', 'dark', () => {
    document.body.classList.toggle('dark', st.dark);
    const L = look();
    const set = (id, prop, v) => map.getLayer(id) && map.setPaintProperty(id, prop, v);
    set('bg', 'background-color', L.bg); set('green', 'fill-color', L.green); set('park', 'fill-color', L.green); set('water', 'fill-color', L.water);
    set('road-minor', 'line-color', L.road); set('road-major', 'line-color', L.major); set('rail', 'line-color', L.rail);
    set('outside', 'fill-color', L.outside); set('edge', 'line-color', L.label);
    set('shadow', 'fill-extrusion-color', L.shadow); set('shadow', 'fill-extrusion-opacity', L.shadowOp);
    set('net', 'line-color', netColor());
    set('alts', 'line-color', L.alt); set('alts-plain', 'line-color', L.alt); set('route-casing', 'line-color', L.casing); set('done', 'line-color', L.done);
    set('route-sunny', 'line-color', L.sunny); set('route-partial', 'line-color', L.partial); set('route-shaded', 'line-color', L.shaded);
    eachBld((id) => set(id, 'fill-extrusion-color', bldColor()));
    for (const id of labelLayers) { set(id, 'text-color', L.label); set(id, 'text-halo-color', L.halo); }
  });

  // ---------- info ----------
  $('btn-info').addEventListener('click', () => {
    const b = meta.buildings, src = b.by_source, g = meta.graph, a = meta.height_agreement;
    const n = (v) => Number(v || 0).toLocaleString('en-IN');
    const [x0, y0, x1, y1] = E.bounds;
    $('info-data').innerHTML = '<table>' + [
      ['Area', esc(meta.name) + ', about ' + Math.round((x1 - x0) / 1000) + ' km by ' + Math.round((y1 - y0) / 1000) + ' km'],
      ['Building footprints from OpenStreetMap', n(b.osm_footprints)],
      ['… with a height or floor count tagged', n((src.tag || 0) + (src.levels || 0))],
      ['… height taken from Google Open Buildings 2.5D (2023)', n(src.raster)],
      ['… no height anywhere, default used', n(src.default)],
      ['Built-up area the satellite sees that OpenStreetMap has mapped', pct(b.osm_covers_raster_built_share) + '%'],
      ['Boxes added from satellite data for the unmapped part', n(b.satellite_blocks) + ' (coverage now ' + pct(b.with_blocks_covers_share) + '%)'],
      ['Tagged height against satellite height, same building', 'median gap ' + a.median_abs_diff_m + ' m on ' + n(a.n) + ' buildings'],
      ['Streets and paths used for routing', n(g.edges) + ' pieces, ' + n(Math.round(g.km)) + ' km'],
      ['… of that inside gated colonies (off unless you tick the box)', n(Math.round(g.km_private || 0)) + ' km'],
      ['Named places you can search', n(meta.places ? meta.places.count : places.length)],
      ['Trees mapped in OpenStreetMap here', n(meta.trees_mapped)],
      ['Field checks of sun against prediction', 'none yet'],
      ['Data built on', esc(meta.built)],
    ].map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') + '</table>';
    $('info').showModal();
  });

  // ---------- go ----------
  $('pilot-chip').title = meta.name;
  setTime(st.t, { recalc: false });
  setStart(...E.toLngLat(st.x, st.y));
})();
