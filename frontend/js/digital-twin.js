// frontend/js/digital-twin.js
// ---------------------------------------------------------------------------
// The scene orchestrator. Owns the renderer, scene, camera, controls, lights,
// the ground grid, and the render loop. Knows nothing about cities or actors;
// other modules attach to whatever this exposes.
//
// Rendering modes:
//   • 'real'  → GLB materials render as authored (what urban:EXPORT gives us)
//   • 'holo'  → holographic overlay via materials.js (Aether layer aesthetic)
//
// The EffectComposer / UnrealBloomPass pipeline is constructed LAZILY —
// only the first time `setRenderMode('holo')` is called. `real` mode never
// allocates a full-res render target or blur passes, which is the bulk of
// the frame cost on load.
//
// Chase cam:
//   • followActor(object)  — smooth chase cam behind any Object3D
//   • unfollowActor()      — return to OrbitControls
//
// The HOLO LAYER button in index.html calls setRenderMode('holo' | 'real').
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { MapControls }        from 'three/addons/controls/MapControls.js';
import { EffectComposer }     from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass }         from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass }    from 'three/addons/postprocessing/UnrealBloomPass.js';
import {
    makeHoloGroundMaterial,
    updateHoloTime,
    HOLO,
} from './materials.js';

const CHASE_BACK_DISTANCE = 10;
const CHASE_HEIGHT = 5.5;
const CHASE_LOOK_AHEAD = 6;

export class DigitalTwin {
    /**
     * @param {HTMLElement} container  the #viewport element
     * @param {object} [opts]
     * @param {(fps:number) => void} [opts.onFps]
     * @param {(x:number, z:number, zoom:number) => void} [opts.onCameraMove]
     */
    constructor(container, opts = {}) {
        if (!container) throw new Error('DigitalTwin: container element required');

        this.container = container;
        this.onFps = opts.onFps || (() => {});
        this.onCameraMove = opts.onCameraMove || (() => {});
        this.onFrame = opts.onFrame || (() => {});

        // ---- Renderer ---------------------------------------------------
        this.renderer = new THREE.WebGLRenderer({
            antialias: false,
            alpha: false,
            powerPreference: 'high-performance',
        });
        this._basePixelRatio = Math.min(window.devicePixelRatio || 1, 1);
        this._renderScale = 1;
        this.renderer.setPixelRatio(this._basePixelRatio * this._renderScale);
        this.renderer.setSize(container.clientWidth, container.clientHeight);
        this.renderer.setClearColor(0x05080f, 1);
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.0;
        container.appendChild(this.renderer.domElement);

        // ---- Scene ------------------------------------------------------
        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0x05080f);
        this.scene.fog = new THREE.Fog(0x05080f, 1200, 4200);

        // ---- Camera -----------------------------------------------------
        const aspect = container.clientWidth / container.clientHeight;
        this.camera = new THREE.PerspectiveCamera(55, aspect, 1, 8000);
        this.camera.position.set(600, 420, 600);
        this.camera.lookAt(0, 0, 0);

        // ---- Controls ---------------------------------------------------
        this.controls = new MapControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.12;
        this.controls.screenSpacePanning = true;
        this.controls.zoomToCursor = true;
        this.controls.minDistance = 12;
        this.controls.maxDistance = 8000;
        this.controls.maxPolarAngle = Math.PI * 0.495;
        this.controls.target.set(0, 0, 0);

        this.controls.addEventListener('change', () => {
            const t = this.controls.target;
            const z = Math.round(this.camera.position.y / 50);
            this.onCameraMove(t.x, t.z, z);
        });

        // ---- Lights -----------------------------------------------------
        this.ambient = new THREE.AmbientLight(0x8899aa, 0.9);
        this.scene.add(this.ambient);

        this.hemi = new THREE.HemisphereLight(0xbcd8ff, 0x1a2230, 0.85);
        this.scene.add(this.hemi);

        this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
        this.sun.position.set(-1200, 1800, 900);
        this.sun.castShadow = false;
        this.scene.add(this.sun);

        this.fill = new THREE.DirectionalLight(0x88aaff, 0.4);
        this.fill.position.set(900, 600, -900);
        this.scene.add(this.fill);

        // ---- Ground grid ------------------------------------------------
        this.grid = this._buildGroundGrid();
        this.scene.add(this.grid);

        // ---- Postprocessing (LAZY — see _ensureComposer) ----------------
        this.composer = null;
        this.bloom = null;

        // ---- State ------------------------------------------------------
        this.renderMode = 'real';
        this.paused = false;
        this.speed = 1.0;
        this.simTime = 0;
        this.holoMaterials = [];

        // ---- Chase cam state --------------------------------------------
        this._followTarget = null;
        this._topDownState = null;

        this._frameCount = 0;
        this._lastFpsTime = performance.now();
        // Grace window: don't report a distorted FPS during the first
        // second after boot, while shaders compile and the city loads.
        this._framesSinceBoot = 0;
        this._clock = new THREE.Clock();

        this._onResize = this._handleResize.bind(this);
        window.addEventListener('resize', this._onResize);

        // Kick the loop.
        this._running = true;
        this._tick = this._tick.bind(this);
        requestAnimationFrame(this._tick);
    }

    // -----------------------------------------------------------------------
    // Public API
    // -----------------------------------------------------------------------

    getScene()    { return this.scene; }
    getCamera()   { return this.camera; }
    getControls() { return this.controls; }
    getRenderer() { return this.renderer; }
    getSimTime()  { return this.simTime; }

    setFrameCallback(callback) {
        this.onFrame = typeof callback === 'function' ? callback : (() => {});
    }

    add(obj)      { this.scene.add(obj); }
    remove(obj)   { this.scene.remove(obj); }

    /**
     * Switch between real GLB materials and the holographic overlay.
     * @param {'real'|'holo'} mode
     */
    setRenderMode(mode) {
        if (mode !== 'real' && mode !== 'holo') return;
        this.renderMode = mode;

        if (mode === 'holo') {
            this._ensureComposer();
            if (this.bloom) this.bloom.strength = 1.35;
            this.ambient.intensity = 0.55;
            this.hemi.intensity = 0.35;
            this._collectHoloMaterials();
        } else {
            if (this.bloom) this.bloom.strength = 0.55;
            this.ambient.intensity = 0.9;
            this.hemi.intensity = 0.85;
            this.holoMaterials = [];
        }
    }

    getRenderMode() { return this.renderMode; }

    setPaused(paused) { this.paused = !!paused; }
    isPaused() { return this.paused; }

    setSpeed(mult) {
        this.speed = Math.max(0.1, Number(mult) || 1.0);
    }
    getSpeed() { return this.speed; }

    zoomBy(direction) {
        if (this._followTarget) return;
        const distance = this.camera.position.distanceTo(this.controls.target);
        const factor = direction === 'in' ? 0.78 : direction === 'out' ? 1.28 : 1;
        const nextDistance = THREE.MathUtils.clamp(
            distance * factor,
            this.controls.minDistance,
            this.controls.maxDistance,
        );
        this.camera.position
            .sub(this.controls.target)
            .setLength(nextDistance)
            .add(this.controls.target);
        this.controls.update();
    }

    fitToBounds(bounds) {
        if (!bounds) return;

        const sizeX = bounds.max.x - bounds.min.x;
        const sizeZ = bounds.max.z - bounds.min.z;
        const footprint = Math.max(sizeX, sizeZ);

        const centerX = (bounds.min.x + bounds.max.x) * 0.5;
        const centerZ = (bounds.min.z + bounds.max.z) * 0.5;
        const centerY = bounds.min.y + 5;

        this.controls.target.set(centerX, centerY, centerZ);

        const dist = Math.max(footprint * 1.3, 300);
        this.controls.maxDistance = Math.max(3500, footprint * 5);

        this.camera.position.set(
            centerX + dist * 0.75,
            centerY + dist * 0.55,
            centerZ + dist * 0.75
        );

        this.camera.near = Math.max(1, dist / 500);
        this.camera.far  = Math.max(8000, dist * 6);
        this.camera.updateProjectionMatrix();
        this.controls.update();

        this.scene.fog.near = dist * 1.1;
        this.scene.fog.far  = dist * 4.0;
    }

    // -----------------------------------------------------------------------
    // Chase cam
    // -----------------------------------------------------------------------

    followActor(object) {
        if (!object) return;

        this._followTarget = object;
        this.controls.enabled = false;

        const rot      = object.rotation.y;
        this.camera.position.set(
            object.position.x - Math.sin(rot) * CHASE_BACK_DISTANCE,
            object.position.y + CHASE_HEIGHT,
            object.position.z - Math.cos(rot) * CHASE_BACK_DISTANCE
        );

        this.controls.target.set(
            object.position.x,
            object.position.y + 1.5,
            object.position.z
        );
        this.camera.lookAt(this.controls.target);
    }

    unfollowActor() {
        this._followTarget = null;
        this.controls.enabled = true;
    }

    isFollowing() { return this._followTarget !== null; }
    getFollowedActor() { return this._followTarget; }

    setTopDownView(active) {
        if (active) {
            if (this._topDownState) return;
            if (this._followTarget) this.unfollowActor();

            const target = this.controls.target.clone();
            const distance = Math.max(20, this.camera.position.distanceTo(target));
            this._topDownState = {
                position: this.camera.position.clone(),
                quaternion: this.camera.quaternion.clone(),
                up: this.camera.up.clone(),
                target,
                maxPolarAngle: this.controls.maxPolarAngle,
            };
            this.controls.maxPolarAngle = Math.PI / 2 - 0.01;
            this.camera.up.set(0, 0, -1);
            this.camera.position.set(target.x, target.y + distance, target.z);
            this.controls.update();
            return;
        }

        const saved = this._topDownState;
        if (!saved) return;
        this.camera.position.copy(saved.position);
        this.camera.quaternion.copy(saved.quaternion);
        this.camera.up.copy(saved.up);
        this.controls.target.copy(saved.target);
        this.controls.maxPolarAngle = saved.maxPolarAngle;
        this.controls.update();
        this._topDownState = null;
    }

    renderOnce() { this._renderScene(); }

    dispose() {
        this._running = false;
        window.removeEventListener('resize', this._onResize);
        this.controls.dispose();
        if (this.composer) this.composer.dispose?.();
        if (this.bloom)    this.bloom.dispose?.();
        this.renderer.dispose();
        if (this.renderer.domElement.parentNode) {
            this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
        }
    }

    // -----------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------

    /**
     * Construct the EffectComposer / RenderPass / UnrealBloomPass lazily,
     * the first time holo mode is requested. Until then, zero full-res
     * render targets are allocated.
     */
    _ensureComposer() {
        if (this.composer) return;
        this.composer = new EffectComposer(this.renderer);
        this.composer.addPass(new RenderPass(this.scene, this.camera));
        this.bloom = new UnrealBloomPass(
            new THREE.Vector2(this.container.clientWidth, this.container.clientHeight),
            0.9,
            0.7,
            0.85
        );
        this.composer.addPass(this.bloom);
        this.composer.setPixelRatio(this.renderer.getPixelRatio());
    }

    _buildGroundGrid() {
        const group = new THREE.Group();
        group.name = 'ground:grid';

        const planeGeo = new THREE.PlaneGeometry(12000, 12000, 1, 1);
        planeGeo.rotateX(-Math.PI / 2);
        const planeMat = new THREE.MeshBasicMaterial({
            color: 0x02040a,
            transparent: true,
            opacity: 0.6,
            depthWrite: false,
        });
        const plane = new THREE.Mesh(planeGeo, planeMat);
        plane.position.y = -0.5;
        plane.renderOrder = -10;
        group.add(plane);

        const gridGeo = new THREE.PlaneGeometry(12000, 12000, 1, 1);
        gridGeo.rotateX(-Math.PI / 2);
        const gridMat = makeHoloGroundMaterial({
            color: HOLO.deep,
            gridColor: HOLO.cyanDim,
            opacity: 0.35,
        });
        const grid = new THREE.Mesh(gridGeo, gridMat);
        grid.position.y = 0;
        grid.renderOrder = -9;
        group.add(grid);

        group.userData.isGroundGrid = true;
        group.userData.holoMaterial = gridMat;
        return group;
    }

    _collectHoloMaterials() {
        this.holoMaterials = [];
        this.scene.traverse((obj) => {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
                if (m?.userData?.isHolo || m?.uniforms?.uTime) {
                    this.holoMaterials.push(m);
                }
            }
        });
    }

    _handleResize() {
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        if (!w || !h) return;

        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();

        this.renderer.setSize(w, h);
        if (this.composer) this.composer.setSize(w, h);
        if (this.bloom)    this.bloom.setSize(w, h);
    }

    _adaptRenderScale(fps) {
        const nextScale = fps < 50
            ? Math.max(0.7, this._renderScale - 0.1)
            : fps > 58
                ? Math.min(1, this._renderScale + 0.05)
                : this._renderScale;
        if (nextScale === this._renderScale) return;

        this._renderScale = nextScale;
        this.renderer.setPixelRatio(this._basePixelRatio * nextScale);
        this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
        if (this.composer) {
            this.composer.setPixelRatio(this._basePixelRatio * nextScale);
            this.composer.setSize(this.container.clientWidth, this.container.clientHeight);
        }
    }

    _updateChaseCam(dt) {
        const obj = this._followTarget;
        if (!obj) return;

        const rot = obj.rotation.y;

        const desiredX = obj.position.x - Math.sin(rot) * CHASE_BACK_DISTANCE;
        const desiredY = obj.position.y + CHASE_HEIGHT;
        const desiredZ = obj.position.z - Math.cos(rot) * CHASE_BACK_DISTANCE;

        const alpha = 1 - Math.exp(-dt / 0.35);
        this.camera.position.x += (desiredX - this.camera.position.x) * alpha;
        this.camera.position.y += (desiredY - this.camera.position.y) * alpha;
        this.camera.position.z += (desiredZ - this.camera.position.z) * alpha;

        const lookX = obj.position.x + Math.sin(rot) * CHASE_LOOK_AHEAD;
        const lookY = obj.position.y + 1.5;
        const lookZ = obj.position.z + Math.cos(rot) * CHASE_LOOK_AHEAD;

        const lookAlpha = 1 - Math.exp(-dt / 0.20);
        this.controls.target.x += (lookX - this.controls.target.x) * lookAlpha;
        this.controls.target.y += (lookY - this.controls.target.y) * lookAlpha;
        this.controls.target.z += (lookZ - this.controls.target.z) * lookAlpha;

        this.camera.lookAt(this.controls.target);
    }

    _renderScene() {
        if (this.renderMode === 'holo') {
            this._ensureComposer();
            this.composer.render();
        } else {
            this.renderer.render(this.scene, this.camera);
        }
    }

    _tick() {
        if (!this._running) return;
        requestAnimationFrame(this._tick);

        const dt = this._clock.getDelta();
        this.onFrame(Math.min(dt, 0.1));

        if (!this.paused) {
            this.simTime += dt * this.speed;
        }

        // Advance shader time.
        if (this.renderMode === 'holo' && this.holoMaterials.length) {
            updateHoloTime(this.holoMaterials, this.simTime);
        }
        const gm = this.grid?.userData?.holoMaterial;
        if (gm?.uniforms?.uTime) gm.uniforms.uTime.value = this.simTime;

        // Chase cam takes precedence over OrbitControls while active.
        if (this._followTarget) {
            this._updateChaseCam(dt);
        } else {
            this.controls.update();
        }

        this._renderScene();

        // FPS — skip the first second after boot so shader-compile stalls
        // don't produce a nonsense "FPS: 0" or "FPS: 250" reading.
        this._frameCount++;
        this._framesSinceBoot++;
        const now = performance.now();
        if (this._framesSinceBoot > 30 && now - this._lastFpsTime >= 1000) {
            const fps = Math.round((this._frameCount * 1000) / (now - this._lastFpsTime));
            this.onFps(fps);
            this._adaptRenderScale(fps);
            this._frameCount = 0;
            this._lastFpsTime = now;
        }
    }
}