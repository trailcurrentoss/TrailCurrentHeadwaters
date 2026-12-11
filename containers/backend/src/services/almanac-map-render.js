'use strict';

// Almanac campground map: pack reader, campground lookup and drawing-list
// encoder. Pure functions + a small pack class, no MQTT — almanac-map.js
// wires this to GPS and the broker.
//
// Input: campgrounds.tcpack from the applied map bundle (built by
// build/maps/scripts/campgrounds.py; format documented there).
//
// Output: a drawing list for the Almanac's 268x405 map panel, already
// projected to panel pixels, simplified and clipped. The Almanac draws it
// with its own renderer. Wire format (little-endian), version 1:
//
//   0   4  magic "TCMP"
//   4   u8 version (1)
//   5   u8 status: 0 = no campground nearby, 1 = map, 2 = the installed map
//          bundle has no campground data
//   6   u16 width, 8 u16 height (panel pixels)
//   10  u16 record count
//   12  u32 map id (changes whenever the drawing changes)
//   16  i32 lon0 (1e-7 deg), 20 i32 lat0 (1e-7 deg): top-left pixel corner
//   24  f32 pixels per degree of longitude, 28 f32 pixels per degree of
//       latitude  (x = (lon - lon0) * ppx, y = (lat0 - lat) * ppy)
//   32  u8 name length, then the campground name (UTF-8, <= 63 bytes)
//   then records, in drawing order:
//     u8 kind, u8 style, u16 count, then
//       kind 1 AREA     count points (i16 x, i16 y); rings separated by a
//                       point with x = -32768 (even-odd fill)
//       kind 2 LINE     count points (i16 x, i16 y)
//       kind 3 ICON     i16 x, i16 y, then count bytes of label (UTF-8)
//       kind 4 LABEL    i16 x, i16 y, then count bytes of text (UTF-8)
//
// Style numbers are shared with the Almanac firmware (main/campmap.h).

const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

const FORMAT_VERSION = 1;
const RENDERER_VERSION = 1;  // bump when the drawing for the same data changes

const MAP_W = 268;
const MAP_H = 405;
const MAX_PAYLOAD = 24 * 1024;

const STATUS_NONE = 0;
const STATUS_MAP = 1;
const STATUS_NO_DATA = 2;

const KIND_AREA = 1;
const KIND_LINE = 2;
const KIND_ICON = 3;
const KIND_LABEL = 4;
const RING_BREAK = -32768;

// Styles, in drawing order. Keep in sync with main/campmap.h in the
// Almanac firmware.
const STYLE = {
    grass: 1, wood: 2, sand: 3, water: 4, plaza: 5, parking: 6,
    playground: 7, pier_area: 8, pitch: 9, building: 10, cabin: 11,
    camp_outline: 20,
    stream: 30, path: 31, track: 32, service: 33, road: 34, pier: 35,
    toilets: 40, shower: 41, water_tap: 42, dump: 43, shelter: 44, info: 45,
    playground_icon: 46, picnic: 47, office: 48, boat: 49, parking_icon: 50,
    laundry: 51, pitch_point: 52, cabin_point: 53,
    label_cabin: 60, label_building: 61, label_water: 62,
};

const AREA_STYLE = {
    grass: STYLE.grass, wood: STYLE.wood, sand: STYLE.sand,
    water: STYLE.water, plaza: STYLE.plaza, parking: STYLE.parking,
    playground: STYLE.playground, pier: STYLE.pier_area, pitch: STYLE.pitch,
    building: STYLE.building, cabin: STYLE.cabin,
};
const LINE_STYLE = {
    stream: STYLE.stream, path: STYLE.path, track: STYLE.track,
    service: STYLE.service, road: STYLE.road, pier: STYLE.pier,
};
const POINT_STYLE = {
    toilets: STYLE.toilets, shower: STYLE.shower, water: STYLE.water_tap,
    dump: STYLE.dump, shelter: STYLE.shelter, info: STYLE.info,
    playground: STYLE.playground_icon, picnic: STYLE.picnic,
    office: STYLE.office, boat: STYLE.boat, parking: STYLE.parking_icon,
    laundry: STYLE.laundry, pitch: STYLE.pitch_point,
    cabin: STYLE.cabin_point,
};
// Features dropped first when a drawing is too big for one message.
const DROP_ORDER = [STYLE.grass, STYLE.path, STYLE.sand, STYLE.wood,
                    STYLE.track, STYLE.stream, STYLE.pitch_point];

const M_PER_DEG = 111319.49;

// How close counts as "at" a campground.
const NEAR_AREA_M = 100;    // outside a mapped outline
const NEAR_POINT_M = 250;   // from a campground mapped only as a point
const LEAVE_EXTRA_M = 50;   // hysteresis before letting go of the current one

// View limits: never zoom in past MIN_MPP (tiny campgrounds), and for very
// large ones cap at MAX_MPP and centre on the vehicle.
const MIN_MPP = 0.6;
const MAX_MPP = 6.0;
const VIEW_MARGIN_PX = 10;
const POINT_VIEW_HALF_M = 200;

// --- Pack --------------------------------------------------------------------

class CampgroundPack {
    constructor(file) {
        this.file = file;
        this.fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(12);
        fs.readSync(this.fd, head, 0, 12, 0);
        if (head.toString('latin1', 0, 6) !== 'TCCAMP' || head[7] !== 1) {
            fs.closeSync(this.fd);
            throw new Error(`${file}: not a campgrounds.tcpack v1 file`);
        }
        const idxLen = head.readUInt32LE(8);
        const idxBuf = Buffer.alloc(idxLen);
        fs.readSync(this.fd, idxBuf, 0, idxLen, 12);
        const index = JSON.parse(zlib.gunzipSync(idxBuf).toString('utf8'));
        this.dataStart = 12 + idxLen;
        // [id, name, w, s, e, n, area, off, len] — boxes in microdegrees.
        this.entries = index.campgrounds;
        this.cache = new Map();
    }

    close() {
        fs.closeSync(this.fd);
    }

    // Index entries whose box contains the point.
    candidates(lat, lon) {
        const x = Math.round(lon * 1e6);
        const y = Math.round(lat * 1e6);
        return this.entries.filter(e => x >= e[2] && x <= e[4] && y >= e[3] && y <= e[5]);
    }

    load(entry) {
        const id = entry[0];
        if (this.cache.has(id)) return this.cache.get(id);
        const buf = Buffer.alloc(entry[8]);
        fs.readSync(this.fd, buf, 0, entry[8], this.dataStart + entry[7]);
        const camp = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
        if (this.cache.size > 8) this.cache.clear();
        this.cache.set(id, camp);
        return camp;
    }
}

// --- Geometry ----------------------------------------------------------------

// Local metres around (lat0, lon0).
function localProjector(lat0, lon0) {
    const kx = M_PER_DEG * Math.cos(lat0 * Math.PI / 180);
    return (lonE6, latE6) => [(lonE6 / 1e6 - lon0) * kx, (latE6 / 1e6 - lat0) * M_PER_DEG];
}

function pointInRing(px, py, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
        if ((yi > py) !== (yj > py) &&
            px < (xj - xi) * (py - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Metres from the vehicle to a campground: 0 inside its outline.
function distanceTo(camp, lat, lon) {
    const proj = localProjector(lat, lon);
    if (camp.outline) {
        let best = Infinity;
        for (const poly of camp.outline) {
            const outer = poly[0];
            const pts = [];
            for (let i = 0; i < outer.length; i += 2) {
                const [x, y] = proj(outer[i], outer[i + 1]);
                pts.push(x, y);
            }
            if (pointInRing(0, 0, pts)) {
                let inHole = false;
                for (const hole of poly.slice(1)) {
                    const hp = [];
                    for (let i = 0; i < hole.length; i += 2) hp.push(...proj(hole[i], hole[i + 1]));
                    if (pointInRing(0, 0, hp)) inHole = true;
                }
                if (!inHole) return 0;
            }
            for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
                best = Math.min(best, segDist(0, 0, pts[j], pts[j + 1], pts[i], pts[i + 1]));
            }
        }
        return best;
    }
    const [x, y] = proj(camp.point[0], camp.point[1]);
    return Math.hypot(x, y);
}

// The campground the vehicle is at, or null. `currentId` gets a little
// extra distance so the map doesn't flap at the edge of a campground.
function findCampground(pack, lat, lon, currentId) {
    let best = null;
    for (const entry of pack.candidates(lat, lon)) {
        const camp = pack.load(entry);
        const d = distanceTo(camp, lat, lon);
        let limit = camp.outline ? NEAR_AREA_M : NEAR_POINT_M;
        if (camp.id === currentId) limit += LEAVE_EXTRA_M;
        if (d > limit) continue;
        // Inside an outline beats near a point; otherwise the nearest wins.
        const rank = (d === 0 ? -1e9 : 0) + d;
        if (!best || rank < best.rank) best = { camp, rank };
    }
    return best ? best.camp : null;
}

// Douglas-Peucker on a flat [x, y, ...] list.
function simplify(pts, tol) {
    const n = pts.length / 2;
    if (n <= 2 || tol <= 0) return pts;
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    while (stack.length) {
        const [a, b] = stack.pop();
        let maxD = 0, idx = -1;
        for (let i = a + 1; i < b; i++) {
            const d = segDist(pts[2 * i], pts[2 * i + 1], pts[2 * a], pts[2 * a + 1],
                              pts[2 * b], pts[2 * b + 1]);
            if (d > maxD) { maxD = d; idx = i; }
        }
        if (maxD > tol) {
            keep[idx] = 1;
            stack.push([a, idx], [idx, b]);
        }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1]);
    return out;
}

function clipRing(pts, x0, y0, x1, y1) {
    let poly = [];
    for (let i = 0; i < pts.length; i += 2) poly.push([pts[i], pts[i + 1]]);
    const tests = [
        [p => p[0] >= x0, (p, q) => { const t = (x0 - p[0]) / (q[0] - p[0]); return [x0, p[1] + t * (q[1] - p[1])]; }],
        [p => p[0] <= x1, (p, q) => { const t = (x1 - p[0]) / (q[0] - p[0]); return [x1, p[1] + t * (q[1] - p[1])]; }],
        [p => p[1] >= y0, (p, q) => { const t = (y0 - p[1]) / (q[1] - p[1]); return [p[0] + t * (q[0] - p[0]), y0]; }],
        [p => p[1] <= y1, (p, q) => { const t = (y1 - p[1]) / (q[1] - p[1]); return [p[0] + t * (q[0] - p[0]), y1]; }],
    ];
    for (const [inside, cross] of tests) {
        const out = [];
        for (let i = 0; i < poly.length; i++) {
            const cur = poly[i], prev = poly[(i + poly.length - 1) % poly.length];
            if (inside(cur)) {
                if (!inside(prev)) out.push(cross(prev, cur));
                out.push(cur);
            } else if (inside(prev)) {
                out.push(cross(prev, cur));
            }
        }
        poly = out;
        if (!poly.length) return null;
    }
    return poly.length >= 3 ? poly.flat() : null;
}

function clipLine(pts, x0, y0, x1, y1) {
    const runs = [];
    let cur = [];
    for (let i = 0; i + 3 < pts.length; i += 2) {
        const ax = pts[i], ay = pts[i + 1], bx = pts[i + 2], by = pts[i + 3];
        const visible = Math.max(ax, bx) >= x0 && Math.min(ax, bx) <= x1 &&
                        Math.max(ay, by) >= y0 && Math.min(ay, by) <= y1;
        if (visible) {
            if (!cur.length) cur.push(ax, ay);
            cur.push(bx, by);
        } else if (cur.length) {
            runs.push(cur);
            cur = [];
        }
    }
    if (cur.length) runs.push(cur);
    return runs.filter(r => r.length >= 4);
}

function ringArea(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
        a += pts[j] * pts[i + 1] - pts[i] * pts[j + 1];
    }
    return Math.abs(a) / 2;
}

function ringCentroid(pts) {
    let sx = 0, sy = 0;
    for (let i = 0; i < pts.length; i += 2) { sx += pts[i]; sy += pts[i + 1]; }
    const n = pts.length / 2;
    return [sx / n, sy / n];
}

// --- View --------------------------------------------------------------------

// Pick the map window: the campground's outline (or a fixed square around
// a point-only campground), fitted to the panel. Returns the projection.
function chooseView(camp, lat, lon) {
    let w, s, e, n;
    if (camp.outline) {
        w = s = Infinity; e = n = -Infinity;
        for (const poly of camp.outline) {
            const r = poly[0];
            for (let i = 0; i < r.length; i += 2) {
                w = Math.min(w, r[i]); e = Math.max(e, r[i]);
                s = Math.min(s, r[i + 1]); n = Math.max(n, r[i + 1]);
            }
        }
        w /= 1e6; e /= 1e6; s /= 1e6; n /= 1e6;
    } else {
        const plat = camp.point[1] / 1e6, plon = camp.point[0] / 1e6;
        const dlat = POINT_VIEW_HALF_M / M_PER_DEG;
        const dlon = dlat / Math.cos(plat * Math.PI / 180);
        w = plon - dlon; e = plon + dlon; s = plat - dlat; n = plat + dlat;
    }
    const latc = (s + n) / 2;
    const cosc = Math.cos(latc * Math.PI / 180);
    const widthM = (e - w) * M_PER_DEG * cosc;
    const heightM = (n - s) * M_PER_DEG;
    let mpp = Math.max(widthM / (MAP_W - 2 * VIEW_MARGIN_PX),
                       heightM / (MAP_H - 2 * VIEW_MARGIN_PX), MIN_MPP);
    let clon = (w + e) / 2, clat = latc;
    if (mpp > MAX_MPP) {
        // Too big to show whole: centre on the vehicle at MAX_MPP.
        mpp = MAX_MPP;
        clon = lon; clat = lat;
    }
    const ppx = M_PER_DEG * cosc / mpp;
    const ppy = M_PER_DEG / mpp;
    const lon0 = clon - (MAP_W / 2) / ppx;
    const lat0 = clat + (MAP_H / 2) / ppy;
    return {
        lon0, lat0, ppx, ppy, mpp,
        project: (lonE6, latE6) => [(lonE6 / 1e6 - lon0) * ppx, (lat0 - latE6 / 1e6) * ppy],
    };
}

// --- Drawing list ------------------------------------------------------------

function projectFlat(view, flat) {
    const out = new Array(flat.length);
    for (let i = 0; i < flat.length; i += 2) {
        const [x, y] = view.project(flat[i], flat[i + 1]);
        out[i] = x; out[i + 1] = y;
    }
    return out;
}

const PAD = 24;  // keep geometry a little past the panel edge

function buildRecords(camp, view, tol) {
    const x0 = -PAD, y0 = -PAD, x1 = MAP_W + PAD, y1 = MAP_H + PAD;
    const areas = [], lines = [], icons = [], labels = [];

    for (const [cls, geom, coords, label] of camp.features) {
        if (geom === 'a') {
            const style = AREA_STYLE[cls];
            if (!style) continue;
            const rings = [];
            for (const ring of coords) {
                const c = clipRing(simplify(projectFlat(view, ring), tol), x0, y0, x1, y1);
                if (c && ringArea(c) >= 2) rings.push(c);
            }
            if (!rings.length) continue;
            areas.push({ style, rings });
            const textStyle = cls === 'cabin' ? STYLE.label_cabin
                : cls === 'building' ? STYLE.label_building
                : cls === 'water' ? STYLE.label_water : 0;
            if (label && textStyle && ringArea(rings[0]) >= (cls === 'water' ? 400 : 12)) {
                const [cx, cy] = ringCentroid(rings[0]);
                if (cx >= 0 && cx < MAP_W && cy >= 0 && cy < MAP_H) {
                    labels.push({ style: textStyle, x: cx, y: cy, text: label });
                }
            }
        } else if (geom === 'l') {
            const style = LINE_STYLE[cls];
            if (!style) continue;
            for (const run of clipLine(simplify(projectFlat(view, coords), tol), x0, y0, x1, y1)) {
                lines.push({ style, pts: run });
            }
        } else if (geom === 'p') {
            const style = POINT_STYLE[cls];
            if (!style) continue;
            const [x, y] = view.project(coords[0], coords[1]);
            if (x < 0 || x >= MAP_W || y < 0 || y >= MAP_H) continue;
            if (style === STYLE.cabin_point && label) {
                labels.push({ style: STYLE.label_cabin, x, y, text: label });
            }
            icons.push({ style, x, y, text: '' });
        }
    }

    const outline = [];
    if (camp.outline) {
        for (const poly of camp.outline) {
            for (const ring of poly) {
                const p = simplify(projectFlat(view, ring), tol);
                // Close the ring so the dashed outline goes all the way round.
                p.push(p[0], p[1]);
                for (const run of clipLine(p, x0, y0, x1, y1)) {
                    outline.push({ style: STYLE.camp_outline, pts: run });
                }
            }
        }
    }

    areas.sort((a, b) => a.style - b.style);
    lines.sort((a, b) => a.style - b.style);
    // Icons drawn last; the Almanac skips any that would overlap one already
    // drawn, so put the useful ones first.
    const iconRank = s => [STYLE.dump, STYLE.toilets, STYLE.shower, STYLE.water_tap,
                           STYLE.office, STYLE.laundry, STYLE.info, STYLE.shelter,
                           STYLE.playground_icon, STYLE.boat, STYLE.picnic,
                           STYLE.parking_icon, STYLE.cabin_point, STYLE.pitch_point]
        .indexOf(s);
    icons.sort((a, b) => iconRank(a.style) - iconRank(b.style));

    return { areas, outline, lines, icons, labels };
}

function utf8Clip(text, maxBytes) {
    let buf = Buffer.from(text || '', 'utf8');
    if (buf.length <= maxBytes) return buf;
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.subarray(0, end);
}

const clampI16 = v => Math.max(-32767, Math.min(32767, Math.round(v)));

function encode(header, recs) {
    const parts = [];
    let count = 0;
    const push = (kind, style, n, body) => {
        const h = Buffer.alloc(4);
        h.writeUInt8(kind, 0); h.writeUInt8(style, 1); h.writeUInt16LE(n, 2);
        parts.push(h, body);
        count++;
    };
    const pointsBuf = (lists) => {
        const n = lists.reduce((a, l) => a + l.length / 2, 0) + lists.length - 1;
        const b = Buffer.alloc(n * 4);
        let o = 0;
        lists.forEach((l, li) => {
            if (li > 0) { b.writeInt16LE(RING_BREAK, o); b.writeInt16LE(0, o + 2); o += 4; }
            for (let i = 0; i < l.length; i += 2) {
                b.writeInt16LE(clampI16(l[i]), o); b.writeInt16LE(clampI16(l[i + 1]), o + 2); o += 4;
            }
        });
        return [n, b];
    };
    for (const a of recs.areas) {
        const [n, b] = pointsBuf(a.rings);
        if (n <= 0xffff) push(KIND_AREA, a.style, n, b);
    }
    for (const l of [...recs.outline, ...recs.lines]) {
        const [n, b] = pointsBuf([l.pts]);
        if (n <= 0xffff) push(KIND_LINE, l.style, n, b);
    }
    for (const t of [...recs.icons.map(i => [KIND_ICON, i]), ...recs.labels.map(l => [KIND_LABEL, l])]) {
        const [kind, r] = t;
        const text = utf8Clip(r.text, 31);
        const b = Buffer.alloc(4 + text.length);
        b.writeInt16LE(clampI16(r.x), 0); b.writeInt16LE(clampI16(r.y), 2);
        text.copy(b, 4);
        push(kind, r.style, text.length, b);
    }
    const name = utf8Clip(header.name, 63);
    const head = Buffer.alloc(33);
    head.write('TCMP', 0, 'latin1');
    head.writeUInt8(FORMAT_VERSION, 4);
    head.writeUInt8(header.status, 5);
    head.writeUInt16LE(MAP_W, 6);
    head.writeUInt16LE(MAP_H, 8);
    head.writeUInt16LE(count, 10);
    head.writeUInt32LE(header.mapId >>> 0, 12);
    head.writeInt32LE(Math.round((header.lon0 || 0) * 1e7), 16);
    head.writeInt32LE(Math.round((header.lat0 || 0) * 1e7), 20);
    head.writeFloatLE(header.ppx || 0, 24);
    head.writeFloatLE(header.ppy || 0, 28);
    head.writeUInt8(name.length, 32);
    return Buffer.concat([head, name, ...parts]);
}

function mapIdFor(text) {
    return crypto.createHash('sha1').update(text).digest().readUInt32LE(0);
}

// Message for "no map": status STATUS_NONE or STATUS_NO_DATA.
function encodeStatus(status) {
    return encode({ status, mapId: status, name: '' },
                  { areas: [], outline: [], lines: [], icons: [], labels: [] });
}

// Drawing list for `camp`, shrunk until it fits in MAX_PAYLOAD.
function renderCampground(camp, lat, lon, bundleKey) {
    const view = chooseView(camp, lat, lon);
    const mapId = mapIdFor(`${camp.id}|${bundleKey}|${RENDERER_VERSION}|` +
                           `${view.lon0.toFixed(6)},${view.lat0.toFixed(6)}`);
    const header = { status: STATUS_MAP, mapId, name: camp.name,
                     lon0: view.lon0, lat0: view.lat0, ppx: view.ppx, ppy: view.ppy };
    let tol = 0.6;
    const dropped = new Set();
    for (let attempt = 0; attempt < 12; attempt++) {
        const recs = buildRecords(camp, view, tol);
        recs.areas = recs.areas.filter(a => !dropped.has(a.style));
        recs.lines = recs.lines.filter(l => !dropped.has(l.style));
        recs.icons = recs.icons.filter(i => !dropped.has(i.style));
        const payload = encode(header, recs);
        if (payload.length <= MAX_PAYLOAD) return { payload, mapId, view };
        if (tol < 2.5) {
            tol *= 1.6;
        } else {
            const next = DROP_ORDER.find(s => !dropped.has(s));
            if (next === undefined) break;
            dropped.add(next);
        }
    }
    // Last resort: outline only.
    const recs = buildRecords({ ...camp, features: [] }, view, 3);
    return { payload: encode(header, recs), mapId, view };
}

module.exports = {
    CampgroundPack,
    findCampground,
    renderCampground,
    encodeStatus,
    STATUS_NONE,
    STATUS_MAP,
    STATUS_NO_DATA,
    STYLE,
    MAP_W,
    MAP_H,
};
