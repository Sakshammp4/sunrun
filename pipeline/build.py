"""Build the app's data files for the pilot area.

    python3 build.py            # uses cached downloads when present
    python3 build.py --force    # download everything again

Steps: OSM download -> building footprints -> heights (OSM tags, else Google Open Buildings 2.5D
raster, else a default) -> pedestrian graph -> boxes for built-up ground OSM has not mapped -> app/data/{buildings,graph,meta}.json
"""
import datetime
import json
import math
import os
import sys
from collections import Counter, defaultdict

import numpy as np
from PIL import Image, ImageDraw

import config
import fetch_osm
import obtiff

FLOOR_M = 3.5  # metres per level when only building:levels is tagged
MIN_AREA = 8.0  # m2; smaller footprints are kiosks and mapping noise

# highway class -> (class id, kept)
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
            ll = [(p["lat"], p["lon"]) for p in g[:-1]]
            xy = [config.to_xy(la, lo) for la, lo in ll]
            area = ring_area(xy)
            if abs(area) < MIN_AREA:
                continue
            if area < 0:  # store counter-clockwise
                xy.reverse()
                ll.reverse()
            cx = sum(p[0] for p in xy) / len(xy)
            cy = sum(p[1] for p in xy) / len(xy)
            s, w, n, e_ = config.BBOX
            la_c, lo_c = config.LAT0 + cy / config.MY, config.LON0 + cx / config.MX
            if not (s <= la_c <= n and w <= lo_c <= e_):
                continue
            out.append({"xy": xy, "ll": ll, "area": abs(area), "tags": t})
    return out


def load_raster(force):
    """Height and presence at 1 m over the pilot bbox, cached as .npz."""
    path = os.path.join(config.CACHE, "ob25d_%s.npz" % "_".join("%.3f" % v for v in config.BBOX))
    if os.path.exists(path) and not force:
        z = np.load(path)
        return z["height"].astype(np.float32), z["presence"].astype(np.float32), float(z["mpp"]), tuple(z["origin"])
    s, w, n, e = config.BBOX
    corners = [config.to_utm(la, lo) for la in (s, n) for lo in (w, e)]
    ux0, ux1 = min(c[0] for c in corners) - 60, max(c[0] for c in corners) + 60
    uy0, uy1 = min(c[1] for c in corners) - 60, max(c[1] for c in corners) + 60
    man = obtiff.manifest(config.CACHE)
    print("raster: reading height ...")
    height, mpp, n1, origin = obtiff.read_utm_window(man, obtiff.BANDS["height"], ux0, uy0, ux1, uy1, step=2)
    print("raster: reading presence ...")
    presence, _, n2, _ = obtiff.read_utm_window(man, obtiff.BANDS["presence"], ux0, uy0, ux1, uy1, step=2)
    print("raster: %d blocks fetched, grid %s at %.1f m" % (n1 + n2, height.shape, mpp))
    np.savez_compressed(path, height=height.astype(np.float16), presence=presence.astype(np.float16), mpp=mpp, origin=np.array(origin))
    return height, presence, mpp, origin


def raster_height(b, height, mpp, origin):
    """90th percentile of the height raster inside the footprint: the roof, not the blurred edge."""
    ux0, uy1 = origin
    px = [((x - ux0) / mpp, (uy1 - y) / mpp) for x, y in (config.to_utm(la, lo) for la, lo in b["ll"])]
    c0, c1 = int(min(p[0] for p in px)), int(math.ceil(max(p[0] for p in px))) + 1
    r0, r1 = int(min(p[1] for p in px)), int(math.ceil(max(p[1] for p in px))) + 1
    if c0 < 0 or r0 < 0 or c1 > height.shape[1] or r1 > height.shape[0]:
        return None
    img = Image.new("L", (c1 - c0, r1 - r0), 0)
    ImageDraw.Draw(img).polygon([(p[0] - c0, p[1] - r0) for p in px], fill=1)
    vals = height[r0:r1, c0:c1][np.asarray(img, bool)]
    vals = vals[np.isfinite(vals)]
    if vals.size < 6:
        return None
    return float(np.percentile(vals, 90))


def assign_heights(buildings, height, mpp, origin):
    pairs = []  # (tagged height, raster height) for the agreement check
    for b in buildings:
        t = b["tags"]
        rh = raster_height(b, height, mpp, origin)
        b["raster_h"] = rh
        tag_h = parse_height(t.get("height")) if "height" in t else None
        lv = None
        try:
            lv = float(t.get("building:levels", ""))
        except ValueError:
            pass
        if tag_h:
            b["h"], b["src"] = tag_h, "tag"
        elif lv and 0 < lv < 120:
            b["h"], b["src"] = lv * FLOOR_M, "levels"
        elif rh is not None and rh >= 2.0:
            b["h"], b["src"] = max(3.0, rh), "raster"
        else:
            b["h"], b["src"] = (7.0 if b["area"] < 400 else 10.0), "default"
        if tag_h and rh is not None:
            pairs.append((tag_h, rh, "height"))
        elif lv and 0 < lv < 120 and rh is not None:
            pairs.append((lv * FLOOR_M, rh, "levels"))
    return pairs


def footprint_mask(buildings, shape, mpp, origin):
    """OSM footprints drawn on the raster grid, grown 3 m to forgive misalignment."""
    ux0, uy1 = origin
    img = Image.new("L", (shape[1], shape[0]), 0)
    d = ImageDraw.Draw(img)
    for b in buildings:
        px = [((x - ux0) / mpp, (uy1 - y) / mpp) for x, y in (config.to_utm(la, lo) for la, lo in b["ll"])]
        d.polygon(px, fill=1, outline=1, width=int(6 / mpp))
    return np.asarray(img, bool)


def road_mask(edges, shape, mpp, origin):
    ux0, uy1 = origin
    img = Image.new("L", (shape[1], shape[0]), 0)
    d = ImageDraw.Draw(img)
    for ed in edges:
        px = []
        for x, y in ed[5]:
            u = config.to_utm(config.LAT0 + y / config.MY, config.LON0 + x / config.MX)
            px.append(((u[0] - ux0) / mpp, (uy1 - u[1]) / mpp))
        d.line(px, fill=1, width=int(5 / mpp))
    return np.asarray(img, bool)


def bbox_window(mpp, origin):
    """Rows and columns of the raster that sit inside the bbox (the raster has a 60 m margin)."""
    ux0, uy1 = origin
    s, w, n, e = config.BBOX
    sw, se, nw, ne = (config.to_utm(la, lo) for la in (s, n) for lo in (w, e))
    c0, c1 = int((max(sw[0], nw[0]) - ux0) / mpp), int((min(se[0], ne[0]) - ux0) / mpp)
    r0, r1 = int((uy1 - min(nw[1], ne[1])) / mpp), int((uy1 - max(sw[1], se[1])) / mpp)
    return r0, r1, c0, c1


def satellite_blocks(height, presence, osm, roads, mpp, origin, cell=8):
    """Boxes for built-up ground that OSM has no footprint for.

    The raster is cut into `cell` m squares. A square becomes a box when at least half of it is
    built-up, unmapped and off the road centre lines. Neighbouring boxes of similar height are
    merged into rectangles. These are coarse: they stand in for missing buildings so that their
    shadows exist, they are not building outlines.
    """
    ux0, uy1 = origin
    r0, r1, c0, c1 = bbox_window(mpp, origin)
    n = int(cell / mpp)
    hc, wc = (r1 - r0) // n, (c1 - c0) // n
    sl = (slice(r0, r0 + hc * n), slice(c0, c0 + wc * n))
    free = (presence[sl] > 0.6) & (height[sl] > 3.0) & ~osm[sl] & ~roads[sl]
    share = free.reshape(hc, n, wc, n).mean(axis=(1, 3))
    hh = np.where(free, height[sl], np.nan).reshape(hc, n, wc, n).transpose(0, 2, 1, 3).reshape(hc, wc, n * n)
    with np.errstate(all="ignore"):
        hcell = np.nanpercentile(hh, 80, axis=2)
    blk = share >= 0.5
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
    out = []
    for ra, rb, ca, cb, hs, k in rects:
        x0, x1 = ux0 + (c0 + ca * n) * mpp, ux0 + (c0 + (cb + 1) * n) * mpp
        y1, y0 = uy1 - (r0 + ra * n) * mpp, uy1 - (r0 + (rb + 1) * n) * mpp
        ll = [config.from_utm(x, y) for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]  # counter-clockwise
        xy = [config.to_xy(la, lo) for la, lo in ll]
        out.append({"xy": xy, "ll": ll, "area": (x1 - x0) * (y1 - y0), "tags": {}, "h": max(3.0, float(hs / k)), "src": "block", "raster_h": None})
    return out


def coverage(height, presence, mask, mpp, origin):
    """Share of the raster's built-up pixels that `mask` covers, inside the bbox."""
    r0, r1, c0, c1 = bbox_window(mpp, origin)
    built = ((presence > 0.5) & (height > 3.0))[r0:r1, c0:c1]
    return float((built & mask[r0:r1, c0:c1]).sum()) / max(1, int(built.sum()))


def build_graph(elements):
    s, w, n, e = config.BBOX
    ways = []
    dropped = Counter()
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
        if foot in ("no", "private") or (t.get("access") in ("no", "private") and foot not in ("yes", "designated", "permissive")):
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
    return new_nodes, edges, {"dropped": dict(dropped), "km_all": total_len / 1000, "km_kept": size[main] / 1000}


def dm(v):
    return int(round(v * 10))


def main():
    force = "--force" in sys.argv
    with open(fetch_osm.main(force)) as f:
        elements = json.load(f)["elements"]

    buildings = load_buildings(elements)
    print("buildings:", len(buildings))
    height, presence, mpp, origin = load_raster(force)
    pairs = assign_heights(buildings, height, mpp, origin)
    osm_mask = footprint_mask(buildings, height.shape, mpp, origin)
    cov = coverage(height, presence, osm_mask, mpp, origin)
    print("OSM footprints cover %.0f%% of the raster's built-up area" % (cov * 100))

    diffs = np.array([abs(a - r) for a, r, _ in pairs]) if pairs else np.array([0.0])
    agreement = {
        "n": len(pairs),
        "median_abs_diff_m": round(float(np.median(diffs)), 1),
        "p90_abs_diff_m": round(float(np.percentile(diffs, 90)), 1),
        "note": "OSM-tagged height (or levels x %.1f m) against the Open Buildings 2.5D raster for the same footprint" % FLOOR_M,
    }
    print("tag vs raster:", agreement)

    nodes, edges, gstats = build_graph(elements)
    print("graph: %d nodes, %d edges, %.0f km kept of %.0f km" % (len(nodes), len(edges), gstats["km_kept"], gstats["km_all"]))

    n_osm = len(buildings)
    blocks = satellite_blocks(height, presence, osm_mask, road_mask(edges, height.shape, mpp, origin), mpp, origin)
    buildings += blocks
    cov_all = coverage(height, presence, footprint_mask(buildings, height.shape, mpp, origin), mpp, origin)
    print("satellite blocks: %d, covered built-up area now %.0f%%" % (len(blocks), cov_all * 100))
    src = Counter(b["src"] for b in buildings)
    print("height source:", dict(src))

    os.makedirs(config.OUT, exist_ok=True)
    src_code = {"tag": 0, "levels": 1, "raster": 2, "default": 3, "block": 4}
    bout = []
    names = {}
    for i, b in enumerate(sorted(buildings, key=lambda b: -b["h"])):
        flat = []
        for x, y in b["xy"]:
            flat += [dm(x), dm(y)]
        bout.append([round(b["h"], 1), src_code[b["src"]], flat])
        nm = b["tags"].get("name")
        if nm:
            names[str(i)] = nm
    with open(os.path.join(config.OUT, "buildings.json"), "w") as f:
        json.dump({"b": bout, "names": names}, f, separators=(",", ":"))

    name_idx = {"": 0}
    eout = []
    for a, b, cls, flags, name, pts, length in edges:
        flat = []
        for x, y in pts:
            flat += [dm(x), dm(y)]
        eout.append([a, b, cls, flags, name_idx.setdefault(name, len(name_idx)), flat])
    with open(os.path.join(config.OUT, "graph.json"), "w") as f:
        json.dump({"nodes": [[dm(x), dm(y)] for x, y in nodes], "edges": eout, "names": list(name_idx), "classes": CLASS_NAMES}, f, separators=(",", ":"))

    trees = sum(1 for e in elements if e.get("tags", {}).get("natural") == "tree")
    meta = {
        "name": config.NAME,
        "bbox": config.BBOX,
        "origin": {"lat0": config.LAT0, "lon0": config.LON0, "mx": config.MX, "my": config.MY},
        "tz": "Asia/Kolkata",
        "built": datetime.date.today().isoformat(),
        "buildings": {
            "count": len(buildings),
            "osm_footprints": n_osm,
            "satellite_blocks": len(blocks),
            "by_source": dict(src),
            "max_h": round(max(b["h"] for b in buildings), 1),
            "osm_covers_raster_built_share": round(cov, 3),
            "with_blocks_covers_share": round(cov_all, 3),
        },
        "height_agreement": agreement,
        "graph": {"nodes": len(nodes), "edges": len(edges), "km": round(gstats["km_kept"], 1), "km_before_cleanup": round(gstats["km_all"], 1), "dropped": gstats["dropped"]},
        "trees_mapped": trees,
        "sources": [
            {"name": "OpenStreetMap", "what": "building footprints, roads and paths", "licence": "ODbL", "url": "https://www.openstreetmap.org/copyright"},
            {"name": "Google Open Buildings 2.5D Temporal (2023)", "what": "building heights where OSM has none", "licence": "CC BY 4.0", "url": "https://sites.research.google/gr/open-buildings/temporal"},
        ],
    }
    with open(os.path.join(config.OUT, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    for fn in ("buildings.json", "graph.json", "meta.json"):
        print("wrote %s  %.0f KB" % (fn, os.path.getsize(os.path.join(config.OUT, fn)) / 1024))


if __name__ == "__main__":
    main()
