#!/usr/bin/env python3
"""Build campgrounds.tcpack: every campground in an OSM extract, with the
features inside it, for the Almanac campground map.

The OpenMapTiles tiles in tiles.pmtiles reduce a campground to a single POI
and drop campsites, cabins and dump stations, so the backend cannot draw a
campground map from them. This script keeps the raw OSM detail for just the
campgrounds, clipped to a box around each one.

Runs inside the pbf-update container (pyosmium + stdlib only), driven by
campgrounds-build.sh. Two steps:

  campgrounds.py camps <camps.osm.pbf> <out-dir>
      Read the tags-filtered campgrounds; write camps.json (geometry, name,
      box) and boxes.geojson (the boxes as one MultiPolygon, for
      `osmium extract -p`).

  campgrounds.py pack <near.osm.pbf> <camps.json> <out.tcpack>
      Classify every feature in the boxes, clip it to each campground box it
      touches, and write the pack.

campgrounds.tcpack layout (all integers little-endian):

  0   8 bytes  magic b"TCCAMP\\x00\\x01" (format version 1)
  8   u32      length N of the index
  12  N bytes  gzip(JSON index)
  12+N ...     data: one gzip(JSON) blob per campground

  index = {"format": 1, "campgrounds": [[id, name, w, s, e, n, area, off,
           len], ...]}
    id      OSM id, "n123" / "w123" / "r123"
    w..n    the campground's box (margin included), integer microdegrees
    area    1 = mapped as an area (blob has "outline"), 0 = a point only
    off,len byte range of the blob, relative to the start of the data

  blob = {"id", "name", "outline": [[ring], ...] | null,
          "point": [lon, lat] | null, "features": [[class, geom, coords,
          label], ...]}
    coordinates are integer microdegrees, rings and lines are flat
    [lon, lat, lon, lat, ...] lists. geom: "a" area (coords = list of
    rings, first outer), "l" line, "p" point. label: name / ref or null.

Map data © OpenStreetMap contributors, ODbL 1.0.
"""
import gzip
import json
import math
import struct
import sys

import osmium

MAGIC = b"TCCAMP\x00\x01"

# Box around each campground. Areas get a margin so roads and buildings
# just outside the fence still show; points get a fixed square because the
# extent is unknown.
AREA_MARGIN_M = 100.0
POINT_HALF_SIZE_M = 400.0

M_PER_DEG_LAT = 111_320.0

CAMP_TOURISM = ("camp_site", "caravan_site")

# --- Classification ----------------------------------------------------------

ROAD_MAJOR = {"motorway", "trunk", "primary", "secondary", "tertiary",
              "unclassified", "residential", "living_street"}
ROAD_SERVICE = {"service"}
ROAD_TRACK = {"track"}
PATHS = {"footway", "path", "cycleway", "bridleway", "steps", "pedestrian"}
STREAMS = {"stream", "river", "canal", "ditch", "drain"}


def area_class(tags):
    """Render class for a closed way / multipolygon, or None."""
    t = tags.get
    if t("tourism") in CAMP_TOURISM:
        return None  # outlines are stored separately
    if t("tourism") == "camp_pitch":
        return "pitch"
    if t("tourism") in ("chalet", "wilderness_hut") or \
            t("building") in ("cabin", "hut"):
        return "cabin"
    if t("amenity") == "parking":
        return "parking"
    if "building" in tags and t("building") != "no":
        return "building"
    if t("man_made") == "pier":
        return "pier"
    if t("natural") == "water" or "water" in tags or \
            t("waterway") == "riverbank" or \
            t("landuse") in ("reservoir", "basin") or \
            t("leisure") == "swimming_pool":
        return "water"
    if t("natural") == "wood" or t("landuse") == "forest":
        return "wood"
    if t("natural") in ("beach", "sand"):
        return "sand"
    if t("leisure") == "playground":
        return "playground"
    if t("landuse") in ("grass", "meadow", "recreation_ground", "village_green") \
            or t("natural") in ("grassland", "heath") or t("leisure") == "park":
        return "grass"
    if t("highway") == "pedestrian" and t("area") == "yes":
        return "plaza"
    return None


def line_class(tags):
    t = tags.get
    hw = t("highway")
    if hw:
        if t("area") == "yes":
            return None
        if hw in ROAD_MAJOR:
            return "road"
        if hw in ROAD_SERVICE:
            return "service"
        if hw in ROAD_TRACK:
            return "track"
        if hw in PATHS:
            return "path"
        return None
    if t("waterway") in STREAMS:
        return "stream"
    if t("man_made") == "pier":
        return "pier"
    return None


def poi_class(tags):
    """Icon class for a point feature (or an area's centre), or None."""
    t = tags.get
    a = t("amenity")
    if a == "toilets":
        return "toilets"
    if a == "shower":
        return "shower"
    if a in ("drinking_water", "water_point"):
        return "water"
    if a == "sanitary_dump_station":
        return "dump"
    if a == "shelter":
        return "shelter"
    if a == "parking":
        return "parking"
    if a == "boat_rental" or t("leisure") == "slipway":
        return "boat"
    if a in ("washing_machine",) or t("shop") in ("laundry", "dry_cleaning"):
        return "laundry"
    if t("leisure") == "playground":
        return "playground"
    if t("tourism") == "picnic_site" or t("leisure") == "picnic_table":
        return "picnic"
    if t("tourism") == "information" and \
            t("information") in ("office", "visitor_centre", None):
        return "info"
    if t("tourism") in ("chalet", "wilderness_hut"):
        return "cabin"
    if t("tourism") == "camp_pitch":
        return "pitch"
    name = (t("name") or "").lower()
    if "office" in name or "check-in" in name or "registration" in name:
        return "office"
    return None


def label_for(cls, tags):
    if cls == "pitch":
        return tags.get("ref") or tags.get("name")
    if cls in ("cabin", "building", "water", "office", "shelter"):
        return tags.get("name")
    return None


# --- Geometry helpers --------------------------------------------------------

def deg_box(lon, lat, half_x_m, half_y_m):
    dlat = half_y_m / M_PER_DEG_LAT
    dlon = half_x_m / (M_PER_DEG_LAT * max(0.05, math.cos(math.radians(lat))))
    return (lon - dlon, lat - dlat, lon + dlon, lat + dlat)


def expand_box(box, margin_m):
    w, s, e, n = box
    lat = (s + n) / 2
    dlat = margin_m / M_PER_DEG_LAT
    dlon = margin_m / (M_PER_DEG_LAT * max(0.05, math.cos(math.radians(lat))))
    return (w - dlon, s - dlat, e + dlon, n + dlat)


def ring_bbox(ring):
    xs = ring[0::2]
    ys = ring[1::2]
    return (min(xs), min(ys), max(xs), max(ys))


def boxes_overlap(a, b):
    return a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]


def clip_ring(ring, box):
    """Sutherland-Hodgman clip of a flat [x, y, ...] ring to a box (in the
    same units). Good enough for filled shapes: edges along the box border
    are invisible once drawn."""
    pts = list(zip(ring[0::2], ring[1::2]))
    w, s, e, n = box
    for edge in range(4):
        if not pts:
            break
        out = []
        for i, cur in enumerate(pts):
            prev = pts[i - 1]

            def inside(p):
                return (p[0] >= w, p[0] <= e, p[1] >= s, p[1] <= n)[edge]

            def cross(p, q):
                if edge < 2:
                    x = w if edge == 0 else e
                    t = (x - p[0]) / (q[0] - p[0])
                    return (x, p[1] + t * (q[1] - p[1]))
                y = s if edge == 2 else n
                t = (y - p[1]) / (q[1] - p[1])
                return (p[0] + t * (q[0] - p[0]), y)

            if inside(cur):
                if not inside(prev):
                    out.append(cross(prev, cur))
                out.append(cur)
            elif inside(prev):
                out.append(cross(prev, cur))
        pts = out
    if len(pts) < 3:
        return None
    flat = []
    for x, y in pts:
        flat.append(int(round(x)))
        flat.append(int(round(y)))
    return flat


def clip_line(line, box):
    """Split a flat polyline into the runs inside the box (segment-level:
    a segment is kept whole if either end is inside, or it crosses the box)."""
    w, s, e, n = box
    runs = []
    cur = []
    pts = list(zip(line[0::2], line[1::2]))
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        seg_box = (min(a[0], b[0]), min(a[1], b[1]),
                   max(a[0], b[0]), max(a[1], b[1]))
        if boxes_overlap(seg_box, box):
            if not cur:
                cur.extend(a)
            cur.extend(b)
        elif cur:
            runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    return [r for r in runs if len(r) >= 4]


def ring_area(ring):
    xs = ring[0::2]
    ys = ring[1::2]
    a = 0.0
    for i in range(len(xs)):
        j = i - 1
        a += xs[j] * ys[i] - xs[i] * ys[j]
    return abs(a) / 2.0


def ring_centroid(ring):
    xs = ring[0::2]
    ys = ring[1::2]
    return (sum(xs) // len(xs), sum(ys) // len(ys))


def to_e6(v):
    return int(round(v * 1_000_000))


def way_coords(nodes):
    out = []
    for nd in nodes:
        loc = nd.location
        if not loc.valid():
            return None
        out.append(to_e6(loc.lon))
        out.append(to_e6(loc.lat))
    return out


def area_rings(area):
    """[[outer, inner...], ...] as flat microdegree rings."""
    polys = []
    for outer in area.outer_rings():
        rings = []
        coords = way_coords(outer)
        if coords is None or len(coords) < 6:
            continue
        rings.append(coords)
        for inner in area.inner_rings(outer):
            ic = way_coords(inner)
            if ic is not None and len(ic) >= 6:
                rings.append(ic)
        polys.append(rings)
    return polys


def osm_id(area_or_obj, kind):
    if kind == "area":
        oid = area_or_obj.orig_id()
        return ("w" if area_or_obj.from_way() else "r") + str(oid)
    return kind[0] + str(area_or_obj.id)


# --- Step 1: campgrounds ------------------------------------------------------

class CampHandler(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.areas = []
        self.points = []

    def node(self, n):
        if n.tags.get("tourism") in CAMP_TOURISM and n.location.valid():
            self.points.append({
                "id": "n" + str(n.id),
                "name": n.tags.get("name", ""),
                "point": [to_e6(n.location.lon), to_e6(n.location.lat)],
            })

    def area(self, a):
        if a.tags.get("tourism") not in CAMP_TOURISM:
            return
        polys = area_rings(a)
        if not polys:
            return
        self.areas.append({
            "id": osm_id(a, "area"),
            "name": a.tags.get("name", ""),
            "outline": [rings for rings in polys],
        })


def cmd_camps(pbf, out_dir):
    h = CampHandler()
    h.apply_file(pbf, locations=True)

    camps = []
    for c in h.areas:
        xs = [x for poly in c["outline"] for x in poly[0][0::2]]
        ys = [y for poly in c["outline"] for y in poly[0][1::2]]
        box = (min(xs) / 1e6, min(ys) / 1e6, max(xs) / 1e6, max(ys) / 1e6)
        c["box"] = [to_e6(v) for v in expand_box(box, AREA_MARGIN_M)]
        c["area"] = 1
        camps.append(c)

    # A campground is often mapped twice: an area and a POI node. Keep the
    # node only when no area box already covers it.
    area_boxes = [c["box"] for c in camps]
    grid = {}
    for i, b in enumerate(area_boxes):
        for cx in range(b[0] // 10_000, b[2] // 10_000 + 1):
            for cy in range(b[1] // 10_000, b[3] // 10_000 + 1):
                grid.setdefault((cx, cy), []).append(i)
    for p in h.points:
        x, y = p["point"]
        covered = any(
            area_boxes[i][0] <= x <= area_boxes[i][2] and
            area_boxes[i][1] <= y <= area_boxes[i][3]
            for i in grid.get((x // 10_000, y // 10_000), ()))
        if covered:
            continue
        box = deg_box(x / 1e6, y / 1e6, POINT_HALF_SIZE_M, POINT_HALF_SIZE_M)
        p["box"] = [to_e6(v) for v in box]
        p["area"] = 0
        p["outline"] = None
        camps.append(p)

    with open(f"{out_dir}/camps.json", "w") as f:
        json.dump(camps, f, separators=(",", ":"))

    polys = []
    for c in camps:
        w, s, e, n = (v / 1e6 for v in c["box"])
        polys.append([[[w, s], [e, s], [e, n], [w, n], [w, s]]])
    with open(f"{out_dir}/boxes.geojson", "w") as f:
        json.dump({"type": "Feature", "properties": {},
                   "geometry": {"type": "MultiPolygon", "coordinates": polys}},
                  f)
    print(f"campgrounds: {len(h.areas)} areas, "
          f"{len(camps) - len(h.areas)} point-only "
          f"({len(h.points)} POI nodes before de-duplication)")


# --- Step 2: features --------------------------------------------------------

GRID = 10_000  # 0.01 degree cells, in microdegrees


class FeatureHandler(osmium.SimpleHandler):
    def __init__(self, camps):
        super().__init__()
        self.camps = camps
        self.features = [[] for _ in camps]
        self.grid = {}
        for i, c in enumerate(camps):
            b = c["box"]
            for cx in range(b[0] // GRID, b[2] // GRID + 1):
                for cy in range(b[1] // GRID, b[3] // GRID + 1):
                    self.grid.setdefault((cx, cy), []).append(i)
        self.count = 0

    def camps_for(self, bbox):
        seen = set()
        for cx in range(bbox[0] // GRID, bbox[2] // GRID + 1):
            for cy in range(bbox[1] // GRID, bbox[3] // GRID + 1):
                for i in self.grid.get((cx, cy), ()):
                    if i not in seen and boxes_overlap(self.camps[i]["box"], bbox):
                        seen.add(i)
                        yield i

    def add_point(self, cls, x, y, label):
        for i in self.camps_for((x, y, x, y)):
            self.features[i].append([cls, "p", [x, y], label])
            self.count += 1

    def node(self, n):
        if not n.tags or not n.location.valid():
            return
        cls = poi_class(n.tags)
        if cls is None:
            return
        self.add_point(cls, to_e6(n.location.lon), to_e6(n.location.lat),
                       label_for(cls, n.tags))

    def way(self, w):
        if not w.tags:
            return
        cls = line_class(w.tags)
        if cls is None:
            return
        # Closed piers are drawn as areas.
        if cls == "pier" and w.is_closed():
            return
        coords = way_coords(w.nodes)
        if coords is None or len(coords) < 4:
            return
        for i in self.camps_for(ring_bbox(coords)):
            for run in clip_line(coords, self.camps[i]["box"]):
                self.features[i].append([cls, "l", run, None])
                self.count += 1

    def area(self, a):
        tags = a.tags
        if not tags:
            return
        cls = area_class(tags)
        poi = poi_class(tags)
        if cls is None and poi is None:
            return
        polys = area_rings(a)
        if not polys:
            return
        outer = polys[0][0]
        bbox = ring_bbox(outer)
        for poly in polys[1:]:
            b = ring_bbox(poly[0])
            bbox = (min(bbox[0], b[0]), min(bbox[1], b[1]),
                    max(bbox[2], b[2]), max(bbox[3], b[3]))
        label = label_for(cls or poi, tags)
        for i in self.camps_for(bbox):
            box = self.camps[i]["box"]
            box_area = (box[2] - box[0]) * (box[3] - box[1])
            if cls is not None:
                for rings in polys:
                    clipped = [clip_ring(r, box) for r in rings]
                    if clipped[0] is None:
                        continue
                    # A wood or field that covers the whole box carries no
                    # information on the map; leave it out.
                    if cls in ("wood", "grass", "sand") and \
                            ring_area(clipped[0]) > 0.9 * box_area:
                        continue
                    self.features[i].append(
                        [cls, "a", [r for r in clipped if r is not None],
                         label])
                    self.count += 1
            # Amenities mapped as areas (a toilet block, a parking lot) also
            # get their icon, at the centre of the outer ring.
            if poi is not None and poi not in ("cabin", "pitch"):
                cx, cy = ring_centroid(outer)
                if box[0] <= cx <= box[2] and box[1] <= cy <= box[3]:
                    self.features[i].append([poi, "p", [cx, cy],
                                             label if cls is None else None])
                    self.count += 1


def cmd_pack(pbf, camps_json, out_path):
    with open(camps_json) as f:
        camps = json.load(f)
    h = FeatureHandler(camps)
    h.apply_file(pbf, locations=True, idx="flex_mem")

    index = []
    blobs = []
    offset = 0
    for i, c in enumerate(camps):
        blob = gzip.compress(json.dumps({
            "id": c["id"],
            "name": c["name"],
            "outline": c.get("outline"),
            "point": c.get("point"),
            "features": h.features[i],
        }, separators=(",", ":")).encode(), compresslevel=9, mtime=0)
        b = c["box"]
        index.append([c["id"], c["name"], b[0], b[1], b[2], b[3], c["area"],
                      offset, len(blob)])
        blobs.append(blob)
        offset += len(blob)

    idx = gzip.compress(json.dumps({"format": 1, "campgrounds": index},
                                   separators=(",", ":")).encode(),
                        compresslevel=9, mtime=0)
    with open(out_path, "wb") as f:
        f.write(MAGIC)
        f.write(struct.pack("<I", len(idx)))
        f.write(idx)
        for blob in blobs:
            f.write(blob)
    print(f"packed {len(camps)} campgrounds, {h.count} features, "
          f"{8 + 4 + len(idx) + offset} bytes")


def main(argv):
    if len(argv) == 4 and argv[1] == "camps":
        cmd_camps(argv[2], argv[3])
    elif len(argv) == 5 and argv[1] == "pack":
        cmd_pack(argv[2], argv[3], argv[4])
    else:
        sys.stderr.write(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
