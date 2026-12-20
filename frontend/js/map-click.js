// frontend/js/map-click.js
// ---------------------------------------------------------------------------
// Turns viewport clicks into relief-route queries.
//
//   click on terrain  →  raycast  →  world pos  →  lat/lon
//                     →  GET /api/relief?origin_lat=...&origin_lon=...
//                     →  dispatch aether:relief
//                     →  congestion.showAllRoutes(routes)
//
// Also forwards sidebar route selection (aether:route-select) to the overlay
// so the highlighted route updates without re-fetching.
//
// It does NOT own the sidebar DOM — index.html handles aether:relief and
// aether:route-select. This module only produces events and scene changes.
// ---------------------------------------------------------------------------

import * as THREE from 'three';

const CLICK_DRAG_THRESHOLD_PX = 4;   // clicks that move more than this are orbit drags
const ROUTE_FETCH_TIMEOUT_MS  = 8000;

export class MapClick {
    /**
     * @param {import('./digital-twin.js').DigitalTwin} twin
     * @param {import('./city-loader.js').CityLoader}   cityLoader
     * @param {import('./congestion-overlay.js').CongestionOverlay} congestion
     */
    constructor(twin, cityLoader, congestion) {
        this.twin = twin;
        this.cityLoader = cityLoader;
        this.congestion = congestion;

        this.enabled = true;
        this._lastRoutes = [];
        this._lastOrigin = null;

        // Raycaster against terrain meshes for world-pick.
        this._raycaster = new THREE.Raycaster();
        this._pointer   = new THREE.Vector2();
        this._mouseDownPos = null;
        this._fetching = false;

        this._canvas = twin.getRenderer?.()?.domElement
            || twin.getScene?.()?.userData?.canvas
            || document.querySelector('#viewport canvas');

        if (!this._canvas) {
            console.warn('[map-click] no canvas found — click handler disabled');
            return;
        }

        this._onPointerDown = this._onPointerDown.bind(this);
        this._onPointerUp   = this._onPointerUp.bind(this);
        this._onRouteSelect = this._onRouteSelect.bind(this);

        this._canvas.addEventListener('pointerdown', this._onPointerDown);
        this._canvas.addEventListener('pointerup',   this._onPointerUp);
        window.addEventListener('aether:route-select', this._onRouteSelect);

        console.info('[map-click] ready');
    }

    // ===================================================================
    // Pointer handlers
    // ===================================================================

    _onPointerDown(ev) {
        this._mouseDownPos = { x: ev.clientX, y: ev.clientY, t: performance.now() };
    }

    _onPointerUp(ev) {
        if (!this.enabled || !this._mouseDownPos) return;

        const dx = ev.clientX - this._mouseDownPos.x;
        const dy = ev.clientY - this._mouseDownPos.y;
        const dist = Math.hypot(dx, dy);
        const dt = performance.now() - this._mouseDownPos.t;

        this._mouseDownPos = null;

        // Long drags are orbit; short jitter is a click.
        if (dist > CLICK_DRAG_THRESHOLD_PX || dt > 800) return;
        if (ev.button !== 0) return;

        this._handleClick(ev);
    }

    // ===================================================================
    // Click → relief
    // ===================================================================

    async _handleClick(ev) {
        if (this._fetching) return;

        const canvas = this._canvas;
        const rect = canvas.getBoundingClientRect();

        // Convert mouse position to NDC for the raycaster.
        this._pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
        this._pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;

        const camera = this._getActiveCamera();
        if (!camera) {
            console.warn('[map-click] no active camera');
            return;
        }

        // Raycast against the terrain group only. This avoids picking
        // buildings, trees, or lamps — we want a ground point.
        this._raycaster.setFromCamera(this._pointer, camera);
        const terrainMeshes = this.cityLoader.getTerrainMeshes?.() || [];
        if (!terrainMeshes.length) {
            console.warn('[map-click] no terrain meshes to raycast against');
            return;
        }

        const hits = this._raycaster.intersectObjects(terrainMeshes, true);
        if (!hits.length) {
            // Click was in the sky — try the ground plane at y=0 as fallback.
            const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
            const point = new THREE.Vector3();
            const hit = this._raycaster.ray.intersectPlane(plane, point);
            if (!hit) return;
            await this._reliefFromWorldPoint(point);
            return;
        }

        const worldPos = hits[0].point;
        await this._reliefFromWorldPoint(worldPos);
    }

    async _reliefFromWorldPoint(worldPos) {
        if (!this.cityLoader.meta) return;

        let lat, lon;
        try {
            const gps = this.cityLoader.sceneToGps(worldPos.x, worldPos.z);
            lat = gps.lat;
            lon = gps.lon;
        } catch (err) {
            console.warn('[map-click] sceneToGps failed:', err);
            return;
        }

        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            console.warn('[map-click] bad gps from click:', lat, lon);
            return;
        }

        this._lastOrigin = { lat, lon };
        this._fetching = true;

        try {
            const params = new URLSearchParams({
                origin_lat: lat.toFixed(6),
                origin_lon: lon.toFixed(6),
                k: 5,
            });

            const res = await this._fetchWithTimeout(`/api/relief?${params}`, ROUTE_FETCH_TIMEOUT_MS);
            this._lastRoutes = res.routes || [];

            // Draw all routes; the first is highlighted by showAllRoutes().
            this.congestion?.showAllRoutes?.(this._lastRoutes);

            // Notify the shell so it can update the sidebar.
            window.dispatchEvent(new CustomEvent('aether:relief', {
                detail: {
                    origin: this._lastOrigin,
                    routes: this._lastRoutes,
                    boundary_count: res.boundary_count || 0,
                },
            }));

            console.info(
                `[map-click] relief from (${lat.toFixed(5)}, ${lon.toFixed(5)}) ` +
                `→ ${this._lastRoutes.length} routes`
            );
        } catch (err) {
            console.warn('[map-click] relief fetch failed:', err);
            window.dispatchEvent(new CustomEvent('aether:relief-error', {
                detail: { origin: this._lastOrigin, error: String(err) },
            }));
        } finally {
            this._fetching = false;
        }
    }

    async _fetchWithTimeout(url, timeoutMs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const r = await fetch(url, { signal: controller.signal });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return await r.json();
        } finally {
            clearTimeout(timer);
        }
    }

    // ===================================================================
    // Sidebar → overlay route selection
    // ===================================================================

    _onRouteSelect(ev) {
        const index = ev?.detail?.index;
        if (typeof index !== 'number') return;
        const route = this._lastRoutes[index];
        if (route) {
            this.congestion?.showRoute?.(route);
        }
    }

    // ===================================================================
    // Public
    // ===================================================================

    setEnabled(v) {
        this.enabled = !!v;
    }

    getLastRoutes() { return this._lastRoutes.slice(); }
    getLastOrigin() { return this._lastOrigin; }

    _getActiveCamera() {
        // Support the two shapes twin might expose.
        if (typeof this.twin.getCamera === 'function') return this.twin.getCamera();
        if (this.twin.camera) return this.twin.camera;
        return null;
    }
}