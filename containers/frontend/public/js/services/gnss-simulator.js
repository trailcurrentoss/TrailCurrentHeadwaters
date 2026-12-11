// Simulated location — front end of the backend's GNSS simulator.
//
// The setting lives on the rig (settings document, `simulate_location`).
// While it is on, the backend publishes the pinned position on
// local/gps/latlon in place of Bearing's fix, so the map, the driving
// dashboard, the Almanac and everything else see the same position; this
// module only reads and changes the setting and tells the map which color
// the location dot should be.
//
// Changes made from any browser arrive here as a 'simulate_location'
// WebSocket broadcast, so every open page stays in step.

import { API, wsClient } from '../api.js';

// Default fixed fix: Grand Teton area, Wyoming. Clearly out-west, unambiguously
// not the user's home coordinates, and thematically fitting for an RV product.
// Keep in step with DEFAULT_STATE in the backend's services/gnss-simulator.js.
const DEFAULT_COORDS = { latitude: 43.6799, longitude: -110.7663 };

// Colors: keep the live blue in sync with the CSS for the map dot. The
// simulated color is a saturated orange that reads as "not live data" at a
// glance against any map background.
export const LIVE_MARKER_COLOR = '#4a90d9';
export const SIMULATED_MARKER_COLOR = '#ff6b35';

// Older builds kept the setting in this browser only.
const LEGACY_STORAGE_KEYS = ['tc.simulateLocation', 'tc.simulateLocationCoords'];

let active = false;
let coords = { ...DEFAULT_COORDS };
let loaded = false;
const listeners = new Set();

function notify() {
    const snapshot = { active, coords: { ...coords } };
    for (const cb of Array.from(listeners)) {
        try { cb(snapshot); } catch (err) {
            console.error('[gnss-simulator] listener error:', err);
        }
    }
}

// Take the state the backend reports (GET/PUT /api/settings, or a broadcast).
function applyRemote(state) {
    if (!state || typeof state !== 'object') return;
    loaded = true;
    active = state.enabled === true;
    if (typeof state.latitude === 'number' && typeof state.longitude === 'number') {
        coords = { latitude: state.latitude, longitude: state.longitude };
    }
    notify();
}

async function refresh() {
    try {
        const data = await API.getSettings();
        applyRemote(data && data.simulate_location);
    } catch (err) {
        // Not signed in yet, or the backend is down; the next broadcast or
        // page that subscribes tries again.
    }
}

// Send a change to the rig. The page updates at once; the reply (and the
// broadcast) then confirms or corrects it.
async function send(partial) {
    if (partial.enabled !== undefined) active = partial.enabled;
    if (partial.latitude !== undefined) coords = { latitude: partial.latitude, longitude: partial.longitude };
    notify();
    try {
        const data = await API.setSettings({ simulate_location: partial });
        applyRemote(data && data.simulate_location);
    } catch (err) {
        console.error('[gnss-simulator] could not change the setting:', err);
        await refresh();
    }
}

export const gnssSimulator = {
    // Call once from app.js at startup.
    init() {
        try {
            for (const key of LEGACY_STORAGE_KEYS) localStorage.removeItem(key);
        } catch (_) { /* storage unavailable */ }
        wsClient.on('simulate_location', applyRemote);
        refresh();
    },

    isActive() { return active; },
    getCoords() { return { ...coords }; },
    getDefaultCoords() { return { ...DEFAULT_COORDS }; },

    // Live vs. simulated marker color. Consumers pass this to
    // MapLibre's setPaintProperty when simulation state changes.
    getMarkerColor() {
        return active ? SIMULATED_MARKER_COLOR : LIVE_MARKER_COLOR;
    },

    setCoords(latitude, longitude) {
        if (typeof latitude !== 'number' || typeof longitude !== 'number'
            || !isFinite(latitude) || !isFinite(longitude)) return;
        send({ latitude, longitude });
    },

    enable() { send({ enabled: true }); },
    disable() { send({ enabled: false }); },

    // Subscribe to state changes. Returns an unsubscribe function.
    onChange(cb) {
        listeners.add(cb);
        if (!loaded) refresh();
        return () => listeners.delete(cb);
    }
};
