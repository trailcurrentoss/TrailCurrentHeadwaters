#!/bin/sh
# Runs inside the pbf-update container (see docker-compose.build.yml,
# service `campgrounds`). Builds campgrounds.tcpack — every campground in the
# region with the OSM features inside it — for the Almanac campground map.
#
# Inputs (bind mounts):
#   /pbf/_merged.osm.pbf   the region's merged PBF (read-only)
#   /scripts               this directory (read-only)
# Output:
#   /out/campgrounds.tcpack
#   /out/work/             intermediates, reused by nothing; safe to delete
#
# Steps:
#   1. osmium tags-filter: just the campgrounds (+ the nodes/ways they use)
#   2. campgrounds.py camps: geometry + a box around each campground
#   3. osmium extract: everything inside those boxes, in one pass
#   4. osmium tags-filter: only the kinds of feature the map draws
#   5. campgrounds.py pack: classify, clip per campground, write the pack

set -eu

SRC=/pbf/_merged.osm.pbf
OUT=/out
WORK=/out/work

if [ ! -f "$SRC" ]; then
    echo "campgrounds: $SRC not found (run the PBF and Planetiler stages first)" >&2
    exit 2
fi

mkdir -p "$WORK"
rm -f "$OUT/campgrounds.tcpack.tmp"

echo "campgrounds: [1/5] filtering campgrounds"
osmium tags-filter --overwrite -o "$WORK/camps.osm.pbf" "$SRC" \
    nwr/tourism=camp_site,caravan_site

echo "campgrounds: [2/5] building campground boxes"
python3 /scripts/campgrounds.py camps "$WORK/camps.osm.pbf" "$WORK"

echo "campgrounds: [3/5] extracting features inside the boxes"
osmium extract --overwrite --strategy smart \
    --polygon "$WORK/boxes.geojson" \
    -o "$WORK/near.osm.pbf" "$SRC"

echo "campgrounds: [4/5] keeping drawable features"
osmium tags-filter --overwrite -o "$WORK/near-filtered.osm.pbf" \
    "$WORK/near.osm.pbf" \
    nwr/tourism nwr/amenity nwr/building nwr/highway nwr/leisure \
    nwr/natural nwr/landuse nwr/waterway nwr/water nwr/man_made=pier \
    nwr/shop=laundry,dry_cleaning n/information

echo "campgrounds: [5/5] packing"
python3 /scripts/campgrounds.py pack "$WORK/near-filtered.osm.pbf" \
    "$WORK/camps.json" "$OUT/campgrounds.tcpack.tmp"
mv "$OUT/campgrounds.tcpack.tmp" "$OUT/campgrounds.tcpack"

echo "campgrounds: done -> campgrounds.tcpack"
