"""Step 1: download buildings, roads and paths for the pilot bbox from OpenStreetMap (Overpass)."""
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

QUERY = """[out:json][timeout:240][bbox:{s},{w},{n},{e}];
(
  way["building"];
  way["building:part"];
  relation["building"]["type"="multipolygon"];
  way["highway"];
  way["leisure"~"^(park|garden)$"];
  node["natural"="tree"];
  way["natural"="tree_row"];
);
out geom qt;"""


def main(force=False):
    path = os.path.join(config.CACHE, "osm_raw.json")
    if os.path.exists(path) and os.path.getsize(path) > 100000 and not force:
        print("osm: cached", path)
        return path
    s, w, n, e = config.BBOX
    q = QUERY.format(s=s, w=w, n=n, e=e)
    for attempt in range(6):
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            r = requests.post(url, data={"data": q}, headers={"User-Agent": "SunRun-prototype/0.1 (personal research)"}, timeout=280)
            if r.status_code == 200 and r.text.lstrip().startswith("{"):
                data = r.json()
                with open(path, "w") as f:
                    json.dump(data, f)
                print("osm:", len(data["elements"]), "elements from", url)
                return path
            print("osm:", url, "->", r.status_code)
        except requests.RequestException as ex:
            print("osm:", url, "->", type(ex).__name__)
        time.sleep(8)
    sys.exit("osm: every Overpass mirror failed, try again in a few minutes")


if __name__ == "__main__":
    main(force="--force" in sys.argv)
