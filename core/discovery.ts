// Discovery, parking pairing and shortlist adapted from the original web/src/star-call.ts.
import { observingFacilities } from './observing-facilities.ts'
import { observingNaturalSpots } from './observing-natural-spots.ts'

export type Coordinates = { lat: number; lng: number }
export type VehicleDestination = Coordinates & { name: string; kind: 'parking' | 'facility'; url?: string }
type Candidate = {
  name: string; kind: string; lat: number; lng: number; osmUrl: string; sourceLabel: string; address?: string; sourceNote: string
  sourceLinks?: { label: string; url: string }[]; parkingName: string; parkingDistanceMeters: number | null; parkingFee: string | null
  parkingAccess: string; observationCoordinates: Coordinates; vehicleDestination: VehicleDestination
  directDistanceMeters: number; facility: boolean; catalogue: boolean
  outdoorView?: boolean
}
export type OsmElement = { type: 'node' | 'way' | 'relation'; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }
type Place = Coordinates & { element: OsmElement; tags: Record<string, string> }
const restricted = new Set(['private', 'no', 'customers', 'permit', 'agricultural', 'forestry'])
// Keep the closest eight, then share the remaining budget across place types.
// This is bounded discovery, never an exhaustive claim about all nearby land.
function discoveryShortlist(candidates: Candidate[], limit = 16): Candidate[] {
  const curated = candidates.filter(c => c.catalogue)
  const mapped = candidates.filter(c => !c.catalogue)
  const selected = mapped.slice(0, 8)
  const groups = new Map<string, Candidate[]>()
  for (const candidate of mapped.slice(8)) {
    const group = groups.get(candidate.kind) ?? []
    group.push(candidate); groups.set(candidate.kind, group)
  }
  while (selected.length < limit && groups.size) {
    for (const [kind, group] of groups) {
      if (selected.length >= limit) break
      selected.push(group.shift()!)
      if (!group.length) groups.delete(kind)
    }
  }
  return [...curated, ...selected].sort((a, b) => a.directDistanceMeters - b.directDistanceMeters)
}
export function haversineMeters(a: Coordinates, b: Coordinates): number {
  const rad = (x: number) => x * Math.PI / 180
  const v = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2
  return 6371000 * 2 * Math.atan2(Math.sqrt(v), Math.sqrt(Math.max(0, 1 - v)))
}
export function observationKind(tags: Record<string, string>): string | null {
  if (tags.man_made === 'observatory' || /천문대|천문과학관/.test(tags['name:ko'] || tags.name || '')) return '천문 시설'
  if (tags.natural === 'peak' || tags.highway === 'trailhead') return '산·등산로 주변'
  if (tags.tourism === 'viewpoint') return '전망 지점'
  if (tags.tourism === 'camp_site') return '야영장'
  if (tags.natural === 'beach') return '해변'
  if ((tags['name:ko'] || tags.name) && ['park', 'recreation_ground'].includes(tags.leisure)) return '공원·야외 쉼터'
  return null
}
const nameOf = (p: Place, fallback: string) => p.tags['name:ko'] || p.tags.name || fallback

const parkingGridDegrees = 0.005
const gridCell = (coordinate: number) => Math.floor(coordinate / parkingGridDegrees)

function offlineCandidates(origin: Coordinates): Candidate[] {
  // Do not offer a ferry-dependent mainland destination to an island origin.
  const jeju = origin.lat < 34 && origin.lng < 127.2
  return observingFacilities.filter(p => (p.lat < 34) === jeju).map(p => {
    const observationCoordinates = { lat: p.lat, lng: p.lng }
    const distance = haversineMeters(origin, p)
    return {
      name: p.name, kind: '천문 시설', lat: p.lat, lng: p.lng, osmUrl: p.url,
      observationCoordinates,
      vehicleDestination: { ...observationCoordinates, name: `${p.name} · 시설 대표 위치`, kind: 'facility' },
      sourceLabel: '시설 운영 안내', sourceLinks: [{ label: '시설 자료', url: p.source }], address: p.address, sourceNote: `시설 대표 위치이며 주차장 입구 좌표는 미확인입니다. ${p.note}`,
      parkingName: p.parking, parkingDistanceMeters: null, parkingFee: null,
      facility: true, catalogue: true,
      parkingAccess: '등록 시설 안내 기준 · 야간 이용 확인 필요',
      directDistanceMeters: distance,
    }
  })
}
function naturalCandidates(origin: Coordinates): Candidate[] {
  const jeju = origin.lat < 34 && origin.lng < 127.2
  return observingNaturalSpots.filter(p => (p.observation.lat < 34) === jeju).flatMap(p => {
    const parkingDistance = haversineMeters(p.observation, p.parking)
    if (parkingDistance > 500) return []
    const observationCoordinates = { lat: p.observation.lat, lng: p.observation.lng }
    const distance = haversineMeters(origin, p.parking)
    return [{
      name: p.name, kind: p.kind, ...observationCoordinates, observationCoordinates,
      vehicleDestination: { lat: p.parking.lat, lng: p.parking.lng, name: `${p.name} · ${p.parking.name}`, kind: 'parking' as const,
        url: p.parking.osmUrl },
      osmUrl: p.observation.osmUrl, sourceLabel: '관측 위치 · © OpenStreetMap contributors',
      sourceLinks: [{ label: '주차 위치 · © OpenStreetMap contributors', url: p.parking.osmUrl }, ...p.sources],
      address: p.address,
      sourceNote: `자연 관측 후보 목록 · 자료 확인 ${p.checkedAt}. 좌표는 지도 등록 지점·영역 대표 위치이며 현장 측량이나 주차장 입구 좌표가 아닙니다. ${p.accessNote}`,
      parkingName: p.parking.name, parkingDistanceMeters: Math.round(parkingDistance), parkingFee: p.parking.fee,
      parkingAccess: '지도 등록 주차장 · 현재 야간 이용 확인 필요',
      directDistanceMeters: distance,
      facility: false, catalogue: true,
    }]
  })
}
function discover(elements: OsmElement[], origin: Coordinates, radius: number, count: (reason: string) => void): Candidate[] {
  // Bound the work before pairing places with parking. The extra 500 m
  // keeps parking at the edge of the search radius eligible for matching.
  const pad = radius + 500
  const latitudeRange = pad / 110_500
  const longitudeRange = pad / (110_500 * Math.cos((origin.lat + latitudeRange) * Math.PI / 180))
  const places: Place[] = elements.flatMap(element => {
    const lat = element.lat ?? element.center?.lat, lng = element.lon ?? element.center?.lon
    const tags = element.tags
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !tags || lat! < 33 || lat! > 38.7 || lng! < 124 || lng! > 132) { count("invalid-location"); return [] }
    if (Math.abs(lat! - origin.lat) > latitudeRange || Math.abs(lng! - origin.lng) > longitudeRange ||
      haversineMeters(origin, { lat: lat!, lng: lng! }) > pad) return []
    count('discovered-object')
    if ([tags.access, tags.motor_vehicle, tags.motorcar].some(v => restricted.has(v?.toLowerCase()))) { count("restricted-access"); return [] }
    if ((origin.lat < 34 && origin.lng < 127.2) !== (lat! < 34)) return []
    return [{ lat: lat!, lng: lng!, tags, element }]
  })
  const lots = places.filter(p => p.tags.amenity === 'parking' && p.tags.parking !== 'underground' && p.tags.parking !== 'multi-storey')
  const parkingGrid = new Map<string, { lot: Place; order: number }[]>()
  for (const [order, lot] of lots.entries()) {
    const key = `${gridCell(lot.lat)},${gridCell(lot.lng)}`
    const matches = parkingGrid.get(key) ?? []
    matches.push({ lot, order })
    parkingGrid.set(key, matches)
  }
  return places.flatMap(spot => {
    const kind = observationKind(spot.tags)
    if (!kind || spot.tags.amenity === 'parking' || (kind === '공원·야외 쉼터' &&
      haversineMeters(origin, spot) > Math.min(radius, 30_000))) return []
    if (kind === '공원·야외 쉼터' && (spot.tags.indoor === 'yes' || spot.tags.covered === 'yes' || spot.tags.building && spot.tags.building !== 'no')) {
      count('covered-observation'); return []
    }
    const searchLongitude = 500 / (110_500 * Math.cos((spot.lat + 0.01) * Math.PI / 180))
    let parking: { lot: Place; distance: number; order: number } | null = null
    for (let row = gridCell(spot.lat - 0.0046); row <= gridCell(spot.lat + 0.0046); row++) {
      for (let col = gridCell(spot.lng - searchLongitude); col <= gridCell(spot.lng + searchLongitude); col++) {
        for (const { lot, order } of parkingGrid.get(`${row},${col}`) ?? []) {
          if (Math.abs(lot.lat - spot.lat) > 0.0046 || Math.abs(lot.lng - spot.lng) > searchLongitude) continue
          const distance = haversineMeters(spot, lot)
          if (distance <= 500 && (!parking || distance < parking.distance || distance === parking.distance && order < parking.order)) {
            parking = { lot, distance, order }
          }
        }
      }
    }
    if (!parking) { count("no-nearby-parking"); return [] }
    const observationCoordinates = { lat: spot.lat, lng: spot.lng }
    const parkingName = nameOf(parking.lot, '주차장')
    const distance = haversineMeters(origin, parking.lot)
    return [{
      name: nameOf(spot, kind), kind, ...observationCoordinates, observationCoordinates,
      vehicleDestination: { lat: parking.lot.lat, lng: parking.lot.lng, name: `${nameOf(spot, kind)} · ${parkingName}`, kind: 'parking',
        url: `https://www.openstreetmap.org/${parking.lot.element.type}/${parking.lot.element.id}` },
      osmUrl: `https://www.openstreetmap.org/${spot.element.type}/${spot.element.id}`, sourceLabel: '© OpenStreetMap contributors',
      sourceNote: '관측 지점과 주차장은 지도 등록 지점·영역 대표 좌표입니다. 실제 개방된 하늘·주차장 입구·연결 보행로·야간 이용은 미확인입니다.',
      parkingName, parkingDistanceMeters: Math.round(parking.distance),
      parkingFee: parking.lot.tags.fee === 'yes' ? '유료 표기' : parking.lot.tags.fee === 'no' ? '무료 표기' : null,
      parkingAccess: '지도 등록 주차장 · 야간 이용 미확인',
      directDistanceMeters: distance,
      facility: kind === '천문 시설', catalogue: false,
      outdoorView: kind === '전망 지점' && spot.tags.indoor !== 'yes' && spot.tags.covered !== 'yes' &&
        (!spot.tags.building || spot.tags.building === 'no'),
    }]
  })
}


export function loadCandidates(
  origin: Coordinates, radiusMeters: number, elements: OsmElement[] | null,
  options: { kinds?: string[]; requireMappedParking?: boolean; innerRadiusMeters?: number; byParkingDistance?: boolean } = {},
) {
  const candidates = [...offlineCandidates(origin), ...naturalCandidates(origin)]
  const counts: Record<string, number> = {}
  const count = (reason: string) => { counts[reason] = (counts[reason] ?? 0) + 1 }
  if (elements) {
    const discovered = discover(elements, origin, radiusMeters, count)
    for (const candidate of discovered) {
      if (candidates.some(c => c.catalogue && c.osmUrl === candidate.osmUrl)) continue
      const index = candidates.findIndex(c => c.name === candidate.name && c.kind === candidate.kind && haversineMeters(c, candidate) < 700)
      if (index < 0) candidates.push(candidate)
      else if (candidates[index].vehicleDestination.kind === 'facility') {
        const old = candidates[index]
        candidates[index] = { ...candidate, address: old.address, catalogue: old.catalogue,
          sourceLinks: [{ label: old.sourceLabel, url: old.osmUrl }, ...(old.sourceLinks ?? [])],
          sourceNote: `${candidate.sourceNote} ${old.sourceNote}` }
      }
    }
  }
  const inRange = candidates.filter(c => {
    const distance = options.byParkingDistance || options.innerRadiusMeters === undefined ? c.directDistanceMeters :
      haversineMeters(origin, c.observationCoordinates)
    const inner = options.innerRadiusMeters ?? 0
    return distance <= radiusMeters && (inner === 0 && options.byParkingDistance || options.innerRadiusMeters === undefined || distance > inner) &&
      (!options.kinds || options.kinds.includes(c.kind)) &&
      (!options.requireMappedParking || c.vehicleDestination.kind === 'parking')
  })
    .sort((a, b) => a.directDistanceMeters - b.directDistanceMeters)
  const shortlist = discoveryShortlist(inRange)
  return { discovery: elements ? 'available_snapshot' : 'unavailable', counts, inRangeCount: inRange.length, candidates: shortlist }
}
