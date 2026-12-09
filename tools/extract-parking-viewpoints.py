"""Extract the public-use tags of outdoor viewpoints from a Geofabrik PBF."""

import argparse
import hashlib
import json
from pathlib import Path

import osmium


KEYS = (
    "opening_hours", "access", "foot", "access:night", "seasonal", "locked",
    "indoor", "covered", "building", "fee",
)


class Viewpoints(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.items = {}

    def add(self, kind, item):
        if item.tags.get("tourism") != "viewpoint":
            return
        values = {key: item.tags[key] for key in KEYS if key in item.tags}
        if any(tag.k.endswith(":conditional") for tag in item.tags):
            values["conditional"] = True
        self.items[f"{kind}/{item.id}"] = values

    def node(self, item):
        self.add("node", item)

    def way(self, item):
        self.add("way", item)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--md5", required=True)
    parser.add_argument("--source", required=True)
    args = parser.parse_args()
    digest = hashlib.md5()
    with args.pbf.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != args.md5:
        parser.error("The PBF checksum does not match")
    with osmium.io.Reader(str(args.pbf)) as reader:
        as_of = reader.header().get("osmosis_replication_timestamp")
    if not as_of:
        parser.error("The PBF has no replication timestamp")
    extraction = Viewpoints()
    extraction.apply_file(str(args.pbf))
    data = {"osm_base": as_of, "source": args.source, "license": "ODbL-1.0", "viewpoints": extraction.items}
    args.output.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
