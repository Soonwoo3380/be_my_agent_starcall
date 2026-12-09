import { haversineMeters } from './discovery.ts'
import type { Coordinates, OsmElement } from './discovery.ts'

type Ring = [number, number][]
type Boundary = { geometry: { type: 'MultiPolygon'; coordinates: Ring[][] } }
type Place = { id: string; name: string; source: 'grid'; observationCoordinates: Coordinates; mapUrl: string }
const restricted = new Set(['private', 'no', 'customers', 'permit', 'agricultural', 'forestry', 'military'])
const zoneLink = (p: Coordinates) => `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lng}#map=16/${p.lat}/${p.lng}`
const osmUrl = (element: OsmElement) => `https://www.openstreetmap.org/${element.type}/${element.id}`
const at = (object: OsmElement): Coordinates | null => {
  const lat = object.lat ?? object.center?.lat, lng = object.lon ?? object.center?.lon
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat: lat!, lng: lng! } : null
}
function accessRestricted(tags: Record<string, string>) {
  return ['access', 'motor_vehicle', 'motorcar', 'foot'].some(key => restricted.has(tags[key]?.toLowerCase())) ||
    tags.military !== undefined || tags.landuse === 'military' || ['off', 'closed'].includes(tags.opening_hours)
}
export function inRing(p: Coordinates, ring: Ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x, y] = ring[i], [lastX, lastY] = ring[j]
    if ((y > p.lat) !== (lastY > p.lat) && p.lng < (lastX - x) * (p.lat - y) / (lastY - y) + x) inside = !inside
  }
  return inside
}
export function isKoreanLand(p: Coordinates, boundary: Boundary) {
  return boundary.geometry.coordinates.some(([outer, ...holes]) => inRing(p, outer) && !holes.some(r => inRing(p, r)))
}

export function observationSpace(origin: Coordinates, radius: number, boundary: Boundary | null, elements: OsmElement[] | null) {
  // Use ~13 columns across a large search area. A 1 km minimum keeps small
  // searches from resampling approximately the same satellite pixels.
  const spacing = Math.max(1000, radius / 6)
  const count = Math.floor(radius / spacing)
  const latStep = spacing / 111_195
  const lngStep = latStep / Math.cos(origin.lat * Math.PI / 180)
  const grid: Place[] = []
  if (boundary) {
    for (let y = -count; y <= count; y++) {
      for (let x = -count; x <= count; x++) {
        const point = { lat: Number((origin.lat + y * latStep).toFixed(6)), lng: Number((origin.lng + x * lngStep).toFixed(6)) }
        if (haversineMeters(origin, point) > radius || !isKoreanLand(point, boundary)) continue
        if (x === 0 && y === 0) continue
        grid.push({ id: `grid:${point.lat},${point.lng}`, name: `관측 격자 ${point.lat}, ${point.lng}`,
          observationCoordinates: point, mapUrl: zoneLink(point), source: 'grid' })
      }
    }
  }
  const blockedPoints: Coordinates[] = []
  for (const element of elements ?? []) {
    if (!accessRestricted(element.tags ?? {})) continue
    const point = at(element)
    if (point && haversineMeters(origin, point) <= radius + 20) blockedPoints.push(point)
  }
  const eligibleGrid = grid.filter(candidate => !blockedPoints.some(point => haversineMeters(point, candidate.observationCoordinates) <= 20))
  return { spacing, grid: eligibleGrid.sort((a, b) => haversineMeters(origin, a.observationCoordinates) - haversineMeters(origin, b.observationCoordinates)),
    boundaryAvailable: !!boundary, mapAvailable: !!elements }
}

export function nearbyName(point: Coordinates, elements: OsmElement[]) {
  let nearest: { name: string; url: string; distance_meters: number } | null = null
  let limit = 5000
  for (const element of elements) {
    const tags = element.tags ?? {}
    const name = tags['name:ko'] || tags.name
    if (!name || tags.amenity === 'parking' || accessRestricted(tags)) continue
    const position = at(element)
    if (!position || Math.abs(position.lat - point.lat) > limit / 110_000) continue
    const distance = haversineMeters(point, position)
    if (distance < limit) {
      limit = distance
      nearest = { name, url: osmUrl(element), distance_meters: Math.round(distance) }
    }
  }
  return nearest
}

const parkingBands = new WeakMap<OsmElement[], Map<number, OsmElement[]>>()

function nearbyMappedParking(point: Coordinates, elements: OsmElement[], radius: number) {
  const band = (lat: number) => Math.floor(lat * 100)
  let index = parkingBands.get(elements)
  if (!index) {
    index = new Map()
    for (const element of elements) {
      const tags = element.tags ?? {}
      if (tags.amenity !== 'parking' || accessRestricted(tags) ||
          ['underground', 'multi-storey', 'street_side', 'lane'].includes(tags.parking)) continue
      const location = at(element)
      if (!location) continue
      const key = band(location.lat)
      const list = index.get(key) ?? []
      list.push(element)
      index.set(key, list)
    }
    parkingBands.set(elements, index)
  }
  const padding = radius / 110_000
  const nearby: OsmElement[] = []
  for (let key = band(point.lat - padding); key <= band(point.lat + padding); key++) {
    nearby.push(...(index.get(key) ?? []))
  }
  return nearby
}

export function mappedParkingBetween(origin: Coordinates, elements: OsmElement[], outer: number, inner: number) {
  return nearbyMappedParking(origin, elements, outer).flatMap(element => {
    const point = at(element)
    const tags = element.tags ?? {}
    if (!point || tags.parking === 'layby' || tags.covered === 'yes' || tags.indoor === 'yes' ||
        tags.building && tags.building !== 'no') return []
    const distance = haversineMeters(origin, point)
    if (distance > outer || inner > 0 && distance <= inner) return []
    return [{ ...point, name: tags['name:ko'] || tags.name || '지도 등록 주차장',
      kind: 'parking', url: osmUrl(element) }]
  })
}

export function observationAmenities(point: Coordinates, elements: OsmElement[] | null, lodging: OsmElement[] | null,
  parkingRadius = 500, lodgingRadius = 5000) {
  const collect = (objects: OsmElement[], boundary: number) => objects.flatMap(e => {
    const tags = e.tags ?? {}
    if (accessRestricted(tags)) return []
    const location = at(e)
    if (!location || Math.abs(location.lat - point.lat) > boundary / 110_000) return []
    const distance = haversineMeters(point, location)
    if (distance > boundary) return []
    return [{ ...location, name: tags['name:ko'] || tags.name || (tags.amenity === 'parking' ? '지도 등록 주차장' : '지도 등록 숙박시설'),
      kind: tags.amenity === 'parking' ? 'parking' : tags.tourism, url: osmUrl(e), distance_meters: Math.round(distance),
      mapped_fee: tags.fee === 'yes' ? 'fee' : tags.fee === 'no' ? 'free' : null, availability: 'unverified' }]
  }).sort((a, b) => a.distance_meters - b.distance_meters || a.url.localeCompare(b.url))

  const parking = elements ? collect(nearbyMappedParking(point, elements, parkingRadius), parkingRadius) : []
  const stays = collect(lodging ?? [], lodgingRadius)
  return { parking, stays }
}
