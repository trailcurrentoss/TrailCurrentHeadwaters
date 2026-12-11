'use strict';

// Simulated location — pins the whole rig to a fixed lat/lon.
//
// While enabled, the real GNSS fix from Bearing is not published (can-bridge
// asks isActive() before publishing local/gps/latlon, /details and /alt) and
// this service publishes the simulated position on those topics once a
// second instead. Everything that follows the vehicle's position — the web
// map and driving dashboard, the Almanac campground map, the Almanac
// display, the cloud bridge — therefore sees the same simulated position.
// local/gps/time still comes from Bearing.
//
// State lives in the settings document (field `simulate_location`) so it
// survives restarts and is the same in every browser.

const TICK_MS = 1000;

// Grand Teton area, Wyoming: clearly out west and plainly not a user's home.
// Keep in step with DEFAULT_COORDS in the frontend's gnss-simulator.js.
const DEFAULT_STATE = { enabled: false, latitude: 43.6799, longitude: -110.7663 };

let client = null;
let settings = null;
let broadcast = null;
let state = { ...DEFAULT_STATE };
let timer = null;

function isActive() {
    return state.enabled;
}

function getState() {
    return { ...state };
}

function publishFix() {
    if (!client || !state.enabled) return;
    client.publish('local/gps/latlon', JSON.stringify({
        latitude: state.latitude,
        longitude: state.longitude
    }));
    client.publish('local/gps/details', JSON.stringify({
        numberOfSatellites: 12,
        speedOverGround: 0,
        courseOverGround: 0,
        gnssMode: 1
    }));
}

function applyTimer() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (state.enabled) {
        publishFix();  // consumers get the new position straight away
        timer = setInterval(publishFix, TICK_MS);
        timer.unref();
    }
}

// Check a partial update from the settings API. Returns an error message,
// or null when valid.
function validate(update) {
    if (update === null || typeof update !== 'object' || Array.isArray(update)) {
        return 'simulate_location must be an object';
    }
    if (update.enabled !== undefined && typeof update.enabled !== 'boolean') {
        return 'simulate_location.enabled must be true or false';
    }
    const inRange = (v, limit) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
    if (update.latitude !== undefined && !inRange(update.latitude, 90)) {
        return 'simulate_location.latitude must be between -90 and 90';
    }
    if (update.longitude !== undefined && !inRange(update.longitude, 180)) {
        return 'simulate_location.longitude must be between -180 and 180';
    }
    if (update.latitude === 0 && update.longitude === 0) {
        return 'simulate_location 0,0 reads as "no fix" to every consumer';
    }
    return null;
}

// Merge a validated partial update, store it and apply it.
async function update(partial) {
    state = {
        enabled: partial.enabled !== undefined ? partial.enabled : state.enabled,
        latitude: partial.latitude !== undefined ? partial.latitude : state.latitude,
        longitude: partial.longitude !== undefined ? partial.longitude : state.longitude
    };
    if (settings) {
        await settings.updateOne({ _id: 'main' }, { $set: { simulate_location: state } });
    }
    applyTimer();
    console.log(`[GnssSimulator] ${state.enabled
        ? `simulating ${state.latitude}, ${state.longitude}`
        : 'off; live GNSS from Bearing'}`);
    if (broadcast) broadcast('simulate_location', getState());
    return getState();
}

async function init(mqttService, db, broadcastFn) {
    client = mqttService.client;
    broadcast = broadcastFn || null;
    if (db) {
        settings = db.collection('settings');
        try {
            const doc = await settings.findOne({ _id: 'main' });
            const stored = doc && doc.simulate_location;
            if (stored && validate(stored) === null) {
                state = { ...DEFAULT_STATE, ...stored };
            }
        } catch (err) {
            console.error('[GnssSimulator] failed to load setting:', err.message);
        }
    }
    applyTimer();
    if (state.enabled) {
        console.log(`[GnssSimulator] simulating ${state.latitude}, ${state.longitude}`);
    }
}

module.exports = { init, isActive, getState, validate, update, DEFAULT_STATE };
