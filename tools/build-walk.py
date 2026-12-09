"""Build geographically partitioned ODbL walking tiles from a Geofabrik Korea PBF.

Usage: python tools/build-walk.py south-korea-261201.osm.pbf data/kr-walk-tiles
"""
import argparse
import gzip
import hashlib
import json
import math
import sqlite3
import tempfile
from pathlib import Path

import osmium

INPUT_MD5 = 'b23bc2ac06625e859820c5b1f757c39d'
URL = 'https://download.geofabrik.de/asia/south-korea-261201.osm.pbf'
PEDESTRIAN = {'footway', 'pedestrian', 'path', 'steps', 'living_street'}
SHARED = {'service', 'residential', 'unclassified', 'track'}
OPEN = {'yes', 'permissive', 'designated', 'public'}
KOREA_BOUNDS = (124, 33, 132, 38.7)
TILES_PER_REGION = 100


def unsuitable(tags):
    access = tags.get('foot', tags.get('access'))
    return (access is not None and access not in OPEN
            or any(k in tags for k in ('access:conditional', 'foot:conditional', 'foot:forward',
                                        'foot:backward', 'oneway:foot:conditional', 'impassable',
                                        'sac_scale', 'conveying'))
            or tags.get('oneway:foot', 'no') != 'no'
            or tags.get('locked', 'no') != 'no' or tags.get('indoor', 'no') != 'no'
            or tags.get('access:night', 'yes') != 'yes' or tags.get('seasonal', 'no') != 'no')


def uncertain_foot_direction(tags):
    direction_keys = ('access:forward', 'access:backward', 'foot:forward:conditional',
                      'foot:backward:conditional', 'access:forward:conditional',
                      'access:backward:conditional')
    return (any(key in tags for key in direction_keys)
            or (tags.get('highway') in ('footway', 'path', 'steps', 'pedestrian')
                and tags.get('oneway:foot') != 'no'
                and (tags.get('oneway', 'no') != 'no' or 'oneway:conditional' in tags)))


def parking_tags(tags):
    keys = ('access', 'opening_hours', 'parking', 'foot', 'motor_vehicle', 'motorcar',
            'vehicle', 'access:night', 'seasonal', 'locked', 'indoor', 'building', 'level',
            'covered', 'location', 'fee')
    return {k: v for k,v in tags if k in keys or k.endswith(':conditional')}


def tile(lng, lat):
    return math.floor(lng * 100), math.floor(lat * 100)


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def write_regions(stage, output, meta):
    stage.execute('CREATE INDEX cell ON records(x,y)')
    bounds = stage.execute('SELECT min(x),min(y),max(x),max(y) FROM records').fetchone()
    if bounds[0] is None:
        raise ValueError('No walking or parking records in the configured bounds')
    first_x, first_y, last_x, last_y = (v // TILES_PER_REGION for v in bounds)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        build = Path(temp) / 'walk-tiles'
        build.mkdir()
        regions = {}
        for rx in range(first_x, last_x + 1):
            for ry in range(first_y, last_y + 1):
                x, y = rx * TILES_PER_REGION, ry * TILES_PER_REGION
                cells = stage.execute('''SELECT DISTINCT x,y FROM records
                    WHERE x>=? AND x<? AND y>=? AND y<? ORDER BY x,y''',
                    (x, x + TILES_PER_REGION, y, y + TILES_PER_REGION)).fetchall()
                if not cells:
                    continue
                name = f'{rx}_{ry}.sqlite'
                regions[f'{rx},{ry}'] = name
                with sqlite3.connect(build / name) as conn:
                    conn.execute('''CREATE TABLE tiles (x INT,y INT,payload BLOB,
                        PRIMARY KEY(x,y)) WITHOUT ROWID''')
                    for x, y in cells:
                        rows = stage.execute('SELECT data FROM records WHERE x=? AND y=?', (x,y))
                        payload = ('[' + ','.join(row[0] for row in rows) + ']').encode()
                        conn.execute('INSERT INTO tiles VALUES(?,?,?)', (x,y,gzip.compress(payload, compresslevel=4, mtime=0)))
                conn.close()
        meta['regions'] = regions
        (build / 'index.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        build.rename(output)


def main(source, output):
    if output.exists():
        raise ValueError('Choose a new output directory for the generated walking tiles')
    with source.open('rb') as f:
        md5 = hashlib.md5()
        for block in iter(lambda: f.read(2**20), b''):
            md5.update(block)
        if md5.hexdigest() != INPUT_MD5:
            raise ValueError('Unexpected PBF')
    with osmium.io.Reader(str(source)) as f:
        date = f.header().get('osmosis_replication_timestamp')
    if not date:
        raise ValueError('Missing OSM timestamp')
    areas = [KOREA_BOUNDS]
    tiles = { (x,y) for w,s,e,n in areas for x in range(math.floor(100*w), math.floor(100*e)+1)
             for y in range(math.floor(100*s), math.floor(100*n)+1) }
    blocked = set()
    uncertain_direction_ways = []
    parking_count = way_count = 0
    with tempfile.TemporaryDirectory() as temp:
        stage = sqlite3.connect(Path(temp) / 'stage')
        stage.execute('CREATE TABLE records (x INT, y INT, data TEXT)')
        def add(keys, obj):
            encoded = encode(obj)
            stage.executemany('INSERT INTO records VALUES(?,?,?)', ((x,y,encoded) for x,y in keys))
        with stage:
            proc = osmium.FileProcessor(source, osmium.osm.NODE | osmium.osm.WAY).with_locations()
            keys = ['highway','barrier','access','foot','access:conditional','foot:conditional','access:night',
                    'foot:forward','foot:backward','oneway:foot','oneway:foot:conditional','impassable',
                    'sac_scale','conveying','locked','opening_hours','seasonal','amenity','indoor','entrance','ford']
            proc.with_filter(osmium.filter.KeyFilter(*keys))
            for feature in proc:
                t = feature.tags
                if isinstance(feature, osmium.osm.Node):
                    if not feature.location.valid() or tile(feature.lon, feature.lat) not in tiles:
                        continue
                    if (unsuitable(t) or t.get('barrier', 'no') != 'no' or t.get('entrance') in ('private','emergency')
                            or t.get('ford', 'no') != 'no' or t.get('opening_hours', '24/7') != '24/7'):
                        blocked.add(feature.id)
                    if t.get('amenity') == 'parking':
                        add([tile(feature.lon, feature.lat)], ['p', 'node/'+str(feature.id), parking_tags(t), [[round(feature.lat*1e7), round(feature.lon*1e7)]]])
                        parking_count += 1
                    continue
                parking = t.get('amenity') == 'parking'
                h = t.get('highway')
                if not parking and h not in PEDESTRIAN | SHARED:
                    continue
                if not parking and (unsuitable(t) or t.get('area') == 'yes' or t.get('tunnel','no') != 'no'
                        or t.get('ford','no') != 'no' or t.get('service') in ('driveway','drive-through','emergency_access')
                        or t.get('smoothness') == 'impassable' or t.get('motorroad') == 'yes'):
                    continue
                if not parking and uncertain_foot_direction(t):
                    uncertain_direction_ways.append(feature.id)
                if len(feature.nodes)<2 or not feature.nodes[0].location.valid():
                    continue
                try:
                    refs = [[n.ref,round(n.lat*1e7),round(n.lon*1e7)] for n in feature.nodes]
                except osmium.InvalidLocationError:
                    continue
                if parking:
                    xs = [p[2] for p in refs]; ys = [p[1] for p in refs]
                    a,b = tile(min(xs)/1e7,min(ys)/1e7); c,d = tile(max(xs)/1e7,max(ys)/1e7)
                    coverage = {(x,y) for x in range(a,c+1) for y in range(b,d+1)} & tiles
                    if coverage:
                        add(coverage,['p','way/'+str(feature.id),parking_tags(t), [p[1:] for p in refs]])
                        parking_count += 1
                    continue
                # Only shared OSM node IDs connect intersecting ways. Barriers sever both adjacent edges.
                chunks = {}
                for left,right in zip(refs,refs[1:]):
                    if left[0] in blocked or right[0] in blocked:
                        continue
                    a,b = tile(left[2]/1e7,left[1]/1e7); c,d = tile(right[2]/1e7,right[1]/1e7)
                    for x in range(min(a,c),max(a,c)+1):
                        for y in range(min(b,d),max(b,d)+1):
                            key = (x,y)
                            if key not in tiles:
                                continue
                            lines = chunks.setdefault(key,[])
                            if lines and lines[-1][-1] == left:
                                lines[-1].append(right)
                            else:
                                lines.append([left,right])
                for key,lines in chunks.items():
                    add([key],['w',feature.id,h,t.get('opening_hours'),lines,t.get('service'),
                               t.get('bridge'),t.get('layer'),t.get('footway'),t.get('crossing')])
                way_count += bool(chunks)
        meta = dict(provider='Geofabrik / © OpenStreetMap contributors',source_url=URL,
                    license='https://opendatacommons.org/licenses/odbl/1-0/',osm_base=date,
                    input_md5=INPUT_MD5,areas=areas,way_count=way_count,parking_count=parking_count,
                    tile_degrees=0.01,tiles_per_region=TILES_PER_REGION,blocked_nodes=len(blocked),
                    bidirectional_foot=True,uncertain_direction_ways=sorted(uncertain_direction_ways))
        write_regions(stage, output, meta)
        stage.close()
        print(encode(meta))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source',type=Path)
    parser.add_argument('output',type=Path)
    args = parser.parse_args()
    main(args.source,args.output)
