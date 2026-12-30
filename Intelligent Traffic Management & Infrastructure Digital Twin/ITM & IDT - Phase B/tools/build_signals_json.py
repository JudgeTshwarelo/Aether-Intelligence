# tools/build_signals_json.py
# ---------------------------------------------------------------------------
# Path A, step 3: turn signals_osm.geojson into signals.json — the traffic-
# light layer the backend (and later the frontend) reads.
#
# What it does:
#   1. Load signals_osm.geojson (73 raw OSM nodes for Polokwane).
#   2. Load roads.json (the graph File 2 produced).
#   3. Snap each signal to its nearest graph node, within a tolerance.
#      - If two signals snap to the same node, keep the one with lower
#        distance and warn — this is almost always an OSM import artefact,
#        not a real double signal on one post.
#      - If a signal is farther than SNAP_TOLERANCE_M from any node, drop it
#        with a warning. Better to have 70 well-placed signals than 73 with
#        three floating in a parking lot.
#   4. Attach a fixed-cycle phase plan per signal. OSM has no timing data,
#      so the plan is a *template* scaled by the approach road's class:
#        arterial   -> 60 s cycle, 30 s green / 3 s amber / 27 s red
#        filler     -> 40 s cycle, 15 s green / 3 s amber / 22 s red
#      Two signals at the same node inherit the same plan (so the frontend
#      renders them synchronised — realistic for a single intersection).
#   5. Emit signals.json:
#        [{ id, node_id, lat, lon, cycle_s, phases: [{state, duration_s}] }]
#      plus a top-level meta block.
#
# Run:
#   python tools/build_signals_json.py frontend/models/polokwane
# ---------------------------------------------------------------------------

from __future__ import annotations

import json
import math
import sys
from collections import defaultdict
from pathlib import Path

METRES_PER_DEG_LAT = 110540.0
def metres_per_deg_lon(lat_deg: float) -> float:
    return 111320.0 * math.cos(math.radians(lat_deg))

# A signal more than this far from any graph node is dropped. 25 m is about
# the width of a four-lane road plus pavement — a signal pole on the far
# corner of an intersection is still within this of the centreline node.
SNAP_TOLERANCE_M = 25.0

# Phase plans by approach road class. `state` is what the frontend lamp uses:
# 'green' / 'amber' / 'red'. `duration_s` is how long that state holds.
PHASE_PLANS = {
    'arterial': [
        {'state': 'red',   'duration_s': 22},   # start red — off-phase
        {'state': 'green', 'duration_s': 35},   # long green for arterials
        {'state': 'amber', 'duration_s':  3},
    ],
    'filler': [
        {'state': 'red',   'duration_s': 25},
        {'state': 'green', 'duration_s': 12},
        {'state': 'amber', 'duration_s':  3},
    ],
}

# If the node carries multiple edges with different classes, prefer the
# highest class for the signal timing. This matches how a real intersection
# is timed: the arterial gets the longer green.
CLASS_RANK = {'exit': 3, 'arterial': 2, 'filler': 1}


def _haversine(lat1, lon1, lat2, lon2) -> float:
    R = 6371000.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (math.sin(d_lat / 2) ** 2
         + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2))
         * math.sin(d_lon / 2) ** 2)
    return 2 * R * math.asin(min(1.0, math.sqrt(a)))


def build_node_index(roads: dict) -> tuple[dict, dict]:
    """
    Return:
      nodes_by_id     : node_id -> {lat, lon}
      class_by_node   : node_id -> best route_class among incident edges
    """
    nodes_by_id = {n['id']: n for n in roads['nodes']}

    class_by_node: dict[str, str] = defaultdict(lambda: 'filler')
    for e in roads['edges']:
        rc = e.get('route_class', 'filler')
        for nid in (e['from'], e['to']):
            if CLASS_RANK[rc] > CLASS_RANK[class_by_node[nid]]:
                class_by_node[nid] = rc

    return nodes_by_id, class_by_node


def nearest_node(nodes: list[dict], lat: float, lon: float) -> tuple[str, float]:
    """Brute-force nearest. 1393 nodes x 73 signals is 100k comparisons — fine."""
    best_id = None
    best_d = float('inf')
    for n in nodes:
        d = _haversine(lat, lon, n['lat'], n['lon'])
        if d < best_d:
            best_d = d
            best_id = n['id']
    return best_id, best_d


def main(location_dir: str) -> int:
    loc = Path(location_dir).resolve()
    signals_in = loc / 'signals_osm.geojson'
    roads_in   = loc / 'roads.json'

    if not signals_in.exists():
        print(f'error: {signals_in} not found — run fetch_osm_roads.py first')
        return 1
    if not roads_in.exists():
        print(f'error: {roads_in} not found — run build_roads_json.py first')
        return 1

    signals_geojson = json.loads(signals_in.read_text(encoding='utf-8'))
    roads           = json.loads(roads_in.read_text(encoding='utf-8'))

    nodes_by_id, class_by_node = build_node_index(roads)
    node_list = list(nodes_by_id.values())
    print(f'roads.json: {len(nodes_by_id)} nodes, {len(roads["edges"])} edges')
    print(f'signals_osm.geojson: {len(signals_geojson.get("features", []))} raw signals')

    # node_id -> chosen signal record (only one per node, by best distance)
    per_node: dict[str, dict] = {}
    dropped_far: list[tuple[int, float]] = []
    duplicate_at_node = 0

    for feature in signals_geojson.get('features', []):
        geom = feature.get('geometry') or {}
        if geom.get('type') != 'Point':
            continue
        coords = geom.get('coordinates') or []
        if len(coords) < 2:
            continue
        lon, lat = coords[0], coords[1]
        osm_id = (feature.get('properties') or {}).get('osm_id')

        nid, dist = nearest_node(node_list, lat, lon)
        if nid is None or dist > SNAP_TOLERANCE_M:
            dropped_far.append((osm_id, dist))
            continue

        existing = per_node.get(nid)
        if existing is not None:
            duplicate_at_node += 1
            if dist < existing['_dist']:
                per_node[nid] = {
                    'node_id': nid, 'lat': lat, 'lon': lon,
                    'osm_id': osm_id, '_dist': dist,
                }
            continue

        per_node[nid] = {
            'node_id': nid, 'lat': lat, 'lon': lon,
            'osm_id': osm_id, '_dist': dist,
        }

    print(f'  snapped: {len(per_node)} unique nodes')
    print(f'  duplicate snaps collapsed: {duplicate_at_node}')
    print(f'  dropped (>{SNAP_TOLERANCE_M:.0f} m from any node): {len(dropped_far)}')
    for osm_id, d in dropped_far[:5]:
        print(f'    osm_id={osm_id}  nearest node was {d:.1f} m away')
    if len(dropped_far) > 5:
        print(f'    ... and {len(dropped_far)-5} more')

    # Emit signals with a phase plan derived from the node's road class.
    signals_out: list[dict] = []
    plan_hist: dict[str, int] = defaultdict(int)
    for nid, rec in per_node.items():
        rc = class_by_node.get(nid, 'filler')
        # Exit and arterial share the arterial plan — an exit road IS an
        # arterial that happens to leave the tile, so it gets arterial timing.
        plan_key = 'arterial' if rc in ('exit', 'arterial') else 'filler'
        phases = PHASE_PLANS[plan_key]
        cycle_s = sum(p['duration_s'] for p in phases)
        plan_hist[plan_key] += 1

        signals_out.append({
            'id':       f'sig_{nid}',
            'node_id':  nid,
            'lat':      rec['lat'],
            'lon':      rec['lon'],
            'osm_id':   rec['osm_id'],
            'cycle_s':  cycle_s,
            'phases':   phases,
        })

    if not signals_out:
        print('WARNING: no signals survived snapping. '
              'The frontend will have no traffic lights to render.')
        print('Check that roads.json and signals_osm.geojson cover the same area.')

    # Sanity: exit routes are thin. Remind the user *now* so it isn't
    # forgotten when the backend starts ranking relief routes.
    exit_count = sum(1 for e in roads['edges'] if e.get('route_class') == 'exit')
    if exit_count < 50:
        print()
        print(f'NOTE: roads.json has only {exit_count} exit edges.')
        print('      This is low for route-ranking. Consider widening')
        print('      MARGIN_FACTOR in fetch_osm_roads.py and build_roads_json.py')
        print('      to 1.20 and re-running both. Signals are unaffected —')
        print('      they are snapped to node ids, which will still exist.')

    out = {
        'signals': signals_out,
        'meta': {
            'count':            len(signals_out),
            'snap_tolerance_m': SNAP_TOLERANCE_M,
            'source':           'osm (traffic_signals nodes)',
            'note':             (
                'Phase timing is a template scaled by road class; '
                'OSM carries signal locations but not signal plans.'
            ),
        },
    }

    out_path = loc / 'signals.json'
    out_path.write_text(json.dumps(out, indent=2), encoding='utf-8')
    print(f'wrote {out_path}')

    print('  phase plan histogram:')
    for k, n in plan_hist.items():
        print(f'    {k:10s} {n}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else 'frontend/models/polokwane'))