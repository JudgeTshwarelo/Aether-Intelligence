// frontend/js/main.js
// ---------------------------------------------------------------------------
// AETHER TRAFFIC CONGESTION — entry point.
//
// Pipeline:
//   1. DigitalTwin + UI + CityLoader
//   2. After city loads, fetch the full road graph via /api/nodes + /api/edges
//   3. Build procedural map layers, cars, and traffic lights from that graph
//   4. WS state frames drive:
//        signals.applyStates(frame.signals, frame.time_s)
//        cars.applyCongestion(frame.congestion_by_edge)   [throttled]
//
// Notes:
//   • CongestionOverlay and MapClick from the old emergency-era code are
//     stubbed out for this traffic-congestion pass.
// ---------------------------------------------------------------------------

import { DigitalTwin }     from './digital-twin.js?v=map-navigation-1';
import { CityLoader }      from './city-loader.js';
import { UI }              from './ui.js';
import { TrafficLights }   from './traffic-lights.js?v=actuated-lanes-1';
import { Cars }            from './cars.js?v=traffic-ramp-5';
import { createProceduralMap } from './procedural-map.js?v=gridlock-lightweight-2';

const viewport    = document.getElementById('viewport');
const loadingEl   = document.getElementById('twin-loading');
const loadingText = document.getElementById('twin-loading-detail');
const summaryEl   = document.getElementById('twinSummary');
const eyebrowEl   = document.getElementById('hud-eyebrow');
const headlineEl  = document.getElementById('hud-headline');
const CRUISE_SPEED_DEFAULT = 30;
let cruiseSpeedKmh = CRUISE_SPEED_DEFAULT;
let remainingTripKm = 11.1;
let batteryPercent = 82;
let dashboardElapsed = 0;

// --- Throttle tuning --------------------------------------------------------
// The WS can push state frames at any rate; applying the congestion field
// (colours + car speeds) is the only expensive part per-frame. Cap it at
// 5 Hz so a faster push rate doesn't crush the main thread.
const CONGESTION_APPLY_MIN_MS = 200;   // ~5 Hz

const CITY = {
  id:   'polokwane',
  name: 'Polokwane CBD',
  meta: '/static/models/polokwane/meta.json',
};

async function main() {
  // ----- 1. Scene --------------------------------------------------------
  const twin = new DigitalTwin(viewport, {
    onFps:        (fps) => window.dispatchEvent(
      new CustomEvent('aether:fps', { detail: { fps } })
    ),
    onCameraMove: () => {},
  });

  // ----- 2. UI -----------------------------------------------------------
  const ui = new UI(twin, {
    onToggleHolo:  (enabled) => twin.setRenderMode(enabled ? 'holo' : 'real'),
    onTogglePause: (paused)  => {
      twin.setPaused(paused);
      window.dispatchEvent(new CustomEvent('aether:pause', { detail: { paused } }));
    },
    onCycleSpeed:  (speed)   => twin.setSpeed(speed),
  });
  ui.attach();

  // ----- 3. City loader --------------------------------------------------
  const cityLoader = new CityLoader(twin.getScene(), {
    onStatus: (msg) => { if (loadingText) loadingText.textContent = msg; },
    onProgress: (loaded, total) => {
      if (!loadingText) return;
      loadingText.textContent = total
        ? `loading map data · ${Math.round((loaded / total) * 100)}%`
        : 'loading map data';
    },
  });

  // ----- 4. Load Polokwane ----------------------------------------------
  loadingEl?.classList.remove('hidden');
  let meta;
  try {
    meta = await cityLoader.load(CITY.meta);
    twin.fitToBounds(cityLoader.getBounds());
    twin.setTopDownView(true);
    setMapViewButton(true);

    const displayName = (meta?.name || CITY.name).toUpperCase();
    if (eyebrowEl)  eyebrowEl.textContent  = `AETHER · ${displayName}`;
    if (headlineEl) headlineEl.textContent = 'TRAFFIC CONGESTION';
    if (summaryEl)  summaryEl.textContent  =
      `${meta?.size_km ?? '—'} km² · ${meta?.source ?? 'osm'}`;

    ui.onCityChanged(cityLoader);
  } catch (err) {
    console.error('[AETHER] city load failed:', err);
    if (loadingText) loadingText.textContent = `failed: ${err.message}`;
    loadingEl?.classList.remove('hidden');
    return;
  }

  // ----- 5. Fetch the full road graph -----------------------------------
  if (loadingText) loadingText.textContent = 'fetching road network…';

  const network = cityLoader.network;
  let traffic;
  try {
    traffic = await loadTraffic();
    console.info(
      `[AETHER] network: ${network.nodes.length} nodes, ${network.edges.length} edges; ` +
      `${traffic.cars.length} randomized cars`
    );
  } catch (err) {
    console.error('[AETHER] network fetch failed:', err);
    if (loadingText) loadingText.textContent = `network failed: ${err.message}`;
    setTimeout(() => loadingEl?.classList.add('hidden'), 800);
    return;
  } finally {
    setTimeout(() => loadingEl?.classList.add('hidden'), 350);
  }

  // ----- 6. Renderer modules --------------------------------------------
  const signals = new TrafficLights(twin, cityLoader);
  const cars    = new Cars(twin, cityLoader);

  // Build vehicles from the network data; road markings also need signal nodes.
  cars.populate(network, traffic);
  ui.attachActors({ cars });
  cars.setSignalStates([]);
  ui.onFollowToggle = (id) => {
    const actor = id ? cars.getById(id) : null;
    if (actor) {
      twin.setTopDownView(false);
      twin.followActor(actor.root);
      setMapViewButton(false);
    } else {
      twin.unfollowActor();
    }
    updateDriveCameraStatus(twin, actor);
  };
  populateVehiclePicker(cars);
  const vehicleSelect = document.getElementById('vehicle-select');
  if (vehicleSelect instanceof HTMLSelectElement && vehicleSelect.value) {
    cars.setAutopilot(vehicleSelect.value, cruiseSpeedKmh);
  }
  updateDriveCameraStatus(
    twin,
    vehicleSelect instanceof HTMLSelectElement ? cars.getById(vehicleSelect.value) : null,
  );
  updateAutopilotDashboard(cars, twin, 0);

  // Signals and procedural map layers use the same local road graph.
  let signalList = [];
  let signalApproaches = [];
  let signalTime = 0;
  try {
    const response = await fetch('/api/signals');
    if (!response.ok) throw new Error(`/api/signals returned HTTP ${response.status}`);
    const sigData = await response.json();
    if (!Array.isArray(sigData?.signals)) throw new Error('Signal response has an unexpected format.');
    signalList = sigData.signals;
    signalApproaches = Array.isArray(sigData?.approaches) ? sigData.approaches : [];
    signalTime = Number(sigData.time_s) || 0;
  } catch (err) {
    console.error('[AETHER] signal loading failed:', err);
  }
  signals.build(signalList, network);
  const activeSignalStates = signalApproaches.length ? signalApproaches : signalList;
  signals.applyStates(activeSignalStates, signalTime);
  cars.setSignalStates(activeSignalStates);

  const mapNetwork = cityLoader.network;
  const mapLayers = createProceduralMap({
    scene: twin.getScene(),
    cityLoader,
    network: mapNetwork,
    signals: signalList,
  });
  cityLoader.setRoadMeshes(mapLayers.roadNetwork.mesh ? [mapLayers.roadNetwork.mesh] : []);
  populateMapLayers([
    {
      name: 'Road network',
      kind: 'PROCEDURAL ROAD SURFACE',
      count: `${mapLayers.roadNetwork.edgeCount.toLocaleString()} EDGES`,
      color: '#828a8d',
      group: mapLayers.roadNetwork.group,
    },
    {
      name: 'Road markings',
      kind: 'THREE.JS OVERLAY',
      count: `${mapLayers.roadMarkings.count.toLocaleString()} MARKS`,
      color: '#f2d781',
      group: mapLayers.roadMarkings.group,
    },
    {
      name: 'Traffic lights',
      kind: 'THREE.JS OVERLAY',
      count: `${signals.headCount.toLocaleString()} HEADS · ${signals.signals.size.toLocaleString()} INTERSECTIONS`,
      color: '#ff3344',
      group: signals.group,
    },
    {
      name: 'Street lights',
      kind: 'THREE.JS OVERLAY',
      count: `${mapLayers.streetLights.count.toLocaleString()} LIGHTS`,
      color: '#ffd58b',
      group: mapLayers.streetLights.group,
    },
    {
      name: 'Formula F1',
      kind: 'DRIVING ROUTE',
      count: `${(mapLayers.formulaRoute.routeLength / 1000).toFixed(1)} KM LOOP`,
      color: '#78e1c0',
      group: mapLayers.formulaRoute.group,
    },
  ]);

  let congestionPaintElapsed = 0;
  twin.setFrameCallback((dt) => {
    if (!twin.isPaused()) {
      cars.update(dt, twin.getSpeed());
      dashboardElapsed += dt;
      congestionPaintElapsed += dt;
      if (congestionPaintElapsed >= 0.2) {
        mapLayers.roadNetwork.applyCongestion(cars.getCongestedEdges());
        congestionPaintElapsed = 0;
      }
    }
    if (dashboardElapsed >= 0.5) {
      updateAutopilotDashboard(cars, twin, dashboardElapsed);
      dashboardElapsed = 0;
    }
  });

  // ----- 7. Network metadata for the sidebar -----------------------------
  fetch('/api/network')
    .then((r) => r.json())
    .then((net) => {
      window.dispatchEvent(new CustomEvent('aether:network', {
        detail: {
          nodes:    net.nodes,
          edges:    net.edges,
          arterial: (net.route_classes || {}).arterial || 0,
          exit:     (net.route_classes || {}).exit || 0,
          signals:  net.signals ?? 0,
        },
      }));
    })
    .catch((err) => console.warn('[AETHER] /api/network failed:', err));

  // ----- View and Road Manager controls ---------------------------------
  window.addEventListener('aether:viewmode', (event) => {
    const topDown = Boolean(event.detail?.topDown);
    twin.unfollowActor();
    twin.setTopDownView(topDown);
    setMapViewButton(topDown);
    updateDriveCameraStatus(twin, null);
    setFollowButtonState(false);
  });

  window.addEventListener('aether:zoom', (event) => {
    twin.zoomBy(event.detail?.direction);
  });

  document.getElementById('follow-car-button')?.addEventListener('click', () => {
    const select = document.getElementById('vehicle-select');
    const actor = select instanceof HTMLSelectElement
      ? cars.getById(select.value)
      : null;
    if (twin.isFollowing() && (!actor || twin.getFollowedActor() === actor.root)) {
      twin.unfollowActor();
      updateDriveCameraStatus(twin, null);
      setFollowButtonState(false);
      return;
    }
    if (!actor) {
      console.warn('[AETHER] choose a vehicle before entering car view');
      return;
    }
    twin.setTopDownView(false);
    twin.followActor(actor.root);
    setMapViewButton(false);
    updateDriveCameraStatus(twin, actor);
    setFollowButtonState(true);
  });

  document.getElementById('vehicle-select')?.addEventListener('change', (event) => {
    const select = event.currentTarget;
    if (!(select instanceof HTMLSelectElement)) return;
    cars.setAutopilot(select.value, cruiseSpeedKmh);
    if (twin.isFollowing()) {
      const actor = cars.getById(select.value);
      if (actor) twin.followActor(actor.root);
    }
    updateDriveCameraStatus(twin, cars.getById(select.value));
    updateAutopilotDashboard(cars, twin, 0);
  });

  document.getElementById('speed-control')?.addEventListener('input', (event) => {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    cruiseSpeedKmh = Number(input.value);
    cars.setAutopilotTargetSpeed(cruiseSpeedKmh);
    cars.setFleetCruiseSpeed(cruiseSpeedKmh);
    const output = document.getElementById('speed-control-value');
    if (output) output.textContent = `${cruiseSpeedKmh} km/h`;
    const target = document.getElementById('speed-target');
    if (target) target.textContent = `${cruiseSpeedKmh} km/h target`;
    updateAutopilotDashboard(cars, twin, 0);
  });

  document.getElementById('drive-button')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('aether:pause', {
      detail: { paused: !twin.isPaused() },
    }));
  });

  document.getElementById('impact-test-button')?.addEventListener('click', () => {
    const select = document.getElementById('vehicle-select');
    const vehicleId = select instanceof HTMLSelectElement ? select.value : '';
    if (!cars.startCollisionTest(vehicleId)) return;
    const notice = document.getElementById('autopilot-notice');
    if (notice) {
      notice.hidden = false;
      notice.textContent = 'Virtual obstacle detected. Autopilot is braking to a safe stop.';
    }
    updateAutopilotDashboard(cars, twin, 0);
  });

  window.addEventListener('aether:pause', (event) => {
    const paused = Boolean(event.detail?.paused);
    twin.setPaused(paused);
    const button = document.getElementById('drive-button');
    if (button) {
      button.setAttribute('aria-pressed', String(paused));
      button.innerHTML = paused
        ? '<span class="drive-button-icon">▶</span><span>Resume simulation</span><span class="button-arrow">↗</span>'
        : '<span class="drive-button-icon">Ⅱ</span><span>Pause simulation</span><span class="button-arrow">Ⅱ</span>';
    }
    const mapButton = document.getElementById('toggle-pause');
    if (mapButton) {
      mapButton.classList.toggle('active', paused);
      mapButton.textContent = paused ? '▶ RESUME' : '⏸ PAUSE';
    }
    updateAutopilotDashboard(cars, twin, 0);
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !twin.isFollowing()) {
      updateDriveCameraStatus(twin, null);
      setFollowButtonState(false);
    }
  });

  // ----- 8. RESET button -------------------------------------------------
  const resetBtn = document.getElementById('btn-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      fetch('/api/congestion/reset', { method: 'POST' })
        .then((r) => r.json())
        .then(() => {
          console.info('[AETHER] congestion reset');
        })
        .catch((err) => console.error('[AETHER] reset failed:', err));
    });
  }

  // ----- 9. WebSocket ---------------------------------------------------
  // Throttle vehicle congestion updates; signal state changes remain immediate.
  let lastCongestionApply = 0;
  let lastSignalKey = '';

  connectBackend({
    onConnected: (frame) => {
      console.info('[AETHER] backend connected:', frame.network);
      window.dispatchEvent(new CustomEvent('aether:backend', {
        detail: { online: true },
      }));
    },
    onState: (frame) => {
      // ---- Signals (lamp colours) --------------------------------------
      // Signal list is ~82 items and application is O(n) — always do it so
      // lamp colours stay responsive. But skip the cars-side copy if the
      // node_id+state pairs haven't changed (the WS repeats them every tick
      // because sim time advances but the phases don't necessarily flip).
      const approaches = Array.isArray(frame.signal_approaches)
        ? frame.signal_approaches
        : [];
      const frameSignals = approaches.length ? approaches : frame.signals;
      signals.applyStates(frameSignals, frame.time_s);

      const sigs = frame.signals || [];
      let signalKey = '';
      for (let i = 0; i < frameSignals.length; i++) {
        const signal = frameSignals[i];
        signalKey += `${signal.edge_id || signal.id}:${signal.state};`;
      }
      if (signalKey !== lastSignalKey) {
        lastSignalKey = signalKey;
        cars.setSignalStates(frameSignals);
      }

      // ---- Congestion field (throttled to ~5 Hz) -----------------------
      const byEdge = frame.congestion_by_edge || null;
      if (byEdge) {
        const now = performance.now();
        if (now - lastCongestionApply >= CONGESTION_APPLY_MIN_MS) {
          lastCongestionApply = now;
          cars.applyCongestion(byEdge);
        }
      }

      // ---- Sidebar stats -----------------------------------------------
      const s = frame.summary || {};
      const roadNetwork = mapLayers.roadNetwork;
      const roadCount = roadNetwork?.arterialSegmentCount?.() ||
        roadNetwork?.edgeCount || 0;
      const jammedRoadCount = roadNetwork?.arterialSegmentCount?.()
        ? roadNetwork.congestedArterialSegmentCount()
        : roadNetwork?.congestedEdgeCount?.() ?? s.jammed;
      const greenCount = sigs.filter((x) => x.state === 'green').length;

      window.dispatchEvent(new CustomEvent('aether:state', {
        detail: {
          time_s:         frame.time_s,
          avg_congestion: roadCount
            ? jammedRoadCount / roadCount
            : s.avg_congestion,
          jammed:         roadCount ? jammedRoadCount : s.jammed,
          green_count:    greenCount,
          total_signals:  sigs.length,
          cars:           cars.count(),
        },
      }));
    },
  });

  // ----- 10. Console API -------------------------------------------------
  window.AETHER = {
    twin, cityLoader, ui, signals, mapLayers, cars, network,

    async relief(latOrOpts, lon) {
      let params;
      if (typeof latOrOpts === 'number') {
        params = new URLSearchParams({
          origin_lat: latOrOpts, origin_lon: lon, k: 5,
        });
      } else if (latOrOpts?.lat != null && latOrOpts?.lon != null) {
        params = new URLSearchParams({
          origin_lat: latOrOpts.lat, origin_lon: latOrOpts.lon, k: 5,
        });
      } else if (latOrOpts?.node_id) {
        params = new URLSearchParams({ origin_id: latOrOpts.node_id, k: 5 });
      } else {
        throw new Error('relief() needs (lat, lon), {lat, lon}, or {node_id}');
      }
      const r = await fetch(`/api/relief?${params}`);
      return r.json();
    },

    route(from, to) {
      const params = new URLSearchParams();
      if (Array.isArray(from)) {
        params.set('origin_lat', from[0]);
        params.set('origin_lon', from[1]);
      } else if (from?.node_id) {
        params.set('origin_id', from.node_id);
      }
      if (Array.isArray(to)) {
        params.set('destination_lat', to[0]);
        params.set('destination_lon', to[1]);
      } else if (to?.node_id) {
        params.set('destination_id', to.node_id);
      }
      return fetch(`/api/route?${params}`).then((r) => r.json());
    },

    resetCongestion() {
      return fetch('/api/congestion/reset', { method: 'POST' })
        .then((r) => r.json());
    },

    setCongestion(edgeId, value) {
      return fetch('/api/congestion/set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ edge_id: edgeId, congestion: value }),
      }).then((r) => r.json());
    },

    advance(dt = 10) {
      return fetch('/api/sim/advance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dt }),
      }).then((r) => r.json());
    },

    congestionSnapshot() {
      return fetch('/api/congestion?limit=100000').then((r) => r.json());
    },
  };

  console.info(
    '[AETHER] ready — try AETHER.resetCongestion(), AETHER.advance(30), ' +
    'AETHER.relief({node_id: "<any-node-id>"})'
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function populateVehiclePicker(cars) {
  const select = document.getElementById('vehicle-select');
  if (!(select instanceof HTMLSelectElement)) return;
  // Guard against redundant rebuilds — no-op if the option set already
  // matches the actor set. Cheap to call from a hot-reload path.
  const selectableActors = [...cars.actors.values()].filter((actor) => actor.isGlb);
  const expected = selectableActors.length;
  if (select.options.length === expected && expected > 0) {
    const count = document.getElementById('drive-vehicle-count');
    if (count) count.textContent = `${expected} GLB CAR${expected === 1 ? '' : 'S'}`;
    return;
  }
  select.replaceChildren();
  for (const actor of selectableActors) {
    const option = document.createElement('option');
    option.value = actor.id;
    option.textContent = `${actor.vehicleName} · ${actor.id}`;
    select.appendChild(option);
  }
  if (!select.options.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No vehicles available';
    select.appendChild(option);
  }
  const count = document.getElementById('drive-vehicle-count');
  if (count) count.textContent = `${expected} GLB CAR${expected === 1 ? '' : 'S'}`;
}

function updateDriveCameraStatus(twin, actor) {
  const status = document.getElementById('drive-camera-status');
  if (status) {
    status.textContent = actor
      ? twin.isFollowing()
        ? `Following ${actor.id}. Press Escape or exit car view to return to the map.`
        : `Autopilot selected for ${actor.id}. Enter the car to follow it.`
      : twin.isFollowing()
        ? 'Car camera active.'
        : 'Select a GLB showcase car, then enter it to preview the drive.';
  }
  setFollowButtonState(twin.isFollowing());
}

function updateAutopilotDashboard(cars, twin, elapsedSeconds) {
  const select = document.getElementById('vehicle-select');
  const vehicleId = select instanceof HTMLSelectElement ? select.value : '';
  const status = vehicleId ? cars.getAutopilotStatus(vehicleId) : null;
  const selected = Boolean(status);
  const speed = status && Number.isFinite(status.speedKmh)
    ? Math.round(status.speedKmh)
    : 0;
  const speedPercent = Math.min(100, (speed / 120) * 100);
  const speedNode = document.getElementById('speed');
  const speedFill = document.getElementById('speed-fill');
  const speedMarker = document.getElementById('speed-marker');
  const targetMarker = document.getElementById('target-marker');
  const speedCondition = document.getElementById('speed-condition');
  if (speedNode) speedNode.textContent = String(speed);
  if (speedFill) speedFill.style.width = `${speedPercent}%`;
  if (speedMarker) speedMarker.style.left = `${speedPercent}%`;
  if (targetMarker) targetMarker.style.left = `${(cruiseSpeedKmh / 120) * 100}%`;
  if (speedCondition) {
    speedCondition.textContent = status?.reason || 'SELECT A CAR';
    speedCondition.classList.toggle(
      'warning',
      Boolean(status && status.reason !== 'CRUISING' && status.reason !== 'ACCELERATING'),
    );
  }

  const signalStatus = document.getElementById('signal-approach-status');
  if (signalStatus) {
    if (!status) {
      signalStatus.textContent = 'No selected vehicle';
    } else if (status.signalState) {
      signalStatus.textContent =
        `${status.signalState.toUpperCase()} · ${Math.round(status.signalDistanceM)} m`;
    } else {
      signalStatus.textContent = 'No signal on current approach';
    }
  }

  const target = document.getElementById('speed-target');
  const cruiseOutput = document.getElementById('speed-control-value');
  if (target) target.textContent = `${cruiseSpeedKmh} km/h target`;
  if (cruiseOutput) cruiseOutput.textContent = `${cruiseSpeedKmh} km/h`;

  if (status && Number.isFinite(status.speedKmh) && Number.isFinite(elapsedSeconds) &&
      elapsedSeconds > 0 && !twin.isPaused()) {
    const distanceTravelled = (status.speedKmh / 3600) * elapsedSeconds * twin.getSpeed();
    remainingTripKm = Math.max(0, remainingTripKm - distanceTravelled);
    batteryPercent = Math.max(0, batteryPercent - distanceTravelled * (82 / 410));
  }
  const estimatedRange = Math.round((batteryPercent / 82) * 410);
  const range = document.getElementById('range');
  const remainingRange = document.getElementById('remaining-range');
  const battery = document.getElementById('battery');
  const batteryFill = document.getElementById('battery-fill');
  const energyFill = document.getElementById('energy-fill');
  const tripDistance = document.getElementById('trip-distance');
  const tripEnergy = document.getElementById('trip-energy');
  if (range) range.textContent = String(estimatedRange);
  if (remainingRange) remainingRange.textContent = `Est. ${estimatedRange} km remaining`;
  if (battery) battery.textContent = `${Math.round(batteryPercent)}%`;
  if (batteryFill) batteryFill.style.width = `${batteryPercent}%`;
  if (energyFill) energyFill.style.width = `${batteryPercent}%`;
  if (tripDistance) tripDistance.textContent = `${remainingTripKm.toFixed(1)} km`;
  if (tripEnergy) tripEnergy.textContent = (remainingTripKm * 0.243).toFixed(1);

  const actualSpeedForEta = status?.speedKmh;
  const speedForEta = Number.isFinite(actualSpeedForEta) && actualSpeedForEta > 0.5
    ? actualSpeedForEta
    : Number.isFinite(cruiseSpeedKmh) && cruiseSpeedKmh > 0
      ? cruiseSpeedKmh
      : null;
  const durationMinutes = speedForEta && Number.isFinite(remainingTripKm)
    ? (remainingTripKm / speedForEta) * 60
    : null;
  const etaTimestamp = durationMinutes === null
    ? null
    : Date.now() + durationMinutes * 60_000;
  const etaIsValid = Number.isFinite(etaTimestamp) && Math.abs(etaTimestamp) <= 8.64e15;
  const arrivalDuration = document.getElementById('arrival-duration');
  const arrivalTime = document.getElementById('arrival-time');
  if (arrivalDuration) {
    arrivalDuration.textContent = !etaIsValid
      ? (twin.isPaused() ? 'PAUSED' : 'WAITING')
      : `${Math.ceil(durationMinutes)} min`;
  }
  if (arrivalTime) {
    if (!etaIsValid) {
      arrivalTime.textContent = '--';
    } else {
      arrivalTime.innerHTML = new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(etaTimestamp))
        .replace(/ (AM|PM)$/i, ' <small>$1</small>');
    }
  }

  const pill = document.getElementById('autopilot-status-pill');
  if (pill) {
    const label = twin.isPaused() ? 'PAUSED' : selected ? 'ACTIVE' : 'STANDBY';
    pill.innerHTML = `<span class="live-dot${twin.isPaused() ? ' paused-dot' : ''}"></span> ${label}`;
  }
  const pauseButton = document.getElementById('drive-button');
  const collisionButton = document.getElementById('impact-test-button');
  if (collisionButton && status) {
    collisionButton.disabled = !selected || twin.isPaused() || status.collisionTest === 'active';
    collisionButton.textContent = status.collisionTest === 'active'
      ? 'COLLISION TEST IN PROGRESS'
      : status.collisionTest === 'complete'
        ? 'COLLISION TEST COMPLETE — RUN AGAIN'
        : 'RUN COLLISION TEST';
  } else if (collisionButton) {
    collisionButton.disabled = true;
    collisionButton.textContent = 'RUN COLLISION TEST';
  }
  if (pauseButton) pauseButton.disabled = false;

  const notice = document.getElementById('autopilot-notice');
  if (notice && status?.collisionTest === 'complete') {
    notice.hidden = false;
    notice.textContent = 'Collision test complete. The selected vehicle stopped safely.';
  } else if (notice && status?.collisionTest === 'idle') {
    notice.hidden = true;
  }
}

function setFollowButtonState(following) {
  const button = document.getElementById('follow-car-button');
  if (button) button.textContent = following ? 'EXIT CAR VIEW' : 'ENTER SELECTED CAR';
}

function setMapViewButton(topDown) {
  const button = document.getElementById('toggle-view');
  if (!button) return;
  button.classList.toggle('active', topDown);
  button.textContent = topDown ? 'WORLD VIEW' : 'TOP-DOWN MAP';
}

// ---------------------------------------------------------------------------
async function loadTraffic() {
  const response = await fetch('/api/traffic');
  if (!response.ok) throw new Error(`/api/traffic returned HTTP ${response.status}`);
  const traffic = await response.json();
  if (!Array.isArray(traffic?.cars) || traffic.cars.length === 0) {
    throw new Error('Traffic response contains no cars.');
  }
  return traffic;
}

// ---------------------------------------------------------------------------
// WebSocket — exponential reconnect backoff, safe message parsing
// ---------------------------------------------------------------------------
function connectBackend(handlers) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws = null;
  let retryTimer = null;
  let retryDelay = 2000;   // start at 2 s, double up to 30 s
  const MAX_RETRY_DELAY = 30_000;

  function open() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    ws = new WebSocket(`${proto}//${location.host}/ws`);

    ws.onopen = () => {
      retryDelay = 2000;   // reset backoff on successful connect
      console.info('[AETHER] ws open');
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      } catch {
        console.warn('[AETHER] bad ws message:', String(ev.data).slice(0, 100));
        return;
      }
      switch (msg.type) {
        case 'connected': handlers.onConnected?.(msg); break;
        case 'state':     handlers.onState?.(msg);     break;
        case 'pong':      break;
      }
    };

    ws.onclose = (ev) => {
      console.warn(
        `[AETHER] ws closed — code=${ev.code} reason="${ev.reason || '(none)'}" wasClean=${ev.wasClean}`
      );
      window.dispatchEvent(new CustomEvent('aether:backend', {
        detail: { online: false },
      }));
      retryTimer = setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
    };

    ws.onerror = (ev) => console.error('[AETHER] ws error:', ev);
  }

  open();

  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ cmd: 'ping' })); } catch {}
    }
  }, 5000);

  return {
    send(cmd) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      try { ws.send(JSON.stringify(cmd)); return true; } catch { return false; }
    },
  };
}

main().catch((err) => {
  console.error('[AETHER] boot failed:', err);
  const el = document.getElementById('twin-loading-detail');
  if (el) el.textContent = `boot failed: ${err.message}`;
});

function populateMapLayers(entries) {
  const list = document.getElementById('map-layer-list');
  const count = document.getElementById('map-layer-count');
  if (!list || !count) throw new Error('Map layer controls are missing from the network panel.');

  count.textContent = `${entries.length} LAYERS`;
  list.replaceChildren();
  for (const entry of entries) {
    const row = document.createElement('label');
    row.className = `map-layer-row${entry.group.visible ? ' selected' : ' hidden-layer'}`;
    row.innerHTML = `
      <span class="map-layer-swatch"><i></i></span>
      <span class="map-layer-copy"><span class="map-layer-name"></span><span class="map-layer-kind"></span></span>
      <span class="map-layer-count"></span><input class="map-layer-toggle" type="checkbox">
    `;
    row.querySelector('.map-layer-swatch i').style.setProperty('--layer-color', entry.color);
    row.querySelector('.map-layer-name').textContent = entry.name;
    row.querySelector('.map-layer-kind').textContent = entry.kind;
    row.querySelector('.map-layer-count').textContent = entry.count;
    const checkbox = row.querySelector('input');
    checkbox.checked = entry.group.visible;
    checkbox.setAttribute('aria-label', `Toggle ${entry.name}`);
    checkbox.addEventListener('change', () => {
      entry.group.visible = checkbox.checked;
      row.classList.toggle('selected', checkbox.checked);
      row.classList.toggle('hidden-layer', !checkbox.checked);
    });
    list.appendChild(row);
  }
}