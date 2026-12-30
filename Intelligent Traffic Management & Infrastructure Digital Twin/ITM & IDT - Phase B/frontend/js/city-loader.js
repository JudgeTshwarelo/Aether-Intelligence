// Loads Polokwane's geographic metadata, 3D basemap, and OSM road graph.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const BOUNDS_LIMIT_METERS = 50_000;
const METRES_PER_DEG_LAT = 110540;

function metresPerDegLon(latDeg) {
    return 111320 * Math.cos(latDeg * Math.PI / 180);
}

export class CityLoader {
    constructor(scene, opts = {}) {
        if (!scene) throw new Error('CityLoader: scene is required');

        this.scene = scene;
        this.onProgress = opts.onProgress || (() => {});
        this.onStatus = opts.onStatus || (() => {});
        this.currentCity = null;
        this.meta = null;
        this.network = null;
        this.layers = {};
        this.bounds = null;
        this._roadMeshes = [];
    }

    async load(locationMetaPath) {
        this.onStatus('reading location metadata');
        const metaUrl = new URL(locationMetaPath, window.location.href);
        const metaResponse = await fetch(metaUrl);
        if (!metaResponse.ok) {
            throw new Error(`Location metadata not found: ${metaUrl.href} (HTTP ${metaResponse.status})`);
        }
        const meta = await metaResponse.json();
        const center = meta?.center;
        if (!Number.isFinite(center?.lat) || !Number.isFinite(center?.lon)) {
            throw new Error('Location metadata has no valid geographic centre.');
        }

        this.onStatus('loading local road graph');
        const roadsUrl = new URL('roads.json', metaUrl);
        const roadsResponse = await fetch(roadsUrl);
        if (!roadsResponse.ok) {
            throw new Error(`Road graph not found: ${roadsUrl.href} (HTTP ${roadsResponse.status})`);
        }
        const network = await roadsResponse.json();
        if (!Array.isArray(network?.nodes) || !Array.isArray(network?.edges) || network.nodes.length === 0) {
            throw new Error('The local road graph has an unexpected format or no nodes.');
        }

        let mapModel = null;
        if (meta.map_model) {
            const modelConfig = meta.map_model;
            if (
                typeof modelConfig.file !== 'string' ||
                !Number.isFinite(modelConfig.metres_per_unit) ||
                !Number.isFinite(modelConfig.center?.lat) ||
                !Number.isFinite(modelConfig.center?.lon)
            ) {
                throw new Error('Location metadata has an invalid 3D map model configuration.');
            }

            const modelUrl = new URL(modelConfig.file, metaUrl);
            this.onStatus('loading 3D map model');
            mapModel = await new GLTFLoader().loadAsync(modelUrl.href, (event) => {
                if (event.total > 0) {
                    this.onStatus(
                        `loading 3D map model · ${Math.round((event.loaded / event.total) * 100)}%`,
                    );
                }
            });
            mapModel = mapModel.scene;
            mapModel.name = `map-model:${meta.id || 'unnamed'}`;
            const modelCenter = this._gpsToScene(
                modelConfig.center.lat,
                modelConfig.center.lon,
                center,
            );
            mapModel.scale.set(
                modelConfig.metres_per_unit,
                1,
                modelConfig.metres_per_unit,
            );
            mapModel.position.set(modelCenter.x, 0, modelCenter.z);

            mapModel.traverse((object) => {
                if (object.name === 'Cube') object.visible = false;
            });

            const mapSurfaceMaterials = {
                TERRAIN: new THREE.MeshStandardMaterial({
                    color: 0x3c463f,
                    roughness: 1,
                    metalness: 0,
                    depthWrite: false,
                }),
                ROADS_AREA: new THREE.MeshStandardMaterial({
                    color: 0x343a3c,
                    roughness: 0.96,
                    metalness: 0,
                    depthWrite: false,
                }),
                PATHS_AREA: new THREE.MeshStandardMaterial({
                    color: 0x77776f,
                    roughness: 0.96,
                    metalness: 0,
                    depthWrite: false,
                }),
            };
            for (const [name, material] of Object.entries(mapSurfaceMaterials)) {
                const surface = mapModel.getObjectByName(name);
                if (!surface?.isMesh) {
                    material.dispose();
                    continue;
                }
                const oldMaterials = Array.isArray(surface.material)
                    ? surface.material
                    : [surface.material];
                for (const oldMaterial of oldMaterials) oldMaterial?.dispose();
                surface.material = material;
            }

            const terrain = mapModel.getObjectByName('TERRAIN');
            if (terrain) terrain.position.y = -0.06;
        }

        const bounds = new THREE.Box3();
        for (const node of network.nodes) {
            if (!node || !Number.isFinite(node.lat) || !Number.isFinite(node.lon)) {
                throw new Error('The local road graph contains a node with invalid coordinates.');
            }
            const point = this._gpsToScene(node.lat, node.lon, center);
            bounds.expandByPoint(new THREE.Vector3(point.x, 0, point.z));
        }

        const limit = BOUNDS_LIMIT_METERS;
        bounds.min.x = Math.max(bounds.min.x, -limit);
        bounds.max.x = Math.min(bounds.max.x, limit);
        bounds.min.z = Math.max(bounds.min.z, -limit);
        bounds.max.z = Math.min(bounds.max.z, limit);
        bounds.min.y = 0;
        bounds.max.y = 8;

        this._disposeCurrent();
        this.meta = meta;
        this.network = network;
        this.bounds = {
            min: bounds.min.clone(),
            max: bounds.max.clone(),
            size: bounds.getSize(new THREE.Vector3()),
            center: bounds.getCenter(new THREE.Vector3()),
        };
        this.currentCity = new THREE.Group();
        this.currentCity.name = `location:${meta.id || 'unnamed'}`;
        this.currentCity.userData.procedural = true;
        if (mapModel) this.currentCity.add(mapModel);
        this.layers = {
            roads: [],
            terrain: [],
            paths: [],
            water: [],
            site: [],
            trees: [],
            buildings_residential: [],
            buildings_other: [],
            buildings_commercial: [],
            buildings_utility: [],
            buildings_public: [],
        };
        this._roadMeshes = [];
        this.scene.add(this.currentCity);
        this.onProgress(network.nodes.length, network.nodes.length);
        this.onStatus('ready');
        return this.meta;
    }

    gpsToScene(lat, lon) {
        if (!this.meta) throw new Error('gpsToScene called before load()');
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            throw new Error('gpsToScene requires finite latitude and longitude.');
        }
        return this._gpsToScene(lat, lon, this.meta.center);
    }

    _gpsToScene(lat, lon, center) {
        return {
            x: (lon - center.lon) * metresPerDegLon(center.lat),
            z: -(lat - center.lat) * METRES_PER_DEG_LAT,
        };
    }

    sceneToGps(x, z) {
        if (!this.meta) throw new Error('sceneToGps called before load()');
        if (!Number.isFinite(x) || !Number.isFinite(z)) {
            throw new Error('sceneToGps requires finite x and z coordinates.');
        }
        const center = this.meta.center;
        return {
            lat: center.lat - z / METRES_PER_DEG_LAT,
            lon: center.lon + x / metresPerDegLon(center.lat),
        };
    }

    groundY() { return 0; }

    setRoadMeshes(meshes) {
        this._roadMeshes = Array.isArray(meshes) ? meshes : [];
        this.layers.roads = this._roadMeshes;
    }

    getLayer(name) { return this.layers[name] || []; }
    getRoadMeshes() { return this._roadMeshes; }
    getTerrainMeshes() { return this.getLayer('terrain'); }
    getWaterMeshes() { return this.getLayer('water'); }
    getSiteMeshes() { return this.getLayer('site'); }
    getPathMeshes() { return this.getLayer('paths'); }
    getTreeMeshes() { return this.getLayer('trees'); }

    getBuildingMeshes() {
        return [
            ...this.getLayer('buildings_residential'),
            ...this.getLayer('buildings_other'),
            ...this.getLayer('buildings_commercial'),
            ...this.getLayer('buildings_utility'),
            ...this.getLayer('buildings_public'),
        ];
    }

    getBounds() { return this.bounds; }

    _disposeCurrent() {
        if (this.currentCity) this.scene.remove(this.currentCity);
        this.currentCity = null;
        this._roadMeshes = [];
    }
}
