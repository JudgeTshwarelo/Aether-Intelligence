// frontend/js/roads-overlay.js
// ---------------------------------------------------------------------------
// Procedural road ribbons + lane markings + crosswalks from the OSM road graph.
//
// Design:
//   • One asphalt ribbon per edge, with congestion tint applied at runtime
//   • Centre line: dashed white for local roads, double yellow for arterials
//   • Solid outer edge lines
//   • Crosswalks + stop bars at every signalised node's approach edges
//   • Everything is merged into 5 BufferGeometries so ~3000 edges cost
//     5 draw calls, not 3000
//
// API:
//   const overlay = new RoadsOverlay(twin, cityLoader);
//   overlay.build(network, signals);        // once, after load
//   overlay.applyCongestion(by_edge);       // every state frame
//   overlay.clear();                        // city change
//
// `network` shape (from backend /api/nodes + /api/edges):
//   {
//     nodes: [{ id, lat, lon }],
//     edges: [{ id, from, to, length_m, speed_ms,
//               route_class, highway, name }]
//   }
//
// `signals` shape (from signals.json):
//   { signals: [{ id, node_id, lat, lon, cycle_s, phases }] }
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const RIBBON_LIFT_M       = 0.05;   // metres above groundY — avoids z-fight
const CONGESTION_RED_TINT = 0.65;   // how much red bleeds in at cong=1

const WIDTH_BY_CLASS = {
  arterial: 9.0,
  exit:     7.0,
  filler:   5.0,
};
const HIGHWAY_WIDTH_MULT = 1.5;
const HIGHWAY_CLASS      = 'arterial';   // if highway && no class, treat as arterial

const MARKING_COLOR      = 0xf0f0f0;     // white
const MARKING_COLOR_YELLOW = 0xffd45e;   // double centre line on arterials
const MARKING_OPACITY    = 0.85;
const EDGE_LINE_INSET_M  = 0.35;         // how far in from the ribbon edge
const EDGE_LINE_WIDTH_M  = 0.12;
const CENTRE_LINE_WIDTH_M = 0.10;
const CENTRE_DOUBLE_GAP_M = 0.16;        // gap between double yellow lines
const DASH_LEN_M         = 3.0;
const DASH_GAP_M         = 2.0;

const CROSSWALK_BAR_LEN_M = 2.6;         // length of each zebra bar
const CROSSWALK_BAR_W_M   = 0.45;
const CROSSWALK_BAR_GAP_M = 0.55;
const CROSSWALK_SETBACK_M = 3.5;         // distance from signal node
const STOP_BAR_WIDTH_M    = 0.30;

// ---------------------------------------------------------------------------
// Slightly vary the asphalt shade by road class without using neon colors.
// ---------------------------------------------------------------------------
const CLASS_TINT = {
  arterial: new THREE.Color('#3b3b38'),
  exit:     new THREE.Color('#36383a'),
  filler:   new THREE.Color('#333639'),
};
const CONGESTION_RED = new THREE.Color('#ff2222');

function classOf(edge) {
  if (edge.route_class && CLASS_TINT[edge.route_class]) return edge.route_class;
  if (edge.highway) return HIGHWAY_CLASS;
  return 'filler';
}

function ribbonWidthOf(edge) {
  const base = WIDTH_BY_CLASS[classOf(edge)] || WIDTH_BY_CLASS.filler;
  return edge.highway ? base * HIGHWAY_WIDTH_MULT : base;
}

// ---------------------------------------------------------------------------
// RoadsOverlay
// ---------------------------------------------------------------------------
export class RoadsOverlay {
  constructor(twin, cityLoader) {
    this.twin = twin;
    this.cityLoader = cityLoader;

    this.group = new THREE.Group();
    this.group.name = 'roads-overlay';
    twin.getScene().add(this.group);

    this._network = null;
    this._edges   = null;      // id -> enriched edge
    this._nodeById = null;     // id -> { lat, lon }

    // Merged meshes
    this._ribbons = null;      // THREE.Mesh with vertex-coloured asphalt
    this._whiteMarkings = null;
    this._yellowMarkings = null;

    // Per-vertex bookkeeping so applyCongestion can recolour ribbons
    this._ribbonVertEdgeId = [];   // vertex index -> edge.id
    this._ribbonBaseColor  = [];   // vertex index -> THREE.Color (class tint)

    // Materials — kept around for dispose()
    this._mats = {};
  }

  // -----------------------------------------------------------------------
  // Public: build
  // -----------------------------------------------------------------------

  /**
   * @param {object} network  { nodes: [...], edges: [...] }
   * @param {object} signals  { signals: [...] }
   */
  build(network, signals) {
    this.clear();

    if (!network || !Array.isArray(network.nodes) || !Array.isArray(network.edges)) {
      console.warn('[roads-overlay] build() got malformed network');
      return;
    }

    this._network = network;
    this._nodeById = new Map();
    for (const n of network.nodes) {
      if (n && n.id != null) this._nodeById.set(n.id, n);
    }

    this._edges = new Map();
    const validEdges = [];
    for (const e of network.edges) {
      if (!e || !e.id || !e.from || !e.to) continue;
      const a = this._nodeById.get(e.from);
      const b = this._nodeById.get(e.to);
      if (!a || !b) continue;
      const enriched = {
        id: e.id, from: e.from, to: e.to,
        length_m: Number(e.length_m) || 1,
        speed_ms: Number(e.speed_ms) || 13.9,
        route_class: classOf(e),
        highway: !!e.highway,
        name: e.name || '',
        fromLat: a.lat, fromLon: a.lon,
        toLat: b.lat, toLon: b.lon,
      };
      this._edges.set(e.id, enriched);
      validEdges.push(enriched);
    }

    this._buildRibbons(validEdges);
    this._buildMarkings(validEdges, signals);

    console.info(
      `[roads-overlay] built ${validEdges.length} edges ` +
      `(${this._ribbonVertEdgeId.length} ribbon verts, ` +
      `${this._countTriangles(this._whiteMarkings) + this._countTriangles(this._yellowMarkings)} marking tris)`
    );
  }

  // -----------------------------------------------------------------------
  // Public: apply congestion
  // -----------------------------------------------------------------------

  /**
   * @param {object} byEdge  { edge_id: value in [0,1] }
   */
  applyCongestion(byEdge) {
    if (!this._ribbons || !this._ribbons.geometry) return;

    const geom = this._ribbons.geometry;
    const colorAttr = geom.attributes.color;
    if (!colorAttr) return;

    const hasMap = byEdge && typeof byEdge === 'object' && Object.keys(byEdge).length > 0;

    const tmp = new THREE.Color();
    for (let i = 0; i < this._ribbonVertEdgeId.length; i++) {
      const eid = this._ribbonVertEdgeId[i];
      const base = this._ribbonBaseColor[i];

      if (!hasMap) {
        colorAttr.setXYZ(i, base.r, base.g, base.b);
        continue;
      }

      const cong = clamp01(byEdge[eid] ?? 0);
      // Lerp toward red by congestion, but never more than CONGESTION_RED_TINT.
      const k = cong * CONGESTION_RED_TINT;
      tmp.setRGB(
        base.r * (1 - k) + CONGESTION_RED.r * k,
        base.g * (1 - k) + CONGESTION_RED.g * k,
        base.b * (1 - k) + CONGESTION_RED.b * k,
      );
      colorAttr.setXYZ(i, tmp.r, tmp.g, tmp.b);
    }
    colorAttr.needsUpdate = true;
  }

  getRoadMeshes() {
    return this._ribbons ? [this._ribbons] : [];
  }

  // -----------------------------------------------------------------------
  // Public: clear
  // -----------------------------------------------------------------------
  clear() {
    for (const key of ['ribbons', 'whiteMarkings', 'yellowMarkings']) {
      const m = this[`_${key}`];
      if (m) {
        this.group.remove(m);
        m.geometry?.dispose?.();
        this[`_${key}`] = null;
      }
    }
    for (const k of Object.keys(this._mats)) {
      this._mats[k]?.map?.dispose?.();
      this._mats[k]?.dispose?.();
    }
    this._mats = {};
    this._ribbonVertEdgeId = [];
    this._ribbonBaseColor = [];
    this._edges = null;
    this._nodeById = null;
    this._network = null;
  }

  // -----------------------------------------------------------------------
  // Ribbon geometry
  // -----------------------------------------------------------------------
  _buildRibbons(edges) {
    const positions = [];
    const uvs = [];
    const colors = [];
    const indices = [];
    let vBase = 0;

    for (const edge of edges) {
      const w = ribbonWidthOf(edge) * 0.5;
      const tint = CLASS_TINT[classOf(edge)] || CLASS_TINT.filler;

      // Compute the two endpoints' world coords + groundY.
      const p0 = this._scenePoint(edge.fromLat, edge.fromLon);
      const p1 = this._scenePoint(edge.toLat,   edge.toLon);
      if (!p0 || !p1) continue;

      // Direction + perpendicular in the XZ plane.
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.01) continue;
      const nx = -dz / len;
      const nz =  dx / len;

      // Four corners: p0-left, p0-right, p1-left, p1-right.
      const corners = [
        [p0.x + nx * w, p0.y, p0.z + nz * w],
        [p0.x - nx * w, p0.y, p0.z - nz * w],
        [p1.x + nx * w, p1.y, p1.z + nz * w],
        [p1.x - nx * w, p1.y, p1.z - nz * w],
      ];

      for (const [x, y, z] of corners) {
        positions.push(x, y, z);
        uvs.push(x / 12, z / 12);
        colors.push(tint.r, tint.g, tint.b);
        this._ribbonVertEdgeId.push(edge.id);
        this._ribbonBaseColor.push(tint);
      }

      // Two triangles: 0,1,2 and 1,3,2 (winding doesn't matter for basic mat).
      indices.push(vBase, vBase + 1, vBase + 2);
      indices.push(vBase + 1, vBase + 3, vBase + 2);
      vBase += 4;
    }

    if (positions.length === 0) return;

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();

    this._mats.ribbon = new THREE.MeshStandardMaterial({
      map: makeAsphaltTexture(),
      vertexColors: true,
      roughness: 0.96,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
    });

    this._ribbons = new THREE.Mesh(geom, this._mats.ribbon);
    this._ribbons.name = 'roads-overlay:ribbons';
    this._ribbons.renderOrder = 2;
    this.group.add(this._ribbons);
  }

  // -----------------------------------------------------------------------
  // Markings (white + yellow)
  // -----------------------------------------------------------------------
  _buildMarkings(edges, signals) {
    const whiteBatches = [];
    const yellowBatches = [];

    // --- Per-edge markings ---------------------------------------------
    for (const edge of edges) {
      const w = ribbonWidthOf(edge) * 0.5;
      const p0 = this._scenePoint(edge.fromLat, edge.fromLon);
      const p1 = this._scenePoint(edge.toLat,   edge.toLon);
      if (!p0 || !p1) continue;

      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.5) continue;
      const nx = -dz / len;
      const nz =  dx / len;
      const dirx = dx / len;
      const dirz = dz / len;

      // Outer edge lines (white, solid) at ±(w - inset)
      const inset = Math.max(0.05, w - EDGE_LINE_INSET_M);
      this._pushQuad(
        whiteBatches,
        p0, p1, nx, nz,   inset, EDGE_LINE_WIDTH_M * 0.5,
      );
      this._pushQuad(
        whiteBatches,
        p0, p1, nx, nz,  -inset, EDGE_LINE_WIDTH_M * 0.5,
      );

      // Centre line
      if (classOf(edge) === 'arterial') {
        // Double solid yellow at ±CENTRE_DOUBLE_GAP_M
        this._pushQuad(
          yellowBatches,
          p0, p1, nx, nz,  CENTRE_DOUBLE_GAP_M, CENTRE_LINE_WIDTH_M * 0.5,
        );
        this._pushQuad(
          yellowBatches,
          p0, p1, nx, nz, -CENTRE_DOUBLE_GAP_M, CENTRE_LINE_WIDTH_M * 0.5,
        );
      } else {
        // Dashed white at centre
        this._pushDashes(
          whiteBatches,
          p0, p1, nx, nz, dirx, dirz, len,
          0, CENTRE_LINE_WIDTH_M * 0.5,
        );
      }
    }

    // --- Crosswalks + stop bars at signalised nodes ---------------------
    if (signals && Array.isArray(signals.signals)) {
      const signalNodeIds = new Set();
      for (const s of signals.signals) {
        if (s && s.node_id) signalNodeIds.add(s.node_id);
      }

      // Approach edges = edges whose `to` is a signalised node.
      for (const edge of edges) {
        if (!signalNodeIds.has(edge.to)) continue;

        const w = ribbonWidthOf(edge) * 0.5;
        const p0 = this._scenePoint(edge.fromLat, edge.fromLon);
        const p1 = this._scenePoint(edge.toLat,   edge.toLon);
        if (!p0 || !p1) continue;

        const dx = p1.x - p0.x;
        const dz = p1.z - p0.z;
        const len = Math.hypot(dx, dz);
        if (len < 5) continue;
        const nx = -dz / len;
        const nz =  dx / len;
        const dirx = dx / len;
        const dirz = dz / len;

        // Crosswalk centre, `CROSSWALK_SETBACK_M` before the node.
        const cwCx = p1.x - dirx * CROSSWALK_SETBACK_M;
        const cwCz = p1.z - dirz * CROSSWALK_SETBACK_M;
        const cwY  = p1.y;

        // Zebra bars across the ribbon, perpendicular to direction.
        const totalWidth = w * 2;
        const barCount = Math.max(4, Math.floor(totalWidth / (CROSSWALK_BAR_W_M + CROSSWALK_BAR_GAP_M)));
        const spanStart = -w + CROSSWALK_BAR_GAP_M * 0.5;
        for (let i = 0; i < barCount; i++) {
          const offset = spanStart + i * (CROSSWALK_BAR_W_M + CROSSWALK_BAR_GAP_M);
          const bx = cwCx + nx * offset;
          const bz = cwCz + nz * offset;
          // Each bar is a small quad centered on (bx,bz), running along the
          // ribbon direction (length = CROSSWALK_BAR_LEN_M, width = CROSSWALK_BAR_W_M).
          this._pushBar(
            whiteBatches,
            bx, cwY, bz,
            dirx, dirz,
            CROSSWALK_BAR_LEN_M * 0.5,
            CROSSWALK_BAR_W_M * 0.5,
          );
        }

        // Stop bar further back, across the right-hand approach lane only.
        const stopCx = cwCx - dirx * 0.6;
        const stopCz = cwCz - dirz * 0.6;
        const laneHalfW = w;    // half of one direction; assume 2-way
        const stopOffset = w * 0.5;   // centre of right lane
        this._pushBar(
          whiteBatches,
          stopCx + nx * stopOffset, cwY, stopCz + nz * stopOffset,
          nx, nz,
          STOP_BAR_WIDTH_M * 0.5,
          laneHalfW * 0.5,
        );
      }
    }

    // --- Merge and materialise -----------------------------------------
    this._whiteMarkings  = this._mergeBatches(whiteBatches, MARKING_COLOR, 'white');
    this._yellowMarkings = this._mergeBatches(yellowBatches, MARKING_COLOR_YELLOW, 'yellow');

    if (this._whiteMarkings)  this.group.add(this._whiteMarkings);
    if (this._yellowMarkings) this.group.add(this._yellowMarkings);
  }

  _mergeBatches(geoms, colorHex, name) {
    if (!geoms.length) return null;
    const merged = BufferGeometryUtils.mergeGeometries(geoms, false);
    for (const g of geoms) g.dispose();
    if (!merged) {
      console.warn(`[roads-overlay] merge failed for ${name}`);
      return null;
    }
    this._mats[name] = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: MARKING_OPACITY,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(merged, this._mats[name]);
    mesh.name = `roads-overlay:${name}`;
    mesh.renderOrder = 3;
    return mesh;
  }

  // -----------------------------------------------------------------------
  // Geometry helpers — push a quad representing a stripe segment
  // -----------------------------------------------------------------------

  /**
   * Push a quad representing a line of width `widthHalf` at lateral offset
   * `lateralOffset` from the centreline, running the whole edge p0→p1.
   */
  _pushQuad(batch, p0, p1, nx, nz, lateralOffset, widthHalf) {
    const ox = nx * lateralOffset;
    const oz = nz * lateralOffset;
    const wx = nx * widthHalf;
    const wz = nz * widthHalf;
    const y = (p0.y + p1.y) * 0.5 + 0.02;

    const verts = new Float32Array([
      p0.x + ox + wx, y, p0.z + oz + wz,
      p0.x + ox - wx, y, p0.z + oz - wz,
      p1.x + ox + wx, y, p1.z + oz + wz,
      p1.x + ox - wx, y, p1.z + oz - wz,
    ]);
    const idx = new Uint16Array([0, 1, 2, 1, 3, 2]);

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    batch.push(g);
  }

  /**
   * Dashed line: split the edge into DASH_LEN/DASH_GAP segments and emit
   * a quad for each dash. `lateralOffset` and `widthHalf` place it across
   * the ribbon.
   */
  _pushDashes(batch, p0, p1, nx, nz, dirx, dirz, totalLen, lateralOffset, widthHalf) {
    const step = DASH_LEN_M + DASH_GAP_M;
    for (let s = 0; s < totalLen; s += step) {
      const e = Math.min(s + DASH_LEN_M, totalLen);
      if (e - s < 0.3) continue;

      const ax = p0.x + dirx * s;
      const az = p0.z + dirz * s;
      const bx = p0.x + dirx * e;
      const bz = p0.z + dirz * e;
      const y  = (p0.y + p1.y) * 0.5 + 0.02;

      const ox = nx * lateralOffset;
      const oz = nz * lateralOffset;
      const wx = nx * widthHalf;
      const wz = nz * widthHalf;

      const verts = new Float32Array([
        ax + ox + wx, y, az + oz + wz,
        ax + ox - wx, y, az + oz - wz,
        bx + ox + wx, y, bz + oz + wz,
        bx + ox - wx, y, bz + oz - wz,
      ]);
      const idx = new Uint16Array([0, 1, 2, 1, 3, 2]);

      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(verts, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      batch.push(g);
    }
  }

  /**
   * Push a bar (small quad) centred at (cx, cz), oriented along direction
   * (dirx, dirz), with half-length `halfLen` and half-width `halfWid`.
   */
  _pushBar(batch, cx, y, cz, dirx, dirz, halfLen, halfWid) {
    const nx = -dirz;
    const nz =  dirx;
    const y2 = y + 0.03;

    const verts = new Float32Array([
      cx + dirx * halfLen + nx * halfWid, y2, cz + dirz * halfLen + nz * halfWid,
      cx + dirx * halfLen - nx * halfWid, y2, cz + dirz * halfLen - nz * halfWid,
      cx - dirx * halfLen + nx * halfWid, y2, cz - dirz * halfLen + nz * halfWid,
      cx - dirx * halfLen - nx * halfWid, y2, cz - dirz * halfLen - nz * halfWid,
    ]);
    const idx = new Uint16Array([0, 1, 2, 1, 3, 2]);

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    batch.push(g);
  }

  // -----------------------------------------------------------------------
  // GPS → scene, with lift and groundY fallback
  // -----------------------------------------------------------------------
  _scenePoint(lat, lon) {
    if (!this.cityLoader?.gpsToScene) return null;
    const { x, z } = this.cityLoader.gpsToScene(lat, lon);
    const g = this.cityLoader.groundY?.(x, z);
    const y = (g == null ? 0 : g) + RIBBON_LIFT_M;
    return { x, y, z };
  }

  // -----------------------------------------------------------------------
  // Misc
  // -----------------------------------------------------------------------
  _countTriangles(mesh) {
    if (!mesh || !mesh.geometry) return 0;
    const idx = mesh.geometry.index;
    return idx ? idx.count / 3 : 0;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function makeAsphaltTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create the road texture canvas');

  ctx.fillStyle = '#b0b0b0';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < 3200; i++) {
    const shade = Math.random() < 0.5 ? 20 : 235;
    const alpha = 0.05 + Math.random() * 0.12;
    ctx.fillStyle = `rgba(${shade}, ${shade}, ${shade}, ${alpha})`;
    ctx.fillRect(Math.random() * canvas.width, Math.random() * canvas.height, 1, 1);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}