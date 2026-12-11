// Offline, bounded, pedestrian shortest paths. An unmapped snap never fills a missing leg.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const modelSource = 'https://github.com/Project-OSRM/osrm-backend/blob/v5.27.1/profiles/foot.lua'
const metersPerDegree = 111195
const alignmentMeters = 1
const maxSearchRadius = 500
const file = fileURLToPath(new URL('../data/kr-walk.sqlite', import.meta.url))
const regionalDirectory = new URL('../data/kr-walk-tiles/', import.meta.url)
const legacyWalkSha256 = '529c05106cfd6e368e647923499454b8c7832d5e5343e8bc35bf064b1b7c4084'
const verifiedLegacyFootWays = new Set([299783686,609395873,609528228])
let dataset
const tiles = new Map()
const graphs = new Map()

function open() {
  if (dataset) return dataset
  try {
    const metadata = JSON.parse(readFileSync(new URL('index.json', regionalDirectory), 'utf8'))
    if (metadata.tile_degrees !== 0.01 || metadata.tiles_per_region !== 100 ||
        !Array.isArray(metadata.areas) || !metadata.regions || !Number.isFinite(Date.parse(metadata.osm_base)) ||
        !Array.isArray(metadata.uncertain_direction_ways) || !metadata.uncertain_direction_ways.every(Number.isSafeInteger)) {
      throw new Error('Invalid regional walk index')
    }
    const regions = new Map()
    function loadRegion(key) {
      const region = metadata.regions[key]
      if (!region) return undefined
      const loaded = regions.get(key)
      if (loaded) return loaded
      if (region !== `${key.replace(',', '_')}.sqlite`) throw new Error('Invalid regional walk tile')
      const db = new DatabaseSync(fileURLToPath(new URL(region, regionalDirectory)), { readOnly: true })
      try {
        const get = db.prepare('SELECT payload FROM tiles WHERE x=? AND y=?')
        if (regions.size >= 8) {
          const oldest = regions.keys().next().value
          regions.get(oldest).db.close()
          regions.delete(oldest)
        }
        const entry = {db,get}
        regions.set(key,entry)
        return entry
      } catch (error) {
        db.close()
        regions.delete(key)
        throw error
      }
    }
    function checkCoverage(point) {
      for (const [x,y] of tileKeys([point],maxSearchRadius+alignmentMeters)) {
        read(x,y)
      }
    }
    function read(x, y) {
      const region = loadRegion(`${Math.floor(x/100)},${Math.floor(y/100)}`)
      return region?.get.get(x,y)
    }
    const uncertainDirection = new Set(metadata.uncertain_direction_ways)
    dataset = { metadata, read, checkCoverage, uncertainDirection,
      verifyDirections:() => metadata.bidirectional_foot === true }
    return dataset
  } catch { /* The packaged local extract also supports smaller deployments. */ }
  try {
    const db = new DatabaseSync(file, { readOnly: true })
    const metadata = JSON.parse(db.prepare('SELECT json FROM metadata').get().json)
    const get = db.prepare('SELECT payload FROM tiles WHERE x=? AND y=?')
    const knownLegacy = createHash('sha256').update(readFileSync(file)).digest('hex') === legacyWalkSha256
    dataset = { metadata, read:(x,y) => get.get(x,y),
      verifyDirections:ways => knownLegacy && ways.every(way => verifiedLegacyFootWays.has(way)) }
    return dataset
  } catch { return null }
}

function cached(cache, key, limit, make) {
  if (cache.has(key)) return cache.get(key)
  const value = make()
  if (cache.size >= limit) cache.delete(cache.keys().next().value)
  cache.set(key, value)
  return value
}

function valid(point) {
  return point && Number.isFinite(point.lng) && Number.isFinite(point.lat) &&
    Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180
}
function distance(a,b) {
  return Math.hypot((b.lng-a.lng)*Math.cos((a.lat+b.lat)*Math.PI/360), b.lat-a.lat)*metersPerDegree
}
function insideBounds(point, [w,s,e,n]) {
  return w <= point.lng && point.lng <= e && s <= point.lat && point.lat <= n
}
function unavailable(meta, at, points) {
  if (!meta) return 'walk_dataset_unavailable'
  const time = typeof at === 'number' ? at : Date.parse(at)
  if (!Number.isFinite(time)) return 'observation_time_missing'
  if (time < Date.parse(meta.osm_base)) return 'snapshot_postdates_observation'
  if (!points.every(valid)) return 'missing_coordinates'
  if (!points.every(p => meta.areas.some(area => insideBounds(p, area)))) return 'outside_walk_extract'
  return null
}

export function observationWalkCoverage(point, at) {
  const data = open()
  const reason = unavailable(data?.metadata,at,[point])
  if (reason) return { covered:false, reason }
  try { data.checkCoverage?.(point) } catch { return { covered:false, reason:'walk_dataset_unavailable' } }
  return { covered:true, reason:null }
}
function tileKeys(points, padding) {
  const latPad = padding / metersPerDegree
  const lngPad = latPad / Math.cos(points[0].lat*Math.PI/180)
  const keys = []
  const minX = Math.floor((Math.min(...points.map(p => p.lng)) - lngPad)*100)
  const maxX = Math.floor((Math.max(...points.map(p => p.lng)) + lngPad)*100)
  const minY = Math.floor((Math.min(...points.map(p => p.lat)) - latPad)*100)
  const maxY = Math.floor((Math.max(...points.map(p => p.lat)) + latPad)*100)
  for (let x=minX;x<=maxX;x++) for (let y=minY;y<=maxY;y++) keys.push([x,y])
  return keys
}
function tileRows(x,y) {
  return cached(tiles,x+','+y,48,() => {
    const row = dataset.read(x,y)
    return row ? JSON.parse(gunzipSync(row.payload)) : []
  })
}
function graph(points,padding) {
  const keys = tileKeys(points, padding)
  return cached(graphs,keys.join('|'),8,() => {
    const nodes = new Map(), edges = new Map(), parking = new Map(), adjacent = new Map()
    function vertex(row) {
      if (!nodes.has(row[0])) nodes.set(row[0], { id:row[0],lat:row[1]/1e7,lng:row[2]/1e7 })
      return nodes.get(row[0])
    }
    for (const [x,y] of keys) {
      for (const row of tileRows(x,y)) {
        if (row[0] === 'p') { parking.set(row[1],row); continue }
        const [,way,highway,opening,lines,service,bridge,layer,footway,crossing] = row
        if (dataset.uncertainDirection?.has(way)) continue
        for (const line of lines) {
          for (let i=1;i<line.length;i++) {
            const a = vertex(line[i-1]), b = vertex(line[i])
            const key = way+'/'+Math.min(a.id,b.id)+'/'+Math.max(a.id,b.id)
            if (a.id === b.id || edges.has(key)) continue
            const edge = {a,b,way,highway,opening,service,bridge,layer,footway,crossing,length:distance(a,b)}
            edges.set(key,edge)
            for (const [from,to] of [[a,b],[b,a]]) {
              if (!adjacent.has(from.id)) adjacent.set(from.id,[])
              adjacent.get(from.id).push({to:to.id,edge})
            }
          }
        }
      }
    }
    return { edges:[...edges.values()], parking, adjacent }
  })
}
function project(point, edge) {
  const {a,b} = edge, cos = Math.cos(point.lat*Math.PI/180)
  const dx=(b.lng-a.lng)*cos, dy=b.lat-a.lat, length=dx*dx+dy*dy
  const t = length ? Math.max(0,Math.min(1,((point.lng-a.lng)*cos*dx+(point.lat-a.lat)*dy)/length)) : 0
  const mapped = {lat:a.lat+t*(b.lat-a.lat),lng:a.lng+t*(b.lng-a.lng)}
  return { edge,t,mapped,gap:distance(point,mapped) }
}
function closest(point, edges, filter, preferPedestrian=false) {
  let best = null
  for (const edge of edges) {
    if (!filter(edge)) continue
    const projected = project(point,edge)
    const sameNode = best && (projected.t===0 || projected.t===1) && (best.t===0 || best.t===1) &&
      (projected.t===0?edge.a.id:edge.b.id)===(best.t===0?best.edge.a.id:best.edge.b.id)
    if (!best || projected.gap < best.gap || (preferPedestrian && sameNode &&
        Math.abs(projected.gap-best.gap)<1e-6 && candidateEdge(edge) && !candidateEdge(best.edge))) best = projected
  }
  return best
}
const ground = edge => (!edge.bridge || edge.bridge === 'no') && (!edge.layer || edge.layer === '0')
const candidateEdge = edge => ground(edge) && ['footway','pedestrian','path'].includes(edge.highway) &&
  !edge.crossing && !['crossing','sidewalk','traffic_island','link'].includes(edge.footway)

export function mappedPublicViewApproach(view, at) {
  const data = open()
  const approachMeters = 40
  if (unavailable(data?.metadata, at, [view])) return null
  let g
  try { g = graph([view], approachMeters + alignmentMeters) } catch { return null }
  const publicRoad = edge => ground(edge) && allowsMappedHours(edge) &&
    ['primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street'].includes(edge.highway)
  let approach
  for (const path of g.edges) {
    if (!candidateEdge(path) || !allowsMappedHours(path)) continue
    const sightline = project(view, path)
    if (sightline.gap > alignmentMeters || !offMappedVehicleArea(sightline.mapped, g)) continue
    for (const node of [path.a, path.b]) {
      const meters = distance(sightline.mapped, node)
      if (meters > approachMeters || (approach && meters >= approach.meters)) continue
      const roads = g.adjacent.get(node.id)?.filter(({ edge }) => publicRoad(edge)) ?? []
      if (roads.length) approach = { node, meters, roads }
    }
  }
  if (!approach) return null
  const { node, roads } = approach
  return {
    approach: { name: `${view.name} 접근 지점`, lat: node.lat, lng: node.lng,
      source: `https://www.openstreetmap.org/way/${roads[0].edge.way}` },
    geometry: { accessible: true, contains: endpoint => valid(endpoint) && distance(endpoint, node) <= 15 &&
      roads.some(({ edge }) => project(endpoint, edge).gap <= 6) },
  }
}

export function nearbyWalkObservation({point,radiusMeters=maxSearchRadius,at,nightAccessRequired=false}) {
  const data = open()
  if (unavailable(data?.metadata,at,[point]) || !Number.isFinite(radiusMeters) ||
      radiusMeters < 0 || radiusMeters > maxSearchRadius) return null
  let g
  try { g=graph([point],radiusMeters+alignmentMeters) } catch { return null }
  const candidates=[]
  for(const edge of g.edges) {
    if(!candidateEdge(edge) || !allowsMappedHours(edge) || nightAccessRequired && edge.opening !== '24/7') continue
    const projection=project(point,edge)
    if(projection.gap>radiusMeters) continue
    const midpoint={lat:(edge.a.lat+edge.b.lat)/2,lng:(edge.a.lng+edge.b.lng)/2}
    for(const mapped of [projection.mapped,edge.a,edge.b,midpoint]){
      const gap=distance(point,mapped)
      if(gap<=radiusMeters)candidates.push({edge,gap,mapped:{lat:mapped.lat,lng:mapped.lng}})
    }
  }
  candidates.sort((a,b)=>a.gap-b.gap)
  const best=candidates.find(hit=>offMappedVehicleArea(hit.mapped,g))
  if (!best) return null
  return {...best.mapped,osm_way_url:'https://www.openstreetmap.org/way/'+best.edge.way,
    grid_offset_meters:Math.round(best.gap),highway:best.edge.highway,osm_base:data.metadata.osm_base,
    site_use_and_sky_view:'unverified'}
}

function inParking(point,row) {
  const coordinates = row[3]
  if (row[1].startsWith('node/')) {
    const [lat,lng] = coordinates[0]
    return distance(point,{lat:lat/1e7,lng:lng/1e7})<=alignmentMeters
  }
  const first=coordinates[0], last=coordinates.at(-1)
  if (coordinates.length<4 || first[0]!==last[0] || first[1]!==last[1]) return false
  let inside=false
  const x=point.lng*1e7,y=point.lat*1e7
  for (let i=0,j=coordinates.length-1;i<coordinates.length;j=i++) {
    const [ay,ax]=coordinates[i], [by,bx]=coordinates[j]
    if ((ay>y)!==(by>y) && x<(bx-ax)*(y-ay)/(by-ay)+ax) inside=!inside
  }
  return inside
}
function offMappedVehicleArea(point,g) {
  for (const lot of g.parking.values()) if (inParking(point,lot)) return false
  for (const edge of g.edges) {
    if (!ground(edge) || !['service','residential','unclassified','track','living_street'].includes(edge.highway)) continue
    if (project(point,edge).gap<=alignmentMeters) return false
  }
  return true
}
function surfaceParkingAccessible(tags) {
  const publicAccess = ['yes','designated','permissive','public']
  return [tags.access,tags.foot,tags.vehicle,tags.motor_vehicle,tags.motorcar].every(v=>!v || publicAccess.includes(v)) &&
    !Object.keys(tags).some(k=>k.endsWith(':conditional')) &&
    (!tags['access:night'] || tags['access:night']==='yes') &&
    (!tags.seasonal || tags.seasonal==='no') && (!tags.locked || tags.locked==='no') &&
    (!tags.parking || ['surface','street_side','layby'].includes(tags.parking)) &&
    (!tags.indoor || tags.indoor==='no') && (!tags.building || tags.building==='no') &&
    (!tags.covered || tags.covered==='no') && (!tags.level || tags.level==='0') &&
    (!tags.location || tags.location==='surface' || tags.location==='overground')
}

function parkingAccessible(tags) {
  return surfaceParkingAccessible(tags) && (!tags.opening_hours || tags.opening_hours==='24/7')
}

// Read only the parking feature from the packaged map tiles. This needs no
// pedestrian network, nor a path between the parking area and a viewpoint.
export function mappedParkingAt(parking, at) {
  const data = open()
  if (unavailable(data?.metadata, at, [parking])) return null
  const id = /^https:\/\/www\.openstreetmap\.org\/(node\/\d+|way\/\d+)\/?$/.exec(parking.url ?? '')?.[1]
  if (!id) return null
  try {
    const lot = tileRows(Math.floor(parking.lng * 100), Math.floor(parking.lat * 100))
      .find(row => row[0] === 'p' && row[1] === id)
    if (!lot) return null
    const coordinates = lot[3]
    const first = coordinates[0], last = coordinates.at(-1)
    if (id.startsWith('node/') || coordinates.length < 4 || first[0] !== last[0] || first[1] !== last[1]) return null
    const bounds = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity }
    for (const [latitude, longitude] of coordinates) {
      const lat = latitude / 1e7, lng = longitude / 1e7
      bounds.west = Math.min(bounds.west, lng)
      bounds.south = Math.min(bounds.south, lat)
      bounds.east = Math.max(bounds.east, lng)
      bounds.north = Math.max(bounds.north, lat)
    }
    if (bounds.west >= bounds.east || bounds.south >= bounds.north) return null
    const tags = lot[2]
    return { accessible: surfaceParkingAccessible(tags) && !['street_side', 'layby'].includes(tags.parking),
      openingHours: tags.opening_hours, checkedDate: new Date(Date.parse(data.metadata.osm_base) + 32_400_000).toISOString().slice(0, 10),
      bounds, contains: point => valid(point) && inParking(point, lot) }
  } catch { return null }
}

// Binary min-heap for distance-ordered expansion within the queried tiles.
function push(heap,item) {
  let i=heap.length
  heap.push(item)
  while (i) {
    const parent=(i-1)>>1
    if (heap[parent].cost<=item.cost) break
    heap[i]=heap[parent]; i=parent
  }
  heap[i]=item
}
function pop(heap) {
  const first=heap[0],last=heap.pop()
  if (heap.length) {
    let i=0
    while (2*i+1<heap.length) {
      let j=2*i+1
      if (j+1<heap.length && heap[j+1].cost<heap[j].cost) j++
      if (heap[j].cost>=last.cost) break
      heap[i]=heap[j]; i=j
    }
    heap[i]=last
  }
  return first
}
function shortest(g,start,end) {
  let best = start.edge===end.edge ?
    {distance:Math.abs(start.t-end.t)*start.edge.length,ways:[start.edge]} : null
  const heap=[], dist=new Map(), previous=new Map()
  for (const [id,frac] of [[start.edge.a.id,start.t],[start.edge.b.id,1-start.t]]) {
    const cost=frac*start.edge.length
    dist.set(id,cost); push(heap,{id,cost})
  }
  const goal=new Map([[end.edge.a.id,end.t*end.edge.length],[end.edge.b.id,(1-end.t)*end.edge.length]])
  while (heap.length) {
    const {id,cost}=pop(heap)
    if (cost!==dist.get(id)) continue
    if (best && cost>=best.distance) break
    if (goal.has(id)) {
      const total=cost+goal.get(id)
      if (!best || total<best.distance) {
        const path=goal.get(id)>0?[end.edge]:[]
        let originNode=id
        for (let at=id;previous.has(at);) {
          const prev=previous.get(at); path.push(prev.edge); at=prev.id; originNode=at
        }
        if (dist.get(originNode)>0) path.push(start.edge)
        best={distance:total,ways:path.reverse()}
      }
    }
    for (const {to,edge} of g.adjacent.get(id) ?? []) {
      if (!allowsMappedHours(edge)) continue
      const next=cost+edge.length
      if (next >= (dist.get(to) ?? Infinity)) continue
      dist.set(to,next); previous.set(to,{id,edge}); push(heap,{id:to,cost:next})
    }
  }
  return best
}

function allowsMappedHours(edge) {
  return !edge.opening || edge.opening === '24/7'
}

export function observationWalk({roadEndpoint,parking,observation,at}) {
  const data = open()
  const meta = data?.metadata
  const result = {status:'unverified',reason:null,duration_seconds:null,modeled_distance_meters:null,
    night_access:'unverified',field_safety:'unverified',vehicle_parking_reached:false,
    legs:{ road_to_parking:{status:'unverified'}, parking_to_observation:{status:'unverified'} },
    source:{ provider:meta?.provider ?? null,url:meta?.source_url ?? null,license:meta?.license ?? null,
      osm_base:meta?.osm_base ?? null, speed_kmh:5,speed_source:modelSource,
      snap_alignment_tolerance_meters:alignmentMeters, confidence:'map_and_constant_speed_model',
      field_access_and_parking_availability:'unverified',detour_search_padding_meters:350,
      includes_gradient_waits_or_parking_search:false } }
  function stop(reason) { return {...result,reason} }
  const invalid=unavailable(meta,at,[roadEndpoint,parking,observation])
  if (invalid) return stop(invalid)
  if (distance(roadEndpoint,parking)>1500 || distance(parking,observation)>1500) return stop('outside_local_walk_search')
  const id=/^https:\/\/www\.openstreetmap\.org\/(node\/\d+|way\/\d+)\/?$/.exec(parking.url ?? parking.osmUrl ?? '')?.[1]
  if (!id) return stop('mapped_parking_identity_missing')
  let g
  try { g=graph([roadEndpoint,parking,observation],350) } catch { return stop('walk_dataset_unavailable') }
  const lot=g.parking.get(id)
  if (!lot) return stop('parking_geometry_missing')
  const tags=lot[2]
  result.legs.road_to_parking = {status:'unverified',parking_url:'https://www.openstreetmap.org/'+id,
    mapped_access:tags.access ?? null,mapped_opening_hours:tags.opening_hours ?? null,
    surface_parking:tags.parking ?? null}
  if (!parkingAccessible(tags)) return stop('parking_access_condition_or_unsupported_level')
  if (!inParking(roadEndpoint,lot)) return stop('road_endpoint_outside_mapped_parking')
  result.vehicle_parking_reached=true
  result.status='partial_connection'
  Object.assign(result.legs.road_to_parking,{status:'road_endpoint_in_mapped_parking',duration_seconds:0,
    basis:id.startsWith('node/')?'coincident_registered_parking_point':'inside_registered_surface_parking_footprint'})
  const start=closest(roadEndpoint,g.edges,edge => ground(edge) && allowsMappedHours(edge))
  const end=closest(observation,g.edges,edge => ground(edge) && allowsMappedHours(edge),true)
  result.legs.parking_to_observation={status:'unverified',road_endpoint_alignment_meters:start?Number(start.gap.toFixed(2)):null,
    observation_alignment_meters:end?Number(end.gap.toFixed(2)):null}
  if (!start || start.gap>alignmentMeters) return stop('parking_to_network_gap')
  if (!end || end.gap>alignmentMeters) return stop('network_to_observation_gap')
  const path=shortest(g,start,end)
  if (!path) return stop('no_connected_path_in_checked_tiles')
  const ways=[...new Set(path.ways.map(w=>w.way))]
  const seconds=Math.ceil(path.distance/(5/3.6))
  result.legs.parking_to_observation={...result.legs.parking_to_observation,status:'mapped_path',
    osm_way_ids:ways,terminal_highway:end.edge.highway,terminal_is_pedestrian_path:candidateEdge(end.edge),off_mapped_vehicle_area:offMappedVehicleArea(observation,g),highways:[...new Set(path.ways.map(w=>w.highway))],distance_meters:Math.round(path.distance),
    duration_seconds:seconds,foot_start:start.mapped,foot_end:end.mapped,
    ...(data.verifyDirections(ways) && { return_direction_verified:true,return_duration_seconds:seconds })}
  return {...result,status:'mapped_connection',reason:'road_endpoint_in_parking_with_aligned_connected_walk_network',
    duration_seconds:seconds,modeled_distance_meters:Math.round(path.distance),
    night_access:tags.opening_hours==='24/7' && path.ways.every(w=>w.opening==='24/7')?'mapped_24_7':'unverified'}
}
