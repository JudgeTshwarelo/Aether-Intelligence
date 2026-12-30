// frontend/js/cars.js
// ---------------------------------------------------------------------------
// Randomized traffic fleet driven on the local road graph.
//
// HYBRID RENDERING
//   • Up to five randomly placed GLB cars, one per selected model.
//   • Remaining cars use the shared procedural car-mesh.js parts in
//     InstancedMesh batches.
//
// Behaviour (unchanged from the good version):
//   • Car-following: no overlap; a stopped leader forms a real queue.
//   • Traffic follows arterial roads and brakes for signals and nearby cars.
//   • Cars stop safely if an arterial has no arterial continuation.
//
// Latency:
//   • Fixed-capacity instanced pools — no rebuild on spawn/despawn.
//   • Only moving cars are re-synced to the GPU.
//   • Leader map rebuilt in place (no per-frame allocs).
//   • The five GLB templates load in parallel.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const MIN_CONGESTION_SPEED_FACTOR  = 0.15;
const CONGESTION_SLOWDOWN          = 0.85;
const DEFAULT_SPEED_MS             = 13.9;
const DEFAULT_TRAFFIC_SPEED_KMH    = 30;
const INSTANCE_REFRESH_SECONDS     = 1 / 30;
const TRAFFIC_UPDATE_INTERVAL_SECONDS = 1 / 15;
const STOP_LINE_OFFSET_M           = 2.5;
const BRAKING_ACCELERATION_MS2     = 4.5;
const CRUISING_ACCELERATION_MS2    = 2.2;
const STOPPED_SPEED_MS             = 0.25;
const CONGESTED_DWELL_SECONDS      = 0.75;
const MIN_CONGESTION_OCCUPANCY     = 0.35;
const MAX_MODEL_WIDTH_M            = 2.0;
const CONVOY_GAP_M                 = 3;
const MIN_FOLLOW_GAP_M             = 2.0;
const FOLLOWING_TIME_S             = 1.6;
const MAX_FOLLOW_LOOKAHEAD_M       = 30;
const MAX_FOLLOW_LATERAL_M         = 2.2;
const FOLLOW_SPATIAL_CELL_M        = MAX_FOLLOW_LOOKAHEAD_M;
const GRIDLOCK_LOD_INTERVAL_S       = 0.25;
const GRIDLOCK_DETAIL_DISTANCE_M    = 120;
const GRIDLOCK_BUILDUP_SECONDS      = 60;
const FOLLOW_SPATIAL_CELL_RADIUS   = Math.ceil(
  Math.hypot(MAX_FOLLOW_LOOKAHEAD_M, MAX_FOLLOW_LATERAL_M) /
    FOLLOW_SPATIAL_CELL_M,
) + 1;
const ROAD_WIDTH_BY_HIGHWAY = {
  motorway: 10, trunk: 9, primary: 8, secondary: 7,
  tertiary: 6, residential: 5.2, unclassified: 5,
};

const MODEL_LENGTH_M = 4.4;

// GLB showcase tuning
const MAX_GLB_MODELS = 5;
const GLB_PER_MODEL  = 1;

const MODEL_CATALOG = [
  {
    file: '2010_lamborghini_sesto_elemento_-_scpd_police.glb',
    label: 'Lamborghini Police',
    color: 0xf5f7f8,
    paint: /livery|color_liv/i,
    police: true,
  },
  { file: '64 Truck.glb', label: 'Traffic Truck', color: 0x2784d8 },
  { file: 'copia bus.glb', label: 'City Bus', color: 0xe9b52e },
  { file: 'DAF Truck.glb', label: 'Freight Truck', color: 0x55a66c },
  { file: 'Formula F1.glb', label: 'Formula F1', color: 0xa977ff },
  { file: 'Mercedes Benz.glb', label: 'Mercedes Benz', color: 0xd7e0e8 },
  { file: 'police_car.glb', label: 'Police Cruiser', color: 0xe9edf2 },
];
const WHEEL_NAME = /wheel|tyre|tire|ban_depan|ban_belakang|^(fl|fr|rl|rr)$/i;

function laneOffset(edge) {
  const width = ROAD_WIDTH_BY_HIGHWAY[edge.highway] ||
    (edge.route_class === 'arterial' ? 8 : edge.route_class === 'exit' ? 6.5 : 5);
  const halfWidth = width * 0.72 + 1.44;
  return halfWidth * (edge.route_class === 'arterial' ? 0.25 : 0.5);
}
function stopLineOffset(edge) { return Math.min(STOP_LINE_OFFSET_M, edge.length_m * 0.2); }
function stopLinePosition(edge) { return clamp01(1 - stopLineOffset(edge) / edge.length_m); }

function createSapsTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create the SAPS vehicle livery texture');
  context.fillStyle = '#003da5';
  context.fillRect(0, 40, canvas.width, 88);
  const square = 16;
  for (let x = 0; x < canvas.width; x += square) {
    for (let y = 24; y < 40; y += square) {
      context.fillStyle = ((x / square + y / square) % 2) ? '#ffc72c' : '#003da5';
      context.fillRect(x, y, square, square);
    }
  }
  context.fillStyle = '#ffffff';
  context.font = 'bold 58px "Segoe UI", sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText('SAPS', 256, 83);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
const SAPS_TEXTURE = createSapsTexture();

// ---------------------------------------------------------------------------
// Cars
// ---------------------------------------------------------------------------
export class Cars {
  constructor(twin, cityLoader) {
    this.twin = twin;
    this.cityLoader = cityLoader;

    this.group = new THREE.Group();
    this.group.name = 'cars';
    twin.getScene().add(this.group);

    this.actors = new Map();
    this._edgeById = new Map();
    this._nodeById = new Map();
    this._outgoingByNode = new Map();

    this._congestion = {};
    this._signalStates = new Map();
    this._convoyNextByEdge = new Map();
    this._autopilotId = null;
    this._autopilotTargetKmh = DEFAULT_TRAFFIC_SPEED_KMH;
    this._fleetCruiseSpeedKmh = DEFAULT_TRAFFIC_SPEED_KMH;
    this._baseFleetCruiseSpeedKmh = DEFAULT_TRAFFIC_SPEED_KMH;
    this._collisionTest = null;
    this._trafficMode = false;
    this._lightweightMode = false;
    this._stayOnArterial = false;
    this._gridlockMode = false;
    this._pendingTraffic = [];
    this._stagedGridlockDurationS = 0;
    this._stagedGridlockElapsedS = 0;
    this._initialTrafficCount = 0;
    this._targetGlbCount = 0;
    this._gridlockEdgeIds = [];
    this._gridlockEdgeProgress = 0;
    this._entryEdgeIds = [];
    this._exitEdgeIds = new Set();
    this._targetFleetSize = 0;

    // Instanced procedural pool
    this._procBatches = [];       // [{ parts:[{mesh, localMatrix}], capacity, freeSlots }]
    this._procReady = false;
    this._instanceRefreshElapsed = 0;

    // Detailed near-camera GLB clone (only the selected car)
    this._detailedActorId = null;

    this._simulationElapsed = 0;
    this._gridlockLodElapsed = 0;
    this._modelsLoading = false;
    this._nextId = 0;
    this._modelTemplates = new Array(MAX_GLB_MODELS).fill(null);
    this._modelTime = 0;

    // Reused leader-map storage
    this._leaderByActor = new Map();
    this._congestedEdges = new Set();

    // Reused scratch
    this._tmpActorMatrix = new THREE.Matrix4();
    this._tmpWorldMatrix = new THREE.Matrix4();

    // Ensure the procedural part list exists exactly once (geometry cached).
    this._procPartsTemplate = null;

    window.__CARS_PATH__ = 'not-started';
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  populate(network, trafficState = null) {
    this._clear();

    if (!network || !Array.isArray(network.nodes) || !Array.isArray(network.edges)) {
      console.warn('[cars] populate() called with malformed network');
      return;
    }

    for (const n of network.nodes) {
      if (!n || n.id == null) continue;
      const { x, z } = this.cityLoader.gpsToScene(n.lat, n.lon);
      const y = this.cityLoader.groundY?.(x, z) ?? 0;
      this._nodeById.set(n.id, { lat: n.lat, lon: n.lon, x, y, z });
    }

    for (const e of network.edges) {
      if (!e || !e.id || !e.from || !e.to) continue;
      const a = this._nodeById.get(e.from);
      const b = this._nodeById.get(e.to);
      if (!a || !b) continue;
      const edge = {
        id: e.id, from: e.from, to: e.to,
        length_m: Number(e.length_m) || 1,
        speed_ms: Number(e.speed_ms) || DEFAULT_SPEED_MS,
        route_class: e.route_class || (e.highway ? 'arterial' : 'filler'),
        highway: typeof e.highway === 'string' ? e.highway : '',
        laneOffsetM: 0,
        name: e.name || '',
        fromLat: a.lat, fromLon: a.lon,
        toLat:   b.lat, toLon:   b.lon,
        fromX: a.x, fromY: a.y, fromZ: a.z,
        toX: b.x, toY: b.y, toZ: b.z,
      };
      edge.laneOffsetM = laneOffset(edge);
      const dx = edge.toX - edge.fromX;
      const dz = edge.toZ - edge.fromZ;
      edge.heading = Math.atan2(dx, dz);
      this._edgeById.set(e.id, edge);
      if (!this._outgoingByNode.has(edge.from)) this._outgoingByNode.set(edge.from, []);
      this._outgoingByNode.get(edge.from).push(edge);
    }

    const edges = [...this._edgeById.values()];
    if (edges.length === 0) { console.warn('[cars] no valid edges'); return; }

    this._trafficMode = Array.isArray(trafficState?.cars);
    if (this._trafficMode) {
      this._lightweightMode = trafficState.lightweight === true;
      this._stayOnArterial = trafficState.stay_on_arterial === true;
      this._gridlockMode = trafficState.gridlock === true;
      this._stagedGridlockDurationS = Math.max(
        0,
        Number(trafficState.gridlock_duration_s) || 0,
      );
      this._stagedGridlockElapsedS = 0;
      this._targetGlbCount = Number(trafficState.glb_count) || 0;
      this._pendingTraffic = Array.isArray(trafficState.pending_cars)
        ? trafficState.pending_cars.filter((placement) =>
          this._edgeById.has(placement.edge_id))
        : [];
      this._gridlockEdgeIds = [...new Set([
        ...trafficState.cars,
        ...this._pendingTraffic,
      ].map((placement) => placement.edge_id).filter((id) =>
        this._edgeById.has(id)))];
      this._gridlockEdgeProgress = 0;
      this._entryEdgeIds = Array.isArray(trafficState.entry_edge_ids)
        ? trafficState.entry_edge_ids.filter((id) => this._edgeById.has(id))
        : [];
      this._exitEdgeIds = new Set(
        Array.isArray(trafficState.exit_edge_ids) ? trafficState.exit_edge_ids : [],
      );
      this._fleetCruiseSpeedKmh = Number(trafficState.speed_ms) * 3.6 ||
        DEFAULT_TRAFFIC_SPEED_KMH;
      this._baseFleetCruiseSpeedKmh = this._fleetCruiseSpeedKmh;

      // Place the initial fleet and keep GLB assignments from the server.
      const byEdge = new Map();
      for (const placement of trafficState.cars) {
        const edge = this._edgeById.get(placement.edge_id);
        if (!edge) continue;
        if (!byEdge.has(edge.id)) byEdge.set(edge.id, []);
        byEdge.get(edge.id).push(placement);
      }
      for (const [edgeId, list] of byEdge) {
        const edge = this._edgeById.get(edgeId);
        list.sort((p, q) => clamp01(Number(q.position)) - clamp01(Number(p.position)));
        let lastT = Infinity;
        for (const placement of list) {
          let t = clamp01(Number(placement.position));
          const minGapT = (MODEL_LENGTH_M + MIN_FOLLOW_GAP_M) / edge.length_m;
          if (lastT !== Infinity && lastT - t < minGapT) t = lastT - minGapT;
          if (t < 0) continue;
          lastT = t;
          const modelIndex = Number.isInteger(placement.model_index)
            ? placement.model_index
            : null;
          const speedKmh = Number(placement.speed_ms) * 3.6;
          const initialSpeedKmh =
            this._stagedGridlockDurationS > 0 && modelIndex == null
              ? 0
              : Number.isFinite(speedKmh) ? speedKmh : null;
          const actor = this._spawnOnEdge(
            edge,
            t,
            0,
            initialSpeedKmh,
            modelIndex,
          );
          if (this._stagedGridlockDurationS > 0 && modelIndex == null) {
            actor._stagedParked = true;
            actor.stopReason = 'gridlock-queue';
            actor.autopilotReason = 'QUEUEING';
          }
        }
      }
      if (this._gridlockMode) {
        for (const actor of this.actors.values()) {
          this._congestedEdges.add(actor.edgeId);
        }
      }

      if (this._lightweightMode) {
        window.__CARS_GLB_COUNT__ =
          [...this.actors.values()].filter((actor) => actor.isGlb).length;
      } else {
        this._markGlbShowcaseActors();
      }
      this._initialTrafficCount = this.actors.size;
      this._targetFleetSize = this.actors.size + this._pendingTraffic.length;

      // Lightweight traffic uses the shared procedural mesh and never fetches GLBs.
      this._buildProceduralPool();

      if ([...this.actors.values()].some((actor) => actor.isGlb)) {
        this._loadModelTemplates();
      }
      console.info(`[cars] placed ${this.actors.size} randomized cars across ${edges.length} edges`);
      return;
    }

    // ---- Legacy convoy demo (non-traffic mode) --------------------------
    const targetCount = Math.min(MODEL_CATALOG.length, MAX_GLB_MODELS);
    const firstEdge = this._pickStartingEdge(edges);
    const convoyPath = firstEdge ? [firstEdge] : [];
    let pathLength = firstEdge?.length_m || 0;
    const requiredLength = (targetCount - 1) * (MODEL_LENGTH_M + CONVOY_GAP_M);
    while (convoyPath.length && pathLength < requiredLength) {
      const current = convoyPath[convoyPath.length - 1];
      let next = this._convoyNextByEdge.get(current.id);
      if (!next) { next = this._pickOutgoing(current, true); if (next) this._convoyNextByEdge.set(current.id, next); }
      if (!next) break;
      convoyPath.push(next);
      pathLength += next.length_m;
    }
    const convoyCount = Math.min(targetCount, Math.floor(pathLength / (MODEL_LENGTH_M + CONVOY_GAP_M)) + 1);
    const spacing = MODEL_LENGTH_M + CONVOY_GAP_M;
    for (let i = 0; i < convoyCount; i++) {
      const routeDistance = i * spacing;
      let distance = routeDistance;
      let edge = convoyPath[convoyPath.length - 1];
      let t = 1;
      for (const segment of convoyPath) {
        if (distance <= segment.length_m) { edge = segment; t = clamp01(distance / segment.length_m); break; }
        distance -= segment.length_m;
      }
      this._spawnOnEdge(edge, t, routeDistance);
    }
    this._markGlbShowcaseActors();
    this._loadModelTemplates();
    console.info(`[cars] populated ${this.actors.size} GLB cars in a convoy across ${edges.length} edges`);
  }

  onCityChanged(cityLoader) { this.cityLoader = cityLoader; this._clear(); }

  applyCongestion(byEdge) {
    if (!byEdge || typeof byEdge !== 'object') return;
    this._congestion = byEdge;
  }

  setSignalStates(statesArr) {
    if (!Array.isArray(statesArr)) return;
    this._signalStates.clear();
    for (const signal of statesArr) {
      if (!signal?.state) continue;
      const state = String(signal.state).toLowerCase();
      if (signal.edge_id != null) this._signalStates.set(String(signal.edge_id), state);
      else if (signal.node_id != null) this._signalStates.set(String(signal.node_id), state);
    }
  }

  setAutopilot(id, targetSpeedKmh = this._autopilotTargetKmh) {
    this._autopilotId = this.actors.has(id) ? id : null;
    this._autopilotTargetKmh = clamp(Number(targetSpeedKmh) || 0, 0, 120);
    this._collisionTest = null;
  }
  setAutopilotTargetSpeed(targetSpeedKmh) {
    this._autopilotTargetKmh = clamp(Number(targetSpeedKmh) || 0, 0, 120);
  }
  setFleetCruiseSpeed(targetSpeedKmh) {
    this._fleetCruiseSpeedKmh = clamp(Number(targetSpeedKmh) || 0, 0, 120);
    this._baseFleetCruiseSpeedKmh = this._fleetCruiseSpeedKmh;
  }

  getAutopilotStatus(id = this._autopilotId) {
    const actor = this.actors.get(id);
    if (!actor) return null;
    const edge = this._edgeById.get(actor.edgeId);
    if (!edge) return null;
    return {
      speedKmh: actor.speed_ms * 3.6,
      targetSpeedKmh: this._autopilotTargetKmh,
      signalState: this._signalStates.get(edge.id) ||
        this._signalStates.get(String(edge.to)) || null,
      signalDistanceM: Math.max(0, (1 - actor.t) * edge.length_m),
      reason: actor.autopilotReason || 'CRUISING',
      collisionTest: this._collisionTest?.actorId === actor.id ? this._collisionTest.stage : 'idle',
    };
  }
  startCollisionTest(id = this._autopilotId) {
    if (!id || id !== this._autopilotId || !this.actors.has(id)) return false;
    this._collisionTest = { actorId: id, distanceM: 32, stage: 'active' };
    return true;
  }

  update(dt, speedMultiplier = 1) {
    if (!this.cityLoader) return;
    if (!Number.isFinite(dt) || dt <= 0) return;
    if (this._gridlockMode || this._stagedGridlockDurationS > 0) {
      this._gridlockLodElapsed += dt;
      if (this._gridlockLodElapsed >= GRIDLOCK_LOD_INTERVAL_S) {
        this._updateGridlockModelLod();
        this._gridlockLodElapsed = 0;
      }
      if (this._gridlockMode) return;
    }

    this._simulationElapsed += dt;
    if (this._trafficMode &&
      this._simulationElapsed < TRAFFIC_UPDATE_INTERVAL_SECONDS) return;
    const frameDt = this._trafficMode ? this._simulationElapsed : dt;
    this._simulationElapsed = 0;

    const simulationDt = frameDt * Math.max(0.1, Number(speedMultiplier) || 1);
    this._modelTime += simulationDt;
    if (this._stagedGridlockDurationS > 0 &&
      this._advanceGridlock(simulationDt)) {
      if (this._procBatches.length) this._syncProceduralInstances();
      return;
    }
    // ---- 1. Find the nearest car ahead, including across road edges -----
    this._leaderByActor.clear();
    const collisionActors = [...this.actors.values()];
    const vehiclesByEdge = new Map();
    for (const actor of collisionActors) {
      vehiclesByEdge.set(
        actor.edgeId,
        (vehiclesByEdge.get(actor.edgeId) || 0) + 1,
      );
    }

    const spatialGrid = new Map();
    for (const actor of collisionActors) {
      const cellX = Math.floor(actor.targetPos.x / FOLLOW_SPATIAL_CELL_M);
      const cellZ = Math.floor(actor.targetPos.z / FOLLOW_SPATIAL_CELL_M);
      const cellKey = `${cellX},${cellZ}`;
      let cell = spatialGrid.get(cellKey);
      if (!cell) {
        cell = [];
        spatialGrid.set(cellKey, cell);
      }
      cell.push(actor);
    }

    for (const actor of collisionActors) {
      if (actor._stagedParked) continue;
      const direction = this._edgeById.get(actor.edgeId)?.heading ??
        actor.currentHeading;
      const directionX = Math.sin(direction);
      const directionZ = Math.cos(direction);
      const cellX = Math.floor(actor.targetPos.x / FOLLOW_SPATIAL_CELL_M);
      const cellZ = Math.floor(actor.targetPos.z / FOLLOW_SPATIAL_CELL_M);
      let nearest = null;
      let nearestDistance = MAX_FOLLOW_LOOKAHEAD_M;
      for (let offsetX = -FOLLOW_SPATIAL_CELL_RADIUS;
        offsetX <= FOLLOW_SPATIAL_CELL_RADIUS; offsetX++) {
        for (let offsetZ = -FOLLOW_SPATIAL_CELL_RADIUS;
          offsetZ <= FOLLOW_SPATIAL_CELL_RADIUS; offsetZ++) {
          const cell = spatialGrid.get(`${cellX + offsetX},${cellZ + offsetZ}`);
          if (!cell) continue;
          for (const candidate of cell) {
            if (candidate === actor) continue;
            const dx = candidate.targetPos.x - actor.targetPos.x;
            const dz = candidate.targetPos.z - actor.targetPos.z;
            const forward = dx * directionX + dz * directionZ;
            if (forward <= 0 || forward >= nearestDistance) continue;
            const lateral = Math.abs(dx * directionZ - dz * directionX);
            if (lateral > MAX_FOLLOW_LATERAL_M) continue;
            nearest = candidate;
            nearestDistance = forward;
          }
        }
      }
      if (nearest) {
        this._leaderByActor.set(actor.id, {
          gapM: nearestDistance - MODEL_LENGTH_M,
          speed_ms: nearest.speed_ms,
        });
      }
    }

    // ---- 2. Speed + movement -------------------------------------------
    const orderedActors = this._trafficMode
      ? collisionActors.filter((actor) => !actor._stagedParked)
      : [...this.actors.values()].sort((a, b) => b.convoyIndex - a.convoyIndex);
    const toDespawn = [];
    if (this._stagedGridlockDurationS <= 0) this._congestedEdges.clear();
    for (const [edgeId, count] of vehiclesByEdge) {
      const edge = this._edgeById.get(edgeId);
      if (!edge || count < 2) continue;
      const occupiedRatio = count * (MODEL_LENGTH_M + MIN_FOLLOW_GAP_M) / edge.length_m;
      if (occupiedRatio >= MIN_CONGESTION_OCCUPANCY) this._congestedEdges.add(edgeId);
    }

    for (const a of orderedActors) {
      let edge = this._edgeById.get(a.edgeId);
      if (!edge) continue;
      const isSelectedVehicle = a.id === this._autopilotId;
      const leader = this._leaderByActor.get(a.id) || null;

      this._updateTrafficSpeed(a, edge, simulationDt, isSelectedVehicle, leader);

      let followingDistance = leader
        ? Math.max(
          0,
          leader.gapM - MIN_FOLLOW_GAP_M +
            Math.max(
              0,
              leader.speed_ms * simulationDt -
                0.5 * BRAKING_ACCELERATION_MS2 * simulationDt ** 2,
            ),
        )
        : Infinity;
      let remainingTime = simulationDt;
      let transitions = 0;
      while (remainingTime > 0 && a.speed_ms > 0 && transitions < 8) {
        if (followingDistance <= 0.01) {
          a.speed_ms = 0;
          remainingTime = 0;
          break;
        }
        if (a.stopReason === 'signal') {
          const stopPosition = stopLinePosition(edge);
          const distanceToLine = Math.max(0, (stopPosition - a.t) * edge.length_m);
          if (distanceToLine <= 0.05) { a.t = stopPosition; a.speed_ms = 0; remainingTime = 0; break; }
          const distanceMoved = Math.min(
            a.speed_ms * remainingTime,
            distanceToLine,
            followingDistance,
          );
          a.t += distanceMoved / edge.length_m;
          a.routeDistance += distanceMoved;
          followingDistance -= distanceMoved;
          if (distanceMoved >= distanceToLine - 0.01) { a.t = stopPosition; a.speed_ms = 0; }
          else if (followingDistance <= 0.01) a.speed_ms = 0;
          remainingTime = 0;
          break;
        }
        const distanceToEnd = (1 - a.t) * edge.length_m;
        if (distanceToEnd > followingDistance) {
          const distanceMoved = Math.min(a.speed_ms * remainingTime, followingDistance);
          a.t += distanceMoved / edge.length_m;
          a.routeDistance += distanceMoved;
          followingDistance -= distanceMoved;
          if (followingDistance <= 0.01) a.speed_ms = 0;
          remainingTime = 0;
          break;
        }
        const timeToEnd = ((1 - a.t) * edge.length_m) / a.speed_ms;
        if (remainingTime < timeToEnd) {
          const distanceTravelled = a.speed_ms * remainingTime;
          a.t += distanceTravelled / edge.length_m;
          a.routeDistance += distanceTravelled;
          followingDistance -= distanceTravelled;
          remainingTime = 0;
          break;
        }
        const distanceToEdgeEnd = distanceToEnd;
        a.routeDistance += distanceToEdgeEnd;
        followingDistance -= distanceToEdgeEnd;
        remainingTime -= timeToEnd;

        if (this._trafficMode) {
          const isExit = this._exitEdgeIds.has(edge.id) || this._isBoundaryNode(edge.to);
          if (isExit && !(this._stayOnArterial && edge.route_class === 'arterial')) {
            toDespawn.push(a); remainingTime = 0; break;
          }
          const next = this._pickOutgoing(edge, false);
          if (next && next.id !== edge.id) {
            a.edgeId = next.id; a.t = 0.0; edge = next;
            this._updateTrafficSpeed(a, edge, remainingTime, isSelectedVehicle, null);
            this._leaderByActor.set(a.id, null);
          } else if (this._stayOnArterial && edge.route_class === 'arterial') {
            a.t = 1.0; a.speed_ms = 0; remainingTime = 0;
            break;
          } else { toDespawn.push(a); remainingTime = 0; break; }
        } else {
          const next = this._pickOutgoing(edge, true);
          if (next) { a.edgeId = next.id; a.t = 0.0; edge = next; }
          else { a.t = 1.0; a.speed_ms = 0; }
          remainingTime = 0;
        }
        transitions++;
      }

      if (isSelectedVehicle && this._collisionTest?.actorId === a.id) {
        const test = this._collisionTest;
        if (test.stage === 'active') {
          test.distanceM = Math.max(0, test.distanceM - a.speed_ms * simulationDt);
          if (a.speed_ms < 0.35) { test.stage = 'complete'; test.completedAt = performance.now(); }
        } else if (test.stage === 'complete' && performance.now() - test.completedAt > 2500) {
          this._collisionTest = null;
        }
      }

      // ---- World pose --------------------------------------------------
      const t = clamp01(a.t);
      const dx = edge.toX - edge.fromX;
      const dz = edge.toZ - edge.fromZ;
      const length = Math.hypot(dx, dz) || 1;
      a.targetPos.set(
        edge.fromX + (edge.toX - edge.fromX) * t + (dz / length) * edge.laneOffsetM,
        edge.fromY + (edge.toY - edge.fromY) * t,
        edge.fromZ + (edge.toZ - edge.fromZ) * t - (dx / length) * edge.laneOffsetM,
      );
      a.targetHeading = edge.heading;

      a.root.position.copy(a.targetPos);
      a.currentHeading = a.targetHeading;
      a.root.rotation.y = a.currentHeading;
      a._dirty = true;

      if (a.stopReason === 'signal' && a.speed_ms <= STOPPED_SPEED_MS) {
        a.stoppedSeconds += simulationDt;
        if (a.stoppedSeconds >= CONGESTED_DWELL_SECONDS) this._congestedEdges.add(a.edgeId);
      } else {
        a.stoppedSeconds = 0;
      }

      if (a.model) this._updateModel(a, simulationDt);
    }

    // ---- 3. Despawn ------------------------------------------------------
    for (const a of toDespawn) this._despawnActor(a);

    // ---- 4. Respawn at entry --------------------------------------------
    if (this._trafficMode && !this._stagedGridlockDurationS &&
      !this._gridlockMode && this._entryEdgeIds.length) {
      const deficit = this._targetFleetSize - this.actors.size;
      if (deficit > 0) {
        const spawnNow = Math.min(deficit, 3);
        for (let i = 0; i < spawnNow; i++) if (!this._respawnAtEntry()) break;
      }
    }

    // ---- 5. Instanced procedural sync (dirty only) ----------------------
    if (this._procBatches.length) {
      this._instanceRefreshElapsed += frameDt;
      if (this._instanceRefreshElapsed >= INSTANCE_REFRESH_SECONDS) {
        this._syncProceduralInstances();
        this._instanceRefreshElapsed = 0;
      }
    }
  }

  count() { return this.actors.size; }
  getById(id) { return this.actors.get(id) || null; }
  getCongestedEdges() { return this._congestedEdges; }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  _advanceGridlock(dt) {
    this._stagedGridlockElapsedS = Math.min(
      this._stagedGridlockDurationS,
      this._stagedGridlockElapsedS + dt,
    );
    const progress = this._stagedGridlockElapsedS /
      this._stagedGridlockDurationS;
    const desiredCount = this._initialTrafficCount + Math.floor(
      (this._targetFleetSize - this._initialTrafficCount) * progress,
    );
    let spawnAttempts = Math.min(
      this._pendingTraffic.length,
      Math.max(8, desiredCount - this.actors.size + 8),
    );
    while (this.actors.size < desiredCount &&
      this._pendingTraffic.length && spawnAttempts > 0) {
      const placement = this._pendingTraffic.shift();
      spawnAttempts--;
      let edge = this._edgeById.get(placement.edge_id);
      if (!edge) continue;
      const minGapT = (MODEL_LENGTH_M + MIN_FOLLOW_GAP_M) / edge.length_m;
      const preferredT = clamp01(Number(placement.position));
      const candidatePositions = [preferredT];
      for (let distance = minGapT; distance < 1; distance += minGapT) {
        candidatePositions.push(preferredT - distance, preferredT + distance);
      }
      const occupiedPositions = [];
      for (const actor of this.actors.values()) {
        if (actor.edgeId === edge.id) occupiedPositions.push(actor.t);
      }
      let position = candidatePositions.find((candidate) =>
        candidate >= 0.02 && candidate <= 0.98 &&
        occupiedPositions.every((occupied) =>
          Math.abs(occupied - candidate) >= minGapT));
      if (position == null && progress >= 1) {
        const fallbackEdges = this._gridlockEdgeIds
          .map((edgeId) => this._edgeById.get(edgeId))
          .filter((candidateEdge) => candidateEdge && candidateEdge.id !== edge.id)
          .sort((a, b) => b.length_m - a.length_m);
        for (const candidateEdge of fallbackEdges) {
          const candidateGapT =
            (MODEL_LENGTH_M + MIN_FOLLOW_GAP_M) / candidateEdge.length_m;
          const candidatePositions = [0.5];
          for (let distance = candidateGapT; distance < 0.5; distance += candidateGapT) {
            candidatePositions.push(0.5 - distance, 0.5 + distance);
          }
          const candidateOccupants = [];
          for (const actor of this.actors.values()) {
            if (actor.edgeId === candidateEdge.id) {
              candidateOccupants.push(actor.t);
            }
          }
          position = candidatePositions.find((candidate) =>
            candidate >= 0.02 && candidate <= 0.98 &&
            candidateOccupants.every((occupied) =>
              Math.abs(occupied - candidate) >= candidateGapT));
          if (position == null) continue;
          edge = candidateEdge;
          break;
        }
      }
      if (position == null) {
        this._pendingTraffic.push(placement);
        continue;
      }

      const actor = this._spawnOnEdge(edge, position, 0, 0);
      actor._stagedParked = true;
      actor.stopReason = 'gridlock-queue';
      actor.autopilotReason = 'QUEUEING';
      if (this._procReady) this._assignProceduralSlot(actor);
    }

    this._fleetCruiseSpeedKmh =
      this._baseFleetCruiseSpeedKmh * Math.max(0.05, 1 - progress);
    const desiredRedCount = Math.floor(progress * this._gridlockEdgeIds.length);
    while (this._gridlockEdgeProgress < desiredRedCount) {
      this._congestedEdges.add(
        this._gridlockEdgeIds[this._gridlockEdgeProgress++],
      );
    }

    if (progress < 1) return false;

    this._gridlockMode = true;
    this._stagedGridlockDurationS = 0;
    this._congestedEdges.clear();
    for (const edgeId of this._gridlockEdgeIds) this._congestedEdges.add(edgeId);
    for (const actor of this.actors.values()) {
      actor.speed_ms = 0;
      actor.stopReason = 'gridlock';
      actor.autopilotReason = 'GRIDLOCK';
    }
    return true;
  }

  _clear() {
    this._clearProceduralPool();
    for (const actor of this.actors.values()) {
      if (actor.root.parent === this.group) this.group.remove(actor.root);
      if (actor.model) {
        actor.root.remove(actor.model);
        actor.model = null; actor.wheels = []; actor.policeLights = [];
      }
    }
    this.actors.clear();
    this._edgeById.clear();
    this._nodeById.clear();
    this._outgoingByNode.clear();
    this._congestion = {};
    this._signalStates.clear();
    this._convoyNextByEdge.clear();
    this._autopilotId = null;
    this._collisionTest = null;
    this._nextId = 0;
    this._trafficMode = false;
    this._lightweightMode = false;
    this._stayOnArterial = false;
    this._gridlockMode = false;
    this._baseFleetCruiseSpeedKmh = DEFAULT_TRAFFIC_SPEED_KMH;
    this._entryEdgeIds = [];
    this._exitEdgeIds.clear();
    this._targetFleetSize = 0;
    this._targetGlbCount = 0;
    this._pendingTraffic = [];
    this._initialTrafficCount = 0;
    this._stagedGridlockDurationS = 0;
    this._stagedGridlockElapsedS = 0;
    this._gridlockEdgeIds = [];
    this._gridlockEdgeProgress = 0;
    this._instanceRefreshElapsed = 0;
    this._detailedActorId = null;
    this._simulationElapsed = 0;
    this._gridlockLodElapsed = 0;
    this._procReady = false;
    this._leaderByActor.clear();
    this._congestedEdges.clear();
  }

  _isBoundaryNode(nodeId) {
    const outs = this._outgoingByNode.get(nodeId);
    return !outs || outs.length === 0;
  }

  /**
   * Choose one GLB showcase actor for each available model slot; remaining
   * actors use the procedural fleet.
   */
  _markGlbShowcaseActors() {
    const byModel = new Map();
    for (const a of this.actors.values()) {
      a.isGlb = false;
      a.modelIndex = null;
      if (!byModel.has(a._glbWantedModel)) byModel.set(a._glbWantedModel, []);
      byModel.get(a._glbWantedModel).push(a);
    }
    let glbCount = 0;
    for (let m = 0; m < MAX_GLB_MODELS; m++) {
      const list = byModel.get(m) || [];
      list.sort((x, y) => x.convoyIndex - y.convoyIndex);
      for (let i = 0; i < Math.min(list.length, GLB_PER_MODEL); i++) {
        list[i].isGlb = true;
        list[i].modelIndex = m;
        glbCount++;
      }
    }
    window.__CARS_GLB_COUNT__ = glbCount;
  }

  _spawnOnEdge(edge, t, routeDistance, speedKmh = null, modelIndex = null) {
    const convoyIndex = this._nextId++;
    const id = `C-${convoyIndex}`;
    const root = new THREE.Object3D();
    root.name = `car:${id}`;
    root.userData = { kind: 'car', id };

    const cong = this._stagedGridlockDurationS > 0
      ? 0
      : clamp01(this._congestion[edge.id] ?? 0);
    const speed = speedKmh ?? Math.min(
      edge.speed_ms * Math.max(MIN_CONGESTION_SPEED_FACTOR, 1.0 - CONGESTION_SLOWDOWN * cong),
      this._fleetCruiseSpeedKmh / 3.6,
    );

    const actor = {
      id, root,
      // Requested GLB slot before the showcase split is decided.
      _glbWantedModel: convoyIndex % MAX_GLB_MODELS,
      vehicleName: Number.isInteger(modelIndex) && MODEL_CATALOG[modelIndex]
        ? MODEL_CATALOG[modelIndex].label
        : this._lightweightMode
          ? 'Lightweight Car'
          : MODEL_CATALOG[convoyIndex % MAX_GLB_MODELS].label,
      isGlb: Number.isInteger(modelIndex) && Boolean(MODEL_CATALOG[modelIndex]),
      modelIndex: Number.isInteger(modelIndex) && MODEL_CATALOG[modelIndex]
        ? modelIndex
        : null,
      model: null, wheels: [], policeLights: [],
      convoyIndex, edgeId: edge.id, t: clamp01(t), routeDistance,
      speed_ms: speed,
      stopReason: this._gridlockMode ? 'gridlock' : null,
      autopilotReason: this._gridlockMode ? 'GRIDLOCK' : 'CRUISING',
      stoppedSeconds: 0,
      targetPos: new THREE.Vector3(), targetHeading: 0, currentHeading: 0,
      _dirty: true,
      _procSlotBatch: null, _procSlotIndex: -1,
    };

    this._snapActorToEdge(actor, edge);
    this.actors.set(id, actor);
    if (!this._lightweightMode || Number.isInteger(modelIndex)) {
      this.group.add(root);
    }
    return actor;
  }

  _despawnActor(actor) {
    if (!actor) return;
    if (actor._procSlotBatch) this._releaseProceduralSlot(actor);
    if (actor.root.parent === this.group) this.group.remove(actor.root);
    this.actors.delete(actor.id);
    if (this._autopilotId === actor.id) this._autopilotId = null;
    if (this._detailedActorId === actor.id) this._detailedActorId = null;
    this._leaderByActor.delete(actor.id);
  }

  _respawnAtEntry() {
    if (!this._entryEdgeIds.length) return false;
    const tries = Math.min(this._entryEdgeIds.length, 6);
    for (let n = 0; n < tries; n++) {
      const entryId = this._entryEdgeIds[Math.floor(Math.random() * this._entryEdgeIds.length)];
      const edge = this._edgeById.get(entryId);
      if (!edge) continue;
      const requiredT = (MODEL_LENGTH_M + MIN_FOLLOW_GAP_M) / edge.length_m;
      let clear = true;
      for (const a of this.actors.values()) {
        if (a.edgeId === edge.id && a.t < requiredT) { clear = false; break; }
      }
      if (!clear) continue;
      const actor = this._spawnOnEdge(edge, 0.001, 0, null);
      // Fresh spawns are procedural; GLB showcase set stays fixed.
      if (this._procReady) this._assignProceduralSlot(actor);
      return true;
    }
    return false;
  }

  _snapActorToEdge(actor, edge) {
    const t = clamp01(actor.t);
    const dx = edge.toX - edge.fromX;
    const dz = edge.toZ - edge.fromZ;
    const length = Math.hypot(dx, dz) || 1;
    actor.root.position.set(
      edge.fromX + (edge.toX - edge.fromX) * t + (dz / length) * edge.laneOffsetM,
      edge.fromY + (edge.toY - edge.fromY) * t,
      edge.fromZ + (edge.toZ - edge.fromZ) * t - (dx / length) * edge.laneOffsetM,
    );
    actor.currentHeading = edge.heading;
    actor.targetHeading = edge.heading;
    actor.root.rotation.y = actor.currentHeading;
    actor.targetPos.copy(actor.root.position);
    actor._dirty = true;
  }

  _updateTrafficSpeed(actor, edge, dt, isAutopilot, leader) {
    const targetKmh = isAutopilot ? this._autopilotTargetKmh : this._fleetCruiseSpeedKmh;
    let cruiseSpeed = targetKmh / 3.6;
    const cong = this._stagedGridlockDurationS > 0
      ? 0
      : clamp01(this._congestion[edge.id] ?? 0);
    cruiseSpeed *= Math.max(MIN_CONGESTION_SPEED_FACTOR, 1.0 - CONGESTION_SLOWDOWN * cong);

    let desiredSpeed = cruiseSpeed;
    let reason = actor.speed_ms < cruiseSpeed - 0.35 ? 'ACCELERATING' : 'CRUISING';

    const signalState = this._signalStates.get(edge.id) ||
      this._signalStates.get(String(edge.to));
    const distanceToStop = Math.max(0, (1 - actor.t) * edge.length_m - stopLineOffset(edge));
    const stoppingDistance = (actor.speed_ms * actor.speed_ms) / (2 * BRAKING_ACCELERATION_MS2);
    const signalApproach = signalState === 'red' ||
      (signalState === 'amber' && distanceToStop >= stoppingDistance + 1);

    if (signalApproach) {
      const signalSpeed = Math.sqrt(2 * BRAKING_ACCELERATION_MS2 * distanceToStop);
      if (signalSpeed < desiredSpeed) {
        desiredSpeed = signalSpeed;
        reason = `STOPPING FOR ${signalState.toUpperCase()}`;
      }
      actor.stopReason = 'signal';
    } else {
      actor.stopReason = null;
    }

    const test = isAutopilot && this._collisionTest?.actorId === actor.id
      ? this._collisionTest : null;
    if (test?.stage === 'active') {
      const obstacleSpeed = Math.sqrt(2 * BRAKING_ACCELERATION_MS2 * Math.max(0, test.distanceM - 3));
      if (obstacleSpeed < desiredSpeed) {
        desiredSpeed = obstacleSpeed;
        reason = obstacleSpeed < 0.35 ? 'COLLISION TEST STOPPED' : 'COLLISION TEST BRAKING';
        actor.stopReason = null;
      }
    } else if (test?.stage === 'complete') {
      desiredSpeed = 0;
      reason = 'COLLISION TEST COMPLETE';
      actor.stopReason = null;
    }

    if (leader) {
      const gapM = leader.gapM;
      const availableGapM = Math.max(0, gapM - MIN_FOLLOW_GAP_M);
      const headwaySpeed = leader.speed_ms + availableGapM / FOLLOWING_TIME_S;
      const brakingSpeed = Math.sqrt(
        leader.speed_ms ** 2 + 2 * BRAKING_ACCELERATION_MS2 * availableGapM,
      );
      let safeSpeed = Math.min(headwaySpeed, brakingSpeed);
      if (gapM <= MIN_FOLLOW_GAP_M) {
        safeSpeed = Math.min(safeSpeed, Math.max(0, leader.speed_ms - 0.5));
      }
      if (gapM <= 0) safeSpeed = 0;
      if (safeSpeed < desiredSpeed) {
        desiredSpeed = Math.max(0, safeSpeed);
        reason = gapM <= MIN_FOLLOW_GAP_M ? 'STOPPED BEHIND TRAFFIC' : 'FOLLOWING TRAFFIC';
      }
    }

    const delta = desiredSpeed - actor.speed_ms;
    const accel = delta < 0 ? BRAKING_ACCELERATION_MS2 : CRUISING_ACCELERATION_MS2;
    actor.speed_ms += Math.sign(delta) * Math.min(Math.abs(delta), accel * dt);

    if (signalApproach && distanceToStop <= 0.1 && !test) {
      actor.t = stopLinePosition(edge);
      actor.speed_ms = 0;
    }
    actor.autopilotReason = reason;
  }

  // -----------------------------------------------------------------------
  // GLB showcase templates
  // -----------------------------------------------------------------------

  _loadModelTemplates() {
    if (this._modelsLoading) return;
    if (this._modelTemplates.every(Boolean)) { this._onTemplatesReady(); return; }
    this._modelsLoading = true;
    const loader = new GLTFLoader();
    const jobs = MODEL_CATALOG.slice(0, MAX_GLB_MODELS).map((config, index) =>
      loader.loadAsync(`/static/cars/${encodeURIComponent(config.file)}`)
        .then((gltf) => {
          const model = gltf.scene;
          this._prepareModel(model, config);
          this._modelTemplates[index] = model;
          console.info(`[cars] loaded vehicle model ${config.file}`);
        })
        .catch((error) => {
          console.error(`[cars] could not load vehicle model ${config.file}:`, error);
        })
    );
    Promise.all(jobs).then(() => {
      this._modelsLoading = false;
      this._onTemplatesReady();
    });
  }

  _onTemplatesReady() {
    const loadedModels = this._modelTemplates.filter(Boolean).length;
    // Attach GLB clones only to showcase actors.
    for (const a of this.actors.values()) {
      if (!a.isGlb) continue;
      if (!a.model) this._attachModel(a);
    }
    window.__CARS_PATH__ =
      `hybrid (${this.actors.size - (window.__CARS_GLB_COUNT__ || 0)} procedural-instanced, ` +
      `${window.__CARS_GLB_COUNT__ || 0} GLB, ${loadedModels} models)`;
    console.info(`[cars] RENDER PATH: ${window.__CARS_PATH__}`);
  }

  _prepareModel(model, config) {
    model.traverse((object) => {
      if (!object.isMesh || !object.material) return;
      object.castShadow = false;
      object.receiveShadow = false;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      const painted = materials.map((material) => {
        if (!config.paint?.test(material.name || '')) return material;
        const clone = material.clone();
        clone.color.setHex(config.color);
        if ('metalness' in clone) clone.metalness = Math.max(clone.metalness, 0.25);
        if ('roughness' in clone) clone.roughness = Math.min(clone.roughness, 0.38);
        return clone;
      });
      object.material = Array.isArray(object.material) ? painted : painted[0];
    });

    model.updateMatrixWorld(true);
    let bounds = new THREE.Box3().setFromObject(model);
    let dimensions = bounds.getSize(new THREE.Vector3());
    let rotated = false;
    if (dimensions.x > dimensions.z) {
      model.rotation.y += Math.PI / 2;
      rotated = true;
      model.updateMatrixWorld(true);
      bounds = new THREE.Box3().setFromObject(model);
      dimensions = bounds.getSize(new THREE.Vector3());
    }
    const modelLength = Math.max(dimensions.x, dimensions.z);
    const modelWidth = Math.min(dimensions.x, dimensions.z);
    const lengthScale = MODEL_LENGTH_M / Math.max(modelLength, 0.001);
    const widthScale = MAX_MODEL_WIDTH_M / Math.max(modelWidth, 0.001);
    model.scale.set(
      rotated ? lengthScale : widthScale,
      lengthScale,
      rotated ? widthScale : lengthScale,
    );
    model.updateMatrixWorld(true);
    bounds = new THREE.Box3().setFromObject(model);
    const center = bounds.getCenter(new THREE.Vector3());
    model.position.set(-center.x, -bounds.min.y, -center.z);

    const normalized = bounds.getSize(new THREE.Vector3());
    if (config.police) this._addPoliceLivery(model, normalized);
  }

  _addPoliceLivery(model, dimensions) {
    const details = new THREE.Group();
    details.userData.policeLiveryDetails = true;
    details.scale.set(1 / model.scale.x, 1 / model.scale.y, 1 / model.scale.z);
    model.add(details);

    const sideMaterial = new THREE.MeshBasicMaterial({
      map: SAPS_TEXTURE, transparent: true, side: THREE.DoubleSide,
      depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1,
    });
    for (const side of [-1, 1]) {
      const decal = new THREE.Mesh(
        new THREE.PlaneGeometry(MODEL_LENGTH_M * 0.56, dimensions.y * 0.42),
        sideMaterial,
      );
      decal.position.set(side * dimensions.x * 0.46, dimensions.y * 0.46, 0);
      decal.rotation.y = side * Math.PI / 2;
      details.add(decal);
    }

    const housing = new THREE.Mesh(
      new THREE.BoxGeometry(dimensions.x * 0.48, 0.11, 0.3),
      new THREE.MeshStandardMaterial({ color: 0x111a22, metalness: 0.4, roughness: 0.34 }),
    );
    housing.position.y = dimensions.y * 0.78 + 0.1;
    details.add(housing);

    for (const [side, color, emissive] of [[-1, 0xff3349, 0xff0018], [1, 0x328cff, 0x075aff]]) {
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.16, 12, 8),
        new THREE.MeshStandardMaterial({ color, emissive, emissiveIntensity: 3.8, toneMapped: false }),
      );
      beacon.position.set(side * dimensions.x * 0.15, dimensions.y * 0.78 + 0.1, 0);
      beacon.userData.policeBeacon = side;
      details.add(beacon);
    }
  }

  _attachModel(actor) {
    if (actor.model) return;
    if (actor.modelIndex == null) return;
    const template = this._modelTemplates[actor.modelIndex];
    if (!template) return;
    const model = cloneSkeleton(template);
    const wheels = [];
    const policeLights = [];
    model.traverse((object) => {
      if (object.isMesh && WHEEL_NAME.test(object.name) && !/brake|damper|caliper/i.test(object.name)) {
        wheels.push(object);
      }
      if (object.userData.policeBeacon) {
        object.material = object.material.clone();
        policeLights.push(object);
      }
    });
    actor.model = model;
    actor.wheels = wheels;
    actor.policeLights = policeLights;
    actor.root.add(model);
    if (this._gridlockMode) {
      const proxy = new THREE.Group();
      for (const part of this._getProceduralPartsTemplate()) {
        const mesh = new THREE.Mesh(part.geometry, part.material);
        mesh.applyMatrix4(part.localMatrix);
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        proxy.add(mesh);
      }
      actor.lodProxy = proxy;
      actor.root.add(proxy);
      model.visible = false;
    }
  }

  _updateGridlockModelLod() {
    const cameraPosition = this.twin.camera.position;
    const detailDistanceSq = GRIDLOCK_DETAIL_DISTANCE_M ** 2;
    for (const actor of this.actors.values()) {
      if (!actor.isGlb || !actor.model || !actor.lodProxy) continue;
      const showDetail = actor.id === this._autopilotId ||
        actor.root.position.distanceToSquared(cameraPosition) <= detailDistanceSq;
      actor.model.visible = showDetail;
      actor.lodProxy.visible = !showDetail;
    }
  }

  _updateModel(actor, dt) {
    if (!actor.model) return;
    const spin = actor.speed_ms * dt / 0.38;
    for (const wheel of actor.wheels) wheel.rotation.x += spin;
    if (!actor.policeLights.length) return;
    const redOn = Math.floor(this._modelTime * 8 + actor.convoyIndex) % 2 === 0;
    for (const light of actor.policeLights) {
      const active = (light.userData.policeBeacon < 0) === redOn;
      light.material.emissiveIntensity = active ? 3.8 : 0.25;
    }
  }

  // -----------------------------------------------------------------------
  // Procedural fleet — InstancedMesh per car-mesh.js part
  // -----------------------------------------------------------------------

  _clearProceduralPool() {
    for (const batch of this._procBatches) {
      for (const part of batch.parts) {
        this.group.remove(part.mesh);
        part.mesh.dispose?.();
      }
    }
    this._procBatches = [];
    this._procReady = false;
  }

  _getProceduralPartsTemplate() {
    if (this._procPartsTemplate) return this._procPartsTemplate;
    const body = new THREE.Object3D();
    body.position.y = 0.55;
    body.updateMatrix();
    const cabin = new THREE.Object3D();
    cabin.position.set(0, 1.08, -0.12);
    cabin.updateMatrix();
    this._procPartsTemplate = [
      {
        geometry: new THREE.BoxGeometry(1.8, 0.65, 4.1),
        material: new THREE.MeshStandardMaterial({
          color: 0xcbd4df,
          roughness: 0.7,
          metalness: 0.08,
        }),
        localMatrix: body.matrix.clone(),
      },
      {
        geometry: new THREE.BoxGeometry(1.45, 0.58, 1.85),
        material: new THREE.MeshStandardMaterial({
          color: 0x536d83,
          roughness: 0.45,
          metalness: 0.12,
        }),
        localMatrix: cabin.matrix.clone(),
      },
    ];
    return this._procPartsTemplate;
  }

  /**
   * Build one InstancedMesh per procedural car part, with spare capacity for
   * respawns outside the single-fleet mode.
   */
  _buildProceduralPool() {
    this._clearProceduralPool();
    const procActors = [...this.actors.values()].filter((a) => !a.isGlb);
    if (procActors.length === 0) { this._procReady = false; return; }

    const template = this._getProceduralPartsTemplate();
    const capacity = this._lightweightMode
      ? Math.max(procActors.length, this._targetFleetSize - this._targetGlbCount)
      : procActors.length + 32;

    const parts = template.map((part) => {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, capacity);
      mesh.frustumCulled = false;
      mesh.count = capacity;
      const zero = new THREE.Matrix4().makeScale(0, 0, 0);
      for (let i = 0; i < capacity; i++) mesh.setMatrixAt(i, zero);
      mesh.instanceMatrix.needsUpdate = true;
      this.group.add(mesh);
      return { mesh, localMatrix: part.localMatrix };
    });

    const freeSlots = [];
    for (let i = capacity - 1; i >= 0; i--) freeSlots.push(i);

    const batch = { parts, capacity, freeSlots };
    this._procBatches.push(batch);
    this._procReady = true;

    // Assign slots to all procedural actors.
    for (const a of procActors) {
      a._procSlotBatch = batch;
      a._procSlotIndex = -1;
      this._assignProceduralSlot(a);
    }
    this._syncProceduralInstances();
  }

  _assignProceduralSlot(actor) {
    const batch = this._procBatches[0];
    if (!batch || batch.freeSlots.length === 0) {
      actor._procSlotBatch = null;
      actor._procSlotIndex = -1;
      return;
    }
    actor._procSlotIndex = batch.freeSlots.pop();
    actor._procSlotBatch = batch;
    actor._dirty = true;
  }

  _releaseProceduralSlot(actor) {
    const batch = actor._procSlotBatch;
    if (!batch || actor._procSlotIndex < 0) return;
    const slot = actor._procSlotIndex;
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const part of batch.parts) {
      part.mesh.setMatrixAt(slot, zero);
      part.mesh.instanceMatrix.needsUpdate = true;
    }
    batch.freeSlots.push(slot);
    actor._procSlotBatch = null;
    actor._procSlotIndex = -1;
  }

  _syncProceduralInstances() {
    if (!this._procBatches.length) return;
    const actorMatrix = this._tmpActorMatrix;
    const world = this._tmpWorldMatrix;
    const batch = this._procBatches[0];
    const touched = new Set();

    for (const a of this.actors.values()) {
      if (!a._dirty || a._procSlotBatch !== batch) continue;
      if (a._procSlotIndex < 0) { a._dirty = false; continue; }
      a.root.updateMatrix();
      actorMatrix.copy(a.root.matrix);
      for (const part of batch.parts) {
        world.multiplyMatrices(actorMatrix, part.localMatrix);
        part.mesh.setMatrixAt(a._procSlotIndex, world);
        touched.add(part.mesh);
      }
      a._dirty = false;
    }
    for (const mesh of touched) mesh.instanceMatrix.needsUpdate = true;
  }

  // -----------------------------------------------------------------------
  // Path helpers (unchanged behaviour)
  // -----------------------------------------------------------------------

  _pickOutgoing(currentEdge, allowUTurn = true) {
    const planned = this._convoyNextByEdge.get(currentEdge.id);
    if (planned && (allowUTurn || planned.id !== `${currentEdge.id}_rev`)) return planned;

    let candidates = (this._outgoingByNode.get(currentEdge.to) || [])
      .filter((e) => e.id !== currentEdge.id);
    if (this._stayOnArterial && currentEdge.route_class === 'arterial') {
      candidates = candidates.filter((e) => e.route_class === 'arterial');
      if (candidates.length === 0) return currentEdge;
    }
    if (candidates.length === 0) {
      if (!allowUTurn) return null;
      const reverse = this._edgeById.get(`${currentEdge.id}_rev`);
      if (reverse) this._convoyNextByEdge.set(currentEdge.id, reverse);
      return reverse || null;
    }

    let bestScore = -Infinity;
    let best = candidates[0];
    for (const e of candidates) {
      let delta = e.heading - currentEdge.heading;
      while (delta >  Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      const score = -Math.abs(delta) + Math.random() * 0.3;
      if (score > bestScore) { bestScore = score; best = e; }
    }
    if (allowUTurn) this._convoyNextByEdge.set(currentEdge.id, best);
    return best;
  }

  _pickStartingEdge(edges) {
    const arterialEdges = edges.filter((edge) => edge.route_class === 'arterial');
    const candidates = arterialEdges.length ? arterialEdges : edges;
    let closest = candidates[0];
    let closestDistanceSq = Infinity;
    for (const edge of candidates) {
      const x = (edge.fromX + edge.toX) * 0.5;
      const z = (edge.fromZ + edge.toZ) * 0.5;
      const distanceSq = x * x + z * z;
      if (distanceSq < closestDistanceSq) { closest = edge; closestDistanceSq = distanceSq; }
    }
    return closest;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }