# SunRun

**Run where the sun shines.** Pick where you start, how far you want to run and when. SunRun finds the loop with the most direct sunlight, using the shadows of the buildings around you, and then follows you along it on your phone.

**Open it: https://sakshammp4.github.io/sunrun/** (free, no sign-up, works on a phone)

Covers Gurugram, India for now: about 13 km × 17 km, from Palam Vihar and Sector 1 to Sectors 60–68, with Cyber City and DLF Phase 1–5.

![A 5 km loop from Sector 43 at 8 AM, coloured by sun and shade, on a 3D map with building shadows](shots/01-planner-sector-43.png)

## Why

In winter, a street with tall buildings on its sunny side stays cold and dark all morning, and the next street over is in full sun. Maps can tell you the shortest way. They cannot tell you which way is sunny at 8 AM. SunRun works that out for every street, for the minute you will be on it.

## How to use it

1. Open the link. Search a place ("Sector 43", a society, a metro station) or tap the map to set your start.
2. Pick a distance (3, 5, 10 km or your own) and a start time. Choose **Most sun**, **Balanced** or **Most shade** (for summer).
3. You get three loops, each with its share of sun, and a "typical loop" that ignores the sun, so you can see the difference.
4. On your phone, press **Start run**. A blue dot follows you, the part you have covered turns dark, and the panel shows your next turn, distance left, pace, and how sunny the next 500 m is.
5. While running, tap **Sunny** or **Shade** when you feel like it. That records what you really see next to what the model predicted for that spot and minute.

On a laptop there is no GPS to follow, so use **Try it without GPS** on a loop card to see run mode play.

<p>
<img src="shots/02-run-mode.png" alt="Run mode on a laptop: next turn, distance done and left, time and pace" width="62%">
<img src="shots/03-run-mode-phone.png" alt="Run mode on a phone" width="26%">
</p>

## What it can and cannot tell you

Please read this before you trust a loop.

- It is a **clear-sky estimate from building shadows**. No one has checked it against real observations yet. The Sunny / Shade buttons exist to collect that data.
- **No trees, no clouds, no fog or smog.** A street lined with trees will be shadier than shown.
- **No flyovers and no metro viaduct** shadows yet.
- **Building heights are mostly estimates.** Of 111,366 building outlines in OpenStreetMap here, only 417 have a height or floor count. The rest come from a satellite estimate. Early and late in the day, a small height error moves a shadow a long way.
- **About a quarter of the built-up area is still missing**, mostly in urban villages and newer sectors that nobody has drawn in OpenStreetMap.
- Loops follow mapped streets. The app knows the type of street, not whether there is a footpath, a broken divider, a closed colony gate or a dog. **It is not a safety rating.**
- Turn hints come from street shapes, so a small kink at a junction can read as a turn.

## Your data

There is no SunRun server. Your location is used inside your browser to draw the dot and is not sent to us. Feedback and sun checks are saved only in your browser, and you can download them from the "How it works" dialog. The map background comes from OpenFreeMap and the fonts from Google Fonts, which receive ordinary web requests.

## How it works

1. **Sun.** [SunCalc](https://github.com/mourner/suncalc) gives the sun's direction and height for a date and time.
2. **Shadows.** Every building is a box: its outline times its height. A point on a street is in shade when a building stands between it and the sun. Formally, the ray from the point toward the sun enters an outline at distance `t`, and the building is taller than `t × tan(sun altitude)`.
3. **Streets.** Each street piece gets a sample point every 10 m. Its sun share is the share of lit samples.
4. **Loops.** From the start, three via points on a square are joined leg by leg with shortest paths. The cost of a street is its length × a street-type factor × a sun factor, with the sun taken at the time you will be on that leg. The square is resized until the loop is within 3% of the distance you asked for. 44 loops are built per request (32 that look at the sun, 12 that do not), in 0.1 to 1 second, in the browser.
5. **Scoring.** `score = sun + street type − distance gap − data uncertainty − overlap with itself`, each with a weight. Every loop is then re-measured point by point at the exact minute you reach it, cut into 50 m segments, and each segment is marked sunny (70% lit or more), part shade, or shaded (under 30%).
6. **Run mode.** Each GPS fix is matched to the loop near your last known position. More than 35 m away counts as off the loop, and Reroute finds the shortest way back to the part still ahead.

The weights and thresholds are first guesses at the top of `app/engine.js`. They have not been tuned against field data.

## The data

| What | Source | Licence |
|---|---|---|
| Building outlines, streets, paths, place names | [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors | ODbL |
| Building heights where OpenStreetMap has none | [Google Open Buildings 2.5D Temporal](https://sites.research.google/gr/open-buildings/temporal), 2023 layer | CC BY 4.0 |
| Map background | [OpenFreeMap](https://openfreemap.org) (OpenMapTiles schema) | free, with attribution |
| Map drawing | [MapLibre GL JS](https://maplibre.org) | BSD-3-Clause |

The files in `app/data/` are made from the first two sources and keep their licences.

| In this build (28 Nov 2026) | |
|---|---|
| Building outlines from OpenStreetMap | 111,366 |
| … with a height or floor count tagged | 417 |
| … height taken from the Google satellite estimate | 108,426 |
| … no height anywhere, a default is used | 2,523 |
| Built-up area that OpenStreetMap has mapped | 45% |
| Boxes added from satellite data for the rest | 95,674 (coverage 75%) |
| Tagged height against satellite height, same building | median gap 3.0 m, 90th percentile 12.2 m (417 buildings) |
| Streets and paths | 61,868 pieces, 4,206 km (834 km inside gated colonies) |
| Named places for search and labels | 3,776 |
| Trees mapped | 58 |

Height per building, in order: the `height` tag, then `building:levels` × 3.5 m, then the 90th percentile of the satellite raster inside the outline, then a default of 7 or 10 m. Built-up ground with no outline becomes coarse 8 m boxes from the raster, so those places still cast shadows.

Roads tagged private (inside gated colonies) are used only when you tick **Use colony roads**.

## Run it on your own computer

No build step and no backend. Serve the `app/` folder with anything:

```bash
git clone https://github.com/Sakshammp4/sunrun.git
cd sunrun/app
python3 -m http.server 8790
# open http://127.0.0.1:8790
```

On a Mac you can double-click `run.command` instead.

## Make it for your city

The pipeline in `pipeline/` rebuilds everything in `app/data/` for any box on the map. It has only been run for Gurugram, so expect to fix things.

1. In `pipeline/config.py` set `NAME`, `BBOX` (south, west, north, east), `UTM_ZONE` and `S2_PREFIX`.
   - `S2_PREFIX` picks the Open Buildings file list for your region. Delhi NCR is `39`, Mumbai is `3b`. The lists are in the public bucket `open-buildings-temporal-data/v1/manifests/`, named `<prefix>_EPSG_<326 + UTM zone>_2023_06_30.json`.
   - That dataset covers Africa, South Asia, South-East Asia, Latin America and the Caribbean. Elsewhere you need another height source.
2. Run `python3 build.py` (needs `numpy`, `Pillow`, `requests`). Gurugram took about 25 minutes. Downloads are cached in `pipeline/.cache/`.
3. Three things in `app/app.js` are still set for Gurugram: the time zone offset (`IST = 330` minutes), the default start point, and the "Gurugram" label in `app/index.html`.
4. Check it: `node pipeline/test_engine.cjs` (shadow geometry, sun position, loops, tracking). Its start points are Gurugram's, so change them too.

If you use an AI coding agent, give it this repo and say: *"Rebuild SunRun's data for `<your city>`. Read README.md and pipeline/config.py first, set the bbox, UTM zone and S2 prefix, run the build, fix the three Gurugram-only settings in the app, then run the tests."*

## What is in the repo

```
index.html         forwards to app/ (for the hosted link)
app/
  index.html, style.css
  engine.js        sun, shadows, street sun, loops, scoring, run tracking (no DOM, also runs in Node)
  app.js           map, search, controls, loop cards, preview, run mode, feedback
  data/            meta.json, graph.json, places.json, t_<col>_<row>.json (42 building tiles of 2.5 km)
  vendor/          maplibre-gl 5.6.0, suncalc 1.9.0
pipeline/
  config.py        the area
  build.py         builds app/data/
  fetch_osm.py     OpenStreetMap through Overpass, in 9 parts, with retries
  obtiff.py        reads the Google height GeoTIFFs with HTTP range requests (only the blocks needed, not the 1 GB files)
  test_engine.cjs  engine tests
  uitest.cjs       drives the real app in Chrome
  shots.cjs        screenshots
shots/             screenshots of the current build
```

## Not built yet

Trees, flyover and metro shadows, weather, voice directions, reports for blocked paths, a place to send feedback, more cities.

## Who made this

Saksham Gupta ([@saksham.700x](https://www.instagram.com/saksham.700x/)), built with Claude Code from a product spec. The "build it, show it, give it away" idea follows [@divy.kairoth](https://www.instagram.com/divy.kairoth/)'s Claude Maxxing series.
