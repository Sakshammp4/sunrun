"""Build the app's data files for the area in config.py.

    python3 build.py            # uses cached downloads when present
    python3 build.py --force    # download everything again

Steps: OSM download -> building footprints -> pedestrian graph -> then, tile by tile:
heights (OSM tags, else Google Open Buildings 2.5D raster, else a default) and boxes for
built-up ground OSM has not mapped -> app/data/{meta,graph}.json and one t_<col>_<row>.json
per tile.
"""
import datetime
import json
import math
import os
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image, ImageDraw

import config
import fetch_osm
import obtiff

FLOOR_M = 3.5  # metres per level when only building:levels is tagged
MIN_AREA = 8.0  # m2; smaller footprints are kiosks and mapping noise
MARGIN = 64  # m of raster read around each tile, so footprints on the edge are whole
CELL = 8  # m, size of a satellite block cell

CLASS = {
    "footway": 0, "path": 0, "pedestrian": 0, "cycleway": 0, "track": 0,
    "living_street": 1, "residential": 1,
    "service": 2, "unclassified": 2,
    "tertiary": 3, "tertiary_link": 3,
    "secondary": 4, "secondary_link": 4,
    "primary": 5, "primary_link": 5,
    "steps": 6,
}
CLASS_NAMES = ["footpath", "residential street", "service road", "tertiary road", "secondary road", "primary road", "steps"]
SRC_CODE = {"tag": 0, "levels": 1, "raster": 2, "default": 3, "block": 4}


def ring_area(pts):
    a = 0.0
    for i in range(len(pts)):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % len(pts)]
        a += x0 * y1 - x1 * y0
    return a / 2


def parse_height(v):
    try:
        v = str(v).lower().replace("metres", "").replace("meters", "").replace("m", "").strip()
        h = float(v)
        return h if 1.5 < h < 500 else None
    except ValueError:
        return None


def load_buildings(elements):
    out = []
    for e in elements:
        t = e.get("tags", {})
        if "building" not in t and "building:part" not in t:
            continue
        rings = []
        if e["type"] == "way" and e.get("geometry"):
            rings.append(e["geometry"])
        elif e["type"] == "relation":
            for m in e.get("members", []):
                if m.get("role") == "outer" and m.get("geometry"):
                    rings.append(m["geometry"])
        for g in rings:
            if len(g) < 4 or g[0] != g[-1]:
                continue  # open way: not a footprint
            xy = [config.to_xy(p["lat"], p["lon"]) for p in g[:-1]]
            area = ring_area(xy)
            if abs(area) < MIN_AREA:
                continue
            if area < 0:  # store counter-clockwise
                xy.reverse()
            cx = sum(p[0] for p in xy) / len(xy)
            cy = sum(p[1] for p in xy) / len(xy)
            if not (config.X_MIN <= cx <= config.X_MAX and config.Y_MIN <= cy <= config.Y_MAX):
                continue
            keep = {k: t[k] for k in ("height", "building:levels", "name") if k in t}
            out.append({"xy": np.array(xy, np.float32), "area": abs(area), "tags": keep, "tile": config.tile_of(cx, cy)})
    return out


def collect_ways(elements, ways, dropped):
    """Walkable ways of one OSM part, cut at the bbox edge, appended to `ways`."""
    s, w, n, e = config.BBOX
    for el in elements:
        t = el.get("tags", {})
        hw = t.get("highway")
        if el["type"] != "way" or not hw:
            continue
        if hw not in CLASS:
            dropped[hw] += 1
            continue
        if t.get("area") == "yes" or t.get("indoor") == "yes":
            continue
        foot = t.get("foot", "")
        if foot == "no" or t.get("access") == "no":
            dropped["no access"] += 1
            continue
        if hw == "service" and t.get("service") in ("parking_aisle", "driveway", "drive-through", "emergency_access"):
            dropped["driveway/parking"] += 1
            continue
        if not el.get("geometry"):
            continue
        flags = 0
        if t.get("sidewalk") in ("both", "left", "right", "yes", "separate") or foot == "designated" or CLASS[hw] == 0:
            flags |= 1
        if t.get("tunnel") in ("yes", "building_passage") or t.get("covered") == "yes":
            flags |= 2
        if t.get("bridge") in ("yes", "viaduct"):
            flags |= 4
        if t.get("lit") == "yes":
            flags |= 8
        # roads inside gated colonies and societies: kept, but the app only uses them on request
        if (t.get("access") == "private" or foot == "private") and foot not in ("yes", "designated", "permissive"):
            flags |= 16
        # cut the way where it leaves the bbox
        run = []
        for nid, p in zip(el["nodes"], el["geometry"]):
            if p and s <= p["lat"] <= n and w <= p["lon"] <= e:
                run.append((nid, p["lat"], p["lon"]))
            else:
                if len(run) > 1:
                    ways.append((run, CLASS[hw], flags, t.get("name", "")))
                run = []
        if len(run) > 1:
            ways.append((run, CLASS[hw], flags, t.get("name", "")))


def build_graph(ways, dropped):
    use = Counter()
    for run, _, _, _ in ways:
        for i, (nid, _, _) in enumerate(run):
            use[nid] += 2 if i in (0, len(run) - 1) else 1
    node_id = {}
    nodes = []

    def node(nid, la, lo):
        if nid not in node_id:
            node_id[nid] = len(nodes)
            nodes.append(config.to_xy(la, lo))
        return node_id[nid]

    edges = []
    for run, cls, flags, name in ways:
        start = 0
        for i in range(1, len(run)):
            if use[run[i][0]] > 1 or i == len(run) - 1:
                piece = run[start:i + 1]
                pts = [config.to_xy(la, lo) for _, la, lo in piece]
                length = sum(math.dist(pts[k], pts[k + 1]) for k in range(len(pts) - 1))
                if length > 0.5:
                    a = node(*piece[0])
                    b = node(*piece[-1])
                    if a != b:
                        edges.append([a, b, cls, flags, name, pts, length])
                start = i

    # keep the largest connected piece so every start point can reach every edge
    parent = list(range(len(nodes)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, *_ in edges:
        parent[find(a)] = find(b)
    size = defaultdict(float)
    for a, b, *rest in edges:
        size[find(a)] += rest[-1]
    main = max(size, key=size.get)
    total_len = sum(size.values())
    edges = [ed for ed in edges if find(ed[0]) == main]
    remap = {}
    new_nodes = []
    for ed in edges:
        for k in (0, 1):
            if ed[k] not in remap:
                remap[ed[k]] = len(new_nodes)
                new_nodes.append(nodes[ed[k]])
            ed[k] = remap[ed[k]]
    private_km = sum(ed[6] for ed in edges if ed[3] & 16) / 1000
    return new_nodes, edges, {"dropped": dict(dropped), "km_all": total_len / 1000, "km_kept": size[main] / 1000, "km_private": private_km}


# kind code, lowest map zoom at which the label shows
KINDS = ["area", "station", "mall or market", "park or sports", "hospital", "school or college", "society or building", "food", "shop", "hotel", "place of worship", "other"]


def classify(t):
    if "place" in t:
        return (0, 11.5 if t["place"] in ("suburb", "town", "city", "village") else 13.5)
    if t.get("railway") in ("station", "halt") or t.get("public_transport") == "station":
        return (1, 12.5)
    a, sh, le, to, lu = t.get("amenity", ""), t.get("shop", ""), t.get("leisure", ""), t.get("tourism", ""), t.get("landuse", "")
    if sh in ("mall", "department_store") or a == "marketplace" or lu == "retail":
        return (2, 13.5)
    if le in ("park", "garden", "stadium", "sports_centre", "golf_course", "pitch", "nature_reserve", "track"):
        return (3, 13.5 if le in ("park", "stadium", "golf_course", "nature_reserve") else 15)
    if a in ("hospital", "clinic"):
        return (4, 14 if a == "hospital" else 16)
    if a in ("school", "college", "university", "kindergarten"):
        return (5, 14.5 if a != "kindergarten" else 16)
    if a == "place_of_worship":
        return (10, 15)
    if to in ("hotel", "guest_house", "hostel"):
        return (9, 15.5)
    if lu in ("residential", "commercial", "industrial") or "office" in t or t.get("building") in ("apartments", "residential", "office", "commercial", "retail", "hotel", "yes", "industrial", "house", "detached"):
        if a in ("restaurant", "cafe", "fast_food", "bar", "pub", "food_court"):
            return (7, 16.5)
        if sh:
            return (8, 16.5)
        return (6, 14.5 if lu else 15.5)
    if a in ("restaurant", "cafe", "fast_food", "bar", "pub", "food_court", "ice_cream"):
        return (7, 16.5)
    if sh:
        return (8, 16.5)
    return (11, 16)


def build_places(force):
    """Search index and map labels: [name, kind, x dm, y dm, min zoom]."""
    seen = set()
    out = []
    for e in (el for part in fetch_osm.places(force) for el in part):
        t = e.get("tags", {})
        name = (t.get("name:en") or t.get("name") or "").strip()
        c = e.get("center", e)
        if not name or len(name) < 2 or "lat" not in c:
            continue
        x, y = config.to_xy(c["lat"], c["lon"])
        if not (config.X_MIN <= x <= config.X_MAX and config.Y_MIN <= y <= config.Y_MAX):
            continue
        key = (name.lower(), int(x // 150), int(y // 150))
        if key in seen:
            continue
        seen.add(key)
        kind, z = classify(t)
        out.append([name, kind, int(round(x * 10)), int(round(y * 10)), z])
    out.sort(key=lambda p: (p[4], p[1], p[0]))
    with open(os.path.join(config.OUT, "places.json"), "w") as f:
        json.dump({"kinds": KINDS, "p": out}, f, separators=(",", ":"), ensure_ascii=False)
    return Counter(KINDS[p[1]] for p in out)


def fit(src, dst):
    """Least-squares affine map from points src to dst (both lists of (a, b))."""
    a = np.array([[p[0], p[1], 1.0] for p in src])
    d = np.array(dst)
    cx = np.linalg.lstsq(a, d[:, 0], rcond=None)[0]
    cy = np.linalg.lstsq(a, d[:, 1], rcond=None)[0]
    return cx, cy


def tile_raster(ti, tj, man, force):
    """Height and presence at 1 m over one tile plus MARGIN, cached as .npz."""
    x0, y0 = config.X_MIN + ti * config.TILE_M, config.Y_MIN + tj * config.TILE_M
    pts = [(x0 + fx * config.TILE_M, y0 + fy * config.TILE_M) for fx in (0, 0.5, 1) for fy in (0, 0.5, 1)]
    utm = [config.to_utm(*config.to_ll(x, y)) for x, y in pts]
    path = os.path.join(config.CACHE, "ob25d_tile_%d_%d_%s.npz" % (ti, tj, "_".join("%.3f" % v for v in config.BBOX)))
    if os.path.exists(path) and not force:
        z = np.load(path)
        mpp, origin = float(z["mpp"]), tuple(z["origin"])
        height = np.where(z["height"] == 255, np.nan, z["height"] / 2.0).astype(np.float32)
        presence = np.where(z["presence"] == 255, np.nan, z["presence"] / 200.0).astype(np.float32)
    else:
        # snap to the block-cell lattice so cells line up from tile to tile
        ux0 = math.floor((min(u[0] for u in utm) - MARGIN) / CELL) * CELL
        ux1 = math.ceil((max(u[0] for u in utm) + MARGIN) / CELL) * CELL
        uy0 = math.floor((min(u[1] for u in utm) - MARGIN) / CELL) * CELL
        uy1 = math.ceil((max(u[1] for u in utm) + MARGIN) / CELL) * CELL
        height, mpp, _, origin = obtiff.read_utm_window(man, obtiff.BANDS["height"], ux0, uy0, ux1, uy1, step=2)
        presence, _, _, _ = obtiff.read_utm_window(man, obtiff.BANDS["presence"], ux0, uy0, ux1, uy1, step=2)
        # cached as bytes (height in 0.5 m steps, presence in 0.5% steps): the disk on this Mac is tight
        with np.errstate(all="ignore"):
            h8 = np.where(np.isfinite(height), np.clip(np.round(height * 2), 0, 254), 255).astype(np.uint8)
            p8 = np.where(np.isfinite(presence), np.clip(np.round(presence * 200), 0, 200), 255).astype(np.uint8)
        np.savez_compressed(path, height=h8, presence=p8, mpp=mpp, origin=np.array(origin))
        height = np.where(h8 == 255, np.nan, h8 / 2.0).astype(np.float32)
        presence = np.where(p8 == 255, np.nan, p8 / 200.0).astype(np.float32)
    return height, presence, mpp, origin, fit(pts, utm), fit(utm, pts)


def process_tile(ti, tj, by_tile, edges_by_tile, man, force):
    height, presence, mpp, (ux0, uy1), to_utm, to_local = tile_raster(ti, tj, man, force)
    rows, cols = height.shape

    def px(xy):
        return [((to_utm[0][0] * x + to_utm[0][1] * y + to_utm[0][2] - ux0) / mpp, (uy1 - (to_utm[1][0] * x + to_utm[1][1] * y + to_utm[1][2])) / mpp) for x, y in xy]

    mine = by_tile.get((ti, tj), [])
    pairs = []
    for b in mine:
        p = px(b["xy"])
        c0, c1 = int(min(q[0] for q in p)), int(math.ceil(max(q[0] for q in p))) + 1
        r0, r1 = int(min(q[1] for q in p)), int(math.ceil(max(q[1] for q in p))) + 1
        rh = None
        if c0 >= 0 and r0 >= 0 and c1 <= cols and r1 <= rows:
            img = Image.new("L", (c1 - c0, r1 - r0), 0)
            ImageDraw.Draw(img).polygon([(q[0] - c0, q[1] - r0) for q in p], fill=1)
            vals = height[r0:r1, c0:c1][np.asarray(img, bool)]
            vals = vals[np.isfinite(vals)]
            if vals.size >= 6:
                rh = float(np.percentile(vals, 90))  # the roof, not the blurred edge
        t = b["tags"]
        tag_h = parse_height(t.get("height")) if "height" in t else None
        lv = None
        try:
            lv = float(t.get("building:levels", ""))
        except ValueError:
            pass
        if lv is not None and not 0 < lv < 120:
            lv = None
        if tag_h:
            b["h"], b["src"] = tag_h, "tag"
        elif lv:
            b["h"], b["src"] = lv * FLOOR_M, "levels"
        elif rh is not None and rh >= 2.0:
            b["h"], b["src"] = max(3.0, rh), "raster"
        else:
            b["h"], b["src"] = (7.0 if b["area"] < 400 else 10.0), "default"
        if rh is not None and (tag_h or lv):
            pairs.append((tag_h or lv * FLOOR_M, rh))

    # OSM footprints (grown 3 m to forgive misalignment) and road centre lines, on the raster grid
    img = Image.new("L", (cols, rows), 0)
    d = ImageDraw.Draw(img)
    rimg = Image.new("L", (cols, rows), 0)
    rd = ImageDraw.Draw(rimg)
    for di in (-1, 0, 1):
        for dj in (-1, 0, 1):
            for b in by_tile.get((ti + di, tj + dj), []):
                d.polygon(px(b["xy"]), fill=1, outline=1, width=int(6 / mpp))
            for pts in edges_by_tile.get((ti + di, tj + dj), []):
                rd.line(px(pts), fill=1, width=int(5 / mpp))
    osm = np.asarray(img, bool)
    roads = np.asarray(rimg, bool)

    # which pixels belong to this tile (the raster window is a little larger and slightly rotated)
    x0, y0 = config.X_MIN + ti * config.TILE_M, config.Y_MIN + tj * config.TILE_M
    ux = ux0 + (np.arange(cols) + 0.5) * mpp
    uy = uy1 - (np.arange(rows) + 0.5) * mpp
    lx = to_local[0][0] * ux[None, :] + to_local[0][1] * uy[:, None] + to_local[0][2]
    ly = to_local[1][0] * ux[None, :] + to_local[1][1] * uy[:, None] + to_local[1][2]
    inside = (lx >= x0) & (lx < x0 + config.TILE_M) & (ly >= y0) & (ly < y0 + config.TILE_M)

    built = (presence > 0.5) & (height > 3.0) & inside
    stat = {"built": int(built.sum()), "osm": int((built & osm).sum())}

    # boxes for built-up ground OSM has no footprint for: CELL m squares at least half built-up,
    # unmapped and off the road centre lines; neighbours of similar height merge into rectangles
    n = int(CELL / mpp)
    hc, wc = rows // n, cols // n
    sl = (slice(0, hc * n), slice(0, wc * n))
    free = (presence[sl] > 0.6) & (height[sl] > 3.0) & ~osm[sl] & ~roads[sl]
    share = free.reshape(hc, n, wc, n).mean(axis=(1, 3))
    hh = np.where(free, height[sl], np.nan).reshape(hc, n, wc, n).transpose(0, 2, 1, 3).reshape(hc, wc, n * n)
    with np.errstate(all="ignore"):
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            hcell = np.nanpercentile(hh, 80, axis=2)
    centre = inside[n // 2::n, n // 2::n][:hc, :wc]
    blk = (share >= 0.5) & centre
    rects = []  # [row0, row1, col0, col1, height sum, cells]
    open_runs = {}
    for r in range(hc):
        runs = {}
        c = 0
        while c < wc:
            if not blk[r, c]:
                c += 1
                continue
            s = c
            tot = hcell[r, c]
            while c + 1 < wc and blk[r, c + 1] and abs(hcell[r, c + 1] - tot / (c - s + 1)) <= 3.0:
                c += 1
                tot += hcell[r, c]
            runs[(s, c)] = tot / (c - s + 1)
            c += 1
        nxt = {}
        for key, h in runs.items():
            prev = open_runs.get(key)
            if prev is not None and abs(prev[4] / prev[5] - h) <= 3.0:
                prev[1] = r
                prev[4] += h
                prev[5] += 1
                nxt[key] = prev
            else:
                rec = [r, r, key[0], key[1], h, 1]
                rects.append(rec)
                nxt[key] = rec
        open_runs = nxt
    blocks = []
    cover = osm.copy()
    for ra, rb, ca, cb, hs, k in rects:
        bx0, bx1 = ux0 + ca * n * mpp, ux0 + (cb + 1) * n * mpp
        by1, by0 = uy1 - ra * n * mpp, uy1 - (rb + 1) * n * mpp
        xy = [(to_local[0][0] * x + to_local[0][1] * y + to_local[0][2], to_local[1][0] * x + to_local[1][1] * y + to_local[1][2]) for x, y in ((bx0, by0), (bx1, by0), (bx1, by1), (bx0, by1))]
        blocks.append({"xy": xy, "h": max(3.0, float(hs / k)), "src": "block", "tags": {}})
        cover[ra * n:(rb + 1) * n, ca * n:(cb + 1) * n] = True
    stat["all"] = int((built & cover).sum())

    out = []
    names = {}
    for i, b in enumerate(sorted(mine, key=lambda b: -b["h"]) + blocks):
        flat = []
        for x, y in b["xy"]:
            flat += [int(round(x * 10)), int(round(y * 10))]
        out.append([round(b["h"], 1), SRC_CODE[b["src"]], flat])
        nm = b["tags"].get("name")
        if nm:
            names[str(i)] = nm
    if out:
        with open(os.path.join(config.OUT, "t_%d_%d.json" % (ti, tj)), "w") as f:
            json.dump({"b": out, "names": names}, f, separators=(",", ":"))
    src = Counter(b["src"] for b in mine)
    src["block"] = len(blocks)
    return {"tile": (ti, tj), "n": len(out), "src": src, "pairs": pairs, "stat": stat, "max_h": max([b[0] for b in out] or [0])}


def main():
    force = "--force" in sys.argv
    t_start = time.time()
    buildings, ways, dropped, trees = [], [], Counter(), 0
    for part in fetch_osm.iter_parts(force):
        buildings += load_buildings(part)
        collect_ways(part, ways, dropped)
        trees += sum(1 for e in part if e.get("tags", {}).get("natural") == "tree")
        del part
    print("buildings:", len(buildings), flush=True)
    nodes, edges, gstats = build_graph(ways, dropped)
    del ways
    print("graph: %d nodes, %d edges, %.0f km kept of %.0f km (%.0f km inside gated colonies)" % (len(nodes), len(edges), gstats["km_kept"], gstats["km_all"], gstats["km_private"]), flush=True)

    by_tile = defaultdict(list)
    for b in buildings:
        by_tile[b["tile"]].append(b)
    edges_by_tile = defaultdict(list)
    for ed in edges:
        for t in {config.tile_of(x, y) for x, y in ed[5]}:
            edges_by_tile[t].append(ed[5])

    os.makedirs(config.OUT, exist_ok=True)
    for fn in os.listdir(config.OUT):
        if fn.startswith("t_") or fn == "buildings.json":
            os.remove(os.path.join(config.OUT, fn))
    man = obtiff.manifest(config.CACHE, s2=config.S2_PREFIX, epsg=32600 + config.UTM_ZONE)
    jobs = [(ti, tj) for tj in range(config.ROWS) for ti in range(config.COLS)]
    results = []

    def work(job):
        r = process_tile(job[0], job[1], by_tile, edges_by_tile, man, force)
        print("tile %d,%d  %5d buildings + %4d blocks  (%d s)" % (job[0], job[1], r["n"] - r["src"]["block"], r["src"]["block"], time.time() - t_start), flush=True)
        return r

    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(work, jobs))

    src = Counter()
    pairs = []
    stat = Counter()
    for r in results:
        src.update(r["src"])
        pairs += r["pairs"]
        stat.update(r["stat"])
    diffs = np.array([abs(a - r) for a, r in pairs]) if pairs else np.array([0.0])
    agreement = {
        "n": len(pairs),
        "median_abs_diff_m": round(float(np.median(diffs)), 1),
        "p90_abs_diff_m": round(float(np.percentile(diffs, 90)), 1),
        "note": "OSM-tagged height (or levels x %.1f m) against the Open Buildings 2.5D raster for the same footprint" % FLOOR_M,
    }
    print("height source:", dict(src))
    print("tag vs raster:", agreement)
    print("OSM covers %.0f%% of built-up area, %.0f%% with satellite blocks" % (100 * stat["osm"] / max(1, stat["built"]), 100 * stat["all"] / max(1, stat["built"])))

    name_idx = {"": 0}
    eout = []
    for a, b, cls, flags, name, pts, length in edges:
        flat = []
        for x, y in pts:
            flat += [int(round(x * 10)), int(round(y * 10))]
        eout.append([a, b, cls, flags, name_idx.setdefault(name, len(name_idx)), flat])
    with open(os.path.join(config.OUT, "graph.json"), "w") as f:
        json.dump({"nodes": [[int(round(x * 10)), int(round(y * 10))] for x, y in nodes], "edges": eout, "names": list(name_idx), "classes": CLASS_NAMES}, f, separators=(",", ":"))

    meta = {
        "name": config.NAME,
        "bbox": config.BBOX,
        "origin": {"lat0": config.LAT0, "lon0": config.LON0, "mx": config.MX, "my": config.MY},
        "tiles": {"size_m": config.TILE_M, "x_min": config.X_MIN, "y_min": config.Y_MIN, "cols": config.COLS, "rows": config.ROWS, "list": [[r["tile"][0], r["tile"][1], r["n"]] for r in results if r["n"]]},
        "tz": "Asia/Kolkata",
        "built": datetime.date.today().isoformat(),
        "buildings": {
            "count": sum(r["n"] for r in results),
            "osm_footprints": len(buildings),
            "satellite_blocks": src["block"],
            "by_source": dict(src),
            "max_h": round(max(r["max_h"] for r in results), 1),
            "osm_covers_raster_built_share": round(stat["osm"] / max(1, stat["built"]), 3),
            "with_blocks_covers_share": round(stat["all"] / max(1, stat["built"]), 3),
        },
        "height_agreement": agreement,
        "graph": {"nodes": len(nodes), "edges": len(edges), "km": round(gstats["km_kept"], 1), "km_private": round(gstats["km_private"], 1), "km_before_cleanup": round(gstats["km_all"], 1), "dropped": gstats["dropped"]},
        "trees_mapped": trees,
        "sources": [
            {"name": "OpenStreetMap", "what": "building footprints, roads and paths", "licence": "ODbL", "url": "https://www.openstreetmap.org/copyright"},
            {"name": "Google Open Buildings 2.5D Temporal (2023)", "what": "building heights where OSM has none", "licence": "CC BY 4.0", "url": "https://sites.research.google/gr/open-buildings/temporal"},
        ],
    }
    pk = build_places(force)
    meta["places"] = {"count": sum(pk.values()), "by_kind": dict(pk)}
    print("places:", dict(pk))
    with open(os.path.join(config.OUT, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    total = sum(os.path.getsize(os.path.join(config.OUT, fn)) for fn in os.listdir(config.OUT))
    print("wrote %d files, %.1f MB, in %d s" % (len(os.listdir(config.OUT)), total / 1e6, time.time() - t_start))


if __name__ == "__main__":
    main()
