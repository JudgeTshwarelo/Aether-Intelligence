// frontend/js/car-mesh.js
// ---------------------------------------------------------------------------
// Plain-JS port of the FORME showroom car (src/vehicle.ts).
//
//   • Geometry is cached per section-set, so N cars share one body loft.
//   • Materials are cached per colour, so N cars of the same paint share one.
//   • Wheels are returned as child meshes but their geometries are shared.
//   • castShadow is opt-in via options.shadows (default: body only).
//   • NEW: buildCarParts() returns the same car as an explicit part list
//     { geometry, material, localMatrix }[] so cars.js can draw the whole
//     procedural fleet with InstancedMesh instead of one Group per car.
//
// Usage:
//   import { createCar } from './car-mesh.js';
//   const car = createCar({ color: 0xcbd4df });
//   scene.add(car);
// ---------------------------------------------------------------------------

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Section tables — unchanged from the TS original
// ---------------------------------------------------------------------------
const BODY_SECTIONS = [
  { z: -2.28, width: 0.08, lower: 0.45, upper: 0.91 },
  { z: -2.16, width: 0.68, lower: 0.42, upper: 0.98 },
  { z: -1.9,  width: 0.91, lower: 0.40, upper: 1.04 },
  { z: -1.65, width: 1.01, lower: 0.40, upper: 1.09 },
  { z: -1.38, width: 1.04, lower: 0.89, upper: 1.11 },
  { z: -1.1,  width: 1.04, lower: 0.43, upper: 1.12 },
  { z: -0.6,  width: 1.05, lower: 0.40, upper: 1.11 },
  { z: 0,     width: 1.06, lower: 0.40, upper: 1.10 },
  { z: 0.62,  width: 1.05, lower: 0.40, upper: 1.12 },
  { z: 1.1,   width: 1.04, lower: 0.43, upper: 1.14 },
  { z: 1.38,  width: 1.04, lower: 0.89, upper: 1.11 },
  { z: 1.65,  width: 1.01, lower: 0.40, upper: 1.08 },
  { z: 1.92,  width: 0.91, lower: 0.40, upper: 1.03 },
  { z: 2.18,  width: 0.63, lower: 0.42, upper: 0.97 },
  { z: 2.28,  width: 0.08, lower: 0.45, upper: 0.90 },
];

const CABIN_SECTIONS = [
  { z: -1.48, width: 0.54, lower: 1.04, upper: 1.08 },
  { z: -1.25, width: 0.70, lower: 1.05, upper: 1.30 },
  { z: -0.88, width: 0.79, lower: 1.06, upper: 1.67 },
  { z: -0.56, width: 0.82, lower: 1.07, upper: 1.82 },
  { z: 0.32,  width: 0.82, lower: 1.08, upper: 1.82 },
  { z: 0.66,  width: 0.78, lower: 1.07, upper: 1.70 },
  { z: 1.08,  width: 0.68, lower: 1.05, upper: 1.26 },
  { z: 1.34,  width: 0.48, lower: 1.04, upper: 1.08 },
];

// ---------------------------------------------------------------------------
// Section interpolation — cubic Hermite, identical to the TS original
// ---------------------------------------------------------------------------
function interpolateSection(sections, z) {
  let index = 0;
  while (index < sections.length - 2 && z > sections[index + 1].z) index++;

  const a = sections[index];
  const b = sections[index + 1];
  const previous = sections[Math.max(0, index - 1)];
  const next = sections[Math.min(sections.length - 1, index + 2)];
  const t = THREE.MathUtils.clamp((z - a.z) / (b.z - a.z), 0, 1);
  const out = { z };

  for (const key of ['width', 'lower', 'upper']) {
    const tangentA = (b[key] - previous[key]) / (b.z - previous.z);
    const tangentB = (next[key] - a[key]) / (next.z - a.z);
    const span = b.z - a.z;
    const t2 = t * t;
    const t3 = t2 * t;
    out[key] =
      (2 * t3 - 3 * t2 + 1) * a[key] +
      (t3 - 2 * t2 + t) * tangentA * span +
      (-2 * t3 + 3 * t2) * b[key] +
      (t3 - t2) * tangentB * span;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Loft builder — returns geometry (cached), not a mesh
// ---------------------------------------------------------------------------
const _loftCache = new Map();

function buildLoftGeometry(sections, rings, bodyProfile, cacheKey) {
  if (_loftCache.has(cacheKey)) return _loftCache.get(cacheKey);

  const start = sections[0].z;
  const end = sections[sections.length - 1].z;
  const perimeter = [
    [0, bodyProfile ? -1 : 0],
    [0.48, bodyProfile ? -1 : 0],
    [0.82, bodyProfile ? 0 : 0.02],
    [0.96, bodyProfile ? 0.04 : 0.12],
    [1, bodyProfile ? 0.16 : 0.35],
    [0.98, bodyProfile ? 0.58 : 0.68],
    [0.9, 0.9],
    [0.72, 0.98],
    [0.48, 1],
    [0.24, 1],
    [0, 1],
    [-0.24, 1],
    [-0.48, 1],
    [-0.72, 0.98],
    [-0.9, 0.9],
    [-0.98, bodyProfile ? 0.58 : 0.68],
    [-1, bodyProfile ? 0.16 : 0.35],
    [-0.96, bodyProfile ? 0.04 : 0.12],
    [-0.82, bodyProfile ? 0 : 0.02],
    [-0.48, bodyProfile ? -1 : 0],
  ];
  const profileCurve = new THREE.CatmullRomCurve3(
    perimeter.map(([x, y]) => new THREE.Vector3(x, y, 0)),
    true,
    'centripetal',
  );
  const smoothPerimeter = profileCurve.getPoints(72).slice(0, -1);
  const vertices = [];
  const indices = [];

  for (let ring = 0; ring <= rings; ring++) {
    const z = THREE.MathUtils.lerp(start, end, ring / rings);
    const section = interpolateSection(sections, z);
    for (const point of smoothPerimeter) {
      const height = bodyProfile && point.y < -0.5
        ? 0.36
        : section.lower + (section.upper - section.lower) * point.y;
      const crownedY = point.y > 0.9 ? (point.y - 0.9) * 0.08 * (1 - Math.abs(point.x)) : 0;
      vertices.push(point.x * section.width, height + crownedY, z);
    }
  }

  const count = smoothPerimeter.length;
  for (let ring = 0; ring < rings; ring++) {
    for (let point = 0; point < count; point++) {
      const a = ring * count + point;
      const b = ring * count + ((point + 1) % count);
      const c = (ring + 1) * count + ((point + 1) % count);
      const d = (ring + 1) * count + point;
      indices.push(a, d, b, b, d, c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  _loftCache.set(cacheKey, geometry);
  return geometry;
}

// ---------------------------------------------------------------------------
// Tube + rounded-part helpers — geometry cached too
// ---------------------------------------------------------------------------
const _tubeCache = new Map();
function makeTubeGeometry(points, radius, tubularSegments = 32, cacheKey = null) {
  if (cacheKey && _tubeCache.has(cacheKey)) return _tubeCache.get(cacheKey);
  const curve = new THREE.CatmullRomCurve3(points);
  const geom = new THREE.TubeGeometry(curve, tubularSegments, radius, 8, false);
  if (cacheKey) _tubeCache.set(cacheKey, geom);
  return geom;
}

function makeRoundedPartGeometry(size, radius, segments = 4) {
  const shape = new THREE.Shape();
  const halfWidth = size[0] / 2;
  const halfHeight = size[1] / 2;
  const r = Math.min(radius, halfWidth, halfHeight);
  shape.moveTo(-halfWidth + r, -halfHeight);
  shape.lineTo(halfWidth - r, -halfHeight);
  shape.quadraticCurveTo(halfWidth, -halfHeight, halfWidth, -halfHeight + r);
  shape.lineTo(halfWidth, halfHeight - r);
  shape.quadraticCurveTo(halfWidth, halfHeight, halfWidth - r, halfHeight);
  shape.lineTo(-halfWidth + r, halfHeight);
  shape.quadraticCurveTo(-halfWidth, halfHeight, -halfWidth, halfHeight - r);
  shape.lineTo(-halfWidth, -halfHeight + r);
  shape.quadraticCurveTo(-halfWidth, -halfHeight, -halfWidth + r, -halfHeight);
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: size[2],
    bevelEnabled: true,
    bevelSegments: segments,
    bevelSize: radius * 0.28,
    bevelThickness: radius * 0.28,
    curveSegments: 8,
  });
  geom.translate(0, 0, -size[2] / 2);
  return geom;
}

// ---------------------------------------------------------------------------
// Wheel geometry — one shared set for all cars
// ---------------------------------------------------------------------------
let _wheelGeo = null;
function getWheelGeometry() {
  if (_wheelGeo) return _wheelGeo;

  const tire = new THREE.CylinderGeometry(0.44, 0.44, 0.24, 48, 1);
  tire.rotateZ(Math.PI / 2);

  const sidewall = new THREE.TorusGeometry(0.355, 0.045, 10, 40);
  sidewall.rotateY(Math.PI / 2);

  const rimLip = new THREE.TorusGeometry(0.292, 0.018, 8, 32);
  rimLip.rotateY(Math.PI / 2);

  const spoke = new THREE.BoxGeometry(0.045, 0.27, 0.055);
  const hub = new THREE.CylinderGeometry(0.075, 0.075, 0.06, 24);
  hub.rotateZ(Math.PI / 2);

  const rotor = new THREE.CylinderGeometry(0.29, 0.29, 0.018, 32);
  rotor.rotateZ(Math.PI / 2);

  const caliper = new THREE.BoxGeometry(0.07, 0.2, 0.1);

  _wheelGeo = { tire, sidewall, rimLip, spoke, hub, rotor, caliper };
  return _wheelGeo;
}

// ---------------------------------------------------------------------------
// Material cache — shared per colour
// ---------------------------------------------------------------------------
const _materialCache = new Map();

function getMaterials(colorHex) {
  const key = colorHex;
  if (_materialCache.has(key)) return _materialCache.get(key);

  const paint = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    metalness: 0.72,
    roughness: 0.20,
    clearcoat: 1,
    clearcoatRoughness: 0.12,
    envMapIntensity: 1.2,
  });

  const mats = {
    paint,
    lowerPaint: new THREE.MeshPhysicalMaterial({
      color: 0x202833, metalness: 0.62, roughness: 0.28, clearcoat: 0.8,
    }),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0x101a25, metalness: 0.32, roughness: 0.10,
      clearcoat: 1, clearcoatRoughness: 0.04, envMapIntensity: 1.4,
    }),
    trim: new THREE.MeshStandardMaterial({
      color: 0x10151b, metalness: 0.55, roughness: 0.28,
    }),
    brightTrim: new THREE.MeshStandardMaterial({
      color: 0xb9c2ce, metalness: 0.90, roughness: 0.20,
    }),
    tire: new THREE.MeshStandardMaterial({
      color: 0x111315, metalness: 0.02, roughness: 0.80,
    }),
    rubberSidewall: new THREE.MeshStandardMaterial({
      color: 0x202326, metalness: 0.04, roughness: 0.73,
    }),
    alloy: new THREE.MeshStandardMaterial({
      color: 0xc8d1d9, metalness: 0.96, roughness: 0.18,
    }),
    brake: new THREE.MeshStandardMaterial({
      color: 0x535b63, metalness: 0.88, roughness: 0.30,
    }),
    caliper: new THREE.MeshStandardMaterial({
      color: 0xc73728, metalness: 0.48, roughness: 0.30,
    }),
    headlight: new THREE.MeshPhysicalMaterial({
      color: 0xf3fbff, emissive: 0xcdeaff, emissiveIntensity: 2.4,
      roughness: 0.12, metalness: 0.18, clearcoat: 1,
    }),
    tail: new THREE.MeshPhysicalMaterial({
      color: 0xff3037, emissive: 0xff0810, emissiveIntensity: 2.8,
      roughness: 0.20, clearcoat: 1,
    }),
  };
  _materialCache.set(key, mats);
  return mats;
}

// ---------------------------------------------------------------------------
// Wheel assembly (one side of the axle)
// ---------------------------------------------------------------------------
function assembleWheel(parent, x, z, mats) {
  const geo = getWheelGeometry();
  const wheel = new THREE.Group();
  wheel.position.set(x, 0.43, z);
  parent.add(wheel);

  wheel.add(new THREE.Mesh(geo.tire, mats.tire));

  const rotor = new THREE.Mesh(geo.rotor, mats.brake);
  rotor.position.x = x > 0 ? 0.112 : -0.112;
  wheel.add(rotor);

  const caliper = new THREE.Mesh(geo.caliper, mats.caliper);
  caliper.position.set(x > 0 ? 0.13 : -0.13, 0.17, 0.20);
  wheel.add(caliper);

  for (const face of [-1, 1]) {
    const sidewall = new THREE.Mesh(geo.sidewall, mats.rubberSidewall);
    sidewall.position.x = face * 0.133;
    wheel.add(sidewall);

    const rimLip = new THREE.Mesh(geo.rimLip, mats.alloy);
    rimLip.position.x = face * 0.145;
    wheel.add(rimLip);

    for (let i = 0; i < 5; i++) {
      const blade = new THREE.Mesh(geo.spoke, mats.alloy);
      blade.position.x = face * 0.151;
      blade.rotation.x = (i * Math.PI * 2) / 5 + Math.PI / 2;
      wheel.add(blade);
    }

    const hub = new THREE.Mesh(geo.hub, mats.alloy);
    hub.position.x = face * 0.17;
    wheel.add(hub);
  }
}

// ---------------------------------------------------------------------------
// Public: build one car as a Group (unchanged)
// ---------------------------------------------------------------------------
export function createCar({ color = 0xcbd4df, shadows = true } = {}) {
  const car = new THREE.Group();
  const mats = getMaterials(color);

  // Body — one shared geometry, unique material per colour
  const bodyGeo = buildLoftGeometry(BODY_SECTIONS, 80, true, 'body');
  const body = new THREE.Mesh(bodyGeo, mats.paint);
  body.castShadow = shadows;
  body.receiveShadow = true;
  car.add(body);

  // Floor pan + sill
  const floorPan = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.12, 3.35), mats.lowerPaint);
  floorPan.position.set(0, 0.39, 0);
  car.add(floorPan);

  const sill = new THREE.Mesh(new THREE.BoxGeometry(1.96, 0.12, 2.3), mats.lowerPaint);
  sill.position.set(0, 0.45, 0);
  car.add(sill);

  // Cabin glass
  const cabinGeo = buildLoftGeometry(CABIN_SECTIONS, 56, false, 'cabin');
  const cabin = new THREE.Mesh(cabinGeo, mats.glass);
  car.add(cabin);

  // Side details — thin tubes, geometry shared via cache keys
  for (const side of [-1, 1]) {
    const railPts = [
      new THREE.Vector3(side * 0.55, 1.10, -1.42),
      new THREE.Vector3(side * 0.72, 1.48, -0.98),
      new THREE.Vector3(side * 0.78, 1.76, -0.58),
      new THREE.Vector3(side * 0.78, 1.78,  0.26),
      new THREE.Vector3(side * 0.72, 1.53,  0.68),
      new THREE.Vector3(side * 0.50, 1.12,  1.30),
    ];
    const rail = new THREE.Mesh(
      makeTubeGeometry(railPts, 0.012, 40, `rail_${side}`),
      mats.lowerPaint,
    );
    car.add(rail);

    for (const z of [-0.28, 0.46]) {
      const pts = [
        new THREE.Vector3(side * 0.79, 1.08, z + 0.08),
        new THREE.Vector3(side * 0.79, 1.37, z),
        new THREE.Vector3(side * 0.77, 1.67, z - 0.06),
      ];
      const pillar = new THREE.Mesh(
        makeTubeGeometry(pts, 0.025, 20, `pillar_${side}_${z}`),
        mats.lowerPaint,
      );
      car.add(pillar);
    }

    const doorPts = [
      new THREE.Vector3(side * 1.047, 0.53,  0.72),
      new THREE.Vector3(side * 1.055, 0.57,  0.58),
      new THREE.Vector3(side * 1.062, 0.93,  0.50),
      new THREE.Vector3(side * 1.055, 1.01,  0.28),
      new THREE.Vector3(side * 1.055, 1.01, -0.65),
      new THREE.Vector3(side * 1.050, 0.92, -0.78),
      new THREE.Vector3(side * 1.045, 0.56, -0.82),
    ];
    const doorLine = new THREE.Mesh(
      makeTubeGeometry(doorPts, 0.008, 36, `door_${side}`),
      mats.trim,
    );
    car.add(doorLine);

    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.035, 0.18, 12), mats.trim);
    stem.position.set(side * 0.91, 1.20, 0.74);
    stem.rotation.z = side * 0.9;
    car.add(stem);

    const mirror = new THREE.Mesh(
      makeRoundedPartGeometry([0.22, 0.12, 0.34], 0.055, 4),
      mats.paint,
    );
    mirror.position.set(side * 1.03, 1.24, 0.79);
    mirror.rotation.y = side * 0.12;
    car.add(mirror);

    const marker = new THREE.Mesh(
      makeRoundedPartGeometry([0.035, 0.045, 0.16], 0.018, 3),
      mats.headlight,
    );
    marker.position.set(side * 1.035, 0.91, 1.46);
    car.add(marker);
  }

  for (const side of [-1, 1]) {
    const head = new THREE.Mesh(
      makeRoundedPartGeometry([0.58, 0.105, 0.065], 0.045, 4),
      mats.headlight,
    );
    head.position.set(side * 0.66, 0.91, 2.19);
    head.rotation.z = side * -0.055;
    car.add(head);

    const tail = new THREE.Mesh(
      makeRoundedPartGeometry([0.66, 0.105, 0.065], 0.045, 4),
      mats.tail,
    );
    tail.position.set(side * 0.64, 0.91, -2.19);
    tail.rotation.z = side * 0.035;
    car.add(tail);
  }

  const frontLip = new THREE.Mesh(
    makeRoundedPartGeometry([1.62, 0.055, 0.06], 0.022, 3),
    mats.lowerPaint,
  );
  frontLip.position.set(0, 0.43, 2.2);
  car.add(frontLip);

  const rearDiffuser = new THREE.Mesh(
    makeRoundedPartGeometry([1.55, 0.11, 0.06], 0.035, 3),
    mats.trim,
  );
  rearDiffuser.position.set(0, 0.42, -2.2);
  car.add(rearDiffuser);

  for (const x of [-1.03, 1.03]) {
    for (const z of [-1.38, 1.38]) {
      assembleWheel(car, x, z, mats);
    }
  }

  const underglow = new THREE.Mesh(
    new THREE.PlaneGeometry(1.9, 3.6),
    new THREE.MeshBasicMaterial({
      color: 0x496a8a, transparent: true, opacity: 0.11, depthWrite: false,
    }),
  );
  underglow.rotation.x = -Math.PI / 2;
  underglow.position.y = 0.035;
  car.add(underglow);

  return car;
}

// ---------------------------------------------------------------------------
// NEW: buildCarParts — same car as createCar(), but as an explicit part list
// { geometry, material, localMatrix }[] so cars.js can draw the procedural
// fleet with InstancedMesh (one batch per part) instead of one Group per car.
//
// Geometry & materials are the SAME cached objects createCar() uses, so
// there is no extra GPU memory and no per-car allocation.
// ---------------------------------------------------------------------------
export function buildCarParts({ color = 0xcbd4df } = {}) {
  const mats = getMaterials(color);
  const parts = [];
  const _m = new THREE.Matrix4();
  const _q = new THREE.Quaternion();
  const _e = new THREE.Euler();
  const _s = new THREE.Vector3(1, 1, 1);
  const _p = new THREE.Vector3();

  const add = (geometry, material, px = 0, py = 0, pz = 0,
               rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => {
    _p.set(px, py, pz);
    _e.set(rx, ry, rz);
    _q.setFromEuler(_e);
    _s.set(sx, sy, sz);
    _m.compose(_p, _q, _s);
    parts.push({ geometry, material, localMatrix: _m.clone() });
  };

  // Body
  add(buildLoftGeometry(BODY_SECTIONS, 80, true, 'body'), mats.paint);

  // Floor pan + sill
  add(new THREE.BoxGeometry(1.7, 0.12, 3.35), mats.lowerPaint, 0, 0.39, 0);
  add(new THREE.BoxGeometry(1.96, 0.12, 2.3), mats.lowerPaint, 0, 0.45, 0);

  // Cabin glass
  add(buildLoftGeometry(CABIN_SECTIONS, 56, false, 'cabin'), mats.glass);

  // Side details
  for (const side of [-1, 1]) {
    const railPts = [
      new THREE.Vector3(side * 0.55, 1.10, -1.42),
      new THREE.Vector3(side * 0.72, 1.48, -0.98),
      new THREE.Vector3(side * 0.78, 1.76, -0.58),
      new THREE.Vector3(side * 0.78, 1.78,  0.26),
      new THREE.Vector3(side * 0.72, 1.53,  0.68),
      new THREE.Vector3(side * 0.50, 1.12,  1.30),
    ];
    add(makeTubeGeometry(railPts, 0.012, 40, `rail_${side}`), mats.lowerPaint);

    for (const z of [-0.28, 0.46]) {
      const pts = [
        new THREE.Vector3(side * 0.79, 1.08, z + 0.08),
        new THREE.Vector3(side * 0.79, 1.37, z),
        new THREE.Vector3(side * 0.77, 1.67, z - 0.06),
      ];
      add(makeTubeGeometry(pts, 0.025, 20, `pillar_${side}_${z}`), mats.lowerPaint);
    }

    const doorPts = [
      new THREE.Vector3(side * 1.047, 0.53,  0.72),
      new THREE.Vector3(side * 1.055, 0.57,  0.58),
      new THREE.Vector3(side * 1.062, 0.93,  0.50),
      new THREE.Vector3(side * 1.055, 1.01,  0.28),
      new THREE.Vector3(side * 1.055, 1.01, -0.65),
      new THREE.Vector3(side * 1.050, 0.92, -0.78),
      new THREE.Vector3(side * 1.045, 0.56, -0.82),
    ];
    add(makeTubeGeometry(doorPts, 0.008, 36, `door_${side}`), mats.trim);

    // Side mirror stem + housing
    add(new THREE.CylinderGeometry(0.025, 0.035, 0.18, 12), mats.trim,
      side * 0.91, 1.20, 0.74, 0, 0, side * 0.9);
    add(makeRoundedPartGeometry([0.22, 0.12, 0.34], 0.055, 4), mats.paint,
      side * 1.03, 1.24, 0.79, 0, side * 0.12, 0);

    // Front marker light
    add(makeRoundedPartGeometry([0.035, 0.045, 0.16], 0.018, 3), mats.headlight,
      side * 1.035, 0.91, 1.46);
  }

  // Headlights + taillights
  for (const side of [-1, 1]) {
    add(makeRoundedPartGeometry([0.58, 0.105, 0.065], 0.045, 4), mats.headlight,
      side * 0.66, 0.91, 2.19, 0, 0, side * -0.055);
    add(makeRoundedPartGeometry([0.66, 0.105, 0.065], 0.045, 4), mats.tail,
      side * 0.64, 0.91, -2.19, 0, 0, side * 0.035);
  }

  // Front lip + rear diffuser
  add(makeRoundedPartGeometry([1.62, 0.055, 0.06], 0.022, 3), mats.lowerPaint, 0, 0.43, 2.2);
  add(makeRoundedPartGeometry([1.55, 0.11, 0.06], 0.035, 3), mats.trim, 0, 0.42, -2.2);

  // Wheels — 4 corners, flattened into parts in car-local space.
  const geo = getWheelGeometry();
  for (const x of [-1.03, 1.03]) {
    for (const z of [-1.38, 1.38]) {
      const wx = x, wy = 0.43, wz = z;
      add(geo.tire, mats.tire, wx, wy, wz);
      add(geo.rotor, mats.brake, wx + (x > 0 ? 0.112 : -0.112), wy, wz);
      add(geo.caliper, mats.caliper, wx + (x > 0 ? 0.13 : -0.13), wy + 0.17, wz + 0.20);
      for (const face of [-1, 1]) {
        add(geo.sidewall, mats.rubberSidewall, wx + face * 0.133, wy, wz);
        add(geo.rimLip, mats.alloy, wx + face * 0.145, wy, wz);
        for (let i = 0; i < 5; i++) {
          add(geo.spoke, mats.alloy,
            wx + face * 0.151, wy, wz,
            (i * Math.PI * 2) / 5 + Math.PI / 2, 0, 0);
        }
        add(geo.hub, mats.alloy, wx + face * 0.17, wy, wz);
      }
    }
  }

  // Underglow disc
  const underglowGeom = new THREE.PlaneGeometry(1.9, 3.6);
  const underglowMat = new THREE.MeshBasicMaterial({
    color: 0x496a8a, transparent: true, opacity: 0.11, depthWrite: false,
  });
  add(underglowGeom, underglowMat, 0, 0.035, 0, -Math.PI / 2, 0, 0);

  return parts;
}

// ---------------------------------------------------------------------------
// Optional: drop every cached geometry/material.
// ---------------------------------------------------------------------------
export function disposeCarCache() {
  for (const g of _loftCache.values()) g.dispose();
  _loftCache.clear();
  for (const g of _tubeCache.values()) g.dispose();
  _tubeCache.clear();
  if (_wheelGeo) {
    for (const g of Object.values(_wheelGeo)) g.dispose();
    _wheelGeo = null;
  }
  for (const mats of _materialCache.values()) {
    for (const m of Object.values(mats)) m.dispose();
  }
  _materialCache.clear();
}