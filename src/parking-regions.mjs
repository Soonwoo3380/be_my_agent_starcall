import { inRing } from '../core/observation-space.ts'
import { mappedDailyAccess } from './parking-observation.mjs'

import viewpointHours from '../data/parking-viewpoint-hours.json' with { type: 'json' }

const cellStep = .5
const sampleFractions = [.5, .25, .75, .125, .375, .625, .875]

function cellIndex(coordinate) { return Math.floor(coordinate / cellStep) }
function cellId(column, row) { return `sky:${column}:${row}` }
export const parkingRegionId = ({ lng, lat }) => cellId(cellIndex(lng), cellIndex(lat))

// Reserve search capacity for the origin cell and cells sharing an edge.
// The grid only groups forecast requests. Actual proximity is ranked by road time.
export function originParkingRegionIds({ lng, lat }) {
  const column = cellIndex(lng), row = cellIndex(lat)
  return new Set([cellId(column, row), cellId(column - 1, row), cellId(column + 1, row),
    cellId(column, row - 1), cellId(column, row + 1)])
}

function polygonBounds(ring) {
  const bounds = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity }
  for (const [lng, lat] of ring) {
    bounds.west = Math.min(bounds.west, lng)
    bounds.south = Math.min(bounds.south, lat)
    bounds.east = Math.max(bounds.east, lng)
    bounds.north = Math.max(bounds.north, lat)
  }
  return bounds
}

function sampleLand(polygon, bounds, extent) {
  const [outer, ...holes] = polygon
  const west = Math.max(extent.west, bounds.west), east = Math.min(extent.east, bounds.east)
  const south = Math.max(extent.south, bounds.south), north = Math.min(extent.north, bounds.north)
  if (east <= west || north <= south) return null
  // Sample within each land component's overlap with the cell. This retains
  // small coastal and island cells even when the nominal cell center is sea.
  for (const row of sampleFractions) {
    for (const column of sampleFractions) {
      const point = { lat: south + (north - south) * row, lng: west + (east - west) * column }
      if (inRing(point, outer) && !holes.some(hole => inRing(point, hole))) return point
    }
  }
  return null
}

export function createParkingRoadAreas(boundary) {
  // Route requests avoid ferries. Separate the documented ferry-only main
  // islands, while leaving coastal islands eligible for bridge routes.
  const polygons = boundary.geometry.coordinates
  const anchors = [
    { area: 'jeju', lat: 33.36, lng: 126.53 },
    { area: 'ulleung', lat: 37.49, lng: 130.90 },
  ]
  const islands = new Map()
  for (const { area, ...point } of anchors) {
    const polygon = polygons.find(([outer]) => inRing(point, outer))
    if (polygon) islands.set(polygon, { area, bounds: polygonBounds(polygon[0]) })
  }
  function roadArea(point) {
    for (const [[outer, ...holes], { area, bounds }] of islands) {
      if (point.lng < bounds.west || point.lng > bounds.east || point.lat < bounds.south || point.lat > bounds.north) continue
      if (inRing(point, outer) && !holes.some(hole => inRing(point, hole))) return area
    }
    return 'mainland_and_coastal_islands'
  }
  return {
    roadArea,
    boundaryFor(area) {
      return { geometry: { ...boundary.geometry,
        coordinates: polygons.filter(polygon => (islands.get(polygon)?.area ?? 'mainland_and_coastal_islands') === area) } }
    },
    regions: new Map(),
  }
}

export function createParkingRegions(boundary, labels, publishedSites, publicSites = []) {
  const cells = new Map()
  const names = new Map(labels.map(site => [parkingRegionId(site), site.area]))
  const published = new Map()
  const documentedPublic = new Map(publicSites.map(point => [parkingRegionId(point), point]))
  for (const site of publishedSites) addToIndex(published, parkingRegionId(site.parking), site)

  for (const polygon of boundary.geometry.coordinates) {
    const extent = polygonBounds(polygon[0])
    extent.west = Math.max(extent.west, boundary.minimumLng ?? -Infinity)
    for (let row = cellIndex(extent.south); row <= cellIndex(extent.north); row++) {
      for (let column = cellIndex(extent.west); column <= cellIndex(extent.east); column++) {
        const id = cellId(column, row)
        if (cells.has(id)) continue
        const bounds = { west: column * cellStep, south: row * cellStep, east: (column + 1) * cellStep, north: (row + 1) * cellStep }
        const land = sampleLand(polygon, bounds, extent)
        if (!land) continue
        const publishedParking = published.get(id) ?? []
        const publishedView = publishedParking.find(candidate => candidate.site?.same_site)
        const publicView = documentedPublic.get(id)
        const { lat, lng } = publishedView?.parking ?? land
        const name = names.get(id) ?? `국내 관측 격자 ${bounds.south.toFixed(1)}°N ${bounds.west.toFixed(1)}°E`
        cells.set(id, { id, name, lat, lng, bounds, publishedSite: Boolean(publishedView), publishedParking,
          ...(publicView && { publishedPublicView: { lat: publicView.lat, lng: publicView.lng } }) })
      }
    }
  }
  return cells
}

const excludedAccess = new Set(['private', 'no', 'customers', 'permit', 'agricultural', 'forestry', 'military'])
const publicAccess = new Set(['yes', 'public', 'designated', 'permissive'])
const tileKey = (x, y) => `${x},${y}`
const tileIndex = coordinate => Math.floor(coordinate * 100)

function addToIndex(index, key, item) {
  const bucket = index.get(key)
  if (bucket) bucket.push(item)
  else index.set(key, [item])
}

export function indexParkingSnapshot(snapshot) {
  const lots = new Map(), views = new Map(), publicViews = new Map()
  const accessDate = new Date(Date.parse(viewpointHours.osm_base) + 32_400_000).toISOString().slice(0, 10)
  for (const element of snapshot.elements) {
    const lat = element.lat ?? element.center?.lat, lng = element.lon ?? element.center?.lon
    const tags = element.tags ?? {}
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue
    const id = `${element.type}/${element.id}`
    const url = `https://www.openstreetmap.org/${id}`
    if (tags.amenity === 'parking' && element.type === 'way' &&
        [tags.access, tags.motor_vehicle, tags.motorcar, tags.foot].every(value => !excludedAccess.has(value)) &&
        !tags.military && tags.landuse !== 'military' && !['off', 'closed'].includes(tags.opening_hours) &&
        !['underground', 'multi-storey', 'street_side', 'layby', 'lane'].includes(tags.parking) &&
        [tags.covered, tags.indoor, tags.building].every(value => !value || value === 'no')) {
      const parking = { lat, lng, name: tags['name:ko'] || tags.name || '지도 등록 주차장', kind: 'parking', url }
      addToIndex(lots, parkingRegionId(parking), parking)
    }
    const hours = snapshot.osm_base === viewpointHours.osm_base ? viewpointHours.viewpoints[id] : null
    if (tags.tourism !== 'viewpoint' || !hours ||
        [hours.access, hours.foot].some(value => value && !publicAccess.has(value)) ||
        hours.conditional || (hours['access:night'] && hours['access:night'] !== 'yes') ||
        [hours.seasonal, hours.locked, hours.indoor, hours.covered, hours.building].some(value => value && value !== 'no')) continue

    const access = mappedDailyAccess(url, hours.opening_hours, accessDate)
    const site = { same_site: true, source: url,
      ...(access ? { access } : !hours.opening_hours ? { map_point: { lat, lng } } : {}) }
    addToIndex(views, tileKey(tileIndex(lng), tileIndex(lat)), { lat, lng, site })
    const name = tags['name:ko'] || tags.name
    if (element.type === 'node' && name && !tags.highway &&
        (access || !hours.opening_hours && publicAccess.has(hours.access ?? hours.foot))) {
      addToIndex(publicViews, parkingRegionId({ lat, lng }), {
        publicView: { id: `public:${id}`, name, lat, lng, url, kind: 'public_view' },
        site,
      })
    }
  }
  return { lots, views, publicViews }
}

export function sameSiteView(geometry, views) {
  const { bounds, contains } = geometry ?? {}
  if (!geometry?.accessible || !bounds) return null
  let fallback = null
  for (let x = tileIndex(bounds.west); x <= tileIndex(bounds.east); x++) {
    for (let y = tileIndex(bounds.south); y <= tileIndex(bounds.north); y++) {
      for (const view of views.get(tileKey(x, y)) ?? []) {
        if (!contains(view)) continue
        if (view.site.access) return view.site
        fallback ??= view.site
      }
    }
  }
  return fallback
}
