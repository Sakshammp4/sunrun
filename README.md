# SunRun

A sunlight-aware running loop planner. Pick a start, a distance and a start time; it finds the loop with the most direct sun (or the most shade), using building shadows, and then follows you along it with GPS. Area: Gurugram, about 13 km × 17 km (Palam Vihar and Sector 1 in the north-west, Sector 36 in the west, Sectors 60–68 in the south, Cyber City and DLF Phase 1–5 in the east).

## Run it

Double-click `run.command`. It serves `app/` on http://127.0.0.1:8790 and opens the browser.

The app is plain static files with no build step and no backend: `app/` can go on any static host as it is (19 MB, of which a visitor downloads about 5 MB plus the building tiles around their start).

"Start run" needs GPS, and browsers only give GPS to pages served over **https** (or localhost). On a phone that means the hosted link, not the laptop's address.

## What is where

```
app/
  index.html, style.css
  engine.js        sun position, shadow test, street sun, loops, scoring, run tracking (no DOM, also runs in Node)
  app.js           map, search, controls, result cards, preview, run mode, feedback
  data/            meta.json, graph.json, places.json, t_<col>_<row>.json   (made by the pipeline)
  vendor/          maplibre-gl 5.6.0, suncalc 1.9.0
pipeline/
  config.py        the bbox and tile size; change the area here
  build.py         python3 build.py  ->  app/data/*   (--force downloads everything again)
  fetch_osm.py     OpenStreetMap via Overpass, in 9 parts, three mirrors, retries
  obtiff.py        reads Google Open Buildings 2.5D GeoTIFF tiles with HTTP range requests
  test_engine.cjs  node test_engine.cjs      shadow geometry, sun position, loops from 5 areas, tracking, reroute
  uitest.cjs       node uitest.cjs <dir>     drives the real app in Chrome: search, loop, run demo
  shots.cjs        node shots.cjs <dir> name=<url hash> [--mobile] [--eval "js"]
  .cache/          raw downloads (about 200 MB), safe to delete, slow to get back
shots/             screenshots of the current build
```

Python needs `numpy`, `Pillow`, `requests`. The browser tests use the global Playwright with the installed Chrome.

## How the model works

1. **Sun**: SunCalc gives azimuth and altitude for the area centre at a timestamp.
2. **Shadows**: every building is a prism (footprint × height). A ground point is shaded when the ray from it toward the sun enters a footprint at distance `t` and the building is taller than `t × tan(altitude)`. Rays walk a 40 m grid.
3. **Streets**: each street piece has a sample point every 10 m; its sun fraction is the share of lit samples, cached per 5-minute slot.
4. **Loops**: from the start, a square of three via points is routed leg by leg (Dijkstra). Edge cost = length × street-class cost × sun term, with the sun taken at the time the runner will be on that leg. The square is scaled until the loop length is within 3% of the target. 32 sun-aware loops and 12 plain ones per request, in 0.1–1 s.
5. **Scoring** (PRD 9.3): `score = w_s·sun + w_p·street − w_d·distance gap − w_u·data uncertainty − 0.3·self-overlap`. Each loop is re-measured sample by sample at the exact minute the runner reaches it, cut into 50 m segments, and each segment is classed sunny (≥ 0.7 lit), part shade, or shaded (< 0.3).
6. **Comparison**: the middle one of the plain loops is shown as the "typical loop", with the range.
7. **Run mode**: each GPS fix is matched to the loop near the last known progress (so a loop that passes close to itself does not make the dot jump). More than 35 m away counts as off the loop, and "Reroute" finds the shortest way back onto the part still ahead. Once a minute the rest of the loop is re-measured with the real clock. "Sunny" / "Shade" taps are stored with the model's answer for that exact spot and minute.

Thresholds, weights and street-class scores sit at the top of `engine.js`. They are first guesses and have not been tuned against field data.

## Data

| What | Source | Licence |
|---|---|---|
| Footprints, streets, paths, place names | OpenStreetMap (Overpass) | ODbL |
| Heights where OSM has none | Google Open Buildings 2.5D Temporal, 2023 layer | CC BY 4.0 |
| Basemap tiles | OpenFreeMap (OpenMapTiles schema) | free, attribution |

Current build (28 Nov 2026), from `app/data/meta.json`:

| | |
|---|---|
| OSM building footprints | 111,366 |
| … with a height or floor count tagged | 417 |
| … height from the Google raster | 108,426 |
| … default height | 2,523 |
| Built-up area OSM has mapped | 45% |
| Satellite blocks added for the rest | 95,674 (coverage 75%) |
| Tagged vs satellite height, same building | median gap 3.0 m, 90th percentile 12.2 m (417 buildings) |
| Streets and paths | 61,868 pieces, 4,206 km (834 km inside gated colonies) |
| Named places (search and labels) | 3,776 |
| Trees mapped | 58 |

Height source order per building: `height` tag → `building:levels` × 3.5 m → 90th percentile of the raster inside the footprint → default (7 or 10 m). Built-up ground with no OSM footprint becomes coarse 8 m boxes from the raster ("satellite blocks"), so those places still cast shadows.

**Tiles.** The area is cut into 2.5 km squares (42 of them). The street graph and the places load once; building tiles load when a loop or the view needs them. A 5 km loop pulls up to 9 tiles.

**Gated colonies.** Ways tagged `access=private` are kept with a flag. Loops avoid them unless "Use colony roads" is ticked.

## Moving or growing the area

Edit `BBOX` in `pipeline/config.py`, then `python3 build.py`. The Gurugram build took about 25 minutes, most of it the raster blocks and slow Overpass mirrors. For another city also set `UTM_ZONE` and `S2_PREFIX` (Delhi NCR is `39`, Mumbai is `3b`; both are zone 43).

## Known limits

- No trees (OSM has 58 mapped in the whole area), no clouds, no terrain, no flyovers or metro viaduct.
- Heights are almost all satellite estimates. The dataset caps heights at 100 m and its own page warns of large errors on tall buildings in the Global South.
- A quarter of the built-up ground is still not covered, even with the satellite blocks.
- Not checked against a single real-world observation yet. The run-mode sun checks are how that data gets collected.
- Sun is sampled on the street centre line, not on the footpath side.
- Street class is the only pedestrian signal. No crossing, footpath-quality or safety data.
- Place names are whatever OpenStreetMap has. It knows far fewer shops and societies here than Google Maps does.
- Turn hints come from street geometry, so a small kink at a junction can read as a turn.
- Loaded building tiles are never dropped, so panning across the whole city at close zoom keeps adding memory.
- Feedback is stored in the browser only (localStorage); there is no server.
