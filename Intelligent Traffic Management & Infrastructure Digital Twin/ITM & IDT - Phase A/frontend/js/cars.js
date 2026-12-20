// frontend/js/cars.js
// ---------------------------------------------------------------------------
// Two-vehicle convoy driven on the local road graph. Speed responds to the
// selected cruise target, live congestion, signal states, and following gaps.
//
//   const cars = new Cars(twin, cityLoader);
//   cars.populate(networkFromRoadsJson);   // once, after city loads
//   ws.onmessage -> cars.applyCongestion(msg.congestion_by_edge);
//   renderLoop    -> cars.update(dt);
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const MIN_CONGESTION_SPEED_FACTOR  = 0.15;  // never fully stop (matches congestion.py)
const CONGESTION_SLOWDOWN          = 0.85;  // 1 - 0.85 * cong; cong=1 → 15% speed
const DEFAULT_SPEED_MS             = 13.9;  // ~50 km/h fallback if edge.speed_ms missing
const MAX_MODEL_WIDTH_M            = 2.0;
const CONVOY_GAP_M                 = 3;
const MIN_FOLLOW_GAP_M             = 2;
const FOLLOWING_TIME_S             = 1.8;
const ROAD_WIDTH_BY_HIGHWAY = {
  motorway: 10, trunk: 9, primary: 8, secondary: 7,
  tertiary: 6, residential: 5.2, unclassified: 5,
};

const SMOOTH_TIME = 0.25;                   // seconds — position lerp window
const ROT_SMOOTH  = 0.18;                   // seconds — heading slerp window
const CAR_HEADING_OFFSET = -50 * Math.PI / 180;

const MODEL_LENGTH_M = 4.4;
const MODEL_CATALOG = [
  {
    file: '2010_lamborghini_sesto_elemento_-_scpd_police.glb',
    label: 'Lamborghini Police',
    color: 0xf5f7f8,
    paint: /livery|color_liv/i,
    police: true,
  },
  { file: 'Formula F1.glb', label: 'Formula F1', color: 0xa977ff, paint: /^mat$/i },
];
const WHEEL_NAME = /wheel|tyre|tire|ban_depan|ban_belakang|^(fl|fr|rl|rr)$/i;

// Keep road widths aligned with the procedural surface and lane markings.
function laneOffset(edge) {
  const width = ROAD_WIDTH_BY_HIGHWAY[edge.highway] ||
    (edge.route_class === 'arterial' ? 8 : edge.route_class === 'exit' ? 6.5 : 5);
  const halfWidth = width * 0.72 + 1.44;
  return halfWidth * (edge.route_class === 'arterial' ? 0.25 : 0.5);
}

function createSapsTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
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

    // id -> actor
    this.actors = new Map();

    // edge id -> edge, enriched with precomputed world coordinates
    this._edgeById = new Map();

    // node id -> { lat, lon, x, y, z }
    this._nodeById = new Map();

    // node id -> outgoing edges
    this._outgoingByNode = new Map();

    // edge id -> congestion [0, 1]
    this._congestion = {};
    this._signalStates = new Map();
    this._convoyNextByEdge = new Map();
    this._autopilotId = null;
    this._autopilotTargetKmh = 68;
    this._fleetCruiseSpeedKmh = 68;
    this._collisionTest = null;

    this._nextId = 0;
    this._modelTemplates = new Array(MODEL_CATALOG.length).fill(null);
    this._modelTime = 0;
    this._loadModelTemplates();
  }

  // -----------------------------------------------------------------------
  // Public: populate / onCityChanged / applyCongestion / update / count
  // -----------------------------------------------------------------------

  /**
   * Spawn the Formula F1 and police Lamborghini as a two-car convoy.
   *
   * @param {object} network
   *   {
   *     nodes: [{ id, lat, lon }],
   *     edges: [{ id, from, to, length_m, speed_ms,
   *               route_class?, highway?, name? }]
   *   }
   */
  populate(network) {
    this._clear();

    if (!network || !Array.isArray(network.nodes) || !Array.isArray(network.edges)) {
      console.warn('[cars] populate() called with malformed network');
      return;
    }

    // Convert each graph node once; terrain raycasts are cached by CityLoader.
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
        id: e.id,
        from: e.from,
        to: e.to,
        length_m: Number(e.length_m) || 1,
        speed_ms: Number(e.speed_ms) || DEFAULT_SPEED_MS,
        // New: class / highway / name preserved for future per-class behaviour.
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
      const aR = Math.PI / 180;
      const dx = (edge.toLon - edge.fromLon) *
        Math.cos((edge.fromLat + edge.toLat) * 0.5 * aR);
      const dz = edge.toLat - edge.fromLat;
      edge.heading = Math.atan2(dx, dz);
      this._edgeById.set(e.id, edge);

      if (!this._outgoingByNode.has(edge.from)) this._outgoingByNode.set(edge.from, []);
      this._outgoingByNode.get(edge.from).push(edge);
    }

    const edges = [...this._edgeById.values()];
    if (edges.length === 0) {
      console.warn('[cars] no valid edges — nothing to populate');
      return;
    }

    const targetCount = MODEL_CATALOG.length;
    // Choose a connected route near the map center so both vehicles are visible.
    const firstEdge = this._pickStartingEdge(edges);
    const convoyPath = firstEdge ? [firstEdge] : [];
    let pathLength = firstEdge?.length_m || 0;
    const requiredLength = (targetCount - 1) * (MODEL_LENGTH_M + CONVOY_GAP_M);

    while (convoyPath.length && pathLength < requiredLength) {
      const current = convoyPath[convoyPath.length - 1];
      let next = this._convoyNextByEdge.get(current.id);
      if (!next) {
        next = this._pickOutgoing(current);
        if (next) this._convoyNextByEdge.set(current.id, next);
      }
      if (!next) break;
      convoyPath.push(next);
      pathLength += next.length_m;
    }

    const convoyCount = Math.min(
      targetCount,
      Math.floor(pathLength / (MODEL_LENGTH_M + CONVOY_GAP_M)) + 1,
    );
    const spacing = MODEL_LENGTH_M + CONVOY_GAP_M;
    for (let i = 0; i < convoyCount; i++) {
      const routeDistance = i * spacing;
      let distance = routeDistance;
      let edge = convoyPath[convoyPath.length - 1];
      let t = 1;
      for (const segment of convoyPath) {
        if (distance <= segment.length_m) {
          edge = segment;
          t = clamp01(distance / segment.length_m);
          break;
        }
        distance -= segment.length_m;
      }
      this._spawnOnEdge(edge, t, routeDistance);
    }

    for (const actor of this.actors.values()) this._attachModel(actor);

    console.info(`[cars] populated ${this.actors.size} GLB cars in a convoy across ${edges.length} edges`);
  }

  /** Re-seat on a new city. */
  onCityChanged(cityLoader) {
    this.cityLoader = cityLoader;
    this._clear();
  }

  /**
   * Apply the live congestion field. Retunes each car's speed from the
   * congestion value of the edge it's currently on.
   *
   * @param {object} byEdge   { edge_id: congestion_in_0_to_1 }
   */
  applyCongestion(byEdge) {
    if (!byEdge || typeof byEdge !== 'object') return;
    this._congestion = byEdge;
  }

  setSignalStates(statesArr) {
    if (!Array.isArray(statesArr)) return;
    this._signalStates.clear();
    for (const signal of statesArr) {
      if (signal?.node_id == null || !signal.state) continue;
      this._signalStates.set(String(signal.node_id), String(signal.state).toLowerCase());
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
  }

  getAutopilotStatus(id = this._autopilotId) {
    const actor = this.actors.get(id);
    if (!actor) return null;
    const edge = this._edgeById.get(actor.edgeId);
    if (!edge) return null;
    return {
      speedKmh: actor.speed_ms * 3.6,
      targetSpeedKmh: this._autopilotTargetKmh,
      signalState: this._signalStates.get(String(edge.to)) || null,
      signalDistanceM: Math.max(0, (1 - actor.t) * edge.length_m),
      reason: actor.autopilotReason || 'CRUISING',
      collisionTest: this._collisionTest?.actorId === actor.id
        ? this._collisionTest.stage
        : 'idle',
    };
  }

  startCollisionTest(id = this._autopilotId) {
    if (!id || id !== this._autopilotId || !this.actors.has(id)) return false;
    this._collisionTest = { actorId: id, distanceM: 32, stage: 'active' };
    return true;
  }

  /** Advance every car along its edge. Call once per render frame. */
  update(dt, speedMultiplier = 1) {
    if (!this.cityLoader) return;
    if (!Number.isFinite(dt) || dt <= 0) return;

    const simulationDt = dt * Math.max(0.1, Number(speedMultiplier) || 1);
    this._modelTime += simulationDt;
    const k  = 1 - Math.exp(-dt / SMOOTH_TIME);
    const kr = 1 - Math.exp(-dt / ROT_SMOOTH);

    const orderedActors = [...this.actors.values()]
      .sort((a, b) => b.convoyIndex - a.convoyIndex);
    for (const a of orderedActors) {
      let edge = this._edgeById.get(a.edgeId);
      if (!edge) continue;
      const isSelectedVehicle = a.id === this._autopilotId;
      this._updateAutopilotSpeed(a, edge, simulationDt);

      if (this._limitFollowingSpeed(a, simulationDt)) {
        a.autopilotReason = 'FOLLOWING TRAFFIC';
      }

      // Traverse short edges safely when the simulation speed is raised.
      let remainingTime = simulationDt;
      let transitions = 0;
      while (remainingTime > 0 && a.speed_ms > 0 && transitions < 8) {
        const timeToEnd = ((1 - a.t) * edge.length_m) / a.speed_ms;
        if (remainingTime < timeToEnd) {
          const distanceTravelled = a.speed_ms * remainingTime;
          a.t += distanceTravelled / edge.length_m;
          a.routeDistance += distanceTravelled;
          remainingTime = 0;
          break;
        }

        a.routeDistance += (1 - a.t) * edge.length_m;
        remainingTime -= timeToEnd;
        const next = this._pickOutgoing(edge);
        if (next) {
          a.edgeId = next.id;
          a.t = 0.0;
          edge = next;
          this._updateAutopilotSpeed(a, edge, remainingTime);
          if (this._limitFollowingSpeed(a, remainingTime)) {
            a.autopilotReason = 'FOLLOWING TRAFFIC';
          }
        } else {
          // Dead end — park on the terminal node's position.
          a.t = 1.0;
          a.speed_ms = 0;
          remainingTime = 0;
        }
        transitions++;
      }

      if (isSelectedVehicle && this._collisionTest?.actorId === a.id) {
        const test = this._collisionTest;
        if (test.stage === 'active') {
          test.distanceM = Math.max(0, test.distanceM - a.speed_ms * simulationDt);
          if (a.speed_ms < 0.35) {
            test.stage = 'complete';
            test.completedAt = performance.now();
          }
        } else if (test.stage === 'complete' && performance.now() - test.completedAt > 2500) {
          this._collisionTest = null;
        }
      }

      // ---- Compute world pose -----------------------------------------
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

      // ---- Smooth toward target ---------------------------------------
      if (a.root.position.lengthSq() === 0) {
        a.root.position.copy(a.targetPos);
        a.currentHeading = a.targetHeading;
      } else {
        a.root.position.lerp(a.targetPos, k);

        let d = a.targetHeading - a.currentHeading;
        while (d >  Math.PI) d -= Math.PI * 2;
        while (d < -Math.PI) d += Math.PI * 2;
        a.currentHeading += d * kr;
      }
      a.root.rotation.y = a.currentHeading + CAR_HEADING_OFFSET;
      this._updateModel(a, simulationDt);
    }
  }

  count() { return this.actors.size; }
  getById(id) { return this.actors.get(id) || null; }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  _clear() {
    for (const actor of this.actors.values()) {
      if (actor.root.parent === this.group) this.group.remove(actor.root);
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
  }

  _spawnOnEdge(edge, t, routeDistance) {
    const convoyIndex = this._nextId++;
    const id = `C-${convoyIndex}`;

    const root = new THREE.Object3D();
    root.name = `car:${id}`;
    root.userData = { kind: 'car', id };

    // Initial speed — if we already have congestion, honour it.
    const cong = clamp01(this._congestion[edge.id] ?? 0);
    const speed = Math.min(
      edge.speed_ms * Math.max(MIN_CONGESTION_SPEED_FACTOR, 1.0 - CONGESTION_SLOWDOWN * cong),
      this._fleetCruiseSpeedKmh / 3.6,
    );

    const actor = {
      id, root,
      modelIndex: convoyIndex % MODEL_CATALOG.length,
      vehicleName: MODEL_CATALOG[convoyIndex % MODEL_CATALOG.length].label,
      model: null,
      wheels: [],
      policeLights: [],
      convoyIndex,
      edgeId: edge.id,
      t: clamp01(t),
      routeDistance,
      speed_ms: speed,
      targetPos: new THREE.Vector3(),
      targetHeading: 0,
      currentHeading: 0,
    };

    this._snapActorToEdge(actor, edge);
    this.actors.set(id, actor);
    this.group.add(root);
    this._attachModel(actor);
    return actor;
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
    actor.root.rotation.y = actor.currentHeading + CAR_HEADING_OFFSET;
    actor.targetPos.copy(actor.root.position);
  }

  _fleetSpeed(edge) {
    const congestion = clamp01(this._congestion[edge.id] ?? 0);
    return (this._fleetCruiseSpeedKmh / 3.6) *
      Math.max(MIN_CONGESTION_SPEED_FACTOR, 1.0 - CONGESTION_SLOWDOWN * congestion);
  }

  _updateAutopilotSpeed(actor, edge, dt) {
    const congestion = clamp01(this._congestion[edge.id] ?? 0);
    const cruiseSpeed = (this._autopilotTargetKmh / 3.6) *
      Math.max(MIN_CONGESTION_SPEED_FACTOR, 1.0 - CONGESTION_SLOWDOWN * congestion);
    let desiredSpeed = cruiseSpeed;
    let reason = actor.speed_ms < cruiseSpeed - 0.35 ? 'ACCELERATING' : 'CRUISING';
    const signalState = this._signalStates.get(String(edge.to));
    const signalApproach = signalState === 'red' || signalState === 'amber';
    const distanceToStop = Math.max(
      0,
      (1 - actor.t) * edge.length_m - Math.min(5, edge.length_m * 0.1),
    );

    if (signalApproach) {
      const signalSpeed = Math.sqrt(2 * 4.5 * distanceToStop);
      if (signalSpeed < desiredSpeed) {
        desiredSpeed = signalSpeed;
        reason = signalSpeed < 0.35
          ? `WAITING AT ${signalState.toUpperCase()}`
          : `STOPPING FOR ${signalState.toUpperCase()}`;
      }

    }

    const test = this._collisionTest?.actorId === actor.id ? this._collisionTest : null;
    if (test?.stage === 'active') {
      const obstacleSpeed = Math.sqrt(2 * 4.5 * Math.max(0, test.distanceM - 3));
      if (obstacleSpeed < desiredSpeed) {
        desiredSpeed = obstacleSpeed;
        reason = obstacleSpeed < 0.35 ? 'COLLISION TEST STOPPED' : 'COLLISION TEST BRAKING';
      }
    } else if (test?.stage === 'complete') {
      desiredSpeed = 0;
      reason = 'COLLISION TEST COMPLETE';
    }

    const acceleration = desiredSpeed < actor.speed_ms ? 4.5 : 2.2;
    actor.speed_ms += Math.sign(desiredSpeed - actor.speed_ms) *
      Math.min(Math.abs(desiredSpeed - actor.speed_ms), acceleration * dt);
    actor.autopilotReason = reason;
  }

  _limitFollowingSpeed(actor, dt) {
    const leader = this.actors.get(`C-${actor.convoyIndex + 1}`);
    if (!leader) return false;

    const bumperGap = leader.routeDistance - actor.routeDistance - MODEL_LENGTH_M;
    const safeSpeed = leader.speed_ms +
      Math.max(0, bumperGap - MIN_FOLLOW_GAP_M) /
        Math.max(FOLLOWING_TIME_S, dt);
    if (safeSpeed >= actor.speed_ms) return false;

    actor.speed_ms = safeSpeed;
    return true;
  }

  async _loadModelTemplates() {
    const loader = new GLTFLoader();
    await Promise.all(MODEL_CATALOG.map(async (config, index) => {
      try {
        const url = `/static/cars/${encodeURIComponent(config.file)}`;
        const gltf = await loader.loadAsync(url);
        const model = gltf.scene;
        this._prepareModel(model, config);
        this._modelTemplates[index] = model;
        for (const actor of this.actors.values()) this._attachModel(actor);
        console.info(`[cars] loaded vehicle model ${config.file}`);
      } catch (error) {
        console.error(`[cars] could not load vehicle model ${config.file}:`, error);
      }
    }));
  }

  _prepareModel(model, config) {
    model.traverse((object) => {
      if (!object.isMesh || !object.material) return;
      object.castShadow = false;
      object.receiveShadow = false;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      const painted = materials.map((material) => {
        if (!config.paint.test(material.name || '')) return material;
        const clone = material.clone();
        clone.color.setHex(config.color);
        if ('metalness' in clone) clone.metalness = Math.max(clone.metalness, 0.25);
        if ('roughness' in clone) clone.roughness = Math.min(clone.roughness, 0.38);
        return clone;
      });
      object.material = Array.isArray(object.material) ? painted : painted[0];
    });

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
    details.scale.set(
      1 / model.scale.x,
      1 / model.scale.y,
      1 / model.scale.z,
    );
    model.add(details);

    const sideMaterial = new THREE.MeshBasicMaterial({
      map: SAPS_TEXTURE,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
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

    for (const [side, color, emissive] of [
      [-1, 0xff3349, 0xff0018],
      [1, 0x328cff, 0x075aff],
    ]) {
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.16, 12, 8),
        new THREE.MeshStandardMaterial({
          color,
          emissive,
          emissiveIntensity: 3.8,
          toneMapped: false,
        }),
      );
      beacon.position.set(
        side * dimensions.x * 0.15,
        dimensions.y * 0.78 + 0.1,
        0,
      );
      beacon.userData.policeBeacon = side;
      details.add(beacon);
    }
  }

  _attachModel(actor) {
    if (actor.model) return;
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

  /**
   * Pick an outgoing edge from the current edge's terminal node.
   * Prefers edges whose bearing is closest to a straight continuation,
   * so cars read as "driving through" rather than randomly u-turning.
   */
  _pickOutgoing(currentEdge) {
    const planned = this._convoyNextByEdge.get(currentEdge.id);
    if (planned) return planned;

    // Every edge starting from currentEdge.to becomes a candidate.
    const candidates = (this._outgoingByNode.get(currentEdge.to) || [])
      .filter((e) => e.id !== currentEdge.id);
    if (candidates.length === 0) {
      // U-turn as last resort — reverse edge if it exists.
      const reverse = this._edgeById.get(`${currentEdge.id}_rev`);
      if (reverse) this._convoyNextByEdge.set(currentEdge.id, reverse);
      return reverse || null;
    }

    // Weight candidates by "straightness" relative to current heading.
    let bestScore = -Infinity;
    let best = candidates[0];
    for (const e of candidates) {
      let delta = e.heading - currentEdge.heading;
      while (delta >  Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      // Score: prefer straight (|delta| near 0), penalise sharp turns.
      const score = -Math.abs(delta) + Math.random() * 0.3;
      if (score > bestScore) { bestScore = score; best = e; }
    }
    this._convoyNextByEdge.set(currentEdge.id, best);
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
      if (distanceSq < closestDistanceSq) {
        closest = edge;
        closestDistanceSq = distanceSq;
      }
    }
    return closest;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}