"""Step 1: download buildings, roads and paths for the bbox from OpenStreetMap (Overpass).

The bbox is asked for in a 3 x 3 grid of smaller queries, one at a time, because the public
Overpass servers refuse or time out on one large request. Each part is cached.
"""
import json
import os
import sys
import time

import requests

import config

MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
SPLIT = 3

QUERY = """[out:json][timeout:240][bbox:{s},{w},{n},{e}];
(
  way["building"];
  way["building:part"];
  relation["building"]["type"="multipolygon"];
  way["highway"];
  node["natural"="tree"];
);
out geom qt;"""


# named things people navigate by: localities, stations, malls, parks, societies, schools, shops
PLACES = """[out:json][timeout:180][bbox:{s},{w},{n},{e}];
(
  node["name"]["place"];
  nwr["name"]["railway"~"^(station|halt)$"];
  nwr["name"]["amenity"];
  nwr["name"]["shop"];
  nwr["name"]["leisure"];
  nwr["name"]["tourism"];
  nwr["name"]["office"];
  nwr["name"]["landuse"~"^(residential|commercial|retail|industrial)$"];
  nwr["name"]["building"];
);
out tags center qt;"""


def fetch_part(k, s, w, n, e, force, query=QUERY, kind="osm"):
    path = os.path.join(config.CACHE, "%s_part_%d_%s.json" % (kind, k, "_".join("%.4f" % v for v in (s, w, n, e))))
    if os.path.exists(path) and os.path.getsize(path) > 1000 and not force:
        with open(path) as f:
            return json.load(f)["elements"]
    q = query.format(s=s, w=w, n=n, e=e)
    for attempt in range(9):
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            r = requests.post(url, data={"data": q}, headers={"User-Agent": "SunRun-prototype/0.2 (personal research)"}, timeout=280)
            if r.status_code == 200 and r.text.lstrip().startswith("{"):
                data = r.json()
                if "remark" in data and "error" in str(data["remark"]).lower():
                    print("osm: part", k, "server remark:", data["remark"][:80])
                else:
                    with open(path, "w") as f:
                        json.dump(data, f)
                    print("%s: part %d  %d elements from %s" % (kind, k, len(data["elements"]), url.split("/")[2]), flush=True)
                    time.sleep(4)
                    return data["elements"]
            else:
                print("osm: part", k, url.split("/")[2], "->", r.status_code, flush=True)
        except requests.RequestException as ex:
            print("osm: part", k, url.split("/")[2], "->", type(ex).__name__, flush=True)
        time.sleep(10 + 5 * attempt)
    sys.exit("osm: every Overpass mirror failed on part %d, run again in a few minutes (finished parts are cached)" % k)


def iter_parts(force=False, query=QUERY, kind="osm"):
    """Yield the elements of each part, each element once (ways that cross a part border come
    back from both sides). One part at a time keeps memory small on an 8 GB Mac."""
    s, w, n, e = config.BBOX
    seen = set()
    k = 0
    for i in range(SPLIT):
        for j in range(SPLIT):
            ps, pn = s + (n - s) * i / SPLIT, s + (n - s) * (i + 1) / SPLIT
            pw, pe = w + (e - w) * j / SPLIT, w + (e - w) * (j + 1) / SPLIT
            part = []
            for el in fetch_part(k, ps, pw, pn, pe, force, query, kind):
                key = (el["type"], el["id"])
                if key not in seen:
                    seen.add(key)
                    part.append(el)
            yield part
            k += 1


def main(force=False, query=QUERY, kind="osm"):
    n = sum(len(p) for p in iter_parts(force, query, kind))
    print("%s: %d elements in all" % (kind, n), flush=True)


def places(force=False):
    return iter_parts(force, PLACES, "places")


if __name__ == "__main__":
    main(force="--force" in sys.argv)
