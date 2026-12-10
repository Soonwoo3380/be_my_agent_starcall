import {observationWalk, nearbyWalkObservation, observationWalkCoverage, mappedParkingAt} from './observation-walk.mjs'
import {regionalData,nearbyFacilityAccess} from './regional-data.mjs'
import {forecastPlanLifetimeMs} from '../core/observation-window.ts'
import { localLighting } from './local-light.mjs'
import { createKakaoMaps, kakaoLocalUrl, kakaoRoutingUrl } from './kakao-maps.mjs'
import { haversineMeters, loadCandidates } from '../core/discovery.ts'
import { mappedParkingBetween, nearbyName, observationAmenities, observationSpace } from '../core/observation-space.ts'
import { loadNightlights, locationResponses, providers, providerUrl, readLatestNightlights, requestJson } from '../core/data-client.ts'
import { observingFacilities } from '../core/observing-facilities.ts'
import { readLandBoundary, readLodging, readSnapshot } from './osm-snapshot.mjs'
import { observingNaturalSpots } from '../core/observing-natural-spots.ts'
import publishedNightRoutes from '../data/published-night-routes.json' with { type: 'json' }
import nakedEyeSites from '../data/naked-eye-sites.json' with { type: 'json' }
import parkingObservationSites from '../data/parking-observation-sites.json' with { type: 'json' }
import viewpointHours from '../data/parking-viewpoint-hours.json' with { type: 'json' }
import { mappedDailyAccess } from './parking-observation.mjs'
import { attireWeatherFields, baseForecastDays, extendedForecastDays, recheckForecastDays, weatherFields } from './observation-horizon.mjs'

export { weatherFields }
export const airFields = { pm2_5: 'μg/m³', pm10: 'μg/m³' }
export const hourMs = 3_600_000
// Korea uses the CAMS global composition product, whose forecast is five days.
const globalAirForecastDays = 5
const immutableSources = {
  weather: { provider: 'Open-Meteo Forecast', data_type: 'forecast', url: 'https://open-meteo.com/en/docs' },
  air: { provider: 'Open-Meteo/CAMS', data_type: 'forecast', url: 'https://open-meteo.com/en/docs/air-quality-api' },
  nightlight: { provider: 'VIIRS/Esri Nighttime Lights', data_type: 'monthly_satellite_measurement',
    url: 'https://di-lawimagery1.img.arcgis.com/arcgis/rest/services/NighttimeLightsMDNB/ImageServer' },
  astronomy: { provider: 'Astronomy Engine', data_type: 'calculation', url: 'https://github.com/cosinekitty/astronomy' },
  discovery: { provider: 'Geofabrik / © OpenStreetMap contributors', data_type: 'map_registration', url: 'https://www.openstreetmap.org/copyright' },
  routing: { provider: 'Kakao Mobility Directions', data_type: 'route_estimate', url: kakaoRoutingUrl },
}

export function source(key, details = {}) {
  return { ...immutableSources[key], ...details }
}

async function forecast(points, provider, fields, signal, forecastDays, optionalFields = {}) {
  const url = providerUrl(provider)
  url.search = new URLSearchParams({
    latitude: points.map(p => p.lat).join(','), longitude: points.map(p => p.lng).join(','),
    hourly: [...Object.keys(fields), ...Object.keys(optionalFields)].join(','), timezone: 'Asia/Seoul', forecast_days: String(forecastDays),
  }).toString()
  const data = locationResponses(await requestJson(url, { signal }, 10_000), points.length)
  return data.map(item => {
    const hourly = item?.hourly
    const validSeries = ([key, unit]) => item.hourly_units?.[key] === unit && Array.isArray(hourly[key]) &&
      hourly[key].length === hourly.time.length && hourly[key].every(value => value === null || Number.isFinite(value))
    if (item?.timezone !== 'Asia/Seoul' || !Array.isArray(hourly?.time) || !hourly.time.length ||
      !hourly.time.every(t => typeof t === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(t) &&
        Number.isFinite(Date.parse(t + '+09:00'))) ||
      hourly.time.some((t, i) => i && Date.parse(t + '+09:00') - Date.parse(hourly.time[i - 1] + '+09:00') !== hourMs) ||
      !Object.entries(fields).every(validSeries)) return null
    const validated = { ...hourly }
    for (const field of Object.entries(optionalFields)) {
      if (!validSeries(field)) delete validated[field[0]]
    }
    return validated
  })
}

const norm = value => value.normalize('NFKC').toLowerCase().replace(/[\s()·.,-]/g, '')
const genericParkingNames = new Set(['주차장', '지도등록주차장', '공영주차장', '공용주차장', '무료주차장', '유료주차장'])
const sameNameParkingToleranceMeters = 20
const regionalRailSuffix = /^(?:경부선|호남선|경전선|전라선|장항선|중앙선|태백선|영동선|동해선|경춘선|충북선|경북선|경의선|서해선)$/
const regions = new Map(Object.entries({
  서울: '서울특별시', 부산: '부산광역시', 대구: '대구광역시', 인천: '인천광역시',
  광주: '광주광역시', 대전: '대전광역시', 울산: '울산광역시', 세종: '세종특별자치시',
}))
const daeguAliases = new Set(['대구광역시 동인청사', '대구광역시청 동인청사', '대구광역시 (동인청사 대표 좌표)'].map(norm))
const shortAddress = value => value.trim().replace(/^(서울|부산|대구|인천|광주|대전|울산|세종)(?:특별자치시|특별시|광역시)(?=\s)/, '$1')
const sameAddress = (address, query) => {
  const full = shortAddress(address), requested = shortAddress(query)
  return norm(full) === norm(requested) || full.endsWith(' ' + requested)
}
const namedSites = [
  ...observingFacilities.map(p => ({ name: p.name, lat: p.lat, lng: p.lng, address: p.address, url: p.url })),
  ...observingNaturalSpots.map(p => ({ name: p.name, lat: p.observation.lat, lng: p.observation.lng,
    address: p.address, url: p.observation.osmUrl })),
]

export function createProviders({ env = process.env, clock = Date.now, snapshotLoader = readSnapshot,
  boundaryLoader = readLandBoundary, lodgingLoader = readLodging } = {}) {
  const kakao = createKakaoMaps(env, clock)
  async function resolve(location, signal) {
    if (typeof location !== 'string') return {
      ...location, name: location.label ?? '입력 좌표', source: { data_type: 'user_input' },
    }
    const key = norm(location)
    const catalogue = namedSites.find(p => norm(p.name) === key)
    if (catalogue) return { lat: catalogue.lat, lng: catalogue.lng, name: catalogue.name, address: catalogue.address,
      source: { data_type: 'catalogue_coordinate', url: catalogue.url } }
    // An administrative region uses its city hall only as a representative point.
    const region = daeguAliases.has(key) ? '대구광역시' :
      regions.get(key) ?? [...regions.values()].find(x => norm(x) === key)
    const query = region === '대구광역시' ? '대구광역시 중구 공평로 88' :
      region ? key.replace(/(?:특별자치시|특별시|광역시)$/, '') + '시청' : location
    const isDaegu = region === '대구광역시'
    const searchKinds = isDaegu ? ['address'] : ['address', 'keyword']
    const lookups = await Promise.allSettled(searchKinds.map(kind => kakao.places(query, kind, signal)))
    signal.throwIfAborted()
    const candidates = lookups.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    const failure = lookups.find(result => result.status === 'rejected')?.reason?.reason
    const q = norm(query)
    const exact = candidates.filter(p => p.kind === 'address'
      ? sameAddress(p.name, query) || sameAddress(p.address, query) : norm(p.name) === q)
    const highSpeed = candidates.filter(p => key.endsWith('역') && norm(p.name) === key + '고속철도')
    const railway = candidates.filter(p => key.endsWith('역') && norm(p.name).startsWith(key) &&
      regionalRailSuffix.test(norm(p.name).slice(key.length)))
    const matches = exact.length ? exact : highSpeed.length ? highSpeed :
      railway.length ? railway : candidates.length === 1 && norm(candidates[0].name).includes(q) ? candidates : []
    if (!matches.length || matches.some(p => haversineMeters(p, matches[0]) > 1000)) {
      return { unresolved: true, query: location, reason: !matches.length && failure ? failure :
        candidates.length > 0 ? 'ambiguous-location' : 'location-not-found',
      alternatives: candidates.slice(0, 4).map(({ name, address }) => ({ name, address })) }
    }
    const { name, lat, lng, address, source: provider } = matches[0]
    return { lat, lng, name: region ? `${region} (${isDaegu ? '동인청사' : name} 대표 좌표)` : name, address,
      source: { provider, data_type: 'geocoded_coordinate', url: kakaoLocalUrl, retrieved_at: new Date(clock()).toISOString(),
        representative_region: region ?? null,
        ...(isDaegu ? { reference: 'https://info.daegu.go.kr/images/1724047465_92695/1403.pdf#page=22' } : {}) } }
  }

  // Cache successful provider batches for the same short lifetime as an observing plan.
  // Aborted requests and missing hourly rows are never shared across callers.
  const forecastCache = new Map()
  async function forecasts(points, signal, { forecastDays = baseForecastDays, includeAttire = false } = {}) {
    if (![baseForecastDays, extendedForecastDays, recheckForecastDays].includes(forecastDays)) {
      throw new RangeError('관측 예보 기간은 4일, 7일 또는 14일이어야 합니다.')
    }
    const now = clock()
    const day = new Date(now + 9 * hourMs).toISOString().slice(0, 10)
    const key = `${day}:${forecastDays}:${includeAttire}:` + points.map(p => p.lat + ',' + p.lng).join(';')
    signal.throwIfAborted()
    const cached = forecastCache.get(key)
    if (cached && now >= cached.at && now - cached.at < forecastPlanLifetimeMs) return cached.rows
    const airDays = Math.min(forecastDays, globalAirForecastDays)
    const weather = forecast(points, providers.weather, weatherFields, signal, forecastDays,
      includeAttire ? attireWeatherFields : undefined).catch(error => {
      if (!includeAttire || error.status !== 400 || signal.aborted) throw error
      return forecast(points, providers.weather, weatherFields, signal, forecastDays)
    })
    const settled = await Promise.allSettled([
      weather,
      forecast(points, providers.air, airFields, signal, airDays),
    ])
    signal.throwIfAborted()
    const at = clock(), retrievedAt = new Date(at).toISOString()
    const rows = points.map((_, i) => Object.fromEntries(settled.map((result, k) => {
      const value = result.status === 'fulfilled' ? result.value[i] : null
      return [k === 0 ? 'weather' : 'air', { value: value ?? null, retrievedAt: result.status === 'fulfilled' ? retrievedAt : null,
        status: value ? 'available' : result.status === 'rejected' ? 'provider_unavailable' : 'no_valid_data' }]
    })))
    if (rows.every(row => row.weather.value?.time.length === forecastDays * 24 && row.air.value?.time.length === airDays * 24)) {
      forecastCache.set(key, { at, rows })
      while (forecastCache.size > 64) forecastCache.delete(forecastCache.keys().next().value)
    }
    return rows
  }

  async function conditions(points, signal, screenedLights, { forecastRows, ...forecastOptions } = {}) {
    if (!points.length) return []
    const [rows, regional, lights] = await Promise.all([
      forecastRows ?? forecasts(points, signal, forecastOptions), regionalData(points, clock()),
      screenedLights ?? loadNightlights(points, signal).then(values => values.map(value => ({
        value, status: value ? 'available' : 'no_valid_data' }))).catch(() => points.map(() => ({ value: null, status: 'provider_unavailable' }))),
    ])
    signal.throwIfAborted()
    return rows.map((row, i) => ({ ...row, regional: regional[i], nightlight: {
      ...lights[i], retrievedAt: lights[i]?.value?.retrievedAt ?? null } }))
  }

  async function route(origin, destination, signal, { fastest = false } = {}) {
    const straight = Math.round(haversineMeters(origin, destination))
    try {
      const { distance, duration, priority, endpoint, retrievedAt, requestId } = await kakao.drive(origin, destination, signal, fastest)
      return { status: 'route_found', straight_line_meters: straight, distance_meters: distance,
        duration_seconds: duration, option: priority, ...(fastest && endpoint ? { road_endpoint: endpoint } : {}),
        source: source('routing', { retrieved_at: retrievedAt, request_id: requestId, valid_for_future_departure: false }) }
    } catch (error) {
      signal.throwIfAborted()
      return { status: 'unavailable', reason: error.reason ?? 'routing-unavailable',
        straight_line_meters: straight, distance_meters: null, duration_seconds: null, source: source('routing') }
    }
  }

  const snapshotSource = snapshot => source('discovery', { status: snapshot ? 'available_snapshot' : 'unavailable',
    read_at: snapshot ? new Date(clock()).toISOString() : null, osm_base_at: snapshot?.osm_base ?? null,
    snapshot_url: snapshot?.source_url ?? null, license: snapshot?.license ?? null })

  async function space(origin, radius, signal) {
    const [snapshot, boundary] = await Promise.all([snapshotLoader().catch(() => null), boundaryLoader().catch(() => null)])
    signal.throwIfAborted()
    return { ...observationSpace(origin, radius, boundary, snapshot?.elements ?? null),
      sources: { osm: snapshotSource(snapshot), land: { provider: boundary?.provider ?? 'Natural Earth',
        version: boundary?.version ?? null, url: boundary?.source_url ?? null, status: boundary ? 'available' : 'unavailable' } } }
  }

  async function amenities(point, includeLodging, signal, parkingRadius = 500, lodgingRadius = 5000) {
    const [snapshot, lodging] = await Promise.all([snapshotLoader().catch(() => null),
      includeLodging ? lodgingLoader().catch(() => null) : null])
    signal.throwIfAborted()
    const rows = observationAmenities(point, snapshot?.elements ?? null, lodging?.elements ?? null, parkingRadius, lodgingRadius)
    return { parking: { status: snapshot ? 'looked_up' : 'unavailable', radius_meters: parkingRadius,
      source: snapshotSource(snapshot), places: rows.parking },
      lodging: includeLodging ? { status: lodging ? 'looked_up' : 'unavailable', radius_meters: lodgingRadius,
        source: snapshotSource(lodging), places: rows.stays.slice(0, 5) } : { status: 'not_requested' } }
  }

  async function confirmKakaoParking(point, signal, geometry = mappedParkingAt(point, clock())) {
    signal.throwIfAborted()
    if (!geometry?.accessible) return { status: 'unavailable', reason: 'parking-geometry-unavailable' }

    let lookup
    try {
      lookup = await kakao.parkingPlaces(point, signal)
    } catch (error) {
      signal.throwIfAborted()
      return { status: 'unavailable', reason: error.reason ?? 'kakao-parking-unavailable' }
    }
    const name = norm(point.name)
    const exactName = place => name.length > 0 && !genericParkingNames.has(name) && norm(place.name) === name
    const inside = lookup.places.filter(geometry.contains)
    const namedInside = inside.filter(exactName)
    // Some map pins are near an entrance just outside the OSM boundary.
    const nearby = inside.length ? inside : lookup.places.filter(place =>
      exactName(place) && haversineMeters(point, place) <= sameNameParkingToleranceMeters)
    const matches = new Map((namedInside.length ? namedInside : nearby).map(place => [place.id, place]))
    if (matches.size === 1) return { status: 'verified', place: matches.values().next().value }
    if (matches.size > 1) return { status: 'unavailable', reason: 'kakao-parking-ambiguous' }
    return lookup.complete ? { status: 'unlisted' } : { status: 'unavailable', reason: 'kakao-parking-lookup-incomplete' }
  }

  return {
    resolve, conditions, forecasts, regionalData, route, space, amenities, localLighting,
    observationWalk, nearbyWalkObservation, observationWalkCoverage,
    parkingGeometry: mappedParkingAt, confirmKakaoParking,
    async parkingRegionForecasts(points, forecastDays, signal) {
      try {
        const rows = await forecast(points, providers.weather, weatherFields, signal, forecastDays)
        return rows.map(value => ({ weather: { value } }))
      } catch (error) {
        signal.throwIfAborted()
        return []
      }
    },
    async parkingCandidates(origin, radius, innerRadius, signal) {
      const snapshot = await snapshotLoader().catch(() => null)
      signal.throwIfAborted()
      const named = loadCandidates(origin, radius, snapshot?.elements ?? null,
        { requireMappedParking: true, innerRadiusMeters: innerRadius, byParkingDistance: true })
      const inRing = parking => {
        const distance = haversineMeters(origin, parking)
        return distance <= radius && (innerRadius === 0 || distance > innerRadius)
      }
      const published = parkingObservationSites.filter(row => inRing(row.parking))
      const publishedIds = new Set(published.map(row => row.parking.url))
      const byParking = new Map(published.map(row => [row.parking.url, row]))
      const mapDate = new Date(Date.parse(viewpointHours.osm_base) + 9 * hourMs).toISOString().slice(0, 10)
      const publicAccess = ['yes', 'public', 'designated', 'permissive']
      for (const place of named.candidates) {
        const parking = place.vehicleDestination
        const existing = byParking.get(parking.url)
        if (!parking.url || !inRing(parking) || publishedIds.has(parking.url) || existing?.site?.access) continue
        const point = place.observationCoordinates
        const id = place.osmUrl.slice('https://www.openstreetmap.org/'.length)
        const tags = snapshot?.osm_base === viewpointHours.osm_base ? viewpointHours.viewpoints[id] : null
        const publicOutdoorView = tags && [tags.access, tags.foot].every(value => !value || publicAccess.includes(value)) &&
          !tags.conditional && (!tags['access:night'] || tags['access:night'] === 'yes') &&
          [tags.seasonal, tags.locked, tags.indoor, tags.covered, tags.building].every(value => !value || value === 'no')
        const view = place.outdoorView && publicOutdoorView && mappedParkingAt(parking, clock())?.contains(point)
        const access = view ? mappedDailyAccess(place.osmUrl, tags.opening_hours, mapDate) : null
        const site = view ? { same_site: true, source: place.osmUrl,
          ...(access ? { access } : !tags.opening_hours ? { map_point: point } : {}) } : null
        if (!existing?.site || access) byParking.set(parking.url, { parking, site })
      }
      for (const parking of mappedParkingBetween(origin, snapshot?.elements ?? [], radius, innerRadius)) {
        if (!byParking.has(parking.url)) byParking.set(parking.url, { parking })
      }
      return { candidates: [...byParking.values()], incomplete: named.inRangeCount > named.candidates.length,
        available: Boolean(snapshot) }
    },
    nakedEyeEvidence(point) {
      return nakedEyeSites.find(({ observationCoordinates: site }) =>
        site.lat.toFixed(6) === point.lat.toFixed(6) && site.lng.toFixed(6) === point.lng.toFixed(6))
    },
    nightAccessCandidates(origin, radius, at) {
      return publishedNightRoutes.filter(site => at >= Date.parse(`${site.checkedDateKst}T00:00:00+09:00`) &&
        haversineMeters(origin, site.observationCoordinates) <= radius)
    },
    async nearbyName(point, signal) {
      const snapshot = await snapshotLoader().catch(() => null)
      signal.throwIfAborted()
      const site=nearbyName(point,snapshot?.elements??[])
      return site ? {...site,published_day_access:nearbyFacilityAccess(site.url)} : null
    },
    screenLight: async (points, signal, at = clock()) => {
      try { return await readLatestNightlights(points, signal, at) }
      catch (error) {
        if (signal.aborted) throw error
        return points.map(() => ({ status: 'provider_unavailable', reason: 'monthly_catalogue_failed', value: null }))
      }
    }, discover: async (origin, radiusMeters, options, signal) => {
      const snapshot = await snapshotLoader().catch(() => null)
      signal.throwIfAborted()
      return { ...loadCandidates(origin, radiusMeters, snapshot?.elements ?? null, options),
        osmBase: snapshot?.osm_base ?? null, snapshotUrl: snapshot?.source_url ?? null,
        license: snapshot?.license ?? null, retrievedAt: snapshot ? new Date(clock()).toISOString() : null }
    },
  }
}
