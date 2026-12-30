# backend/geo/signals.py
# ---------------------------------------------------------------------------
# Runtime loader for signals.json — the traffic-light layer of the network.
#
# signals.json (built by tools/build_signals_json.py) has the shape:
#
#   {
#     "signals": [
#       { "id": "sig_n<...>", "node_id": "...", "lat": ..., "lon": ...,
#         "osm_id": ..., "cycle_s": 60,
#         "phases": [
#           {"state": "green", "duration_s": 30},
#           {"state": "amber", "duration_s":  3},
#           {"state": "red",   "duration_s": 27}
#         ]
#       }, ...
#     ],
#     "meta": { "count": N, "snap_tolerance_m": 25.0, "source": "osm ..." }
#   }
#
# This module converts that into:
#   • signals_by_id      : signal_id  -> Signal
#   • signals_by_node    : node_id    -> Signal  (for "does this intersection have a light?")
#   • phase_offset_s     : signal_id  -> float   (deterministic de-sync across the grid)
#
# The phase offset is important: if every signal starts its cycle at t=0,
# the whole city blinks in unison, and any route's cost is identical whether
# it hits one light or six. Offsetting each signal by a hash of its id makes
# the network behave like a real grid where greens travel in waves.
# ---------------------------------------------------------------------------

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional


# Default phase plan if a signal record is malformed. Matches the arterial
# plan from build_signals_json.py so behaviour is consistent.
FALLBACK_PHASES = [
    {'state': 'green', 'duration_s': 30},
    {'state': 'amber', 'duration_s':  3},
    {'state': 'red',   'duration_s': 27},
]


@dataclass
class Signal:
    id: str
    node_id: str
    lat: float
    lon: float
    osm_id: Optional[int]
    cycle_s: float
    phases: List[dict]           # [{state, duration_s}, ...]
    offset_s: float = 0.0        # deterministic de-sync

    def state_at(self, t: float) -> str:
        """
        Return the lamp colour at absolute sim time `t` (seconds).

        A signal is cyclical; we fold `t` into [0, cycle_s) and walk the
        phase list until the cumulative duration exceeds the folded time.
        """
        if self.cycle_s <= 0 or not self.phases:
            return 'green'
        # Offset shifts this signal's cycle so the grid isn't synchronised.
        tt = (t + self.offset_s) % self.cycle_s
        accum = 0.0
        for phase in self.phases:
            accum += float(phase.get('duration_s', 0.0))
            if tt < accum:
                return phase.get('state', 'green')
        return self.phases[-1].get('state', 'green')

    def seconds_until_next_green(self, t: float) -> float:
        """
        How long until this light turns green (0 if already green).
        Used by the cost model to price the expected wait on approach.
        """
        if self.cycle_s <= 0 or not self.phases:
            return 0.0
        state = self.state_at(t)
        if state == 'green':
            return 0.0

        tt = (t + self.offset_s) % self.cycle_s
        accum = 0.0
        for phase in self.phases:
            dur = float(phase.get('duration_s', 0.0))
            # If we're currently inside this phase, we must survive the rest
            # of it, plus any following phases that aren't green.
            if tt < accum + dur:
                remaining = (accum + dur) - tt
                # Walk forward from the next phase, summing non-green time.
                idx = self.phases.index(phase)
                wait = remaining
                j = (idx + 1) % len(self.phases)
                while self.phases[j].get('state') != 'green':
                    wait += float(self.phases[j].get('duration_s', 0.0))
                    j = (j + 1) % len(self.phases)
                    if j == idx:
                        break  # no green phase at all — give up
                return wait
            accum += dur
        return 0.0


class SignalSystem:
    """
    Loads signals.json and answers questions about them.

    Construct once at startup:
        sigsys = SignalSystem(Path('frontend/models/polokwane/signals.json'))

    Then query per frame:
        state = sigsys.signal_state(sig_id, t)
        wait  = sigsys.approach_delay(edge_id, t, graph=roads)
    """

    def __init__(self, signals_json_path: Optional[Path]) -> None:
        self.signals_by_id:   Dict[str, Signal] = {}
        self.signals_by_node: Dict[str, Signal] = {}
        self.source:          str = 'none'

        if signals_json_path is None or not Path(signals_json_path).exists():
            print('[signals] no signals.json — running with zero signals')
            return

        data = json.loads(Path(signals_json_path).read_text(encoding='utf-8'))
        for rec in data.get('signals', []):
            sid     = rec.get('id')
            node_id = rec.get('node_id')
            if not sid or not node_id:
                continue

            phases = rec.get('phases') or FALLBACK_PHASES
            cycle  = float(rec.get('cycle_s') or sum(
                float(p.get('duration_s', 0.0)) for p in phases
            ))
            if cycle <= 0:
                phases = FALLBACK_PHASES
                cycle  = sum(float(p['duration_s']) for p in phases)

            offset = _offset_from_id(sid, cycle)

            sig = Signal(
                id=sid,
                node_id=node_id,
                lat=float(rec.get('lat', 0.0)),
                lon=float(rec.get('lon', 0.0)),
                osm_id=rec.get('osm_id'),
                cycle_s=cycle,
                phases=phases,
                offset_s=offset,
            )
            self.signals_by_id[sid] = sig
            self.signals_by_node[node_id] = sig

        self.source = 'signals.json'
        print(
            f'[signals] loaded {len(self.signals_by_id)} signals '
            f'across {len(self.signals_by_node)} intersection nodes'
        )

    # ------------------------------------------------------------------
    # Public queries
    # ------------------------------------------------------------------

    def signal_at_node(self, node_id: str) -> Optional[Signal]:
        return self.signals_by_node.get(node_id)

    def signal_state(self, signal_id: str, t: float) -> str:
        sig = self.signals_by_id.get(signal_id)
        return sig.state_at(t) if sig else 'green'

    def approach_delay(
        self,
        edge_id: str,
        t: float,
        graph,                       # RoadNetwork — duck-typed
    ) -> float:
        """
        Expected red-light wait (seconds) for a car arriving at the *end*
        of `edge_id` at time `t`.

        If the edge's destination node has no signal, returns 0.
        If it does, returns how long until that light turns green.

        We don't yet model amber/yellow decision time or queue length —
        that lands when the congestion model starts carrying car counts
        per edge. For now this is a lower bound: the cost of a red light
        if the car arrives alone.
        """
        edge = graph.edge(edge_id)
        if edge is None:
            return 0.0
        sig = self.signals_by_node.get(edge.to_id)
        if sig is None:
            return 0.0

        # Time to traverse the edge. If it's long enough that the light
        # has turned by the time the car gets there, the wait is 0.
        speed = max(1.0, edge.speed_ms)
        travel_s = edge.length_m / speed
        arrival_t = t + travel_s
        return sig.seconds_until_next_green(arrival_t)

    def count(self) -> int:
        return len(self.signals_by_id)

    def snapshot_states(self, t: float) -> List[dict]:
        """
        Return the current state of every signal, with lat/lon so the
        frontend can place lamps without a second lookup.

        The frontend's TrafficLights module relies on `lat` and `lon`
        being present in this payload — TrafficLights.applyStates() uses
        them via CityLoader.gpsToScene(). If they're missing, every lamp
        gets skipped with `skipped=82` in the console.
        """
        return [
            {
                'id': sid,
                'node_id': s.node_id,
                'lat': s.lat,
                'lon': s.lon,
                'state': s.state_at(t),
            }
            for sid, s in self.signals_by_id.items()
        ]

    def snapshot_approach_states(self, t: float, graph) -> List[dict]:
        """Return non-conflicting two-phase light states for every approach."""
        states = []
        for edge in graph.edges.values():
            signal = self.signals_by_node.get(edge.to_id)
            if signal is None:
                continue

            source = graph.nodes[edge.from_id]
            destination = graph.nodes[edge.to_id]
            dx = (destination.lon - source.lon) * math.cos(
                math.radians((source.lat + destination.lat) * 0.5)
            )
            dy = destination.lat - source.lat
            group = 0 if abs(dx) >= abs(dy) else 1
            phase_slot = signal.cycle_s / 2.0
            amber_s = sum(
                float(phase.get('duration_s', 0.0))
                for phase in signal.phases
                if phase.get('state') in ('amber', 'yellow')
            )
            green_s = sum(
                float(phase.get('duration_s', 0.0))
                for phase in signal.phases
                if phase.get('state') == 'green'
            )
            clearance_s = min(3.0, phase_slot * 0.1)
            green_s = min(green_s, max(1.0, phase_slot - amber_s - clearance_s))
            local_time = (
                t + signal.offset_s + group * phase_slot
            ) % signal.cycle_s
            if local_time < green_s:
                state = 'green'
            elif local_time < green_s + amber_s:
                state = 'amber'
            else:
                state = 'red'

            states.append({
                'id': signal.id,
                'edge_id': edge.id,
                'node_id': edge.to_id,
                'state': state,
            })
        return states


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _offset_from_id(signal_id: str, cycle_s: float) -> float:
    """
    Deterministic offset in [0, cycle_s) derived from the signal id.
    Makes the grid behave like a coordinated corridor without needing
    real timing data — greens travel down arterials instead of blinking
    in unison.
    """
    h = 0
    for ch in signal_id:
        h = (h * 131 + ord(ch)) & 0xFFFFFFFF
    return (h % 1000) / 1000.0 * cycle_s