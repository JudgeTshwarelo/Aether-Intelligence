// frontend/js/procedural-map.js
import * as THREE from 'three';

const MARKING_LIFT = 0.035;
const STREETLIGHT_SPACING = 85;
const LANE_DASH_LENGTH = 3;
const LANE_DASH_GAP = 3;
const LANE_DASH_PERIOD = LANE_DASH_LENGTH + LANE_DASH_GAP;
const CROSSWALK_BAR_WIDTH = 0.45;
const CROSSWALK_BAR_GAP = 0.55;
const CLASS_TINT = {
  arterial: new THREE.Color(0xf28a2e),
  exit: new THREE.Color(0xb96627),
  filler: new THREE.Color(0x353b3d),
};

// --- Route finder budget ------------------------------------------------
// The formula route is decorative. Cap the work hard so it can never block
// the main thread on a big graph. If no loop is found within budget the
// route is simply skipped — the map still loads.
const ROUTE_MAX_POPS = 2500;   // Dijkstra node expansions before giving up
const ROUTE_MIN_LEN  = 650;
const ROUTE_MAX_LEN  = 2200;
const ROUTE_MAX_CANDIDATES = 40;

function roadClass(edge) {
  if (['arterial', 'exit', 'filler'].includes(edge.route_class)) return edge.route_class;
  return edge.highway ? 'arterial' : 'filler';
}

function roadHalfWidth(edge) {
  const widths = {
    motorway: 10, trunk: 9, primary: 8, secondary: 7,
    tertiary: 6, residential: 5.2, unclassified: 5,
  };
  const highway = typeof edge.highway === 'string' ? edge.highway : '';
  return (widths[highway] || (roadClass(edge) === 'arterial' ? 8 : roadClass(edge) === 'exit' ? 6.5 : 5)) * 0.72 + 1.44;
}

function makeBatch(withColors = false) {
  return {
    positions: [],
    indices: [],
    count: 0,
    colors: withColors ? [] : null,
    roadSegments: withColors ? [] : null,
  };
}

function pushQuad(batch, corners, color = null) {
  const base = batch.positions.length / 3;
  for (const point of corners) batch.positions.push(point[0], point[1], point[2]);
  batch.indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  if (batch.colors) {
    for (let index = 0; index < 4; index++) {
      batch.colors.push(color.r, color.g, color.b);
    }
  }
  batch.count++;
}

function makeMesh(batch, color, name, options = {}) {
  if (!batch.positions.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(batch.positions, 3));
  if (batch.colors) geometry.setAttribute('color', new THREE.Float32BufferAttribute(batch.colors, 3));
  if (options.map) {
    const uvs = new Float32Array(batch.positions.length / 3 * 2);
    for (let index = 0; index < batch.positions.length / 3; index++) {
      uvs[index * 2] = batch.positions[index * 3] / 6;
      uvs[index * 2 + 1] = batch.positions[index * 3 + 2] / 6;
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }
  geometry.setIndex(batch.indices);
  geometry.computeVertexNormals();
  const material = options.basic
    ? new THREE.MeshBasicMaterial({
      color,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      toneMapped: false,
    })
    : new THREE.MeshStandardMaterial({
      color: batch.colors ? 0xffffff : color,
      vertexColors: Boolean(batch.colors),
      map: options.map || null,
      roughness: options.map ? 0.92 : 0.96,
      metalness: 0,
      side: THREE.DoubleSide,
    });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.renderOrder = options.basic ? 5 : 2;
  return mesh;
}

function project(cityLoader, lat, lon) {
  const point = cityLoader.gpsToScene(lat, lon);
  return { x: point.x, y: 0, z: point.z };
}

function makeAsphaltTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create the asphalt texture canvas.');

  context.fillStyle = '#f4f4f4';
  context.fillRect(0, 0, canvas.width, canvas.height);
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 3000; i++) {
    const shade = random() < 0.5 ? 24 : 232;
    context.fillStyle = `rgba(${shade}, ${shade}, ${shade}, ${0.025 + random() * 0.09})`;
    context.fillRect(random() * canvas.width, random() * canvas.height, 1, 1);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function dashStartOffset(point, directionX, directionZ) {
  const projected = point.x * directionX + point.z * directionZ;
  let phase = projected % LANE_DASH_PERIOD;
  if (phase < 0) phase += LANE_DASH_PERIOD;
  return phase < LANE_DASH_LENGTH ? -phase : LANE_DASH_PERIOD - phase;
}

function countDashes(p0, p1) {
  const dx = p1.x - p0.x;
  const dz = p1.z - p0.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.5) return 0;
  const first = dashStartOffset(p0, dx / length, dz / length);
  let count = 0;
  for (let start = first; start < length; start += LANE_DASH_PERIOD) {
    if (start + LANE_DASH_LENGTH > 0) count++;
  }
  return count;
}

function pushDashedStripe(batch, p0, p1, nx, nz, halfWidth, lateralOffset) {
  const dx = p1.x - p0.x;
  const dz = p1.z - p0.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.5) return;
  const first = dashStartOffset(p0, dx / length, dz / length);
  for (let start = first; start < length; start += LANE_DASH_PERIOD) {
    const dashStart = Math.max(0, start);
    const dashEnd = Math.min(start + LANE_DASH_LENGTH, length);
    if (dashEnd > dashStart) {
      pushStripeTyped(batch, p0, p1, nx, nz, halfWidth, lateralOffset, dashStart, dashEnd);
    }
  }
}

// ---------------------------------------------------------------------------
// Road surface
// ---------------------------------------------------------------------------
function buildRoadSurface(scene, cityLoader, network, nodesById) {
  const group = new THREE.Group();
  group.name = 'procedural-road-network';

  const shoulder = makeBatch();
  const asphalt = makeBatch(true);
  const uniqueEdges = new Map();
  const junctions = new Map();
  for (const edge of network.edges) {
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const key = [edge.from, edge.to].sort().join('|');
    const existing = uniqueEdges.get(key);
    if (existing) {
      if (!existing.edgeIds.includes(edge.id)) existing.edgeIds.push(edge.id);
      continue;
    }
    uniqueEdges.set(key, { ...edge, edgeIds: [edge.id], from, to });
    for (const nodeId of [edge.from, edge.to]) {
      if (!junctions.has(nodeId)) junctions.set(nodeId, { degree: 0, radius: 0 });
      const junction = junctions.get(nodeId);
      junction.degree++;
      junction.radius = Math.max(junction.radius, roadHalfWidth(edge));
    }
  }

  for (const edge of uniqueEdges.values()) {
    const p0 = project(cityLoader, edge.from.lat, edge.from.lon);
    const p1 = project(cityLoader, edge.to.lat, edge.to.lon);
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const length = Math.hypot(dx, dz);
    if (length < 0.5) continue;
    const nx = -dz / length;
    const nz = dx / length;
    const halfWidth = roadHalfWidth(edge);
    const shoulderWidth = halfWidth + 0.9;
    pushQuad(shoulder, [
      [p0.x + nx * shoulderWidth, 0, p0.z + nz * shoulderWidth],
      [p0.x - nx * shoulderWidth, 0, p0.z - nz * shoulderWidth],
      [p1.x + nx * shoulderWidth, 0, p1.z + nz * shoulderWidth],
      [p1.x - nx * shoulderWidth, 0, p1.z - nz * shoulderWidth],
    ]);
    const baseColor = CLASS_TINT[roadClass(edge)] || CLASS_TINT.filler;
    const vertexStart = asphalt.positions.length / 3;
    pushQuad(asphalt, [
      [p0.x + nx * halfWidth, 0.012, p0.z + nz * halfWidth],
      [p0.x - nx * halfWidth, 0.012, p0.z - nz * halfWidth],
      [p1.x + nx * halfWidth, 0.012, p1.z + nz * halfWidth],
      [p1.x - nx * halfWidth, 0.012, p1.z - nz * halfWidth],
    ], baseColor);
    asphalt.roadSegments.push({
      vertexStart,
      edgeIds: edge.edgeIds,
      baseColor,
      routeClass: roadClass(edge),
      congested: false,
    });
  }

  const shoulderMesh = makeMesh(shoulder, 0x626967, 'road-shoulders');
  const asphaltMesh = makeMesh(asphalt, 0x3c4244, 'road-asphalt', {
    map: asphalt.positions.length ? makeAsphaltTexture() : null,
  });
  const redColor = new THREE.Color(0xff1717);
  const applyCongestion = (congestedEdgeIds) => {
    if (!asphaltMesh || !congestedEdgeIds) return;
    const colors = asphaltMesh.geometry.getAttribute('color');
    let changed = false;
    for (const segment of asphalt.roadSegments) {
      const congested = segment.edgeIds.some((edgeId) => congestedEdgeIds.has(edgeId));
      if (congested === segment.congested) continue;
      segment.congested = congested;
      const color = congested ? redColor : segment.baseColor;
      for (let vertex = 0; vertex < 4; vertex++) {
        colors.setXYZ(segment.vertexStart + vertex, color.r, color.g, color.b);
      }
      changed = true;
    }
    if (changed) colors.needsUpdate = true;
  };
  if (shoulderMesh) group.add(shoulderMesh);
  if (asphaltMesh) group.add(asphaltMesh);

  const junctionMaterial = new THREE.MeshStandardMaterial({ color: 0xb96627, roughness: 0.96, metalness: 0 });
  const junctionGeometry = new THREE.CircleGeometry(1, 12);
  const junctionMesh = new THREE.InstancedMesh(
    junctionGeometry, junctionMaterial, junctions.size,
  );
  const transform = new THREE.Object3D();
  let junctionCount = 0;
  for (const [nodeId, junction] of junctions) {
    if (junction.degree < 3) continue;
    const node = nodesById.get(nodeId);
    const point = project(cityLoader, node.lat, node.lon);
    transform.position.set(point.x, 0.013, point.z);
    transform.rotation.set(-Math.PI / 2, 0, 0);
    transform.scale.set(junction.radius, junction.radius, 1);
    transform.updateMatrix();
    junctionMesh.setMatrixAt(junctionCount++, transform.matrix);
  }
  if (junctionCount) {
    junctionMesh.count = junctionCount;
    junctionMesh.name = 'road-junctions';
    group.add(junctionMesh);
  }
  scene.add(group);
  return {
    group,
    mesh: asphaltMesh,
    edgeCount: uniqueEdges.size,
    applyCongestion,
    congestedEdgeCount: () => asphalt.roadSegments.reduce(
      (count, segment) => count + Number(segment.congested),
      0,
    ),
    arterialSegmentCount: () => asphalt.roadSegments.reduce(
      (count, segment) => count + Number(segment.routeClass === 'arterial'),
      0,
    ),
    congestedArterialSegmentCount: () => asphalt.roadSegments.reduce(
      (count, segment) => count + Number(
        segment.routeClass === 'arterial' && segment.congested,
      ),
      0,
    ),
  };
}

// ---------------------------------------------------------------------------
// Markings
// ---------------------------------------------------------------------------
function pushStripe(batch, p0, p1, nx, nz, halfWidth, lateralOffset, start, end) {
  const dx = p1.x - p0.x;
  const dz = p1.z - p0.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.01 || end <= start) return;
  const dirX = dx / length;
  const dirZ = dz / length;
  const offsetX = nx * lateralOffset;
  const offsetZ = nz * lateralOffset;
  const wideX = nx * halfWidth;
  const wideZ = nz * halfWidth;
  const yA = p0.y + (p1.y - p0.y) * (start / length) + MARKING_LIFT;
  const yB = p0.y + (p1.y - p0.y) * (end / length) + MARKING_LIFT;
  const ax = p0.x + dirX * start + offsetX;
  const az = p0.z + dirZ * start + offsetZ;
  const bx = p0.x + dirX * end + offsetX;
  const bz = p0.z + dirZ * end + offsetZ;
  pushQuad(batch, [
    [ax + wideX, yA, az + wideZ],
    [ax - wideX, yA, az - wideZ],
    [bx + wideX, yB, bz + wideZ],
    [bx - wideX, yB, bz - wideZ],
  ]);
}

function pushCrosswalkBar(batch, centerPoint, dirX, dirZ, halfLength, halfWidth) {
  const nx = -dirZ;
  const nz = dirX;
  const y = centerPoint.y + MARKING_LIFT + 0.02;
  pushQuad(batch, [
    [centerPoint.x + dirX * halfLength + nx * halfWidth, y, centerPoint.z + dirZ * halfLength + nz * halfWidth],
    [centerPoint.x + dirX * halfLength - nx * halfWidth, y, centerPoint.z + dirZ * halfLength - nz * halfWidth],
    [centerPoint.x - dirX * halfLength + nx * halfWidth, y, centerPoint.z - dirZ * halfLength + nz * halfWidth],
    [centerPoint.x - dirX * halfLength - nx * halfWidth, y, centerPoint.z - dirZ * halfLength - nz * halfWidth],
  ]);
}

// ---------------------------------------------------------------------------
// Markings
//
// Markings are batched into typed arrays and use basic materials, so they
// remain crisp without adding per-road draw calls or lighting cost.
// ---------------------------------------------------------------------------
function buildRoadMarkings(scene, cityLoader, network, signals, nodesById) {
  const group = new THREE.Group();
  group.name = 'road-markings';

  // Pre-size typed-array batches. We count what we'll draw first so the
  // arrays are exact (no over-allocation, no growth reallocs).
  let whiteQuads = 0;
  let yellowQuads = 0;

  const uniqueEdges = [];
  const seenSegments = new Set();
  for (const edge of network.edges) {
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const key = [edge.from, edge.to].sort().join('|');
    if (!seenSegments.has(key)) {
      seenSegments.add(key);
      uniqueEdges.push({ ...edge, from, to });
    }
  }

  // Count pass — matches the emission pass exactly.
  for (const edge of uniqueEdges) {
    const rc = roadClass(edge);
    whiteQuads += 2;
    if (rc === 'arterial') yellowQuads += 2;
    const p0 = project(cityLoader, edge.from.lat, edge.from.lon);
    const p1 = project(cityLoader, edge.to.lat, edge.to.lon);
    const length = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    const dashCount = countDashes(p0, p1);
    whiteQuads += dashCount * (rc === 'arterial' ? 2 : 1);
  }
  const signalList = Array.isArray(signals) ? signals : [];
  const signalNodeIds = new Set(signalList.map((signal) => signal.node_id));
  const markedApproaches = [];
  const seenApproaches = new Set();
  for (const edge of network.edges) {
    if (!edge || !edge.to || !signalNodeIds.has(edge.to)) continue;
    const approachKey = `${edge.from}|${edge.to}`;
    if (seenApproaches.has(approachKey)) continue;
    seenApproaches.add(approachKey);
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const p0 = project(cityLoader, from.lat, from.lon);
    const p1 = project(cityLoader, to.lat, to.lon);
    const length = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (length < 5) continue;
    const halfWidth = roadHalfWidth(edge);
    const barCount = Math.max(
      4,
      Math.floor((halfWidth * 2) / (CROSSWALK_BAR_WIDTH + CROSSWALK_BAR_GAP)),
    );
    markedApproaches.push({ p0, p1, length, halfWidth, barCount });
    whiteQuads += barCount + (length >= 12 ? 1 : 0);
  }

  // Every quad uses four positions and six indices.
  const whiteBuf  = makeTypedBatch(whiteQuads);
  const yellowBuf = makeTypedBatch(yellowQuads);

  // ---- Emission pass ---------------------------------------------------
  for (const edge of uniqueEdges) {
    const rc = roadClass(edge);
    const p0 = project(cityLoader, edge.from.lat, edge.from.lon);
    const p1 = project(cityLoader, edge.to.lat, edge.to.lon);
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const length = Math.hypot(dx, dz);
    if (length < 0.5) continue;
    const nx = -dz / length;
    const nz = dx / length;
    const halfWidth = roadHalfWidth(edge);
    const edgeOffset = Math.max(0.2, halfWidth - 0.45);

    pushStripeTyped(whiteBuf, p0, p1, nx, nz, 0.18, edgeOffset, 0, length);
    pushStripeTyped(whiteBuf, p0, p1, nx, nz, 0.18, -edgeOffset, 0, length);
    if (rc === 'arterial') {
      pushStripeTyped(yellowBuf, p0, p1, nx, nz, 0.09, 0.18, 0, length);
      pushStripeTyped(yellowBuf, p0, p1, nx, nz, 0.09, -0.18, 0, length);
    }
    const laneOffsets = rc === 'arterial'
      ? [-halfWidth * 0.5, halfWidth * 0.5]
      : [0];
    for (const offset of laneOffsets) {
      pushDashedStripe(whiteBuf, p0, p1, nx, nz, 0.12, offset);
    }
  }

  // Zebra crossings run across the road, with a transverse stop bar upstream.
  for (const approach of markedApproaches) {
    const { p0, p1, length, halfWidth, barCount } = approach;
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const dirX = dx / length;
    const dirZ = dz / length;
    const normalX = -dirZ;
    const normalZ = dirX;
    const cx = p1.x - dirX * 3.5;
    const cz = p1.z - dirZ * 3.5;
    const firstOffset = -((barCount - 1) * (CROSSWALK_BAR_WIDTH + CROSSWALK_BAR_GAP)) * 0.5;
    if (length >= 12) {
      pushCrosswalkBarTyped(whiteBuf, {
        x: p1.x - dirX * 7,
        y: 0,
        z: p1.z - dirZ * 7,
      }, normalX, normalZ, Math.max(0.1, halfWidth - 0.45), 0.15);
    }
    for (let i = 0; i < barCount; i++) {
      const offset = firstOffset + i * (CROSSWALK_BAR_WIDTH + CROSSWALK_BAR_GAP);
      pushCrosswalkBarTyped(whiteBuf, {
        x: cx + normalX * offset, y: 0, z: cz + normalZ * offset,
      }, dirX, dirZ, 1.3, CROSSWALK_BAR_WIDTH * 0.5);
    }
  }

  // ---- Materialise -----------------------------------------------------
  const whiteMesh  = buildMeshFromTypedBatch(whiteBuf,  0xffffff, 'white-road-markings');
  const yellowMesh = buildMeshFromTypedBatch(yellowBuf, 0xf4c842, 'yellow-road-markings');
  if (whiteMesh)  group.add(whiteMesh);
  if (yellowMesh) group.add(yellowMesh);

  scene.add(group);
  return { group, count: whiteBuf.count + yellowBuf.count };
}

// --- Typed-array marking helpers -------------------------------------------

function makeTypedBatch(maxQuads) {
  // Keep a valid buffer for empty batches; degenerate edges may use fewer slots.
  const n = Math.max(1, maxQuads);
  return {
    pos:    new Float32Array(n * 4 * 3),
    col:    null,
    idx:    new Uint32Array(n * 6),
    count:  0,
    cap:    n,
  };
}

function pushQuadTyped(batch, corners) {
  if (batch.count >= batch.cap) return;   // safety — never overflow
  const base = batch.count * 4;
  const p = batch.pos;
  for (let i = 0; i < 4; i++) {
    const c = corners[i];
    const j = (base + i) * 3;
    p[j]     = c[0];
    p[j + 1] = c[1];
    p[j + 2] = c[2];
  }
  const ix = batch.count * 6;
  const ind = batch.idx;
  ind[ix]     = base;
  ind[ix + 1] = base + 1;
  ind[ix + 2] = base + 2;
  ind[ix + 3] = base + 1;
  ind[ix + 4] = base + 3;
  ind[ix + 5] = base + 2;
  batch.count++;
}

function pushStripeTyped(batch, p0, p1, nx, nz, halfWidth, lateralOffset, start, end) {
  const dx = p1.x - p0.x;
  const dz = p1.z - p0.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.01 || end <= start) return;
  const dirX = dx / length;
  const dirZ = dz / length;
  const offsetX = nx * lateralOffset;
  const offsetZ = nz * lateralOffset;
  const wideX = nx * halfWidth;
  const wideZ = nz * halfWidth;
  const yA = p0.y + (p1.y - p0.y) * (start / length) + MARKING_LIFT;
  const yB = p0.y + (p1.y - p0.y) * (end   / length) + MARKING_LIFT;
  const ax = p0.x + dirX * start + offsetX;
  const az = p0.z + dirZ * start + offsetZ;
  const bx = p0.x + dirX * end   + offsetX;
  const bz = p0.z + dirZ * end   + offsetZ;
  pushQuadTyped(batch, [
    [ax + wideX, yA, az + wideZ],
    [ax - wideX, yA, az - wideZ],
    [bx + wideX, yB, bz + wideZ],
    [bx - wideX, yB, bz - wideZ],
  ]);
}

function pushCrosswalkBarTyped(batch, centerPoint, dirX, dirZ, halfLength, halfWidth) {
  const nx = -dirZ;
  const nz = dirX;
  const y = centerPoint.y + MARKING_LIFT + 0.02;
  pushQuadTyped(batch, [
    [centerPoint.x + dirX * halfLength + nx * halfWidth, y, centerPoint.z + dirZ * halfLength + nz * halfWidth],
    [centerPoint.x + dirX * halfLength - nx * halfWidth, y, centerPoint.z + dirZ * halfLength - nz * halfWidth],
    [centerPoint.x - dirX * halfLength + nx * halfWidth, y, centerPoint.z - dirZ * halfLength + nz * halfWidth],
    [centerPoint.x - dirX * halfLength - nx * halfWidth, y, centerPoint.z - dirZ * halfLength - nz * halfWidth],
  ]);
}

function buildMeshFromTypedBatch(batch, color, name) {
  if (!batch.count) return null;
  // Slice down to the exact used size.
  const posCount = batch.count * 4 * 3;
  const idxCount = batch.count * 6;
  const positions = batch.pos.subarray(0, posCount);
  const indices   = batch.idx.subarray(0, idxCount);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  // NOTE: MeshBasicMaterial does NOT use normals. We deliberately skip
  // computeVertexNormals() — that pass on ~220k vertices was hundreds of ms
  // of main-thread time and produced data the shader never reads.

  const material = new THREE.MeshBasicMaterial({
    color,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.renderOrder = 5;
  return mesh;
}

// ---------------------------------------------------------------------------
// Street lights — zero per-site allocations (was the 2nd-biggest load cost)
// ---------------------------------------------------------------------------
const instanceDummy = new THREE.Object3D();
const _scratchYawQ  = new THREE.Quaternion();
const _scratchUp    = new THREE.Vector3(0, 1, 0);
const _scratchRight = new THREE.Vector3(1, 0, 0);
const _scratchIn    = new THREE.Vector3();
const _scratchArmQ  = new THREE.Quaternion();
const _scratchBase  = new THREE.Vector3();
const _scratchPos   = new THREE.Vector3();

function setInstance(mesh, index, rootPosition, yaw, localX, localY, localZ) {
  _scratchYawQ.setFromAxisAngle(_scratchUp, yaw);
  _scratchPos.set(localX, localY, localZ).applyQuaternion(_scratchYawQ).add(rootPosition);
  instanceDummy.position.copy(_scratchPos);
  instanceDummy.quaternion.copy(_scratchYawQ);
  instanceDummy.scale.set(1, 1, 1);
  instanceDummy.updateMatrix();
  mesh.setMatrixAt(index, instanceDummy.matrix);
}

function makeStreetLights(scene, cityLoader, network, nodesById) {
  const groupedEdges = new Map();
  const seenSegments = new Set();
  for (const edge of network.edges) {
    if (roadClass(edge) === 'filler') continue;
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const segmentKey = [edge.from, edge.to].sort().join('|');
    if (seenSegments.has(segmentKey)) continue;
    seenSegments.add(segmentKey);
    const wayKey = edge.osm_id != null ? String(edge.osm_id) : (edge.name || edge.id);
    if (!groupedEdges.has(wayKey)) groupedEdges.set(wayKey, []);
    groupedEdges.get(wayKey).push({ ...edge, from, to });
  }

  const sites = [];
  for (const edges of groupedEdges.values()) {
    let distance = STREETLIGHT_SPACING * 0.5;
    let travelled = 0;
    let sideIndex = 0;
    for (const edge of edges) {
      const p0 = project(cityLoader, edge.from.lat, edge.from.lon);
      const p1 = project(cityLoader, edge.to.lat, edge.to.lon);
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const length = Math.hypot(dx, dz);
      if (length < 0.5) continue;
      while (distance <= travelled + length) {
        const t = (distance - travelled) / length;
        const normalX = -dz / length;
        const normalZ = dx / length;
        const side = sideIndex % 2 === 0 ? -1 : 1;
        const offset = roadHalfWidth(edge) + 1.5;
        sites.push({
          x: p0.x + dx * t + normalX * offset * side,
          y: 0,
          z: p0.z + dz * t + normalZ * offset * side,
          inwardX: -normalX * side,
          inwardZ: -normalZ * side,
        });
        sideIndex++;
        distance += STREETLIGHT_SPACING;
      }
      travelled += length;
    }
  }

  const group = new THREE.Group();
  group.name = 'street-lights';
  if (!sites.length) {
    scene.add(group);
    return { group, count: 0 };
  }
  const poleMaterial    = new THREE.MeshStandardMaterial({ color: 0x4c5558, metalness: 0.65, roughness: 0.42 });
  const armMaterial     = new THREE.MeshStandardMaterial({ color: 0x626b6d, metalness: 0.55, roughness: 0.45 });
  const fixtureMaterial = new THREE.MeshStandardMaterial({ color: 0x252c2b, metalness: 0.45, roughness: 0.4 });
  const bulbMaterial    = new THREE.MeshStandardMaterial({
    color: 0xffd58b, emissive: 0xffc66d, emissiveIntensity: 2.4, toneMapped: false,
  });
  const poleMesh    = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.14, 0.2, 10.5, 8), poleMaterial, sites.length);
  const armMesh     = new THREE.InstancedMesh(new THREE.BoxGeometry(1.5, 0.1, 0.1), armMaterial, sites.length);
  const fixtureMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.78, 0.24, 0.42), fixtureMaterial, sites.length);
  const bulbMesh    = new THREE.InstancedMesh(new THREE.SphereGeometry(0.22, 8, 6), bulbMaterial, sites.length);

  for (let index = 0; index < sites.length; index++) {
    const site = sites[index];
    _scratchIn.set(site.inwardX, 0, site.inwardZ).normalize();
    _scratchArmQ.setFromUnitVectors(_scratchRight, _scratchIn);
    _scratchBase.set(site.x, site.y, site.z);

    // Pole: base + (0, 5.25, 0)
    instanceDummy.position.set(site.x, site.y + 5.25, site.z);
    instanceDummy.quaternion.identity();
    instanceDummy.scale.set(1, 1, 1);
    instanceDummy.updateMatrix();
    poleMesh.setMatrixAt(index, instanceDummy.matrix);

    // Arm: base + inward*0.75 + (0, 10.2, 0), rotated by armQuaternion
    instanceDummy.position.copy(_scratchBase)
      .addScaledVector(_scratchIn, 0.75);
    instanceDummy.position.y += 10.2;
    instanceDummy.quaternion.copy(_scratchArmQ);
    instanceDummy.updateMatrix();
    armMesh.setMatrixAt(index, instanceDummy.matrix);

    // Fixture: base + inward*1.65 + (0, 10.2, 0)
    instanceDummy.position.copy(_scratchBase)
      .addScaledVector(_scratchIn, 1.65);
    instanceDummy.position.y += 10.2;
    instanceDummy.updateMatrix();
    fixtureMesh.setMatrixAt(index, instanceDummy.matrix);

    // Bulb: fixture - (0, 0.17, 0), unrotated
    instanceDummy.position.y -= 0.17;
    instanceDummy.quaternion.identity();
    instanceDummy.updateMatrix();
    bulbMesh.setMatrixAt(index, instanceDummy.matrix);
  }

  for (const mesh of [poleMesh, armMesh, fixtureMesh, bulbMesh]) {
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }
  scene.add(group);
  return { group, count: sites.length };
}

// ---------------------------------------------------------------------------
// Formula route — decorative. Bounded single Dijkstra, never blocks.
// ---------------------------------------------------------------------------
class MinHeap {
  constructor() { this.items = []; }
  push(item) {
    const items = this.items;
    items.push(item);
    let index = items.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (items[parent].cost <= item.cost) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = item;
  }
  pop() {
    const items = this.items;
    if (!items.length) return null;
    const first = items[0];
    const last = items.pop();
    if (items.length) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        if (left >= items.length) break;
        const child = right < items.length && items[right].cost < items[left].cost ? right : left;
        if (items[child].cost >= last.cost) break;
        items[index] = items[child];
        index = child;
      }
      items[index] = last;
    }
    return first;
  }
  get length() { return this.items.length; }
}

function segmentKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Find a decorative driving loop on the arterial/exit subgraph.
 *
 * Bounded: ONE Dijkstra (with a hard pop-count cap) to reach the graph's
 * farthest arterial node from the centre, then a short bounded walk to
 * close the loop back to the start. If anything fails within budget we
 * return null — the caller skips drawing the line. We never scan the
 * whole graph per candidate like the old code did.
 */
function buildDrivingRoute(network, nodesById, cityLoader) {
  const positionByNode = new Map();
  const segments = new Map();
  const adjacency = new Map();
  for (const edge of network.edges) {
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const key = segmentKey(edge.from, edge.to);
    if (segments.has(key)) continue;
    const fromPoint = project(cityLoader, from.lat, from.lon);
    const toPoint = project(cityLoader, to.lat, to.lon);
    positionByNode.set(from.id, fromPoint);
    positionByNode.set(to.id, toPoint);
    const segLen = Math.hypot(toPoint.x - fromPoint.x, toPoint.z - fromPoint.z);
    if (segLen < 1) continue;
    const seg = {
      key,
      fromId: from.id,
      toId: to.id,
      length: segLen,
      routeClass: roadClass(edge),
    };
    segments.set(key, seg);
    for (const [nodeId, otherId] of [[from.id, to.id], [to.id, from.id]]) {
      if (!adjacency.has(nodeId)) adjacency.set(nodeId, []);
      adjacency.get(nodeId).push({
        otherId, key, length: segLen, routeClass: seg.routeClass,
      });
    }
  }
  if (!segments.size) return null;

  // Pick the arterial/exit segment closest to the centre as our seed.
  const arterialSegments = [...segments.values()]
    .filter(s => s.routeClass === 'arterial' || s.routeClass === 'exit');
  if (!arterialSegments.length) return null;

  let seed = null;
  let bestCentreDist = Infinity;
  for (const seg of arterialSegments) {
    const a = positionByNode.get(seg.fromId);
    const b = positionByNode.get(seg.toId);
    const d = Math.hypot((a.x + b.x) * 0.5, (a.z + b.z) * 0.5);
    if (d < bestCentreDist) { bestCentreDist = d; seed = seg; }
  }
  if (!seed) return null;

  // ONE bounded Dijkstra from seed.fromId. We don't stop at a target —
  // we just want a path that ends on an arterial/exit node far enough
  // from the seed to make a loop in the length band.
  const costs = new Map([[seed.fromId, 0]]);
  const previous = new Map();
  const pending = new MinHeap();
  pending.push({ id: seed.fromId, cost: 0 });
  let pops = 0;
  let bestEndpointId = null;
  let bestEndpointDist = 0;

  while (pending.length && pops < ROUTE_MAX_POPS) {
    const current = pending.pop();
    pops++;
    if (current.cost !== costs.get(current.id)) continue;

    const curPos = positionByNode.get(current.id);
    if (curPos) {
      const dx = curPos.x - positionByNode.get(seed.fromId).x;
      const dz = curPos.z - positionByNode.get(seed.fromId).z;
      const d = Math.hypot(dx, dz);
      if (d > bestEndpointDist && d < ROUTE_MAX_LEN * 1.5) {
        bestEndpointDist = d;
        bestEndpointId = current.id;
      }
    }

    for (const edge of adjacency.get(current.id) || []) {
      const penalty = edge.routeClass === 'arterial' ? 1
                    : edge.routeClass === 'exit' ? 1.05 : 1.18;
      const nextCost = current.cost + edge.length * penalty;
      if (nextCost >= (costs.get(edge.otherId) ?? Infinity)) continue;
      costs.set(edge.otherId, nextCost);
      previous.set(edge.otherId, { from: current.id });
      pending.push({ id: edge.otherId, cost: nextCost });
    }
  }

  if (!bestEndpointId || bestEndpointId === seed.fromId) return null;

  // Reconstruct the outbound path.
  const outbound = [bestEndpointId];
  for (let cursor = bestEndpointId; cursor !== seed.fromId;) {
    const step = previous.get(cursor);
    if (!step) return null;
    cursor = step.from;
    outbound.push(cursor);
  }
  outbound.reverse();
  if (outbound.length < 3) return null;

  // Close the loop: one more short bounded Dijkstra from endpoint back to start.
  const closeCosts = new Map([[bestEndpointId, 0]]);
  const closePrev = new Map();
  const closePending = new MinHeap();
  closePending.push({ id: bestEndpointId, cost: 0 });
  let closePops = 0;
  while (closePending.length && closePops < ROUTE_MAX_POPS) {
    const cur = closePending.pop();
    closePops++;
    if (cur.cost !== closeCosts.get(cur.id)) continue;
    if (cur.id === seed.fromId) break;
    for (const edge of adjacency.get(cur.id) || []) {
      const penalty = edge.routeClass === 'arterial' ? 1
                    : edge.routeClass === 'exit' ? 1.05 : 1.18;
      const nextCost = cur.cost + edge.length * penalty;
      if (nextCost >= (closeCosts.get(edge.otherId) ?? Infinity)) continue;
      closeCosts.set(edge.otherId, nextCost);
      closePrev.set(edge.otherId, { from: cur.id });
      closePending.push({ id: edge.otherId, cost: nextCost });
    }
  }
  if (!closeCosts.has(seed.fromId)) return null;

  const inbound = [seed.fromId];
  for (let cursor = seed.fromId; cursor !== bestEndpointId;) {
    const step = closePrev.get(cursor);
    if (!step) return null;
    cursor = step.from;
    inbound.push(cursor);
  }
  inbound.reverse();  // bestEndpointId ... seed.fromId

  // Loop = outbound + (inbound minus endpoints) — no duplicated nodes.
  const loop = [...outbound, ...inbound.slice(1, -1)];
  if (loop.length < 4) return null;

  let length = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    const seg = segments.get(segmentKey(a, b));
    if (seg) length += seg.length;
  }
  if (length < ROUTE_MIN_LEN || length > ROUTE_MAX_LEN * 1.2) return null;

  return {
    points: loop.map(nodeId => positionByNode.get(nodeId)).filter(Boolean),
    length,
  };
}

function makeFormulaRoute(scene, cityLoader, network, nodesById) {
  let route = null;
  try {
    route = buildDrivingRoute(network, nodesById, cityLoader);
  } catch (err) {
    console.warn('[procedural-map] formula route skipped:', err?.message || err);
  }

  const group = new THREE.Group();
  group.name = 'formula-f1-route';

  if (!route || route.points.length < 3) {
    // No loop found within budget — skip the decorative line. Map loads fine.
    scene.add(group);
    return { group, routeLength: 0 };
  }

  const curve = new THREE.CatmullRomCurve3(
    route.points.map(p => new THREE.Vector3(p.x, p.y, p.z)),
    true,
    'centripetal',
  );
  curve.arcLengthDivisions = Math.max(120, route.points.length * 8);
  curve.updateArcLengths();
  const routeLength = curve.getLength();

  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(curve.getPoints(200)),
    new THREE.LineBasicMaterial({ color: 0x78e1c0, transparent: true, opacity: 0.82 }),
  );
  line.name = 'formula-f1-route-line';
  line.position.y = 0.08;
  group.add(line);
  scene.add(group);
  return { group, routeLength };
}

// ---------------------------------------------------------------------------
// Public entry
// ---------------------------------------------------------------------------
export function createProceduralMap({ scene, cityLoader, network, signals }) {
  if (!scene || !cityLoader || !network || !Array.isArray(network.nodes) || !Array.isArray(network.edges)) {
    throw new Error('Procedural map requires a scene, city loader, and valid road network.');
  }
  const nodesById = new Map(
    network.nodes.filter(node => node && node.id).map(node => [node.id, node]),
  );

  const roadNetwork   = buildRoadSurface(scene, cityLoader, network, nodesById);
  const roadMarkings  = buildRoadMarkings(scene, cityLoader, network, signals, nodesById);
  const streetLights  = makeStreetLights(scene, cityLoader, network, nodesById);
  const formulaRoute  = makeFormulaRoute(scene, cityLoader, network, nodesById);

  return {
    roadNetwork,
    roadMarkings,
    streetLights,
    formulaRoute,
  };
}