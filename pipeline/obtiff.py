"""Read a window of Google's Open Buildings 2.5D Temporal rasters straight from the public bucket.

The tiles are 12.5 km squares at 0.5 m (about 1 GB each), stored as tiled, deflate-compressed
float GeoTIFFs with one plane per band. We fetch only the 512 px blocks a window touches, with
HTTP range requests, so a 5 km pilot needs tens of MB, not the whole file.

Dataset: https://sites.research.google/gr/open-buildings/temporal (CC BY 4.0 / ODbL).
Bands: building_fractional_count, building_height (metres), building_presence (0-1).
"""
import json
import os
import struct
import threading
import zlib
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import requests

BUCKET = "https://storage.googleapis.com/open-buildings-temporal-data/v1"
BANDS = {"count": 0, "height": 1, "presence": 2}
_session = requests.Session()
_session.mount("https://", requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=40))
_tiffs = {}
_lock = threading.Lock()


def _get(url, start, end):
    for attempt in range(4):
        try:
            r = _session.get(url, headers={"Range": "bytes=%d-%d" % (start, end)}, timeout=60)
            if r.status_code in (200, 206):
                return r.content
        except requests.RequestException:
            pass
    raise IOError("range request failed: %s %d-%d" % (url, start, end))


class Tiff:
    """Just enough TIFF to read tiled, deflate, float32, planar-separate files."""

    def __init__(self, url):
        self.url = url
        head = _get(url, 0, 4095)
        if head[:4] != b"II*\x00":
            raise IOError("not a little-endian classic TIFF: " + url)
        (ifd,) = struct.unpack_from("<I", head, 4)
        (n,) = struct.unpack_from("<H", head, ifd)
        self.tags = {}
        for i in range(n):
            tag, typ, cnt, val = struct.unpack_from("<HHII", head, ifd + 2 + 12 * i)
            self.tags[tag] = (typ, cnt, val, ifd + 2 + 12 * i + 8)
        self._head = head
        self.width = self._one(256)
        self.height = self._one(257)
        self.tw = self._one(322)
        self.th = self._one(323)
        self.spp = self._one(277)
        if self._one(259) != 8 or self._one(284) != 2 or self._one(317) != 3:
            raise IOError("unexpected TIFF layout (want deflate, planar separate, float predictor)")
        self.across = -(-self.width // self.tw)
        self.down = -(-self.height // self.th)
        self.offsets = self._array(324)
        self.counts = self._array(325)

    def _one(self, tag):
        typ, cnt, val, pos = self.tags[tag]
        if typ == 3:  # SHORT sits in the low bytes of the value field
            return struct.unpack_from("<H", self._head, pos)[0]
        return val

    def _array(self, tag):
        typ, cnt, val, pos = self.tags[tag]
        size = {3: 2, 4: 4, 16: 8}[typ]
        raw = _get(self.url, val, val + cnt * size - 1)
        return np.frombuffer(raw, dtype={3: "<u2", 4: "<u4", 16: "<u8"}[typ]).astype(np.int64)

    def _block(self, band, tx, ty):
        i = band * self.across * self.down + ty * self.across + tx
        if self.counts[i] == 0:
            return np.full((self.th, self.tw), np.nan, np.float32)
        raw = zlib.decompress(_get(self.url, int(self.offsets[i]), int(self.offsets[i] + self.counts[i] - 1)))
        b = np.frombuffer(raw, np.uint8).reshape(self.th, self.tw * 4)
        b = np.cumsum(b, axis=1, dtype=np.uint8)  # undo the byte-wise horizontal differencing
        b = b.reshape(self.th, 4, self.tw).transpose(0, 2, 1)  # planes of bytes -> big-endian floats
        return np.ascontiguousarray(b).view(">f4").reshape(self.th, self.tw).astype(np.float32)

    def read(self, band, x0, y0, x1, y1, step=2):
        """Pixels [x0,x1) x [y0,y1) of one band, thinned by block mean over `step` px."""
        x0, y0 = max(0, x0), max(0, y0)
        x1, y1 = min(self.width, x1), min(self.height, y1)
        tx0, ty0, tx1, ty1 = x0 // self.tw, y0 // self.th, (x1 - 1) // self.tw, (y1 - 1) // self.th
        jobs = [(tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
        bw, bh = self.tw // step, self.th // step
        out = np.full(((ty1 - ty0 + 1) * bh, (tx1 - tx0 + 1) * bw), np.nan, np.float32)

        def work(job):
            tx, ty = job
            a = self._block(band, tx, ty)
            a = np.where(a < -90, np.nan, a)  # -99 marks missing data
            if step > 1:
                a = a.reshape(bh, step, bw, step)
                with np.errstate(all="ignore"):
                    a = np.nanmean(np.nanmean(a, axis=3), axis=1)
            out[(ty - ty0) * bh:(ty - ty0 + 1) * bh, (tx - tx0) * bw:(tx - tx0 + 1) * bw] = a

        with ThreadPoolExecutor(8) as pool:
            list(pool.map(work, jobs))
        # crop from whole blocks to the asked window
        cx0, cy0 = (x0 - tx0 * self.tw) // step, (y0 - ty0 * self.th) // step
        return out[cy0:cy0 + (y1 - y0) // step, cx0:cx0 + (x1 - x0) // step], len(jobs)


def manifest(cache, s2="39", epsg=32643, date="2023_06_30"):
    path = os.path.join(cache, "manifest_%s_%d_%s.json" % (s2, epsg, date))
    if not os.path.exists(path):
        r = _session.get("%s/manifests/%s_EPSG_%d_%s.json" % (BUCKET, s2, epsg, date), timeout=120)
        r.raise_for_status()
        with open(path, "wb") as f:
            f.write(r.content)
    with open(path) as f:
        return json.load(f)


def read_utm_window(man, band, ux0, uy0, ux1, uy1, step=2):
    """Mosaic one band over a UTM window. Returns (array north-up, metres per pixel, blocks fetched)."""
    res = 0.5
    m = res * step
    # snap the window to the thinned grid; tile origins sit on whole metres, so blocks line up
    ux0, uy0 = np.floor(ux0 / m) * m, np.floor(uy0 / m) * m
    ux1, uy1 = np.ceil(ux1 / m) * m, np.ceil(uy1 / m) * m
    w, h = int(round((ux1 - ux0) / res)), int(round((uy1 - uy0) / res))
    out = np.full((h // step, w // step), np.nan, np.float32)
    prefix = man["uriPrefix"].replace("gs://open-buildings-temporal-data/v1", BUCKET)
    fetched = 0
    for src in man["tilesets"][0]["sources"]:
        t = src["affineTransform"]
        tw, th = src["dimensions"]["width"], src["dimensions"]["height"]
        left, top = t["translateX"], t["translateY"]
        if left >= ux1 or left + tw * res <= ux0 or top <= uy0 or top - th * res >= uy1:
            continue
        url = prefix + src["uris"][0]
        with _lock:  # one header read per file, shared by every tile that touches it
            tif = _tiffs.get(url)
            if tif is None:
                tif = _tiffs[url] = Tiff(url)
        # window in this tile's pixels, snapped to `step` so blocks line up across tiles
        px0 = max(0, int(round((ux0 - left) / res)))
        py0 = max(0, int(round((top - uy1) / res)))
        px1 = min(tw, int(round((ux1 - left) / res)))
        py1 = min(th, int(round((top - uy0) / res)))
        a, n = tif.read(band, px0, py0, px1, py1, step)
        fetched += n
        ox = int(round((left + px0 * res - ux0) / m))
        oy = int(round((uy1 - (top - py0 * res)) / m))
        hh, ww = min(a.shape[0], out.shape[0] - oy), min(a.shape[1], out.shape[1] - ox)
        out[oy:oy + hh, ox:ox + ww] = a[:hh, :ww]
    return out, m, fetched, (ux0, uy1)
