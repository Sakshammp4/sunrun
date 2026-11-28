# SunRun

A sunlight-aware running loop planner. Pick a start, a distance and a start time; it finds the loop with the most direct sun (or the most shade), using building shadows. Pilot area: Gurugram, 5 km × 5 km around DLF Cyber City.

Vault note with status, findings and the reel plan: `04 Other Projects/SunRun.md`.

## Run it

Double-click `run.command`. It serves `app/` on http://127.0.0.1:8790 and opens the browser. (Port 8790 because Homing.app owns 8765.)

The app is plain static files, no build step and no backend: `app/` can be dropped on any static host as it is (2.8 MB).

## What is where

```
app/
  index.html, style.css
  engine.js        sun position, shadow test, street sun, loop generation and scoring (no DOM, also runs in Node)
  app.js           map, controls, result cards, playback, feedback
  data/            buildings.json, graph.json, meta.json  (made by the pipeline)
  vendor/          maplibre-gl 5.6.0, suncalc 1.9.0
pipeline/
  config.py        the pilot bbox; change it here
  build.py         python3 build.py  ->  app/data/*   (--force downloads everything again)
  fetch_osm.py     OpenStreetMap via Overpass (three mirrors, retries)
  obtiff.py        reads Google Open Buildings 2.5D GeoTIFF tiles with HTTP range requests
  test_engine.cjs  node test_engine.cjs   (shadow geometry, sun position, loops on the real data)
  shots.cjs        node shots.cjs <dir> name=<url hash> [--mobile] [--eval "js"]   real-browser screenshots
  .cache/          raw downloads (34 MB), safe to delete
shots/             screenshots of the current build
```

Python needs `numpy`, `Pillow`, `requests` (all already on this Mac). Screenshots use the global Playwright with the installed Chrome.

## How the model works

1. **Sun**: SunCalc gives azimuth and altitude for the pilot centre at a timestamp.
2. **Shadows**: every building is a prism (footprint × height). A ground point is shaded when the ray from it toward the sun enters a footprint at distance `t` and the building is taller than `t × tan(altitude)`. Rays walk a 40 m grid; a full pass over all 4,005 street pieces takes about 10 ms.
3. **Streets**: each street piece has a sample point every 10 m; its sun fraction is the share of lit samples. Cached per 5-minute slot.
4. **Loops**: from the start, a square of three via points is routed leg by leg (Dijkstra). Edge cost = length × street-class cost × sun term, with the sun taken at the time the runner will be on that leg. The square is scaled until the loop length is within 3% of the target. 32 sun-aware loops and 12 plain ones per request, in 100–250 ms.
5. **Scoring** (PRD 9.3): `score = w_s·sun + w_p·street − w_d·distance gap − w_u·data uncertainty − 0.3·self-overlap`. Each loop is re-measured sample by sample at the exact minute the runner reaches it, cut into 50 m segments, and each segment is classed sunny (≥ 0.7 lit), part shade, or shaded (< 0.3).
6. **Comparison**: the middle one of the plain loops is shown as the "typical loop", with the range.

Thresholds, weights and street-class scores sit at the top of `engine.js`. They are first guesses and have not been tuned against field data.

## Data

| What | Source | Licence |
|---|---|---|
| Footprints, streets, paths | OpenStreetMap (Overpass) | ODbL |
| Heights where OSM has none | Google Open Buildings 2.5D Temporal, 2023 layer | CC BY 4.0 |
| Basemap tiles | OpenFreeMap (OpenMapTiles schema) | free, attribution |

Numbers for the current build are in `app/data/meta.json` and in the app's "How it works" dialog.

Height source order per building: `height` tag → `building:levels` × 3.5 m → 90th percentile of the raster inside the footprint → default (7 or 10 m). Built-up ground with no OSM footprint becomes coarse 8 m boxes from the raster ("satellite blocks"), so those places still cast shadows.

## Moving the pilot

Edit `BBOX` in `pipeline/config.py`, then `python3 build.py`. A 5 km square takes a few minutes (about 900 raster blocks). For another city also set `UTM_ZONE` and the S2 cell prefix in `obtiff.manifest()` (Delhi NCR is `39`, zone 43; Mumbai is `3b`, zone 43). Keep the area near 5 km × 5 km: everything is loaded into the browser at once.

## Known limits

- No trees (OSM has 2 mapped here), no clouds, no terrain, no flyovers or metro viaduct.
- Heights are mostly satellite estimates. Against the 91 buildings with an OSM tag the median gap is 3.5 m. The dataset caps heights at 100 m and its own page warns of large errors on tall buildings in the Global South.
- Not checked against a single real-world observation yet.
- Sun is sampled on the street centre line, not on the footpath side.
- Street class is the only pedestrian signal. No crossing, footpath-quality or safety data.
- Feedback is stored in the browser only (localStorage), there is no server.
