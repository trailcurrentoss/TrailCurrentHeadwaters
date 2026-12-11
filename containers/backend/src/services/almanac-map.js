'use strict';

// Almanac campground map service.
//
// Watches the vehicle's GPS position and, when it is at a campground in the
// applied map bundle's campgrounds.tcpack, publishes a drawing list of that
// campground for the TrailCurrent Almanac e-paper display. Away from any
// campground it publishes a short "none nearby" message instead.
//
// Topic: local/almanac/map — retained, QoS 1, binary (format documented in
// almanac-map-render.js). Retained so an Almanac waking from deep sleep gets
// the current map the moment it subscribes.
//
// Work is only done when it can change the answer: the position is checked
// after the vehicle has moved CHECK_MOVE_M, and a message is published only
// when the campground (or the bundle) changes. The Almanac draws the
// "you are here" pin from its own GPS reading, so moving around inside a
// campground needs no new map.

const fs = require('fs');
const path = require('path');
const render = require('./almanac-map-render');

const TOPIC = 'local/almanac/map';
const GPS_TOPIC = 'local/gps/latlon';
const MAPS_ROOT = process.env.MAPS_STORAGE_PATH || '/app/maps';
const CURRENT_LINK = path.join(MAPS_ROOT, 'current');
const PACK_NAME = 'campgrounds.tcpack';

const CHECK_MOVE_M = 25;
const BUNDLE_POLL_MS = 60 * 1000;

let client = null;
let pack = null;
let bundleKey = null;       // realpath of maps/current when the pack was opened
let lastCheck = null;       // {lat, lon} of the last evaluation
let currentCampId = null;
let lastPublishedId = null; // map id (or status) last published
let pollTimer = null;

function log(msg) {
    console.log(`[AlmanacMap] ${msg}`);
}

// (Re)open the pack if the applied bundle changed. Returns true when the
// bundle changed since the last call.
function refreshPack() {
    let key = null;
    try {
        key = fs.realpathSync(CURRENT_LINK);
    } catch (_) {
        key = null;  // no bundle applied yet
    }
    if (key === bundleKey) return false;

    if (pack) {
        pack.close();
        pack = null;
    }
    bundleKey = key;
    currentCampId = null;
    if (key) {
        const file = path.join(key, PACK_NAME);
        if (fs.existsSync(file)) {
            try {
                pack = new render.CampgroundPack(file);
                log(`loaded ${pack.entries.length} campgrounds from ${path.basename(key)}`);
            } catch (err) {
                console.error('[AlmanacMap] cannot read', file, err.message);
            }
        } else {
            log(`bundle ${path.basename(key)} has no ${PACK_NAME}; rebuild the map bundle to get campground maps`);
        }
    }
    return true;
}

function publish(payload, id, what) {
    if (!client || id === lastPublishedId) return;
    client.publish(TOPIC, payload, { qos: 1, retain: true }, (err) => {
        if (err) {
            console.error('[AlmanacMap] publish failed:', err.message);
            return;
        }
        lastPublishedId = id;
        log(`published ${what} (${payload.length} bytes)`);
    });
}

function distanceM(a, b) {
    const k = 111319.49;
    const dx = (b.lon - a.lon) * k * Math.cos(a.lat * Math.PI / 180);
    const dy = (b.lat - a.lat) * k;
    return Math.hypot(dx, dy);
}

function evaluate(lat, lon, force) {
    const bundleChanged = refreshPack();
    const here = { lat, lon };
    if (!force && !bundleChanged && lastCheck && distanceM(lastCheck, here) < CHECK_MOVE_M) {
        return;
    }
    lastCheck = here;

    if (!pack) {
        publish(render.encodeStatus(render.STATUS_NO_DATA), `status:${render.STATUS_NO_DATA}`,
                'no campground data');
        return;
    }

    let camp = null;
    try {
        camp = render.findCampground(pack, lat, lon, currentCampId);
    } catch (err) {
        console.error('[AlmanacMap] lookup failed:', err.message);
        return;
    }
    if (!camp) {
        if (currentCampId !== null) log('left campground');
        currentCampId = null;
        publish(render.encodeStatus(render.STATUS_NONE), `status:${render.STATUS_NONE}`,
                'no campground nearby');
        return;
    }
    if (camp.id === currentCampId && lastPublishedId && !bundleChanged) {
        return;
    }
    currentCampId = camp.id;
    try {
        const out = render.renderCampground(camp, lat, lon, bundleKey);
        publish(out.payload, `map:${out.mapId}`, `map of ${camp.name || camp.id}`);
    } catch (err) {
        console.error('[AlmanacMap] render failed:', err.message);
    }
}

function init(mqttService) {
    client = mqttService.client;
    if (!client) {
        console.error('[AlmanacMap] MQTT client not available');
        return;
    }
    client.subscribe(GPS_TOPIC, (err) => {
        if (err) console.error('[AlmanacMap] subscribe failed:', err.message);
    });
    client.on('message', (topic, message) => {
        if (topic !== GPS_TOPIC) return;
        let p;
        try {
            p = JSON.parse(message.toString());
        } catch (_) {
            return;
        }
        if (typeof p.latitude !== 'number' || typeof p.longitude !== 'number') return;
        if (p.latitude === 0 && p.longitude === 0) return;  // no fix
        evaluate(p.latitude, p.longitude, false);
    });

    // Pick up a newly applied bundle even while parked.
    pollTimer = setInterval(() => {
        if (lastCheck && refreshPack()) {
            evaluate(lastCheck.lat, lastCheck.lon, true);
        }
    }, BUNDLE_POLL_MS);
    pollTimer.unref();

    refreshPack();
    log('service initialized');
}

module.exports = { init };
