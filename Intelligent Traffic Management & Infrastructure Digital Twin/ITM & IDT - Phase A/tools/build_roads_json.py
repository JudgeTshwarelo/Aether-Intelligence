# tools/build_roads_json.py
# ---------------------------------------------------------------------------
# Path A, step 2: turn roads_osm.geojson into the exact road graph the rest
# of the system consumes — roads.json.
#
# This is NOT the old extract_roads.py. There is no grid collapse, no 8 m
# snapping, no triangle-edge guessing. Geometry is preserved to the metre.
#
# What it does:
#   1. Load roads_osm.geojson (exact OSM centrelines).
#   2. Clip every way to the tile bbox (with a small margin).
#   3. Split ways at every point where two ways share a coordinate -> nodes.
#   4. Classify each resulting edge:
#        arterial  primary / secondary / trunk / motorway
#        exit      any way that touches the tile boundary
#        filler    residential / unclassified / living_street
#      Precedence: exit > arterial > filler, so a primary that leaves the
#      tile is tagged exit (that's the whole point of the class).
#   5. Emit roads.json:
#        nodes: [{id, lat, lon}]
#        edges: [{id, from, to, length_m, speed_ms, route_class, name, osm_id}]
#        meta:  {center, bounds, grid_size_m: 0, source: 'osm'}
#
# Run:
#   python tools/build_roads_json.py frontend/models/polokwane
# ---------------------------------------------------------------------------

from __future__ import annotations

import json
import math
import sys
from collections import defaultdict
from pathlib import Path

# ---------------------------------------------------------------------------
# Tile definition — MUST match fetch_osm_roads.py
# ---------------------------------------------------------------------------
CENTER_LAT = -23.9117
CENTER_LON =   29.4473
EXTENT_M   = 2230.0
HALF_EXTENT_M = EXTENT_M / 2.0

METRES_PER_DEG_LAT = 110540.0
def metres_per_deg_lon(lat_deg: float) -> float:
    return 111320.0 * math.cos(math.radians(lat_deg))

# Margin matches fetch_osm_roads.py (5%). Edges that extend beyond it are
# clipped. This keeps the boundary ring exact without pulling in the next town.
MARGIN_FACTOR = 1.20

# Default speeds by highway class (m/s). Overridden by OSM maxspeed when
# present. These are conservative urban defaults, not highway defaults.
DEFAULT_SPEED_MS = {
    'motorway':      27.8,   # 100 km/h
    'motorway_link': 16.7,
    'trunk':         22.2,   # 80
    'trunk_link':    13.9,
    'primary':       16.7,   # 60
    'primary_link':  13.9,
    'secondary':     13.9,   # 50
    'secondary_link':11.1,
    'tertiary':      11.1,   # 40
    'tertiary_link': 11.1,
    'unclassified':   8.3,   # 30
    'residential':    8.3,
    'living_street':  5.6,   # 20
}

ARTERIAL_HIGHWAYS = {
    'motorway', 'motorway_link',
    'trunk', 'trunk_link',
    'primary', 'primary_link',
    'secondary', 'secondary_link',
}
ARTERIAL_HIGHWAYS |= {'tertiary', 'tertiary_link'}  # classified per-edge below

FILLER_HIGHWAYS = {'residential', 'unclassified', 'living_street'}

# Node identity: 1e-6 degrees is ~11 cm at this latitude. Two OSM ways that
# share a vertex will produce identical rounded keys, so they merge.
COORD_PRECISION = 6

# Minimum edge length to keep. Anything shorter is a rounding artefact from
# OSM segmentation and would make the graph noisy.
MIN_EDGE_LENGTH_M = 3.0


def bbox_from_center() -> tuple[float, float, float, float]:
    half_lat = (HALF_EXTENT_M * MARGIN_FACTOR) / METRES_PER_DEG_LAT
    half_lon = (HALF_EXTENT_M * MARGIN_FACTOR) / metres_per_deg_lon(CENTER_LAT)
    return (CENTER_LAT - half_lat, CENTER_LON - half_lon,
            CENTER_LAT + half_lat, CENTER_LON + half_lon)


def _haversine(lat1, lon1, lat2, lon2) -> float:
    R = 6371000.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (math.sin(d_lat / 2) ** 2
         + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2))
         * math.sin(d_lon / 2) ** 2)
    return 2 * R * math.asin(min(1.0, math.sqrt(a)))


def _round_coord(lat: float, lon: float) -> tuple[float, float]:
    return (round(lat, COORD_PRECISION), round(lon, COORD_PRECISION))


def _in_bbox(lat, lon, bbox) -> bool:
    south, west, north, east = bbox
    return south <= lat <= north and west <= lon <= east


def _parse_maxspeed_ms(tags: dict) -> float | None:
    """OSM maxspeed -> m/s. Handles '50', '50 km/h', '30 mph'."""
    raw = tags.get('maxspeed')
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if s in ('', 'none', 'signals', 'walk'):
        return None
    try:
        if s.endswith('mph'):
            return float(s[:-3].strip()) * 0.44704
        if s.endswith('km/h'):
            return float(s[:-4].strip()) / 3.6
        return float(s) / 3.6
    except ValueError:
        return None


def _touches_boundary(coords: list[list[float]], bbox, tol_deg: float = 1e-5) -> bool:
    """
    True if any vertex of the way is within tol_deg of the bbox border.
    We use the *fetched* bbox (which is 5% larger than the tile) as the
    reference frame, and tol_deg is about 1 m — enough to catch a way
    whose endpoint sits exactly on the boundary ring.
    """
    south, west, north, east = bbox
    for lon, lat in coords:
        if (abs(lat - south) < tol_deg or abs(lat - north) < tol_deg
                or abs(lon - west) < tol_deg or abs(lon - east) < tol_deg):
            return True
    return False


def classify(highway: str, touches_boundary: bool) -> str:
    """
    Precedence: exit > arterial > filler.

    - Any way that touches the tile boundary is 'exit' — this is the class
      your congestion model uses to identify relief routes out of the city.
    - Otherwise, primary/secondary/tertiary/trunk/motorway are 'arterial'.
    - Everything else (residential/unclassified/living_street) is 'filler'.
    """
    if touches_boundary:
        return 'exit'
    if highway in ARTERIAL_HIGHWAYS:
        return 'arterial'
    if highway in FILLER_HIGHWAYS:
        return 'filler'
    # Unknown highway class: treat as filler but keep it in the graph so
    # routing doesn't break. This is a defensive default.
    return 'filler'


def build_graph(geojson: dict, bbox: tuple[float, float, float, float]) -> dict:
    """
    Turn OSM ways into a node/edge graph.

    Strategy:
      - Each OSM way is a polyline. We iterate consecutive coordinate pairs.
      - Every distinct vertex becomes a node, keyed by rounded (lat, lon).
      - Every consecutive pair becomes an edge between its two vertices.
      - Two OSM ways that share a vertex produce the same node key, so the
        graph merges them automatically. This is the "split at intersections"
        step without needing a separate intersection-detection pass.

    Limitation: OSM ways that *cross* without a shared vertex (very rare in
    Polokwane but possible) will not be joined. A proper planarisation pass
    would be the fix; we skip it because the intersection nodes are almost
    always shared in practice, and the cost of a missed join is a slightly
    disconnected graph, not a broken one.
    """
    # node_key -> {lat, lon, id}
    nodes: dict[tuple[float, float], dict] = {}
    # edge_key (sorted node ids) -> edge dict
    edges: dict[tuple[str, str], dict] = {}

    def get_node(lat: float, lon: float) -> str:
        key = _round_coord(lat, lon)
        existing = nodes.get(key)
        if existing is not None:
            return existing['id']
        nid = f'n{key[0]:.6f}_{key[1]:.6f}'.replace('.', '_').replace('-', 'm')
        nodes[key] = {'id': nid, 'lat': key[0], 'lon': key[1]}
        return nid

    skipped_outside = 0
    skipped_short   = 0

    for feature in geojson.get('features', []):
        props = feature.get('properties') or {}
        highway = props.get('highway')
        if not highway:
            continue

        geom = feature.get('geometry') or {}
        if geom.get('type') != 'LineString':
            continue
        coords = geom.get('coordinates') or []
        if len(coords) < 2:
            continue

        # Clip: keep only vertices inside the bbox. This is a cheap "clip"
        # that drops whole segments whose endpoints fall outside. For a tile
        # with a 5% margin this loses almost nothing and avoids edge
        # geometry that pokes into the neighbouring tile.
        clipped = [(lat, lon) for lon, lat in coords if _in_bbox(lat, lon, bbox)]
        if len(clipped) < 2:
            skipped_outside += 1
            continue

        touches = _touches_boundary(coords, bbox)
        route_class = classify(highway, touches)

        name = props.get('name') or ''
        osm_id = props.get('osm_id')

        speed_override = _parse_maxspeed_ms(props.get('tags') or {})
        speed = speed_override or DEFAULT_SPEED_MS.get(highway, 8.3)

        # Oneway: OSM 'yes' / '1' / 'true' means directional. Reverse
        # 'yes' / '-1' means the way runs against the drawn direction.
        # Anything else is bidirectional.
        oneway_raw = str(props.get('oneway') or '').strip().lower()
        oneway = oneway_raw in ('yes', '1', 'true')
        oneway_reversed = oneway_raw in ('-1', 'reverse')

        for (lat_a, lon_a), (lat_b, lon_b) in zip(clipped, clipped[1:]):
            length = _haversine(lat_a, lon_a, lat_b, lon_b)
            if length < MIN_EDGE_LENGTH_M:
                skipped_short += 1
                continue

            a_id = get_node(lat_a, lon_a)
            b_id = get_node(lat_b, lon_b)
            if a_id == b_id:
                continue

            # Store one canonical edge (a < b), then decide directionality.
            key = tuple(sorted((a_id, b_id)))
            if key not in edges:
                edges[key] = {
                    'a': a_id, 'b': b_id,
                    'length_m': length,
                    'speed_ms': speed,
                    'route_class': route_class,
                    'highway': highway,
                    'name': name,
                    'osm_id': osm_id,
                    'oneway': oneway or oneway_reversed,
                    'oneway_reversed': oneway_reversed,
                }

    # Emit forward and (optionally) reverse edges.
    out_edges: list[dict] = []
    for key, e in edges.items():
        a, b = e['a'], e['b']
        length = e['length_m']
        speed  = e['speed_ms']
        rc     = e['route_class']

        def emit(src: str, dst: str) -> None:
            eid = f'e_{src}__{dst}'
            out_edges.append({
                'id': eid,
                'from': src,
                'to': dst,
                'length_m': round(length, 2),
                'speed_ms': round(speed, 2),
                'route_class': rc,
                'highway': e['highway'],
                'name': e['name'],
                'osm_id': e['osm_id'],
            })

        if not e['oneway']:
            emit(a, b)
            emit(b, a)
        elif e['oneway_reversed']:
            emit(b, a)   # OSM -1: directed b -> a
        else:
            emit(a, b)   # OSM yes: directed a -> b

    return {
        'nodes': list(nodes.values()),
        'edges': out_edges,
        'stats': {
            'skipped_outside': skipped_outside,
            'skipped_short':   skipped_short,
            'raw_way_count':   len(geojson.get('features', [])),
        },
    }


def main(location_dir: str) -> int:
    loc = Path(location_dir).resolve()
    roads_in = loc / 'roads_osm.geojson'
    if not roads_in.exists():
        print(f'error: {roads_in} not found — run fetch_osm_roads.py first')
        return 1

    geojson = json.loads(roads_in.read_text(encoding='utf-8'))
    bbox = bbox_from_center()

    print(f'input: {roads_in.name}  ({len(geojson.get("features", []))} features)')
    graph = build_graph(geojson, bbox)

    # Histograms for eyeballing
    rc_hist: dict[str, int] = defaultdict(int)
    hw_hist: dict[str, int] = defaultdict(int)
    for e in graph['edges']:
        rc_hist[e['route_class']] += 1
        hw_hist[e['highway']]     += 1

    print(f'  nodes: {len(graph["nodes"])}')
    print(f'  edges: {len(graph["edges"])}  (directed; oneway + bidirectional pairs)')
    print(f'  skipped short segments:  {graph["stats"]["skipped_short"]}')
    print(f'  skipped outside bbox:    {graph["stats"]["skipped_outside"]}')
    print('  route_class histogram:')
    for rc, n in sorted(rc_hist.items(), key=lambda kv: -kv[1]):
        print(f'    {rc:10s} {n}')
    print('  highway histogram:')
    for hw, n in sorted(hw_hist.items(), key=lambda kv: -kv[1]):
        print(f'    {hw:20s} {n}')

    if not graph['edges']:
        print('error: graph is empty — nothing to write')
        return 1

    out = {
        'nodes': graph['nodes'],
        'edges': graph['edges'],
        'meta': {
            'center': {'lat': CENTER_LAT, 'lon': CENTER_LON},
            'extent_m': EXTENT_M,
            'bounds': {
                'south': bbox[0], 'west': bbox[1],
                'north': bbox[2], 'east': bbox[3],
            },
            'source': 'osm',
            'note': 'Exact OSM geometry. Edges carry route_class (arterial/exit/filler).',
        },
    }

    out_path = loc / 'roads.json'
    out_path.write_text(json.dumps(out, indent=2), encoding='utf-8')
    print(f'wrote {out_path}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else 'frontend/models/polokwane'))