"""Area settings shared by every pipeline step.

Change BBOX (south, west, north, east) and re-run `python3 build.py` to move or grow the area.
The area is cut into square tiles of TILE_M metres; the app loads only the tiles it needs.
"""
import math
import os

NAME = "Gurugram"
# Sector 1 / Palam Vihar in the north-west, Sector 36 in the west, Sectors 60-68 in the south,
# Cyber City and DLF Phase 1-5 in the east
BBOX = (28.375, 76.978, 28.527, 77.115)  # south, west, north, east
TILE_M = 2500
UTM_ZONE = 43  # 72E-78E; Mumbai is also zone 43
S2_PREFIX = "39"  # Open Buildings manifest prefix: 39 = Delhi NCR, 3b = Mumbai

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, ".cache")
OUT = os.path.join(HERE, "..", "app", "data")

LAT0 = (BBOX[0] + BBOX[2]) / 2
LON0 = (BBOX[1] + BBOX[3]) / 2
MX = 111320.0 * math.cos(math.radians(LAT0))  # metres per degree of longitude
MY = 110574.0  # metres per degree of latitude
X_MIN, Y_MIN = (BBOX[1] - LON0) * MX, (BBOX[0] - LAT0) * MY
X_MAX, Y_MAX = (BBOX[3] - LON0) * MX, (BBOX[2] - LAT0) * MY
COLS = int(math.ceil((X_MAX - X_MIN) / TILE_M))
ROWS = int(math.ceil((Y_MAX - Y_MIN) / TILE_M))


def tile_of(x, y):
    """Tile (column, row) of a point in local metres, clamped to the grid."""
    return (min(COLS - 1, max(0, int((x - X_MIN) // TILE_M))), min(ROWS - 1, max(0, int((y - Y_MIN) // TILE_M))))


def to_ll(x, y):
    return LAT0 + y / MY, LON0 + x / MX


def to_xy(lat, lon):
    """Local metres east/north of the area centre. The app uses the same formula."""
    return (lon - LON0) * MX, (lat - LAT0) * MY


def to_utm(lat, lon, zone=UTM_ZONE):
    """WGS84 -> UTM north (EPSG:326xx), the grid of the Open Buildings 2.5D tiles."""
    a = 6378137.0
    f = 1 / 298.257223563
    k0 = 0.9996
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    lon0 = math.radians((zone - 1) * 6 - 180 + 3)
    phi = math.radians(lat)
    lam = math.radians(lon)
    n = a / math.sqrt(1 - e2 * math.sin(phi) ** 2)
    t = math.tan(phi) ** 2
    c = ep2 * math.cos(phi) ** 2
    aa = math.cos(phi) * (lam - lon0)
    m = a * (
        (1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256) * phi
        - (3 * e2 / 8 + 3 * e2**2 / 32 + 45 * e2**3 / 1024) * math.sin(2 * phi)
        + (15 * e2**2 / 256 + 45 * e2**3 / 1024) * math.sin(4 * phi)
        - (35 * e2**3 / 3072) * math.sin(6 * phi)
    )
    x = k0 * n * (aa + (1 - t + c) * aa**3 / 6 + (5 - 18 * t + t * t + 72 * c - 58 * ep2) * aa**5 / 120) + 500000
    y = k0 * (
        m
        + n * math.tan(phi) * (aa * aa / 2 + (5 - t + 9 * c + 4 * c * c) * aa**4 / 24 + (61 - 58 * t + t * t + 600 * c - 330 * ep2) * aa**6 / 720)
    )
    return x, y


def from_utm(x, y, zone=UTM_ZONE):
    """UTM north -> WGS84 (lat, lon)."""
    a = 6378137.0
    f = 1 / 298.257223563
    k0 = 0.9996
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    e1 = (1 - math.sqrt(1 - e2)) / (1 + math.sqrt(1 - e2))
    mu = (y / k0) / (a * (1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256))
    p1 = (
        mu
        + (3 * e1 / 2 - 27 * e1**3 / 32) * math.sin(2 * mu)
        + (21 * e1**2 / 16 - 55 * e1**4 / 32) * math.sin(4 * mu)
        + (151 * e1**3 / 96) * math.sin(6 * mu)
        + (1097 * e1**4 / 512) * math.sin(8 * mu)
    )
    n1 = a / math.sqrt(1 - e2 * math.sin(p1) ** 2)
    t1 = math.tan(p1) ** 2
    c1 = ep2 * math.cos(p1) ** 2
    r1 = a * (1 - e2) / (1 - e2 * math.sin(p1) ** 2) ** 1.5
    d = (x - 500000) / (n1 * k0)
    lat = p1 - (n1 * math.tan(p1) / r1) * (
        d * d / 2
        - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d**4 / 24
        + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) * d**6 / 720
    )
    lon = math.radians((zone - 1) * 6 - 180 + 3) + (
        d - (1 + 2 * t1 + c1) * d**3 / 6 + (5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) * d**5 / 120
    ) / math.cos(p1)
    return math.degrees(lat), math.degrees(lon)
