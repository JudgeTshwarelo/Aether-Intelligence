# backend/intelligence/congestion.py
# ---------------------------------------------------------------------------
# The congestion engine.
#
# State model:
#   Every edge carries a congestion value in [0, 1]:
#     0.0 = free-flowing (clear road)
#     1.0 = fully jammed (bumper-to-bumper)
#
# At startup, every edge starts at moderate congestion and ramps to a full
# gridlock over the same 60 simulated seconds used by the vehicle buildup.
#
# Cost model:
#   edge_cost(edge, t) =
#       free_flow_time(edge) * congestion_multiplier(edge.congestion)
#     + signal_wait(edge, t)
#
#   free_flow_time = length_m / speed_ms
#   congestion_multiplier = 1 / (1 - 0.85 * congestion)
#     -> at congestion=0:   1.00x (no penalty)
#     -> at congestion=0.5: 1.74x (moderate)
#     -> at congestion=1.0: 6.67x (near total jam)
#
#   The 0.85 cap means even a fully jammed road still moves at ~15% of
#   free-flow speed rather than 0%. That matches reality: gridlock slows
#   traffic but it doesn't literally stop forever.
#
# Exit route preference:
#   When ranking relief routes, edges with route_class='exit' get a cost
#   discount (default 0.85x) so the model prefers routes that lead OUT
#   of the city — which is the whole point of the exercise. Arterials
#   get a milder discount (0.95x), filler gets 1.0x (no preference).
#
# The engine does not move cars. It ranks routes based on the current
# congestion field. If you want to "assign traffic to a route", you call
# apply_congestion(path, delta) to update the field and re-rank.
# ---------------------------------------------------------------------------

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Tuple


# ---------------------------------------------------------------------------
# Tunables
# ---------------------------------------------------------------------------
CONGESTION_SPEED_FACTOR = 0.85   # at congestion=1.0, speed drops to 15% of free-flow
EXIT_CLASS_DISCOUNT     = 0.65   # exit edges are 15% cheaper when ranking relief
ARTERIAL_CLASS_DISCOUNT = 0.80   # arterials are 5% cheaper
FILLER_CLASS_DISCOUNT   = 1.00   # no discount

# Congestion applied to every edge at construction and after reset.
INITIAL_CONGESTION = 0.5
MAX_CONGESTION = 1.0
CONGESTION_BUILDUP_SECONDS = 60.0

# Maximum number of alternative routes to enumerate in rank_routes().
# Above this, k-shortest-paths gets expensive; you almost never need >8.
MAX_ALTERNATIVE_ROUTES = 6


# ---------------------------------------------------------------------------
# Route record
# ---------------------------------------------------------------------------
@dataclass
class Route:
    """One ranked route from origin to destination."""
    node_path:     List[str]           # ordered node ids
    edge_path:     List[str]           # ordered edge ids
    total_cost_s:  float               # weighted cost in seconds
    total_length_m: float
    exit_edge_count: int               # how many edges are route_class='exit'
    signal_count:  int                 # how many signalised nodes on the path

    def to_dict(self) -> dict:
        return {
            'node_path':        self.node_path,
            'edge_path':        self.edge_path,
            'total_cost_s':     round(self.total_cost_s, 1),
            'total_length_m':   round(self.total_length_m, 1),
            'exit_edge_count':  self.exit_edge_count,
            'signal_count':     self.signal_count,
        }


# ---------------------------------------------------------------------------
# CongestionModel
# ---------------------------------------------------------------------------
class CongestionModel:
    """
    Wraps a RoadNetwork + SignalSystem, holds per-edge congestion, and
    answers routing queries.
    """

    def __init__(self, graph, signal_system) -> None:
        """
        graph          : RoadNetwork (backend/geo/road_network.py)
        signal_system  : SignalSystem (backend/geo/signals.py), may be None
        """
        self.graph = graph
        self.signals = signal_system

        # edge_id -> congestion in [0, 1]
        self.congestion: Dict[str, float] = {
            eid: INITIAL_CONGESTION for eid in graph.edges
        }

        # Sim time (seconds). Advanced by the caller; used for signal state.
        self.time: float = 0.0

        # Cache of boundary node ids, computed once.
        self._boundary_nodes: List[str] = self._find_boundary_nodes()

        # Per-class discount lookup.
        self._class_discount = {
            'exit':     EXIT_CLASS_DISCOUNT,
            'arterial': ARTERIAL_CLASS_DISCOUNT,
            'filler':   FILLER_CLASS_DISCOUNT,
        }

        print(
            f'[congestion] {len(graph.edges)} edges initialised at '
            f'congestion={INITIAL_CONGESTION:.2f} '
            f'(boundary nodes: {len(self._boundary_nodes)})'
        )

    # ===================================================================
    # State manipulation
    # ===================================================================

    def set_congestion(self, edge_id: str, value: float) -> None:
        """Set a single edge's congestion. Value is clamped to [0, 1]."""
        if edge_id in self.congestion:
            self.congestion[edge_id] = max(0.0, min(1.0, float(value)))

    def apply_congestion(self, edge_path: List[str], delta: float) -> None:
        """
        Add `delta` to every edge on the path. Negative delta relieves
        congestion (e.g. after routing traffic away), positive delta
        worsens it (after assigning cars to the route).

        This is how the model "learns": route some traffic down a path,
        the path gets more congested, the next call to rank_routes will
        weight that path higher and pick a different one.
        """
        for eid in edge_path:
            cur = self.congestion.get(eid, 0.0)
            self.congestion[eid] = max(0.0, min(1.0, cur + delta))

    def reset_to_initial(self) -> None:
        """Restart the congestion buildup from its moderate initial state."""
        self.time = 0.0
        for eid in self.congestion:
            self.congestion[eid] = INITIAL_CONGESTION

    def advance_time(self, dt: float) -> None:
        """Advance signal time and ramp congestion to full over 60 seconds."""
        self.time += max(0.0, dt)
        progress = min(1.0, self.time / CONGESTION_BUILDUP_SECONDS)
        value = INITIAL_CONGESTION + (
            MAX_CONGESTION - INITIAL_CONGESTION
        ) * progress
        for eid in self.congestion:
            self.congestion[eid] = value

    # ===================================================================
    # Cost functions
    # ===================================================================

    def edge_cost(self, edge_id: str, t: Optional[float] = None) -> float:
        """
        Weighted cost of traversing one edge, in seconds.
        Lower is better. Includes signal wait at the edge's destination.
        """
        edge = self.graph.edge(edge_id)
        if edge is None:
            return float('inf')

        t = self.time if t is None else t

        speed = max(1.0, edge.speed_ms)
        free_time = edge.length_m / speed

        cong = self.congestion.get(edge_id, 0.0)
        # Multiplier: 1.0 at cong=0, 1/(1-0.85) ≈ 6.67 at cong=1
        cong_mult = 1.0 / max(0.05, 1.0 - CONGESTION_SPEED_FACTOR * cong)

        base_cost = free_time * cong_mult

        # Signal wait at the *destination* node of this edge.
        if self.signals is not None:
            base_cost += self.signals.approach_delay(edge_id, t, self.graph)

        return base_cost

    def edge_cost_relief(self, edge_id: str, t: Optional[float] = None) -> float:
        """
        Same as edge_cost, but applies the route_class discount.
        Used only by rank_relief_routes — the model should prefer exit and
        arterial edges when planning a way out of the city.
        """
        cost = self.edge_cost(edge_id, t)
        if cost == float('inf'):
            return cost
        edge = self.graph.edge(edge_id)
        if edge is None:
            return cost
        rc = getattr(edge, 'route_class', 'filler') or 'filler'
        discount = self._class_discount.get(rc, 1.0)
        return cost * discount

    # ===================================================================
    # Dijkstra — single shortest path under a given cost function
    # ===================================================================

    def _dijkstra(
        self,
        origin_id: str,
        destination_ids: set,
        cost_fn: Callable[[str], float],
        banned_edges: Optional[set] = None,
    ) -> Optional[Route]:
        """
        Find the least-cost path from origin_id to any node in destination_ids.

        Returns a Route or None if no path exists.
        """
        if origin_id not in self.graph.nodes:
            return None

        banned = banned_edges or set()

        # dist[node] = (cost, prev_node, prev_edge)
        dist: Dict[str, Tuple[float, Optional[str], Optional[str]]] = {
            origin_id: (0.0, None, None)
        }
        pq: List[Tuple[float, str]] = [(0.0, origin_id)]

        while pq:
            cur_cost, cur_node = heapq.heappop(pq)
            if cur_node in destination_ids:
                return self._reconstruct(cur_node, dist)

            if cur_cost > dist[cur_node][0]:
                continue

            for edge_id in self.graph.adjacency.get(cur_node, []):
                if edge_id in banned:
                    continue
                edge = self.graph.edge(edge_id)
                if edge is None:
                    continue
                nxt = edge.to_id
                step_cost = cost_fn(edge_id)
                if step_cost == float('inf'):
                    continue

                new_cost = cur_cost + step_cost
                if nxt not in dist or new_cost < dist[nxt][0]:
                    dist[nxt] = (new_cost, cur_node, edge_id)
                    heapq.heappush(pq, (new_cost, nxt))

        return None

    def _reconstruct(
        self,
        dest_id: str,
        dist: Dict[str, Tuple[float, Optional[str], Optional[str]]],
    ) -> Route:
        """Walk the prev pointers back to the origin and build a Route."""
        node_path: List[str] = []
        edge_path: List[str] = []

        cur = dest_id
        while cur is not None:
            node_path.append(cur)
            _, prev_node, prev_edge = dist[cur]
            if prev_edge is not None:
                edge_path.append(prev_edge)
            cur = prev_node

        node_path.reverse()
        edge_path.reverse()

        total_cost = 0.0
        total_length = 0.0
        exit_count = 0
        signal_count = 0

        for eid in edge_path:
            e = self.graph.edge(eid)
            if e is None:
                continue
            total_length += e.length_m
            total_cost   += self.edge_cost(eid)
            if getattr(e, 'route_class', 'filler') == 'exit':
                exit_count += 1
            if self.signals is not None and self.signals.signal_at_node(e.to_id):
                signal_count += 1

        return Route(
            node_path=node_path,
            edge_path=edge_path,
            total_cost_s=total_cost,
            total_length_m=total_length,
            exit_edge_count=exit_count,
            signal_count=signal_count,
        )

    # ===================================================================
    # Public routing API
    # ===================================================================

    def shortest_route(self, origin_id: str, destination_id: str) -> Optional[Route]:
        """Plain shortest path under current congestion + signal cost."""
        return self._dijkstra(
            origin_id, {destination_id}, self.edge_cost
        )

    def rank_routes(
        self,
        origin_id: str,
        destination_id: str,
        k: int = MAX_ALTERNATIVE_ROUTES,
    ) -> List[Route]:
        """
        Return up to `k` distinct routes from origin to destination, sorted
        by cost ascending.

        Approach: iteratively run Dijkstra, then ban one edge from the
        previous best route and re-run. This is Yen's algorithm reduced to
        a practical approximation — it doesn't guarantee the true k-shortest
        paths, but it produces k meaningfully different alternatives, which
        is what a route ranker needs.
        """
        if origin_id not in self.graph.nodes or destination_id not in self.graph.nodes:
            return []

        routes: List[Route] = []
        banned: set = set()

        for _ in range(k):
            r = self._dijkstra(origin_id, {destination_id}, self.edge_cost, banned)
            if r is None or not r.edge_path:
                break
            routes.append(r)
            # Ban the *middle* edge of the route so the next iteration
            # diverges meaningfully rather than just clipping the last hop.
            if r.edge_path:
                mid = r.edge_path[len(r.edge_path) // 2]
                banned.add(mid)

        routes.sort(key=lambda r: r.total_cost_s)
        return routes

    def rank_relief_routes(
        self,
        origin_id: str,
        k: int = MAX_ALTERNATIVE_ROUTES,
    ) -> List[Route]:
        """
        Rank routes from `origin_id` to the nearest boundary nodes — i.e.
        the ways out of the city. Uses edge_cost_relief so exit and
        arterial edges are preferred.

        This is the method your product actually calls. Given a congested
        point inside the city, it returns the best relief corridors in
        order of projected travel time.
        """
        if not self._boundary_nodes:
            return []
        if origin_id not in self.graph.nodes:
            return []

        # Collect candidate routes — one per boundary node, then dedupe.
        # Running Dijkstra once per boundary node is O(B * E log V), which
        # for B ≈ 20 and E ≈ 3000 is fine.
        candidates: List[Route] = []
        for bid in self._boundary_nodes:
            if bid == origin_id:
                continue
            r = self._dijkstra(origin_id, {bid}, self.edge_cost_relief)
            if r is not None and r.edge_path:
                candidates.append(r)

        candidates.sort(key=lambda r: r.total_cost_s)
        return candidates[:k]

    # ===================================================================
    # Boundary node discovery
    # ===================================================================

    def _find_boundary_nodes(self) -> List[str]:
        """
        A node is "boundary" if it's incident to at least one edge tagged
        route_class='exit'. Deduplicated and sorted for determinism.
        """
        seen: set = set()
        for edge in self.graph.edges.values():
            if getattr(edge, 'route_class', 'filler') == 'exit':
                seen.add(edge.from_id)
                seen.add(edge.to_id)
        return sorted(seen)

    # ===================================================================
    # Introspection / serialisation
    # ===================================================================

    def snapshot(self) -> dict:
        """Summary of the current congestion field — for /api/congestion."""
        if not self.congestion:
            return {'edges': 0, 'avg_congestion': 0.0, 'jammed': 0}

        vals = list(self.congestion.values())
        return {
            'edges':          len(vals),
            'avg_congestion': round(sum(vals) / len(vals), 3),
            'jammed':         sum(1 for v in vals if v > 0.85),
            'boundary_nodes': len(self._boundary_nodes),
            'time':           round(self.time, 1),
        }