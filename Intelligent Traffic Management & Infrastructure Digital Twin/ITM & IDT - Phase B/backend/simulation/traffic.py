"""Randomized starting traffic for the road network."""

from __future__ import annotations

import random
from typing import Any, Dict, Optional

from backend.geo.road_network import RoadNetwork


TRAFFIC_SPEED_MS = 30.0 / 3.6
BOUNDARY_TOLERANCE_DEGREES = 0.00005
TRAFFIC_CAR_COUNT = 1000
GLB_CAR_COUNT = 5
MIN_CAR_SPACING_M = 6.4
INITIAL_CAR_COUNT = 50
GRIDLOCK_BUILDUP_SECONDS = 60.0


def generate_traffic(graph: RoadNetwork, meta: Optional[dict]) -> Dict[str, Any]:
    """Create a persistent arterial gridlock with five separate GLB cars."""
    nodes = list(graph.nodes.values())
    if not nodes or not graph.edges:
        return {
            'cars': [],
            'pending_cars': [],
            'entry_edge_ids': [],
            'exit_edge_ids': [],
            'speed_ms': TRAFFIC_SPEED_MS,
            'lightweight': True,
            'stay_on_arterial': True,
            'gridlock': False,
            'gridlock_duration_s': GRIDLOCK_BUILDUP_SECONDS,
            'glb_count': 0,
        }

    bounds = (meta or {}).get('bounds') or {}
    if all(key in bounds for key in ('north', 'south', 'east', 'west')):
        north, south, east, west = (
            float(bounds['north']),
            float(bounds['south']),
            float(bounds['east']),
            float(bounds['west']),
        )
    else:
        north = max(node.lat for node in nodes)
        south = min(node.lat for node in nodes)
        east = max(node.lon for node in nodes)
        west = min(node.lon for node in nodes)

    def on_boundary(node_id: str) -> bool:
        node = graph.nodes[node_id]
        tolerance = BOUNDARY_TOLERANCE_DEGREES
        return (
            abs(node.lat - north) <= tolerance
            or abs(node.lat - south) <= tolerance
            or abs(node.lon - east) <= tolerance
            or abs(node.lon - west) <= tolerance
        )

    entry_edge_ids = [
        edge.id for edge in graph.edges.values()
        if edge.route_class == 'exit' and on_boundary(edge.from_id)
    ]
    exit_edge_ids = [
        edge.id for edge in graph.edges.values()
        if edge.route_class == 'exit' and on_boundary(edge.to_id)
    ]

    arterial_edges = [
        edge for edge in graph.edges.values()
        if edge.route_class == 'arterial'
    ]
    traffic_edges = arterial_edges or list(graph.edges.values())
    segments = {}
    for edge in traffic_edges:
        key = tuple(sorted((edge.from_id, edge.to_id)))
        segments.setdefault(key, []).append(edge)
    candidates = []
    for segment_edges in segments.values():
        longest = max(edge.length_m for edge in segment_edges)
        longest_edges = [
            edge for edge in segment_edges
            if edge.length_m == longest
        ]
        candidates.append(random.choice(longest_edges))
    random.shuffle(candidates)
    glb_edges = candidates[:min(GLB_CAR_COUNT, len(candidates))]
    glb_models = list(range(len(glb_edges)))
    random.shuffle(glb_models)
    cars_by_edge = {}
    for edge, model_index in zip(glb_edges, glb_models):
        cars_by_edge[edge.id] = {
            'id': '',
            'edge_id': edge.id,
            'position': random.uniform(0.3, 0.7),
            'speed_ms': TRAFFIC_SPEED_MS,
            'model_index': model_index,
        }

    glb_edge_ids = {edge.id for edge in glb_edges}
    for edge in candidates:
        if edge.id not in glb_edge_ids:
            cars_by_edge[edge.id] = {
                'id': '',
                'edge_id': edge.id,
                'position': random.uniform(0.35, 0.65),
                'speed_ms': TRAFFIC_SPEED_MS,
            }

    extra_candidates = [
        edge for edge in candidates
        if edge.id not in glb_edge_ids
        and edge.length_m >= 2 * MIN_CAR_SPACING_M
    ]
    extra_count = min(
        max(0, TRAFFIC_CAR_COUNT - len(cars_by_edge)),
        len(extra_candidates),
    )
    for edge in random.sample(extra_candidates, extra_count):
        front_position = 0.82
        cars_by_edge[edge.id]['position'] = front_position
        cars_by_edge[edge.id + ':queue'] = {
            'id': '',
            'edge_id': edge.id,
            'position': front_position - MIN_CAR_SPACING_M / edge.length_m,
            'speed_ms': TRAFFIC_SPEED_MS,
        }

    cars = list(cars_by_edge.values())
    for index, car in enumerate(cars):
        car['id'] = f'C-{index}'
    random.shuffle(entry_edge_ids)
    initial_car_count = min(INITIAL_CAR_COUNT, len(cars))

    return {
        'cars': cars[:initial_car_count],
        'pending_cars': cars[initial_car_count:],
        'target_car_count': len(cars),
        'entry_edge_ids': entry_edge_ids,
        'exit_edge_ids': exit_edge_ids,
        'speed_ms': TRAFFIC_SPEED_MS,
        'lightweight': True,
        'stay_on_arterial': True,
        'gridlock': False,
        'gridlock_duration_s': GRIDLOCK_BUILDUP_SECONDS,
        'glb_count': min(GLB_CAR_COUNT, len(cars)),
    }
