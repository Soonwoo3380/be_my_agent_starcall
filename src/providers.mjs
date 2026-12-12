import {observationWalk, nearbyWalkObservation, observationWalkCoverage, mappedParkingAt, mappedPublicViewApproach} from './observation-walk.mjs'
import {regionalData,nearbyFacilityAccess} from './regional-data.mjs'
import {forecastPlanLifetimeMs} from '../core/observation-window.ts'
import { localLighting } from './local-light.mjs'
import { createKakaoMaps, kakaoLocalUrl, kakaoRoutingUrl } from './kakao-maps.mjs'
import { haversineMeters, loadCandidates } from '../core/discovery.ts'
import { nearbyName, observationAmenities, observationSpace } from '../core/observation-space.ts'
import { loadNightlights, locationResponses, providers, providerUrl, readLatestNightlights, requestJson } from '../core/data-client.ts'
import { observingFacilities } from '../core/observing-facilities.ts'
import { readLandBoundary, readLodging, readSnapshot } from './osm-snapshot.mjs'
import { observingNaturalSpots } from '../core/observing-natural-spots.ts'
import publishedNightRoutes from '../data/published-night-routes.json' with { type: 'json' }
import nakedEyeSites from '../data/naked-eye-sites.json' with { type: 'json' }
import parkingObservationSites from '../data/parking-observation-sites.json' with { type: 'json' }
import publicObservationSites from '../data/public-observation-sites.json' with { type: 'json' }
import { createParkingRegions, createParkingRoadAreas, indexParkingSnapshot, originParkingRegionIds, parkingRegionId, sameSiteView } from './parking-regions.mjs'
import { areaContains, observationAreaBoundary } from './observation-areas.mjs'
import { attireWeatherFields, baseForecastDays, extendedForecastDays, recheckForecastDays, weatherFields } from './observation-horizon.mjs'

export { weatherFields }
export const airFields = { pm2_5: 'μg/m³', pm10: 'μg/m³' }
export const hourMs = 3_600_000
export const placeProviderErrors = new Set(['provider-unavailable', 'search-unavailable', 'rate-limit', 'geocoding-unavailable',
  'kakao-key-missing', 'kakao-auth'])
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
const observationPointKey = ({ lat, lng }) => `${lat.toFixed(6)},${lng.toFixed(6)}`
const viewpointEvidence = new Map(publicObservationSites.map(point => [observationPointKey(point), point]))
const genericViewpointNames = new Set(['전망대', '전망데크', '전망바위', '데크전망대', '조망점', 'viewpoint', 'lookout'])
const namedViewpoint = /전망(?:대|데크|바위|쉼터|광장|지점)|조망(?:대|점|지점)|별\s*관측|\b(?:viewpoint|lookout|observation deck)\b/i
const genericParkingNames = new Set(['주차장', '지도등록주차장', '공영주차장', '공용주차장', '무료주차장', '유료주차장'])
const regionalRailSuffix = /^(?:고속철도|공항철도|경부선|호남선|경전선|전라선|장항선|중앙선|태백선|영동선|동해선|경춘선|충북선|경북선|경의선|서해선|(?:서울|부산|대구|인천|광주|대전)?\d+호선)$/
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
const stationRoad = result => /^(.+\s\S+(?:로|길))\s+\d+(?:-\d+)?$/.exec(shortAddress(result.address))?.[1]
const namedSites = [
  ...observingFacilities.map(p => ({ name: p.name, lat: p.lat, lng: p.lng, address: p.address, url: p.url })),
  ...observingNaturalSpots.map(p => ({ name: p.name, lat: p.observation.lat, lng: p.observation.lng,
    address: p.address, url: p.observation.osmUrl })),
]

export function createProviders({ env = process.env, clock = Date.now, snapshotLoader = readSnapshot,
  boundaryLoader = readLandBoundary, lodgingLoader = readLodging } = {}) {
  const kakao = createKakaoMaps(env, clock)
  const parkingAreasByBoundary = new WeakMap()
  const parkingIndexesBySnapshot = new WeakMap()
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
    const internationalAirport = q.endsWith('공항') && !q.endsWith('국제공항') ? candidates.filter(p =>
      p.kind === 'keyword' && norm(p.name) === q.replace(/공항$/, '국제공항')) : []
    const [firstWord, ...rest] = shortAddress(query).split(/\s+/)
    const qualifier = rest.length && regions.has(firstWord) ? firstWord : null
    const station = qualifier ? norm(rest.join(' ')) : q
    const railway = candidates.filter(p => station.endsWith('역') && p.kind === 'keyword' &&
      (!qualifier || shortAddress(p.address).startsWith(qualifier + ' ')) && norm(p.name).startsWith(station) &&
      (norm(p.name) === station || regionalRailSuffix.test(norm(p.name).slice(station.length))))
    const stationApproach = stationRoad(railway[0] ?? { address: '' })
    const sharedStation = railway.length < 2 || stationApproach && railway.every(p =>
      stationRoad(p) === stationApproach && haversineMeters(p, railway[0]) <= 300)
    const matches = exact.length ? exact : highSpeed.length ? highSpeed : internationalAirport.length ? internationalAirport :
      railway.length && sharedStation ? railway : candidates.length === 1 && norm(candidates[0].name).includes(q) ? candidates : []
    if (!matches.length || matches.some(p => haversineMeters(p, matches[0]) > 1000)) {
      return { unresolved: true, query: location, reason: !matches.length && failure ? failure :
        candidates.length > 0 ? 'ambiguous-location' : 'location-not-found',
        alternatives: (railway.length ? railway : candidates).slice(0, 4).map(({ name, address }) => ({ name, address })) }
    }
    const { name, lat, lng, address, source: provider } = matches[0]
    return { lat, lng, name: region ? `${region} (${isDaegu ? '동인청사' : name} 대표 좌표)` : name, address,
      source: { provider, data_type: 'geocoded_coordinate', url: kakaoLocalUrl, retrieved_at: new Date(clock()).toISOString(),
        representative_region: region ?? null,
        ...(matches === railway && railway.length > 1 && { representative_station: true }),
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

  async function route(origin, destination, signal, { fastest = false, includeStraightLine = true } = {}) {
    const geometry = includeStraightLine ? { straight_line_meters: Math.round(haversineMeters(origin, destination)) } : {}
    try {
      const { distance, duration, priority, endpoint, retrievedAt, requestId } = await kakao.drive(origin, destination, signal, fastest)
      return { status: 'route_found', ...geometry, distance_meters: distance,
        duration_seconds: duration, option: priority, ...(fastest && endpoint ? { road_endpoint: endpoint } : {}),
        source: source('routing', { retrieved_at: retrievedAt, request_id: requestId, valid_for_future_departure: false }) }
    } catch (error) {
      signal.throwIfAborted()
      return { status: 'unavailable', reason: error.reason ?? 'routing-unavailable',
        ...(Number.isInteger(error.routeResultCode) && { route_result_code: error.routeResultCode }),
        ...geometry, distance_meters: null, duration_seconds: null, source: source('routing') }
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

  async function confirmKakaoParking(point, signal, geometry = mappedParkingAt(point, clock()), documentedRegistration) {
    signal.throwIfAborted()
    if (!geometry?.accessible || !geometry.bounds) return { status: 'unavailable', reason: 'parking-geometry-unavailable' }

    let lookup
    try {
      lookup = await kakao.parkingPlaces(geometry.bounds, signal)
    } catch (error) {
      signal.throwIfAborted()
      return { status: 'unavailable', reason: error.reason ?? 'kakao-parking-unavailable' }
    }
    const name = norm(point.name)
    const exactName = place => name.length > 0 && !genericParkingNames.has(name) && norm(place.name) === name
    const inside = lookup.places.filter(geometry.contains)
    const namedInside = inside.filter(exactName)
    const matches = new Map((namedInside.length ? namedInside : inside).map(place => [place.id, place]))
    if (documentedRegistration) {
      const inLot = matches.get(documentedRegistration.id)
      if (inLot && exactName(inLot)) return { status: 'verified', place: inLot }
      try {
        // Public documentation ties this lot to a specific Kakao registration.
        // A pin outside OSM still needs an actual route ending inside the lot.
        const named = await kakao.parkingPlacesByName(point.name, signal)
        const registered = named.places.find(place => place.id === documentedRegistration.id && exactName(place) &&
          sameAddress(place.road_address, documentedRegistration.road_address))
        if (registered) {
          const { road_address, ...place } = registered
          return { status: 'verified', place }
        }
        return named.complete && lookup.complete ? { status: 'unlisted' } :
          { status: 'unavailable', reason: 'kakao-parking-lookup-incomplete' }
      } catch (error) {
        signal.throwIfAborted()
        return { status: 'unavailable', reason: error.reason ?? 'kakao-parking-unavailable' }
      }
    }
    if (matches.size === 1) return { status: 'verified', place: matches.values().next().value }
    if (matches.size > 1) return { status: 'unavailable', reason: 'kakao-parking-ambiguous' }
    return lookup.complete ? { status: 'unlisted' } : { status: 'unavailable', reason: 'kakao-parking-lookup-incomplete' }
  }

  async function focusedWeather(point, forecastDays, signal, fields) {
    try {
      const [series] = await forecast([point], providers.weather, fields, signal, forecastDays)
      return series
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  return {
    resolve, conditions, forecasts, regionalData, route, space, amenities, localLighting,
    cloudForecast: (point, days, signal) => focusedWeather(point, days, signal, { cloud_cover: '%' }),
    cloudPrecipitationForecast: (point, days, signal) => focusedWeather(point, days, signal,
      { cloud_cover: '%', precipitation_probability: '%' }),
    observationWalk, nearbyWalkObservation, observationWalkCoverage,
    parkingGeometry: mappedParkingAt, confirmKakaoParking,
    async parkingRegions(origin, signal, { searchArea } = {}) {
      const boundary = await boundaryLoader().catch(() => null)
      signal.throwIfAborted()
      if (!boundary) return []
      if (!parkingAreasByBoundary.has(boundary)) parkingAreasByBoundary.set(boundary, createParkingRoadAreas(boundary))
      const areas = parkingAreasByBoundary.get(boundary)
      const area = searchArea ? `administrative:${searchArea.id}` : areas.roadArea(origin)
      if (!areas.regions.has(area)) {
        const extent = searchArea ? observationAreaBoundary(searchArea, boundary) : areas.boundaryFor(area)
        const includesParking = searchArea ? point => areaContains(extent, point) : point => areas.roadArea(point) === area
        const labels = namedSites.map(site => ({ ...site, area: site.address.split(/\s+/).slice(0, 2).join(' ') }))
        const cells = createParkingRegions(extent, labels.filter(includesParking),
          parkingObservationSites.filter(site => includesParking(site.parking)))
        for (const region of cells.values()) region.includesParking = includesParking
        areas.regions.set(area, cells)
      }
      const cells = areas.regions.get(area)
      const originId = origin && parkingRegionId(origin)
      const originRegion = cells.get(originId)
      const originIds = origin ? originParkingRegionIds(origin) : new Set()
      const regions = [...cells.values()].filter(region => region.id !== originId)
      if (originRegion) regions.unshift(originRegion)
      return regions.map(region => ({
        ...region,
        origin_area: originIds.has(region.id),
      }))
    },
    async parkingRegionForecasts(points, forecastDays, signal) {
      try {
        const rows = await forecast(points, providers.weather, weatherFields, signal, forecastDays)
        return rows.map(value => ({ weather: { value } }))
      } catch (error) {
        signal.throwIfAborted()
        return []
      }
    },
    async parkingCandidatesInRegion(region, signal, {
      includePublic = false, searchArea, regionalOnly = Boolean(searchArea), lookupLiveViewpoints = true,
    } = {}) {
      const snapshot = await snapshotLoader().catch(() => null)
      signal.throwIfAborted()
      const published = region.publishedParking ??
        parkingObservationSites.filter(({ parking }) => parkingRegionId(parking) === region.id)
      const byParking = new Map(published.map(row => [row.parking.url, row]))
      if (!snapshot) return { candidates: [...byParking.values()], publicCandidates: [], incomplete: true, available: false }
      const live = includePublic && lookupLiveViewpoints && region.bounds && kakao.observationViewpoints
        ? await kakao.observationViewpoints(region.bounds, signal).catch(() => {
          signal.throwIfAborted()
          return { places: [], unavailable: true }
        }) : null
      signal.throwIfAborted()
      if (!parkingIndexesBySnapshot.has(snapshot)) parkingIndexesBySnapshot.set(snapshot, indexParkingSnapshot(snapshot))
      const { lots, views, publicViews } = parkingIndexesBySnapshot.get(snapshot)
      const at = clock()
      for (const parking of lots.get(region.id) ?? []) {
        if (byParking.has(parking.url) || region.includesParking && !region.includesParking(parking)) continue
        const geometry = mappedParkingAt(parking, at)
        byParking.set(parking.url, { parking, site: sameSiteView(geometry, views), geometry })
      }
      const publicCandidates = includePublic ? (publicViews.get(region.id) ?? []).flatMap(view => {
        const point = view.publicView
        if (region.includesParking && !region.includesParking(point)) return []
        const proof = viewpointEvidence.get(observationPointKey(point))
        if (!proof && !view.site.access && genericViewpointNames.has(norm(point.name))) return []
        const name = proof?.name ?? point.name
        // Use the live listing to corroborate the place. Retain independent map coordinates for weather and routing.
        const liveMatch = live?.places.some(place => norm(name) === norm(place.name) && haversineMeters(point, place) <= 80)
        if (!proof && !view.site.access && !liveMatch && !namedViewpoint.test(name)) return []
        const candidate = proof ? {
          publicView: { ...point, id: `public:${proof.id}`, name, url: proof.source },
          site: { ...view.site, source: proof.source, access: { source: proof.hours_source ?? proof.source, hours: proof.hours } },
          approach: proof.approach, ...(proof.closure && { closure: proof.closure }),
        } : view
        const mappedApproach = !regionalOnly && !candidate.approach && mappedPublicViewApproach(candidate.publicView, at)
        return [{ ...candidate, ...mappedApproach, ...(liveMatch && { liveMatch: true }) }]
      }) : []
      return { candidates: [...byParking.values()], publicCandidates, incomplete: false, available: true,
        ...(live && { liveViewpoints: { checked: !live.unavailable, complete: live.complete,
          matched: publicCandidates.filter(candidate => candidate.liveMatch).length } }) }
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
