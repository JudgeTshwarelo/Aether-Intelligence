// frontend/js/congestion-overlay.js
// ---------------------------------------------------------------------------
// Draws every road edge as a coloured line segment over the terrain, plus
// the currently selected relief route as a thicker cyan polyline.
//
// Data flow:
//   backend /ws  →  main.js  →  CongestionOverlay.applySummary(summary) [no-op]
//   explicit    →  CongestionOverlay.refreshEdges()  (on demand only)
//   shell       →  CongestionOverlay.showAllRoutes(routes)
// ---------------------------------------------------------------------------

import * as THREE from 'three';

const EDGE_LIFT_M       = 1.5;
const EDGE_OPACITY      = 0.85;

const ROUTE_LIFT_M      = 3.0;
const ROUTE_COLOR       = 0x39ffd8;

const C_CLEAR    = new THREE.Color(0x00d67a);
const C_MODERATE = new THREE.Color(0xffb020);
const C_JAMMED   = new THREE.Color(0xff3344);

function congestionColor(c) {
    if (!Number.isFinite(c)) c = 1.0;
    if (c <= 0.5) {
        const t = c / 0.5;
        return C_CLEAR.clone().lerp(C_MODERATE, t);
    }
    const t = (c - 0.5) / 0.5;
    return C_MODERATE.clone().lerp(C_JAMMED, t);
}

export class CongestionOverlay {
    constructor(twin, cityLoader) {
        this.twin = twin;
        this.cityLoader = cityLoader;

        this.edgeGroup = new THREE.Group();
        this.edgeGroup.name = 'congestion-edges';
        twin.getScene().add(this.edgeGroup);

        this.edgeGeom = null;
        this.edgeMat  = new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent:  true,
            opacity:      EDGE_OPACITY,
            depthWrite:   false,
        });
        this.edgeLines = null;
        this.edgeIndex = new Map();

        this.routeGroup = new THREE.Group();
        this.routeGroup.name = 'selected-route';
        twin.getScene().add(this.routeGroup);

        this.routeLine = null;
        this.routeMat = new THREE.LineBasicMaterial({
            color: ROUTE_COLOR,
            transparent: true,
            opacity: 0.95,
            depthWrite: false,
        });

        this._lastSummary = null;
        this._congestion = new Map();
        this._routes = [];
        this._loading = false;
        this._loaded = false;

        this._loadEdges();
    }

    /**
     * Called by main.js on every state frame. Deliberately a no-op — the
     * overlay only updates its colours on explicit refreshEdges() calls.
     * This avoids hammering /api/congestion once per second.
     */
    applySummary(summary) {
        this._lastSummary = summary;
    }

    async refreshEdges() {
        try {
            const r = await fetch('/api/congestion?limit=5000');
            const data = await r.json();
            for (const e of (data.edges || [])) {
                this._congestion.set(e.id, e.congestion);
            }
            this._applyCongestionColors();
        } catch (err) {
            console.warn('[congestion-overlay] refreshEdges failed:', err);
        }
    }

    showRoute(route) {
        if (this.routeLine) {
            this.routeGroup.remove(this.routeLine);
            this.routeLine.geometry.dispose();
            this.routeLine = null;
        }
        if (!route || !Array.isArray(route.nodes) || route.nodes.length < 2) return;

        const nodes = route.nodes;
        const positions = new Float32Array(nodes.length * 3);
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            if (!n) continue;
            let sp;
            try { sp = this.cityLoader.gpsToScene(n.lat, n.lon); }
            catch { continue; }
            let groundY = ROUTE_LIFT_M;
            if (typeof this.cityLoader.groundY === 'function') {
                const gy = this.cityLoader.groundY(sp.x, sp.z);
                if (gy !== null) groundY = gy + ROUTE_LIFT_M;
            }
            positions[i * 3]     = sp.x;
            positions[i * 3 + 1] = groundY;
            positions[i * 3 + 2] = sp.z;
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        this.routeLine = new THREE.Line(geom, this.routeMat);
        this.routeLine.userData = { kind: 'selected-route' };
        this.routeGroup.add(this.routeLine);
    }

    showAllRoutes(routes) {
        this._routes = Array.isArray(routes) ? routes : [];

        for (const obj of [...this.routeGroup.children]) {
            if (obj.userData?.kind === 'alt-route') {
                this.routeGroup.remove(obj);
                obj.geometry.dispose();
                obj.material.dispose();
            }
        }
        for (let i = 1; i < this._routes.length; i++) {
            const route = this._routes[i];
            const nodes = route.nodes || [];
            if (nodes.length < 2) continue;
            const positions = new Float32Array(nodes.length * 3);
            for (let j = 0; j < nodes.length; j++) {
                const n = nodes[j];
                if (!n) continue;
                let sp;
                try { sp = this.cityLoader.gpsToScene(n.lat, n.lon); }
                catch { continue; }
                let groundY = ROUTE_LIFT_M - 0.5;
                if (typeof this.cityLoader.groundY === 'function') {
                    const gy = this.cityLoader.groundY(sp.x, sp.z);
                    if (gy !== null) groundY = gy + ROUTE_LIFT_M - 0.5;
                }
                positions[j * 3]     = sp.x;
                positions[j * 3 + 1] = groundY;
                positions[j * 3 + 2] = sp.z;
            }
            const geom = new THREE.BufferGeometry();
            geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
            const mat = new THREE.LineBasicMaterial({
                color: 0x1a6d8a,
                transparent: true,
                opacity: 0.4,
                depthWrite: false,
            });
            const line = new THREE.Line(geom, mat);
            line.userData = { kind: 'alt-route', index: i };
            this.routeGroup.add(line);
        }
        if (this._routes.length) this.showRoute(this._routes[0]);
    }

    onCityChanged(cityLoader) {
        this.cityLoader = cityLoader;
        this.clear();
        this._loadEdges();
    }

    clear() {
        if (this.edgeLines) {
            this.edgeGroup.remove(this.edgeLines);
            this.edgeLines.geometry.dispose();
            this.edgeLines = null;
        }
        this.edgeIndex.clear();
        for (const obj of [...this.routeGroup.children]) {
            this.routeGroup.remove(obj);
            obj.geometry?.dispose?.();
            obj.material?.dispose?.();
        }
        this.routeLine = null;
        this._loaded = false;
    }

    async _loadEdges() {
        if (this._loading) return;
        this._loading = true;

        if (!this.cityLoader || !this.cityLoader.meta) {
            setTimeout(() => { this._loading = false; this._loadEdges(); }, 500);
            return;
        }

        try {
            const [edgesRes, nodesRes] = await Promise.all([
                fetch('/api/edges?limit=5000'),
                fetch('/api/nodes?limit=5000'),
            ]);
            const edgesData = await edgesRes.json();
            const nodesData = await nodesRes.json();

            const posById = {};
            for (const n of nodesData.nodes || []) {
                let sp;
                try { sp = this.cityLoader.gpsToScene(n.lat, n.lon); }
                catch { continue; }
                posById[n.id] = sp;
            }

            const edges = edgesData.edges || [];
            const positions = new Float32Array(edges.length * 6);
            const colors    = new Float32Array(edges.length * 6);

            let idx = 0;
            for (const e of edges) {
                const from = posById[e.from];
                const to   = posById[e.to];
                if (!from || !to) continue;

                const ai = idx * 6;
                positions[ai]     = from.x;
                positions[ai + 1] = EDGE_LIFT_M;
                positions[ai + 2] = from.z;
                positions[ai + 3] = to.x;
                positions[ai + 4] = EDGE_LIFT_M;
                positions[ai + 5] = to.z;

                const c = this._congestion.get(e.id) ?? 1.0;
                const col = congestionColor(c);
                colors[ai]     = col.r; colors[ai + 1] = col.g; colors[ai + 2] = col.b;
                colors[ai + 3] = col.r; colors[ai + 4] = col.g; colors[ai + 5] = col.b;

                this.edgeIndex.set(e.id, idx);
                idx++;
            }

            const finalPositions = positions.slice(0, idx * 6);
            const finalColors    = colors.slice(0, idx * 6);

            const geom = new THREE.BufferGeometry();
            geom.setAttribute('position', new THREE.BufferAttribute(finalPositions, 3));
            geom.setAttribute('color',    new THREE.BufferAttribute(finalColors, 3));

            this.edgeGeom = geom;
            this.edgeLines = new THREE.LineSegments(geom, this.edgeMat);
            this.edgeLines.frustumCulled = false;
            this.edgeGroup.add(this.edgeLines);
            this._loaded = true;

            console.info(`[congestion-overlay] built ${idx} edge segments`);

            // Fetch initial congestion colours after geometry is ready.
            this.refreshEdges();
        } catch (err) {
            console.error('[congestion-overlay] _loadEdges failed:', err);
        } finally {
            this._loading = false;
        }
    }

    _applyCongestionColors() {
        if (!this.edgeGeom) return;
        const colorAttr = this.edgeGeom.getAttribute('color');
        if (!colorAttr) return;
        const colors = colorAttr.array;

        for (const [eid, idx] of this.edgeIndex) {
            const c = this._congestion.get(eid) ?? 1.0;
            const col = congestionColor(c);
            const ai = idx * 6;
            colors[ai]     = col.r; colors[ai + 1] = col.g; colors[ai + 2] = col.b;
            colors[ai + 3] = col.r; colors[ai + 4] = col.g; colors[ai + 5] = col.b;
        }
        colorAttr.needsUpdate = true;
    }
}