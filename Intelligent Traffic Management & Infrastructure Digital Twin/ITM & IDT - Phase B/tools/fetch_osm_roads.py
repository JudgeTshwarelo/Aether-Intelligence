# tools/fetch_osm_roads.py
# ---------------------------------------------------------------------------
# Path A ground truth: pull EXACT road geometry and REAL traffic signals from
# OpenStreetMap via the Overpass API, for the Polokwane urban:EXPORT tile.
#
# Inputs (constants below):
#   CENTER_LAT, CENTER_LON   - the tile centre from your GLB filename
#   EXTENT_M                 - the tile side length (2230 m)
#
# Outputs (written into the location dir):
#   roads_osm.geojson    - every highway=* way (LineString) in the bbox
#   signals_osm.geojson  - every highway=traffic_signals node in the bbox
#   osm_raw.json         - the raw Overpass response, for debugging/re-runs
#
# Run:
#   python tools/fetch_osm_roads.py
#   python tools/fetch_osm_roads.py frontend/models/polokwane
# ---------------------------------------------------------------------------

from __future__ import annotations

import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

# ---------------------------------------------------------------------------
# Tile definition — from your GLB filename: urban-export_-23.9117_29.4473_2230m
# ---------------------------------------------------------------------------
CENTER_LAT    = -23.9117
CENTER_LON    =   29.4473
EXTENT_M      = 2230.0
HALF_EXTENT_M = EXTENT_M / 2.0

# Margin around the tile. 1.20 catches the ring road that encloses the CBD,
# which is what turns interior arterials into 'exit' routes downstream.
MARGIN_FACTOR = 1.20

METRES_PER_DEG_LAT = 110540.0
def metres_per_deg_lon(lat_deg: float) -> float:
    return 111320.0 * math.cos(math.radians(lat_deg))

# ---------------------------------------------------------------------------
# Overpass endpoints — tried in order, with per-endpoint retries.
# ---------------------------------------------------------------------------
OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.osm.jp/api/interpreter',
]

RETRY_BACKOFF_S = [2, 4, 8]   # per endpoint

# Highways we care about for a city road graph.
ROAD_HIGHWAYS = [
    'motorway', 'motorway_link',
    'trunk', 'trunk_link',
    'primary', 'primary_link',
    'secondary', 'secondary_link',
    'tertiary', 'tertiary_link',
    'unclassified',
    'residential',
    'living_street',
]


def bbox_from_center() -> tuple[float, float, float, float]:
    """Return (south, west, north, east) in decimal degrees."""
    half_lat_deg = (HALF_EXTENT_M * MARGIN_FACTOR) / METRES_PER_DEG_LAT
    half_lon_deg = (HALF_EXTENT_M * MARGIN_FACTOR) / metres_per_deg_lon(CENTER_LAT)
    return (
        CENTER_LAT - half_lat_deg,
        CENTER_LON - half_lon_deg,
        CENTER_LAT + half_lat_deg,
        CENTER_LON + half_lon_deg,
    )


def build_overpass_query(bbox: tuple[float, float, float, float]) -> str:
    """One query, two result sets: roads (ways) + traffic signals (nodes)."""
    south, west, north, east = bbox
    bbox_str = f'{south:.6f},{west:.6f},{north:.6f},{east:.6f}'
    highway_regex = '|'.join(ROAD_HIGHWAYS)
    return f"""
[out:json][timeout:90];
(
  way["highway"~"^({highway_regex})$"]({bbox_str});
  node["highway"="traffic_signals"]({bbox_str});
);
out geom;
""".strip()


def overpass_post(query: str) -> dict:
    """
    Try each endpoint, with per-endpoint retries and exponential backoff.
    Raise RuntimeError if every endpoint and retry fails.
    """
    body = urllib.parse.urlencode({'data': query}).encode('utf-8')
    last_exc: Exception | None = None

    for endpoint in OVERPASS_ENDPOINTS:
        for delay in [0] + RETRY_BACKOFF_S:
            if delay:
                print(f'  retrying {endpoint} in {delay}s ...')
                time.sleep(delay)
            try:
                req = urllib.request.Request(
                    endpoint,
                    data=body,
                    headers={
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'User-Agent':  'aether-traffic/1.0 (research; contact: dev@aether.local)',
                    },
                    method='POST',
                )
                with urllib.request.urlopen(req, timeout=180) as resp:
                    raw = resp.read().decode('utf-8')
                data = json.loads(raw)
                if not data.get('elements'):
                    raise RuntimeError('empty elements — likely mirror overload')
                print(f'  OK via {endpoint}')
                return data
            except Exception as exc:
                last_exc = exc
                print(f'  {endpoint} failed: {exc!r}')
                continue

    raise RuntimeError(f'all Overpass endpoints failed; last error: {last_exc!r}')


def ways_to_geojson(elements: list[dict]) -> dict:
    """Convert Overpass way elements with `geometry` into GeoJSON LineStrings."""
    features = []
    for el in elements:
        if el.get('type') != 'way':
            continue
        geom = el.get('geometry')
        if not geom:
            continue
        coords = [[pt['lon'], pt['lat']] for pt in geom if 'lon' in pt and 'lat' in pt]
        if len(coords) < 2:
            continue
        tags = el.get('tags', {}) or {}
        features.append({
            'type': 'Feature',
            'id': f"way/{el['id']}",
            'geometry': {'type': 'LineString', 'coordinates': coords},
            'properties': {
                'osm_id':    el['id'],
                'highway':   tags.get('highway'),
                'name':      tags.get('name'),
                'oneway':    tags.get('oneway'),
                'lanes':     tags.get('lanes'),
                'maxspeed':  tags.get('maxspeed'),
                'ref':       tags.get('ref'),
                'tags':      tags,
            },
        })
    return {'type': 'FeatureCollection', 'features': features}


def nodes_to_geojson(elements: list[dict]) -> dict:
    """Convert Overpass node elements into GeoJSON Points."""
    features = []
    for el in elements:
        if el.get('type') != 'node':
            continue
        if 'lon' not in el or 'lat' not in el:
            continue
        tags = el.get('tags', {}) or {}
        features.append({
            'type': 'Feature',
            'id': f"node/{el['id']}",
            'geometry': {'type': 'Point', 'coordinates': [el['lon'], el['lat']]},
            'properties': {
                'osm_id': el['id'],
                'highway': tags.get('highway'),
                'tags':    tags,
            },
        })
    return {'type': 'FeatureCollection', 'features': features}


def main(location_dir: str) -> int:
    loc = Path(location_dir).resolve()
    if not loc.exists():
        print(f'error: {loc} does not exist')
        return 1

    bbox = bbox_from_center()
    print(f'tile centre: ({CENTER_LAT}, {CENTER_LON})  extent {EXTENT_M:.0f} m')
    print(f'bbox (S,W,N,E): {bbox}')
    print(f'querying Overpass (trying {len(OVERPASS_ENDPOINTS)} endpoints) ...')

    query = build_overpass_query(bbox)
    t0 = time.time()
    try:
        raw = overpass_post(query)
    except Exception as exc:
        print(f'error: Overpass request failed: {exc!r}')
        return 1

    elements = raw.get('elements', [])
    # Guard: never overwrite good data with an empty response.
    if not elements:
        print('error: Overpass returned zero elements — refusing to overwrite existing files')
        return 1
    print(f'  got {len(elements)} elements in {time.time()-t0:.1f}s')

    roads   = ways_to_geojson(elements)
    signals = nodes_to_geojson(elements)

    # Same guard, one level deeper: if the response had nodes but no ways,
    # something is wrong with the query, not the network.
    if not roads['features']:
        print('error: response contained zero road ways — refusing to overwrite existing files')
        return 1

    (loc / 'osm_raw.json').write_text(
        json.dumps(raw, indent=2), encoding='utf-8'
    )
    (loc / 'roads_osm.geojson').write_text(
        json.dumps(roads, indent=2), encoding='utf-8'
    )
    (loc / 'signals_osm.geojson').write_text(
        json.dumps(signals, indent=2), encoding='utf-8'
    )

    print(f'wrote {loc / "roads_osm.geojson"}    ({len(roads["features"])} ways)')
    print(f'wrote {loc / "signals_osm.geojson"}  ({len(signals["features"])} signals)')
    print(f'wrote {loc / "osm_raw.json"}')

    hist: dict[str, int] = {}
    for f in roads['features']:
        hw = f['properties'].get('highway') or 'unknown'
        hist[hw] = hist.get(hw, 0) + 1
    print('  highway histogram:')
    for hw, n in sorted(hist.items(), key=lambda kv: -kv[1]):
        print(f'    {hw:20s} {n}')

    if not signals['features']:
        print('  WARNING: no traffic_signals nodes in this bbox.')

    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else 'frontend/models/polokwane'))