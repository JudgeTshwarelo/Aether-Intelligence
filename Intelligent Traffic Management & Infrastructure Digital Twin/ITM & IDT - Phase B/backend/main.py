# backend/main.py
# ---------------------------------------------------------------------------
# AETHER TRAFFIC CONGESTION — backend.
#
# The backend's job is intelligence, not geometry. The frontend owns
# visualisation. This file:
#
#   • loads the ground-truth road graph (roads.json) and signals (signals.json)
#   • boots the congestion model with a gradual 60-second congestion buildup
#   • exposes HTTP endpoints for querying congestion, ranking routes, and
#     advancing simulated time (which drives signal phases)
#   • streams state over WebSocket so the frontend can render live lamp
#     colours and congestion values without polling
#
# Static files (`/static/*`) are served from the frontend directory.
# ---------------------------------------------------------------------------

from __future__ import annotations

import asyncio
import json
import math
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from backend.geo.road_network              import RoadNetwork
from backend.geo.signals                   import SignalSystem
from backend.intelligence.congestion       import CongestionModel
from backend.simulation.traffic            import generate_traffic


# ---------------------------------------------------------------------------
# App
# ---------------------------------------------------------------------------
app = FastAPI(title='AETHER Traffic Congestion', version='3.0.0')

app.add_middleware(
    CORSMiddleware,
    allow_origins=['*'],
    allow_credentials=True,
    allow_methods=['*'],
    allow_headers=['*'],
)


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------
project_root = Path(__file__).resolve().parents[1]
frontend_dir = project_root / 'frontend'

if frontend_dir.exists():
    app.mount('/static', StaticFiles(directory=str(frontend_dir)), name='static')


def _resolve(filename: str) -> Path:
    for base in (frontend_dir, project_root):
        candidate = base / filename
        if candidate.exists():
            return candidate
    return frontend_dir / filename


@app.get('/')
def serve_index() -> FileResponse:
    return FileResponse(_resolve('index.html'))


# ---------------------------------------------------------------------------
# City config
# ---------------------------------------------------------------------------
DEFAULT_CITY = 'polokwane'


def _load_meta(city: str) -> Optional[dict]:
    p = frontend_dir / 'models' / city / 'meta.json'
    try:
        return json.loads(p.read_text(encoding='utf-8'))
    except Exception as exc:
        print(f'[boot] could not read {p}: {exc!r}')
        return None


# ---------------------------------------------------------------------------
# Boot the model
# ---------------------------------------------------------------------------
def _boot_model(city: str) -> tuple[RoadNetwork, SignalSystem, CongestionModel]:
    city_dir = frontend_dir / 'models' / city
    meta     = _load_meta(city)

    graph = RoadNetwork(roads_json_path=city_dir / 'roads.json', meta=meta)
    sigs  = SignalSystem(city_dir / 'signals.json')
    model = CongestionModel(graph, sigs)

    return graph, sigs, model


GRAPH, SIGNALS, CONGESTION = _boot_model(DEFAULT_CITY)
TRAFFIC = generate_traffic(GRAPH, _load_meta(DEFAULT_CITY))


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _node_payload(node_id: str) -> Optional[dict]:
    n = GRAPH.node(node_id)
    if n is None:
        return None
    return {'id': n.id, 'lat': n.lat, 'lon': n.lon}


def _edge_payload(edge_id: str) -> Optional[dict]:
    e = GRAPH.edge(edge_id)
    if e is None:
        return None
    return {
        'id':          e.id,
        'from':        e.from_id,
        'to':          e.to_id,
        'length_m':    round(e.length_m, 2),
        'speed_ms':    round(e.speed_ms, 2),
        'route_class': e.route_class,
        'highway':     e.highway,
        'name':        e.name,
        'congestion':  round(CONGESTION.congestion.get(edge_id, 0.0), 3),
    }


def _resolve_node_ref(payload: dict, lat_key: str = 'lat', lon_key: str = 'lon',
                      id_key: str = 'node_id') -> Optional[str]:
    """
    Accept either {node_id} or {lat, lon} and return a node id.
    Returns None if neither is valid.
    """
    nid = payload.get(id_key)
    if nid and GRAPH.node(nid):
        return nid

    lat = payload.get(lat_key)
    lon = payload.get(lon_key)
    if lat is not None and lon is not None:
        n = GRAPH.nearest_node(float(lat), float(lon))
        return n.id if n else None

    return None


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------
@app.get('/api/health')
def health() -> Dict[str, Any]:
    return {
        'status':       'ok',
        'name':         'AETHER Traffic Congestion',
        'version':      '3.0.0',
        'city':         DEFAULT_CITY,
        'nodes':        len(GRAPH.nodes),
        'edges':        len(GRAPH.edges),
        'signals':      SIGNALS.count(),
        'sim_time_s':   round(CONGESTION.time, 1),
    }


# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------
@app.get('/api/network')
def network() -> Dict[str, Any]:
    rc_counts: Dict[str, int] = {}
    for e in GRAPH.edges.values():
        rc_counts[e.route_class] = rc_counts.get(e.route_class, 0) + 1

    return {
        'nodes':           len(GRAPH.nodes),
        'edges':           len(GRAPH.edges),
        'route_classes':   rc_counts,
        'boundary_nodes':  len(CONGESTION._boundary_nodes),
        'source':          GRAPH.source,
    }


@app.get('/api/traffic')
def traffic() -> Dict[str, Any]:
    return TRAFFIC


@app.get('/api/nodes')
def nodes(limit: int = 500, offset: int = 0) -> Dict[str, Any]:
    items = list(GRAPH.nodes.values())
    slice_ = items[offset:offset + limit]
    return {
        'total':  len(items),
        'offset': offset,
        'limit':  limit,
        'nodes':  [{'id': n.id, 'lat': n.lat, 'lon': n.lon} for n in slice_],
    }


@app.get('/api/edges')
def edges(limit: int = 500, offset: int = 0,
          route_class: Optional[str] = None) -> Dict[str, Any]:
    items = list(GRAPH.edges.keys())
    if route_class:
        items = [eid for eid in items if GRAPH.edge(eid).route_class == route_class]
    slice_ = items[offset:offset + limit]
    return {
        'total':   len(items),
        'offset':  offset,
        'limit':   limit,
        'edges':   [_edge_payload(eid) for eid in slice_ if GRAPH.edge(eid)],
    }


# ---------------------------------------------------------------------------
# Signals
# ---------------------------------------------------------------------------
@app.get('/api/signals')
def signals_list() -> Dict[str, Any]:
    states = SIGNALS.snapshot_states(CONGESTION.time)
    return {
        'time_s':  round(CONGESTION.time, 1),
        'count':   len(states),
        'signals': states,
        'approaches': SIGNALS.snapshot_approach_states(CONGESTION.time, GRAPH),
    }


@app.get('/api/signals/{signal_id}')
def signal_detail(signal_id: str) -> Dict[str, Any]:
    sig = SIGNALS.signals_by_id.get(signal_id)
    if sig is None:
        raise HTTPException(status_code=404, detail='signal not found')
    return {
        'id':         sig.id,
        'node_id':    sig.node_id,
        'lat':        sig.lat,
        'lon':        sig.lon,
        'cycle_s':    sig.cycle_s,
        'offset_s':   sig.offset_s,
        'phases':     sig.phases,
        'state':      sig.state_at(CONGESTION.time),
    }


# ---------------------------------------------------------------------------
# Congestion
# ---------------------------------------------------------------------------
@app.get('/api/congestion')
def congestion_snapshot(limit: int = 500, offset: int = 0) -> Dict[str, Any]:
    snap = CONGESTION.snapshot()
    items = list(CONGESTION.congestion.items())[offset:offset + limit]
    return {
        'summary': snap,
        'offset':  offset,
        'limit':   limit,
        'edges':   [{'id': eid, 'congestion': round(v, 3)} for eid, v in items],
    }


@app.post('/api/congestion/reset')
def congestion_reset() -> Dict[str, Any]:
    CONGESTION.reset_to_initial()
    return {'status': 'reset', 'snapshot': CONGESTION.snapshot()}


@app.post('/api/congestion/set')
def congestion_set(payload: Dict[str, Any]) -> Dict[str, Any]:
    eid = payload.get('edge_id')
    if not eid or eid not in GRAPH.edges:
        raise HTTPException(status_code=400, detail='unknown edge_id')
    CONGESTION.set_congestion(eid, float(payload.get('congestion', 0.0)))
    return {'status': 'ok', 'edge_id': eid,
            'congestion': round(CONGESTION.congestion[eid], 3)}


@app.post('/api/congestion/apply')
def congestion_apply(payload: Dict[str, Any]) -> Dict[str, Any]:
    path = payload.get('edge_path') or []
    delta = float(payload.get('delta', 0.0))
    if not path:
        raise HTTPException(status_code=400, detail='edge_path required')
    CONGESTION.apply_congestion(path, delta)
    return {'status': 'ok', 'edges_updated': len(path), 'delta': delta}


# ---------------------------------------------------------------------------
# Sim time
# ---------------------------------------------------------------------------
@app.post('/api/sim/advance')
def sim_advance(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    dt = float((payload or {}).get('dt', 1.0))
    dt = max(0.0, min(60.0, dt))
    CONGESTION.advance_time(dt)
    return {'status': 'ok', 'time_s': round(CONGESTION.time, 1)}


# ---------------------------------------------------------------------------
# Route ranking
# ---------------------------------------------------------------------------
def _route_payload(r) -> Dict[str, Any]:
    return {
        'node_path':            r.node_path,
        'edge_path':            r.edge_path,
        'total_cost_s':         round(r.total_cost_s, 1),
        'total_length_m':       round(r.total_length_m, 1),
        'exit_edges_traversed': getattr(r, 'exit_edges_traversed',
                                        getattr(r, 'exit_edge_count', 0)),
        'signal_count':         r.signal_count,
        'nodes': [
            _node_payload(nid) for nid in r.node_path
        ],
    }


@app.get('/api/route')
def route_shortest(origin_id: Optional[str] = None,
                   destination_id: Optional[str] = None,
                   origin_lat: Optional[float] = None,
                   origin_lon: Optional[float] = None,
                   destination_lat: Optional[float] = None,
                   destination_lon: Optional[float] = None) -> Dict[str, Any]:
    """
    Shortest route between two points. Accepts either node ids or lat/lon
    for each endpoint.
    """
    o = _resolve_node_ref({
        'node_id': origin_id, 'lat': origin_lat, 'lon': origin_lon,
    })
    d = _resolve_node_ref({
        'node_id': destination_id,
        'lat': destination_lat, 'lon': destination_lon,
    })
    if o is None or d is None:
        raise HTTPException(status_code=400,
                            detail='origin and destination required (id or lat/lon)')
    r = CONGESTION.shortest_route(o, d)
    if r is None:
        raise HTTPException(status_code=404, detail='no route found')
    return {'origin': o, 'destination': d, 'route': _route_payload(r)}


@app.get('/api/routes')
def routes_ranked(origin_id: Optional[str] = None,
                  destination_id: Optional[str] = None,
                  origin_lat: Optional[float] = None,
                  origin_lon: Optional[float] = None,
                  destination_lat: Optional[float] = None,
                  destination_lon: Optional[float] = None,
                  k: int = 5) -> Dict[str, Any]:
    o = _resolve_node_ref({
        'node_id': origin_id, 'lat': origin_lat, 'lon': origin_lon,
    })
    d = _resolve_node_ref({
        'node_id': destination_id,
        'lat': destination_lat, 'lon': destination_lon,
    })
    if o is None or d is None:
        raise HTTPException(status_code=400,
                            detail='origin and destination required (id or lat/lon)')
    k = max(1, min(10, k))
    routes = CONGESTION.rank_routes(o, d, k=k)
    return {
        'origin':      o,
        'destination': d,
        'routes':      [_route_payload(r) for r in routes],
    }


@app.get('/api/relief')
def relief_routes(origin_id: Optional[str] = None,
                  origin_lat: Optional[float] = None,
                  origin_lon: Optional[float] = None,
                  k: int = 5) -> Dict[str, Any]:
    """
    Rank relief routes from a point to the nearest boundary nodes —
    i.e. the ways out of the city.
    """
    o = _resolve_node_ref({
        'node_id': origin_id, 'lat': origin_lat, 'lon': origin_lon,
    })
    if o is None:
        raise HTTPException(status_code=400,
                            detail='origin required (id or lat/lon)')
    k = max(1, min(10, k))
    routes = CONGESTION.rank_relief_routes(o, k=k)
    return {
        'origin':         o,
        'boundary_count': len(CONGESTION._boundary_nodes),
        'routes':         [_route_payload(r) for r in routes],
    }


# ---------------------------------------------------------------------------
# WebSocket
# ---------------------------------------------------------------------------
_clients: List[WebSocket] = []


async def _broadcast(payload: Dict[str, Any]) -> None:
    dead = []
    for ws in _clients:
        try:
            await ws.send_json(payload)
        except Exception:
            dead.append(ws)
    for ws in dead:
        if ws in _clients:
            _clients.remove(ws)


def _sanitize_float(v: Any, default: float = 0.0) -> float:
    """Return v as a finite float. Handles NaN, Infinity, None, str."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return f


def _state_frame() -> Dict[str, Any]:
    """
    Build the frame sent to WebSocket clients. Every numeric field is
    sanitized to a finite float — NaN/Infinity break ws.send_json silently
    and close the socket with code 1006.
    """
    summary = CONGESTION.snapshot()
    summary = {k: (_sanitize_float(v) if isinstance(v, (int, float)) else v)
               for k, v in summary.items()}

    signals_out = []
    for s in SIGNALS.snapshot_states(CONGESTION.time):
        signals_out.append({
            'id':      str(s.get('id', '')),
            'node_id': str(s.get('node_id', '')),
            'state':   str(s.get('state', 'red')),
        })

    return {
        'type': 'state',
        'time_s': _sanitize_float(CONGESTION.time),
        'signals': signals_out,
        'signal_approaches': SIGNALS.snapshot_approach_states(
            CONGESTION.time, GRAPH
        ),
        'summary': summary,
        'congestion_by_edge': {
            eid: _sanitize_float(v)
            for eid, v in CONGESTION.congestion.items()
        },
    }


@app.websocket('/ws')
async def websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    _clients.append(ws)

    try:
        await ws.send_json({
            'type':    'connected',
            'message': 'AETHER Traffic Congestion connected',
            'time_s':  _sanitize_float(CONGESTION.time),
            'network': {
                'nodes':          len(GRAPH.nodes),
                'edges':          len(GRAPH.edges),
                'signals':        SIGNALS.count(),
                'boundary_nodes': len(CONGESTION._boundary_nodes),
            },
        })
        await ws.send_json(_state_frame())
    except Exception as exc:
        print(f'[ws] handshake failed: {exc!r}')
        if ws in _clients:
            _clients.remove(ws)
        return

    try:
        while True:
            try:
                payload = await asyncio.wait_for(ws.receive_text(), timeout=1.0)
            except asyncio.TimeoutError:
                # No client message within 1 s — advance sim and push state.
                try:
                    CONGESTION.advance_time(1.0)
                    await ws.send_json(_state_frame())
                except Exception as exc:
                    print(f'[ws] state send failed: {exc!r}')
                    break
                continue

            try:
                data = json.loads(payload)
            except Exception:
                continue

            cmd = data.get('cmd') if isinstance(data, dict) else None
            try:
                if cmd == 'advance':
                    CONGESTION.advance_time(_sanitize_float(data.get('dt', 1.0)))
                    await ws.send_json(_state_frame())
                elif cmd == 'reset':
                    CONGESTION.reset_to_initial()
                    await ws.send_json(_state_frame())
                elif cmd == 'set':
                    eid = data.get('edge_id')
                    if eid and eid in GRAPH.edges:
                        CONGESTION.set_congestion(eid, _sanitize_float(data.get('congestion', 0.0)))
                    await ws.send_json(_state_frame())
                elif cmd == 'ping':
                    await ws.send_json({'type': 'pong', 'time_s': _sanitize_float(CONGESTION.time)})
            except Exception as exc:
                print(f'[ws] command {cmd!r} failed: {exc!r}')

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        print(f'[ws] loop error: {exc!r}')
    finally:
        if ws in _clients:
            _clients.remove(ws)
        print('[ws] client disconnected')



# ---------------------------------------------------------------------------
# Catch-all — serve frontend files, fall back to the dashboard
# ---------------------------------------------------------------------------
@app.get('/{path:path}')
def catch_all(path: str):
    if path.startswith(('api/', 'ws', 'static/')):
        raise HTTPException(status_code=404, detail='not found')

    for base in (frontend_dir, project_root):
        candidate = base / path
        if candidate.is_file():
            return FileResponse(candidate)

    return FileResponse(_resolve('index.html'))