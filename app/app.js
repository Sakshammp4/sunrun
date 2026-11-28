/* SunRun UI: map, controls, results. All the maths lives in engine.js. */
(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const IST = 330; // minutes ahead of UTC; the pilot is in Asia/Kolkata whatever the viewer's clock says
  const MODEL = 'shadow-v1';

  const [meta, bjson, gjson] = await Promise.all(['meta', 'buildings', 'graph'].map((n) => fetch('data/' + n + '.json').then((r) => r.json())));
  const E = SunRunEngine.create(meta, bjson, gjson, SunCalc);
  const [S, W, N, EAST] = meta.bbox;

  // ---------- time helpers (everything shown is IST) ----------
  const parts = (d) => { const z = new Date(d.getTime() + IST * 60000); return { y: z.getUTCFullYear(), m: z.getUTCMonth(), d: z.getUTCDate(), min: z.getUTCHours() * 60 + z.getUTCMinutes() }; };
  const mk = (y, m, d, min) => new Date(Date.UTC(y, m, d, 0, min) - IST * 60000);
  const hm = (d) => { const p = parts(d); return String(Math.floor(p.min / 60)).padStart(2, '0') + ':' + String(p.min % 60).padStart(2, '0'); };
  const isoDate = (d) => { const p = parts(d); return p.y + '-' + String(p.m + 1).padStart(2, '0') + '-' + String(p.d).padStart(2, '0'); };
  const dayName = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(d);
  const round5 = (d) => new Date(Math.round(d.getTime() / 300000) * 300000);
  const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

  // ---------- state ----------
  const st = {
    x: 0, y: 0, km: 5, t: null, view: null, pace: 6.5, mode: 'sun', avoidMajor: true, preferFoot: false,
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

  // ---------- map look ----------
  const LOOK = {
    day: {
      bg: '#f1ebdd', green: '#cfe0b6', water: '#bcd5e8', road: '#ffffff', major: '#ffeebf', rail: '#c9c1b0', label: '#5f594c', halo: '#f7f3ea',
      bldLo: '#fffdf7', bldHi: '#ffffff', block: '#ebe5d8', shadow: '#14224d', shadowOp: 0.4, outside: '#efe9dc',
      sunny: '#f0a800', partial: '#c9b98a', shaded: '#3f5c9a', casing: '#1b1a17', alt: '#8b8577',
    },
    dark: {
      bg: '#26262b', green: '#28312a', water: '#17222e', road: '#34343a', major: '#42424a', rail: '#3b3b42', label: '#a7a295', halo: '#17171a',
      bldLo: '#3a3a41', bldHi: '#5b5b66', block: '#33333a', shadow: '#000000', shadowOp: 0.5, outside: '#17171a',
      sunny: '#ffc533', partial: '#9b8c5c', shaded: '#6f8fe0', casing: '#f5f1e6', alt: '#8d897e',
    },
  };
  const look = () => LOOK[st.dark ? 'dark' : 'day'];
  const zw = (a, b) => ['interpolate', ['exponential', 1.6], ['zoom'], 11, a, 18, b];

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
    maxBounds: [[W - 0.05, S - 0.05], [EAST + 0.05, N + 0.05]], minZoom: 12, maxPitch: 70, attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  window.sunrun = { map, E, st }; // handy in the console and for the screenshot tests
  await new Promise((res) => map.on('load', res));

  const fc = (features) => ({ type: 'FeatureCollection', features });
  const empty = fc([]);

  function addLayers() {
    const L = look();
    // dim everything outside the pilot box and outline it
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

    // every street, coloured by sun at the viewed time (off until asked for)
    const net = [];
    for (let e = 0; e < E.graph.ne; e++) {
      const p = E.graph.ePts[e], c = [];
      for (let k = 0; k < p.length; k += 2) c.push(E.toLngLat(p[k], p[k + 1]));
      net.push({ type: 'Feature', id: e, properties: {}, geometry: { type: 'LineString', coordinates: c } });
    }
    map.addSource('net', { type: 'geojson', data: fc(net) });
    map.addLayer({ id: 'net', type: 'line', source: 'net', layout: { visibility: 'none', 'line-cap': 'round' }, paint: {
      'line-color': ['match', ['coalesce', ['feature-state', 'c'], 0], 2, L.sunny, 1, L.partial, L.shaded],
      'line-width': zw(0.6, 5), 'line-opacity': ['match', ['coalesce', ['feature-state', 'c'], 0], 2, 0.9, 1, 0.7, 0.5],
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

    // buildings: mapped footprints, and coarse boxes where only the satellite saw a building
    const feats = [];
    for (let i = 0; i < E.buildings.n; i++) {
      const r = E.buildings.ring[i], c = [];
      for (let k = 0; k < r.length; k += 2) c.push(E.toLngLat(r[k], r[k + 1]));
      c.push(c[0]);
      feats.push({ type: 'Feature', id: i, properties: { h: E.buildings.h[i], s: E.buildings.src[i] }, geometry: { type: 'Polygon', coordinates: [c] } });
    }
    map.addSource('bld', { type: 'geojson', data: fc(feats) });
    map.addLayer({ id: 'bld', type: 'fill-extrusion', source: 'bld', paint: { 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-color': bldColor(), 'fill-extrusion-opacity': 0.92, 'fill-extrusion-vertical-gradient': true } });

    map.addSource('km', { type: 'geojson', data: empty });
    map.addLayer({ id: 'km-dot', type: 'circle', source: 'km', paint: { 'circle-radius': 9, 'circle-color': '#ffffff', 'circle-stroke-color': L.casing, 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: 'km-text', type: 'symbol', source: 'km', layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true }, paint: { 'text-color': '#1b1a17' } });

    map.addLayer({ id: 'road-name', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 14.5, layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': 11 }, paint: { 'text-color': L.label, 'text-halo-color': L.halo, 'text-halo-width': 1.4 } });
    map.addLayer({ id: 'place', type: 'symbol', source: 'omt', 'source-layer': 'place', filter: ['in', ['get', 'class'], ['literal', ['suburb', 'neighbourhood', 'quarter', 'village', 'town']]], layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Italic'], 'text-size': 12.5, 'text-letter-spacing': 0.04 }, paint: { 'text-color': L.label, 'text-halo-color': L.halo, 'text-halo-width': 1.6 } });
  }

  function bldColor() {
    const L = look();
    if (st.source) return ['match', ['get', 's'], 0, '#3f9a63', 1, '#3f9a63', 3, '#c8604d', 4, '#8f86b5', L.bldHi];
    return ['case', ['==', ['get', 's'], 4], L.block, ['interpolate', ['linear'], ['get', 'h'], 0, L.bldLo, 60, L.bldHi]];
  }
  addLayers();

  // ---------- markers ----------
  const pinEl = Object.assign(document.createElement('div'), { className: 'pin', title: 'Start. Drag to move.' });
  const pin = new maplibregl.Marker({ element: pinEl, draggable: true }).setLngLat(E.toLngLat(st.x, st.y)).addTo(map);
  pin.on('dragend', () => { const p = pin.getLngLat(); setStart(p.lng, p.lat); });
  const runner = new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'runner' }) });
  const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10 });

  map.on('click', (ev) => { if (!st.anim) setStart(ev.lngLat.lng, ev.lngLat.lat); });
  const SRC_TEXT = ['height tagged in OpenStreetMap', 'floors tagged in OpenStreetMap, 3.5 m each', 'height estimated from satellite (Google Open Buildings)', 'height unknown, default used', 'not mapped in OpenStreetMap: box from satellite data'];
  map.on('mousemove', 'bld', (ev) => {
    const f = ev.features && ev.features[0];
    if (!f) return;
    const name = E.buildings.names[f.id];
    popup.setLngLat(ev.lngLat).setHTML((name ? '<b>' + esc(name) + '</b><br>' : '') + 'about ' + Math.round(f.properties.h) + ' m<br><span style="color:#6f6a60">' + SRC_TEXT[f.properties.s] + '</span>').addTo(map);
  });
  map.on('mouseleave', 'bld', () => popup.remove());
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- sun, shadows, street map ----------
  let shadowMin = -1, shadowBox = null, shadowTimer = 0;
  function drawShadows(force) {
    if (!st.shadows) return;
    const s = E.sun(st.view), b = map.getBounds();
    const [x0, y0] = E.toXY(b.getWest(), b.getSouth()), [x1, y1] = E.toXY(b.getEast(), b.getNorth());
    const min = Math.round(st.view.getTime() / 60000);
    // shadows are drawn for the view plus a 500 m rim, and redrawn only when the minute changes
    // or the view leaves that rim, so panning and the run camera do not rebuild them every frame
    const inside = shadowBox && x0 >= shadowBox[0] && y0 >= shadowBox[1] && x1 <= shadowBox[2] && y1 <= shadowBox[3];
    if (min === shadowMin && inside && !force) return;
    shadowMin = min;
    shadowBox = [x0 - 500, y0 - 500, x1 + 500, y1 + 500];
    map.getSource('shadow').setData(fc(E.shadowPolys(s, shadowBox).map((mp) => ({ type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: mp } }))));
  }
  function queueShadows() { if (!shadowTimer) shadowTimer = setTimeout(() => { shadowTimer = 0; drawShadows(); }, 60); }
  map.on('moveend', queueShadows);

  const netClass = new Int8Array(E.graph.ne).fill(-1);
  function drawStreets() {
    if (!st.streets) return;
    const f = E.networkSun(st.view);
    for (let e = 0; e < E.graph.ne; e++) {
      const c = f[e] >= E.K.SUNNY ? 2 : f[e] < E.K.SHADED ? 0 : 1;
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
    if (!s.up) { banner.hidden = false; banner.textContent = up ? 'The sun is only just above the horizon at this time, so everything counts as shade.' : 'The sun is down at this time. Pick a time between sunrise and sunset.'; }
    else if (banner.dataset.sticky !== '1') banner.hidden = true;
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
  let findTimer = 0;
  // a new time or preference keeps the camera where it is; a new start or distance reframes
  function changed(fit) { writeHash(); if (st.result) { clearTimeout(findTimer); findTimer = setTimeout(() => find(fit === true), 120); } }

  function setStart(lng, lat) {
    if (lng < W || lng > EAST || lat < S || lat > N) return flash('That point is outside the pilot area (the dashed box).');
    [st.x, st.y] = E.toXY(lng, lat);
    const near = E.nearestNode(st.x, st.y);
    if (near.node < 0 || near.dist > 400) return flash('No mapped street within 400 m of that point. Tap closer to a road.');
    // the loop starts on a street, so put the pin on that street
    st.x = E.graph.nx[near.node]; st.y = E.graph.ny[near.node];
    pin.setLngLat(E.toLngLat(st.x, st.y));
    $('start-text').textContent = 'Tap the map or drag the pin to move the start.';
    writeHash();
    find(true);
  }

  function find(fit) {
    const btn = $('btn-find'), status = $('status');
    stopAnim();
    btn.disabled = true;
    const r = E.findRoutes({ x: st.x, y: st.y, distanceM: st.km * 1000, start: st.t, paceMinKm: st.pace, mode: st.mode, avoidMajor: st.avoidMajor, preferFootpaths: st.preferFoot });
    btn.disabled = false;
    status.classList.toggle('err', !!r.error);
    if (r.error) { status.textContent = r.error; st.result = null; $('results').innerHTML = ''; drawRoute(); return; }
    st.result = r; st.sel = 0;
    const sunNow = E.sun(st.t);
    status.textContent = !sunNow.up ? 'No direct sun at this start time, so every loop reads 0%. Pick a later time.' :
      r.distanceOff ? 'No loop within 10% of ' + st.km + ' km fits inside the pilot area from here. These are the closest.' :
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
      '<div class="actions"><button class="btn fill" data-act="run" type="button">Play the run</button><button class="btn" data-act="fit" type="button">Show whole loop</button></div>' +
      '<div class="fb">Ran it? Tell the model how it really was:<br><button class="btn" data-fb="sunny" type="button">Mostly sunny</button><button class="btn" data-fb="mixed" type="button">Mixed</button><button class="btn" data-fb="shaded" type="button">Mostly shaded</button></div></div>';
    el.addEventListener('click', (ev) => {
      const act = ev.target.dataset.act, fb = ev.target.dataset.fb;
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
  function cumulative(coords) {
    const cum = [0];
    for (let i = 2; i < coords.length; i += 2) cum.push(cum[cum.length - 1] + Math.hypot(coords[i] - coords[i - 2], coords[i + 1] - coords[i - 1]));
    return cum;
  }
  function pointAt(m, d) {
    const cum = m.cum || (m.cum = cumulative(m.coords));
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
    const f = cum[hi] > cum[lo] ? (d - cum[lo]) / (cum[hi] - cum[lo]) : 0;
    return [m.coords[lo * 2] + (m.coords[hi * 2] - m.coords[lo * 2]) * f, m.coords[lo * 2 + 1] + (m.coords[hi * 2 + 1] - m.coords[lo * 2 + 1]) * f];
  }
  const lineOf = (m) => { const c = []; for (let i = 0; i < m.coords.length; i += 2) c.push(E.toLngLat(m.coords[i], m.coords[i + 1])); return c; };

  function drawRoute(fit) {
    const list = shown(), m = list[st.sel];
    if (!m) { for (const s of ['route', 'route-line', 'alts', 'km']) map.getSource(s).setData(empty); $('legend-note').textContent = ''; return; }
    const cum = m.cum || (m.cum = cumulative(m.coords));
    map.getSource('route').setData(fc(m.chunks.map((c) => ({ type: 'Feature', properties: { cls: c.cls }, geometry: { type: 'LineString', coordinates: slice(m.coords, cum, c.d0, c.d1 + 0.5) } }))));
    map.getSource('route-line').setData(fc([{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: lineOf(m) } }]));
    map.getSource('alts').setData(fc(list.filter((o) => o !== m).map((o) => ({ type: 'Feature', properties: { plain: o === st.result.plain ? 1 : 0 }, geometry: { type: 'LineString', coordinates: lineOf(o) } }))));
    const kms = [];
    for (let k = 1; k * 1000 < m.len - 200; k++) { const p = pointAt(m, k * 1000); kms.push({ type: 'Feature', properties: { n: String(k) }, geometry: { type: 'Point', coordinates: E.toLngLat(p[0], p[1]) } }); }
    map.getSource('km').setData(fc(kms));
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

  // ---------- animation ----------
  function stopAnim() {
    if (!st.anim) return;
    cancelAnimationFrame(st.anim.raf);
    const was = st.anim; st.anim = null;
    runner.remove();
    document.querySelectorAll('.strip .cursor').forEach((c) => (c.style.display = 'none'));
    document.querySelectorAll('[data-act=run]').forEach((b) => (b.textContent = 'Play the run'));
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
    let from = +sl.value >= hi - 10 ? lo : +sl.value;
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

  // ---------- feedback (kept in this browser only) ----------
  function saveFeedback(m, answer, btn) {
    const ll = E.toLngLat(st.x, st.y);
    const rec = { saved: new Date().toISOString(), model: MODEL, start: [+ll[0].toFixed(5), +ll[1].toFixed(5)], startTime: st.t.toISOString(), km: +(m.len / 1000).toFixed(2), mode: st.mode, pace: st.pace, predictedSunShare: +m.sunShare.toFixed(3), confidence: m.confidence, observed: answer };
    try {
      const all = JSON.parse(localStorage.getItem('sunrun.feedback') || '[]');
      all.push(rec);
      localStorage.setItem('sunrun.feedback', JSON.stringify(all));
      btn.parentNode.querySelectorAll('.btn').forEach((b) => b.classList.toggle('on', b === btn));
      flash('Saved on this device. Thank you.');
    } catch (e) { flash('Could not save: this browser is blocking storage.'); }
  }
  $('btn-export').addEventListener('click', () => {
    let data = '[]';
    try { data = localStorage.getItem('sunrun.feedback') || '[]'; } catch (e) { /* storage blocked */ }
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([data], { type: 'application/json' })), download: 'sunrun-feedback.json' });
    a.click();
  });

  let flashTimer = 0;
  function flash(text) {
    const b = $('banner');
    b.textContent = text; b.hidden = false; b.dataset.sticky = '1';
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { b.dataset.sticky = ''; drawSun(); }, 3800);
  }

  // ---------- link state ----------
  function writeHash() {
    const ll = E.toLngLat(st.x, st.y);
    history.replaceState(null, '', '#' + [ll[1].toFixed(5), ll[0].toFixed(5), st.km, isoDate(st.t) + 'T' + hm(st.t), st.mode, st.pace].join(','));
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
  }

  // our own updates use replaceState, which does not fire this; a pasted link does
  window.addEventListener('hashchange', () => location.reload());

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
    if (!navigator.geolocation) return flash('This browser does not share location. Tap the map instead.');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { longitude: lng, latitude: lat } = pos.coords;
        if (lng < W || lng > EAST || lat < S || lat > N) return flash('You are outside the pilot area for now. Tap the map inside the dashed box to try it.');
        setStart(lng, lat);
        map.easeTo({ center: [lng, lat], zoom: 15.5 });
      },
      () => flash('Location was not shared. Tap the map to set the start.'),
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });

  const toggle = (id, key, fn) => { const b = $(id); b.classList.toggle('on', st[key]); b.addEventListener('click', () => { st[key] = !st[key]; b.classList.toggle('on', st[key]); fn(); }); };
  toggle('l-shadows', 'shadows', () => { map.setLayoutProperty('shadow', 'visibility', st.shadows ? 'visible' : 'none'); drawShadows(true); });
  toggle('l-streets', 'streets', () => { map.setLayoutProperty('net', 'visibility', st.streets ? 'visible' : 'none'); drawStreets(); });
  toggle('l-3d', 'd3', () => map.easeTo({ pitch: st.d3 ? 58 : 0, duration: 700 }));
  toggle('l-source', 'source', () => {
    map.setPaintProperty('bld', 'fill-extrusion-color', bldColor());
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
    set('net', 'line-color', ['match', ['coalesce', ['feature-state', 'c'], 0], 2, L.sunny, 1, L.partial, L.shaded]);
    set('alts', 'line-color', L.alt); set('alts-plain', 'line-color', L.alt); set('route-casing', 'line-color', L.casing);
    set('route-sunny', 'line-color', L.sunny); set('route-partial', 'line-color', L.partial); set('route-shaded', 'line-color', L.shaded);
    set('bld', 'fill-extrusion-color', bldColor());
    for (const id of ['road-name', 'place']) { set(id, 'text-color', L.label); set(id, 'text-halo-color', L.halo); }
  });

  // ---------- info ----------
  $('btn-info').addEventListener('click', () => {
    const b = meta.buildings, src = b.by_source, g = meta.graph, a = meta.height_agreement;
    const n = (v) => Number(v || 0).toLocaleString('en-IN');
    $('info-data').innerHTML = '<table>' + [
      ['Area', esc(meta.name) + ', about 5 km by 5 km'],
      ['Building footprints from OpenStreetMap', n(b.osm_footprints)],
      ['… with a height or floor count tagged', n((src.tag || 0) + (src.levels || 0))],
      ['… height taken from Google Open Buildings 2.5D (2023)', n(src.raster)],
      ['… no height anywhere, default used', n(src.default)],
      ['Built-up area the satellite sees that OpenStreetMap has mapped', pct(b.osm_covers_raster_built_share) + '%'],
      ['Boxes added from satellite data for the unmapped part', n(b.satellite_blocks) + ' (coverage now ' + pct(b.with_blocks_covers_share) + '%)'],
      ['Tagged height against satellite height, same building', 'median gap ' + a.median_abs_diff_m + ' m on ' + a.n + ' buildings'],
      ['Streets and paths used for routing', n(g.edges) + ' pieces, ' + Math.round(g.km) + ' km'],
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
