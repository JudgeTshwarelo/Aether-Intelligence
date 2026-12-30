// frontend/js/traffic-lights.js
// ---------------------------------------------------------------------------
// Real 3D traffic signal heads, one per mapped road approach.
//
// Each signal renders as:
//   • a tall pole at the kerb-side corner of each approach
//   • a signal housing at the top
//   • three high-visibility lamp meshes (red / amber / green) inside the housing
//
// PERFORMANCE:
//   All signal heads are drawn as 6 InstancedMeshes (pole, housing, rim,
//   red-lamp, amber-lamp, green-lamp). That's 6 draw calls instead of ~574,
//   and 6 materials instead of 246. We removed the per-signal PointLights
//   entirely — 82 point lights in the scene caused a shader-variant
//   explosion and 82× per-fragment lighting cost on every lit material.
//   The lamps use per-instance colors and need no extra scene lights.
//
// API (unchanged):
//   const signals = new TrafficLights(twin, cityLoader);
//   signals.build(signalsJson.signals, network);
//   signals.applyStates(wsFrame.signals, wsFrame.time_s);
//   signals.clear();
// ---------------------------------------------------------------------------

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const POLE_HEIGHT_M   = 5.4;
const POLE_RADIUS_M   = 0.12;
const POLE_COLOR      = 0x4a5058;

const HOUSING_W_M     = 0.58;
const HOUSING_H_M     = 1.65;
const HOUSING_D_M     = 0.34;
const HOUSING_COLOR   = 0x1a1e24;
const HOUSING_Y_OFFSET_M = POLE_HEIGHT_M + HOUSING_H_M * 0.5 - 0.1;

const LAMP_RADIUS_M   = 0.21;
const LAMP_DEPTH_M    = 0.08;
const LAMP_SPACING_M  = 0.5;

const LAMP_COLOR = {
  red:   { base: new THREE.Color(0x330000), lit: new THREE.Color(0xff2233) },
  amber: { base: new THREE.Color(0x332200), lit: new THREE.Color(0xffb020) },
  green: { base: new THREE.Color(0x003318), lit: new THREE.Color(0x33ff88) },
};
const APPROACH_SETBACK_M = 6.5;
const KERB_CLEARANCE_M = 0.9;

// ---------------------------------------------------------------------------
// TrafficLights
// ---------------------------------------------------------------------------
export class TrafficLights {
  constructor(twin, cityLoader) {
    this.twin = twin;
    this.cityLoader = cityLoader;

    this.group = new THREE.Group();
    this.group.name = 'traffic-lights';
    twin.getScene().add(this.group);

    // signal id -> actor record: { id, indices, state }
    this.signals = new Map();
    this.approaches = new Map();
    this.headCount = 0;

    // Populated on build(); disposed on clear().
    this._geo = null;
    this._mats = null;
    this._instanced = null;   // { pole, housing, rim, lampRed, lampAmber, lampGreen }
    this._capacity = 0;
  }

  // -----------------------------------------------------------------------
  // Public: build
  // -----------------------------------------------------------------------

  /**
   * @param {Array}  signalsArr  array from signals.json
   * @param {object} network     { nodes, edges }
   */
  build(signalsArr, network) {
    this.clear();
    if (!Array.isArray(signalsArr) || !signalsArr.length) {
      console.warn('[traffic-lights] build() got empty/non-array');
      return;
    }

    this._geo = makeSharedGeometries();
    this._mats = makeSharedMaterials();

    // Keep every incoming edge so each approach receives its own kerb-side head.
    const approachesByNode = new Map();
    if (network && Array.isArray(network.edges)) {
      const nodeById = new Map(
        (network.nodes || [])
          .filter((node) => node && node.id != null)
          .map((node) => [node.id, node]),
      );
      for (const e of network.edges) {
        if (!e || !e.from || !e.to) continue;
        const from = nodeById.get(e.from);
        const to = nodeById.get(e.to);
        if (!from || !to) continue;
        if (!approachesByNode.has(e.to)) approachesByNode.set(e.to, []);
        approachesByNode.get(e.to).push({
          ...e,
          fromLat: from.lat,
          fromLon: from.lon,
          toLat: to.lat,
          toLon: to.lon,
        });
      }
    }

    // Compute every approach transform before allocating the instanced meshes.
    const records = [];
    for (const sig of signalsArr) {
      if (!sig || !sig.id || sig.lat == null || sig.lon == null) continue;
      for (const approach of approachesByNode.get(sig.node_id) || []) {
        const rec = this._computeTransform(sig, approach);
        if (!rec) continue;
        let signalActor = this.signals.get(sig.id);
        if (!signalActor) {
          signalActor = { id: sig.id, indices: [], state: 'off' };
          this.signals.set(sig.id, signalActor);
        }
        const approachActor = {
          id: sig.id,
          edgeId: approach.id,
          indices: [],
          state: 'off',
        };
        this.approaches.set(String(approach.id), approachActor);
        records.push({ ...rec, signalActor, approachActor });
      }
    }
    if (!records.length) {
      console.warn('[traffic-lights] no valid signals to build');
      return;
    }

    const count = records.length;
    this._capacity = count;
    this.headCount = count;

    // ---- InstancedMeshes (6 total) -------------------------------------
    const poleMesh = new THREE.InstancedMesh(this._geo.pole, this._mats.pole, count);
    poleMesh.name = 'signal-poles';
    poleMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

    const housingMesh = new THREE.InstancedMesh(this._geo.housing, this._mats.housing, count);
    housingMesh.name = 'signal-housings';
    housingMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

    const rimMesh = new THREE.InstancedMesh(this._geo.lampRim, this._mats.housing, count * 3);
    rimMesh.name = 'signal-lamp-rims';
    rimMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

    // Lamps — one InstancedMesh per colour so we can change brightness
    // per instance without touching a material.
    const lampRedMesh   = new THREE.InstancedMesh(this._geo.lamp, this._mats.lamp_red,   count);
    const lampAmberMesh = new THREE.InstancedMesh(this._geo.lamp, this._mats.lamp_amber, count);
    const lampGreenMesh = new THREE.InstancedMesh(this._geo.lamp, this._mats.lamp_green, count);
    lampRedMesh.name   = 'signal-lamp-red';
    lampAmberMesh.name = 'signal-lamp-amber';
    lampGreenMesh.name = 'signal-lamp-green';

    // Per-instance colour for the three lamp meshes. Default all-dark.
    for (const lm of [lampRedMesh, lampAmberMesh, lampGreenMesh]) {
      lm.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
      lm.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }

    this._instanced = {
      pole: poleMesh,
      housing: housingMesh,
      rim: rimMesh,
      lampRed: lampRedMesh,
      lampAmber: lampAmberMesh,
      lampGreen: lampGreenMesh,
    };

    // ---- Fill instance matrices ----------------------------------------
    const dummy = new THREE.Object3D();
    const lampFrontZ = HOUSING_D_M + POLE_RADIUS_M + LAMP_DEPTH_M * 0.5 + 0.01;

    for (let i = 0; i < count; i++) {
      const r = records[i];

      // Pole
      dummy.position.set(r.x, r.y + POLE_HEIGHT_M * 0.5, r.z);
      dummy.rotation.set(0, r.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poleMesh.setMatrixAt(i, dummy.matrix);

      // Housing — offset from root in local space (0, yOff, frontZ)
      const localHousing = new THREE.Vector3(0, HOUSING_Y_OFFSET_M, HOUSING_D_M * 0.5 + POLE_RADIUS_M);
      const worldHousing = localHousing.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), r.yaw);
      dummy.position.set(r.x + worldHousing.x, r.y + worldHousing.y, r.z + worldHousing.z);
      dummy.rotation.set(0, r.yaw, 0);
      dummy.updateMatrix();
      housingMesh.setMatrixAt(i, dummy.matrix);

      // Lamps (red/amber/green) + rims — three local positions per signal
      const lampDefs = [
        { mesh: lampRedMesh,   yOff: +LAMP_SPACING_M },
        { mesh: lampAmberMesh, yOff:  0 },
        { mesh: lampGreenMesh, yOff: -LAMP_SPACING_M },
      ];
      for (let k = 0; k < 3; k++) {
        const { mesh, yOff } = lampDefs[k];
        // Lamps protrude from the front face of the housing.
        const local = new THREE.Vector3(0, HOUSING_Y_OFFSET_M + yOff, lampFrontZ);
        const world = local.applyAxisAngle(new THREE.Vector3(0, 1, 0), r.yaw);
        dummy.position.set(r.x + world.x, r.y + world.y, r.z + world.z);
        dummy.rotation.set(Math.PI / 2, r.yaw, 0);   // cylinder faces +Z in local
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);

        // Rim — slightly behind the lamp face
        const rimLocal = new THREE.Vector3(0, HOUSING_Y_OFFSET_M + yOff, lampFrontZ + LAMP_DEPTH_M * 0.5);
        const rimWorld = rimLocal.applyAxisAngle(new THREE.Vector3(0, 1, 0), r.yaw);
        dummy.position.set(r.x + rimWorld.x, r.y + rimWorld.y, r.z + rimWorld.z);
        dummy.rotation.set(Math.PI / 2, r.yaw, 0);
        dummy.updateMatrix();
        rimMesh.setMatrixAt(i * 3 + k, dummy.matrix);
      }

      r.signalActor.indices.push(i);
      r.approachActor.indices.push(i);
    }

    for (const m of [poleMesh, housingMesh, rimMesh, lampRedMesh, lampAmberMesh, lampGreenMesh]) {
      m.instanceMatrix.needsUpdate = true;
      this.group.add(m);
    }
    console.info(
      `[traffic-lights] built ${count} approach heads for ${this.signals.size} mapped signals`,
    );

    // Default all signals to red so the city reads as "signals exist"
    // until the first WS frame arrives.
    this._setAllDefault('red');
  }

  // -----------------------------------------------------------------------
  // Public: applyStates
  // -----------------------------------------------------------------------

  applyStates(statesArr, time_s) {
    if (!Array.isArray(statesArr) || !this._instanced) return;
    let changed = false;
    for (const rec of statesArr) {
      if (!rec || !rec.id) continue;
      const actor = rec.edge_id != null
        ? this.approaches.get(String(rec.edge_id))
        : this.signals.get(rec.id);
      if (!actor) continue;
      changed = this._setLampState(actor, rec.state) || changed;
    }
    if (changed) this._markInstanceColorsDirty();
  }

  // -----------------------------------------------------------------------
  // Public: clear
  // -----------------------------------------------------------------------

  clear() {
    for (const child of [...this.group.children]) this.group.remove(child);
    this.signals.clear();
    this.approaches.clear();
    this.headCount = 0;

    if (this._instanced) {
      for (const m of Object.values(this._instanced)) {
        m.geometry?.dispose?.();
        m.material?.dispose?.();
        if (m.instanceColor) m.dispose?.();
        if (m.dispose) m.dispose();
      }
      this._instanced = null;
    }
    if (this._geo) {
      for (const g of Object.values(this._geo)) g.dispose?.();
      this._geo = null;
    }
    if (this._mats) {
      for (const m of Object.values(this._mats)) m.dispose?.();
      this._mats = null;
    }
    this._capacity = 0;
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  /**
   * Returns { id, x, y, z, yaw } for a signal, or null if invalid.
   * Same math as the old `_buildOne` — root offset from approach edge,
   * yaw facing oncoming traffic.
   */
  _computeTransform(sig, approachEdge) {
    if (!this.cityLoader?.gpsToScene) return null;
    const { x, z } = this.cityLoader.gpsToScene(sig.lat, sig.lon);
    const y = this.cityLoader.groundY?.(x, z) ?? 0;
    if (!approachEdge || approachEdge.fromLat == null) return null;

    const fromPt = this.cityLoader.gpsToScene(approachEdge.fromLat, approachEdge.fromLon);
    const toPt = this.cityLoader.gpsToScene(approachEdge.toLat, approachEdge.toLon);
    const dx = toPt.x - fromPt.x;
    const dz = toPt.z - fromPt.z;
    const length = Math.hypot(dx, dz);
    if (length < 0.1) return null;
    const dirX = dx / length;
    const dirZ = dz / length;
    const sideX = dirZ;
    const sideZ = -dirX;
    const roadHalfWidth = halfWidthFor(approachEdge);
    const offset = roadHalfWidth + KERB_CLEARANCE_M;
    const rx = x - dirX * APPROACH_SETBACK_M + sideX * offset;
    const rz = z - dirZ * APPROACH_SETBACK_M + sideZ * offset;
    const yaw = Math.atan2(-dx, -dz);
    return { id: sig.id, x: rx, y, z: rz, yaw };
  }

  /** Set every signal to the same lamp colour. Used for the initial red. */
  _setAllDefault(state) {
    if (!this._instanced) return;
    let changed = false;
    const actors = this.approaches.size ? this.approaches.values() : this.signals.values();
    for (const actor of actors) {
      changed = this._setLampState(actor, state) || changed;
    }
    if (changed) this._markInstanceColorsDirty();
  }

  /**
   * Change one signal's lamp colour. Writes per-instance colour values on
   * the lamp InstancedMeshes — no material mutation, no scene traversal.
   */
  _setLampState(actor, state) {
    const s = String(state || 'off').toLowerCase();
    if (actor.state === s) return false;
    actor.state = s;

    const litKey =
      s === 'red'   ? 'red'   :
      s === 'amber' ? 'amber' :
      s === 'green' ? 'green' :
      s === 'flashing-amber' ? 'amber' :
      null;

    // Flashing-amber: static representation (draw amber lit); if you want
    // it to blink on real time, drive it from the WS time_s instead.
    const { lampRed, lampAmber, lampGreen } = this._instanced;
    for (const idx of actor.indices) {
      lampRed.setColorAt(idx, litKey === 'red' ? LAMP_COLOR.red.lit : LAMP_COLOR.red.base);
      lampAmber.setColorAt(idx, litKey === 'amber' ? LAMP_COLOR.amber.lit : LAMP_COLOR.amber.base);
      lampGreen.setColorAt(idx, litKey === 'green' ? LAMP_COLOR.green.lit : LAMP_COLOR.green.base);
    }
    return true;
  }

  _markInstanceColorsDirty() {
    const { lampRed, lampAmber, lampGreen } = this._instanced;
    for (const mesh of [lampRed, lampAmber, lampGreen]) {
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Shared geometry + materials
// ---------------------------------------------------------------------------
function makeSharedGeometries() {
  return {
    pole:    new THREE.CylinderGeometry(POLE_RADIUS_M, POLE_RADIUS_M, POLE_HEIGHT_M, 8),
    housing: new THREE.BoxGeometry(HOUSING_W_M, HOUSING_H_M, HOUSING_D_M),
    lamp:    new THREE.CylinderGeometry(LAMP_RADIUS_M, LAMP_RADIUS_M, LAMP_DEPTH_M, 8),
    lampRim: new THREE.TorusGeometry(LAMP_RADIUS_M * 0.92, 0.025, 4, 8),
  };
}

function halfWidthFor(edge) {
  const widths = {
    motorway: 10, trunk: 9, primary: 8, secondary: 7,
    tertiary: 6, residential: 5.2, unclassified: 5,
  };
  const highway = typeof edge.highway === 'string' ? edge.highway : '';
  const routeClass = ['arterial', 'exit', 'filler'].includes(edge.route_class)
    ? edge.route_class
    : edge.highway ? 'arterial' : 'filler';
  const baseWidth = widths[highway] ||
    (routeClass === 'arterial' ? 8 : routeClass === 'exit' ? 6.5 : 5);
  return baseWidth * 0.72 + 1.44;
}

function makeSharedMaterials() {
  return {
    pole: new THREE.MeshStandardMaterial({
      color: POLE_COLOR, metalness: 0.55, roughness: 0.55,
    }),
    housing: new THREE.MeshStandardMaterial({
      color: HOUSING_COLOR, metalness: 0.70, roughness: 0.40,
    }),
    lamp_red: new THREE.MeshBasicMaterial({
      color: 0xffffff, toneMapped: false,
    }),
    lamp_amber: new THREE.MeshBasicMaterial({
      color: 0xffffff, toneMapped: false,
    }),
    lamp_green: new THREE.MeshBasicMaterial({
      color: 0xffffff, toneMapped: false,
    }),
  };
}