import { mapLimited } from '../core/data-client.ts'
import { haversineMeters } from '../core/discovery.ts'
import { inRing } from '../core/observation-space.ts'
import { observingEnvironment } from '../core/observing-environment.mjs'
import { arrivalForecast, moonConditionAt } from '../core/observation-window.ts'
import { kakaoDriveLink, kakaoMapLink, kakaoWalkLink } from './kakao-maps.mjs'
import { hourMs, source } from './providers.mjs'
import { skyTargets } from './sky-targets.mjs'
import { assessNakedEyeSite, moonlessObservationSlots } from './naked-eye-sky.mjs'
import { documentedObservationAccess, observationAccess, observationRoundTripTimes } from './observation-access.mjs'
import { baseForecastDays, extendedForecastDays, forecastLimitKst, observationForecastWindow, restoreBaseWeather,
  usableWeatherCoverage } from './observation-horizon.mjs'
import daeguCampusBoundary from '../data/knu-daegu-boundary.json' with { type: 'json' }

const koreaOffset = 9 * hourMs
const minimumSlotMs = 15 * 60_000
const maxPlanningMs = 45_000
const destinationLimit = 12
const routeLimit = 18
const extendedForecastRouteReserve = 6
const parkingRadius = 500
const nearbyRadii = [20_000, 40_000, 80_000]

// Bright-star recommendation policy. These forecast ranges are conservative
// product criteria, not a measurement or probability of ground visibility.
const clearSky = { maxCloud: 50, maxRainProbability: 30, minVisibility: 10_000 }
const formatTime = ms => new Date(ms + koreaOffset).toISOString().slice(0, 19) + '+09:00'
const observingNight = ms => formatTime(ms - 6 * hourMs).slice(0, 10)
const pointKey = p => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`
const inKorea = p => p.lat >= 33 && p.lat <= 38.7 && p.lng >= 124 && p.lng <= 132

// Only the unqualified campus shorthand is treated as a representative point.
// https://www.knu.ac.kr/wbbs/wbbs/contents/intro/map1_01_popup.jsp
const daeguCampus = /^경북대(?:학교)?(?: 대구캠퍼스)?(?: 근처)?$/

function poorWeather(weather) {
  return weather.weatherCode === 3 || weather.weatherCode >= 45 || weather.precipitation >= 0.1 ||
    weather.cloudCover > clearSky.maxCloud || weather.precipitationProbability > clearSky.maxRainProbability ||
    (weather.visibility !== null && weather.visibility < clearSky.minVisibility)
}

function observationSlots(start, end) {
  function slot(from, until) {
    const at = Math.floor((from + until) / 120_000) * 60_000
    return { from, until, at, night: observingNight(at) }
  }
  // Preserve a short requested interval even when it spans a forecast row boundary.
  if (end - start >= minimumSlotMs && end - start <= hourMs) return [slot(start, end)]
  const slots = []
  for (let from = start; from < end;) {
    const until = Math.min(end, (Math.floor(from / hourMs) + 1) * hourMs)
    if (until - from >= minimumSlotMs) {
      slots.push(slot(from, until))
    }
    from = until
  }
  return slots
}

function assessSite(point, input, slots, now, sky) {
  const samples = new Map()
  function assess(at) {
    if (samples.has(at)) return samples.get(at)
    const forecast = arrivalForecast(at, input?.weather?.value, input?.air?.value)
    const moon = moonConditionAt(point.lat, point.lng, forecast.target, at)
    const { weather } = forecast.weather
    const environment = observingEnvironment({ weather, air: forecast.air, moon,
      screen: input?.nightlight, regional: input?.regional, now })
    const { cloudCover, precipitationProbability, visibility } = weather
    const adequateData = environment.status === 'characterized' ||
      (sky && environment.status === 'regional_incomplete')
    const status = environment.status === 'twilight_or_day' ? 'daylight' :
      environment.status === 'weather_obstructed' || poorWeather(weather)
        ? 'poor_weather' : !adequateData || precipitationProbability === null || visibility === null
          ? 'insufficient_data' : 'suitable'
    const result = { status, cloud: cloudCover, rain: precipitationProbability, visibility,
      moonAltitude: moon.altitude, moonIllumination: moon.illumination,
      light: environment.monthly_valid ? input.nightlight.value.radiance : environment.annual?.radiance ?? null,
      lightBasis: environment.regional_basis,
      lightPeriod: environment.monthly_valid ? environment.monthly_period : environment.annual?.year,
      ...(sky && { regionalLight: regionalLightEvidence(environment, input) }),
      site: environment.site }
    samples.set(at, result)
    return result
  }

  const windows = sky ? moonlessObservationSlots(point, slots, minimumSlotMs) : slots
  const suitable = [], counts = { daylight: 0, poor_weather: 0, insufficient_data: 0, suitable: 0,
    ...(sky && { moonlit_or_short: slots.length - windows.length }) }
  const nightly = new Map()
  for (const slot of windows) {
    const times = [slot.from, slot.at, slot.until]
    if (sky) {
      for (let hour = (Math.floor(slot.from / hourMs) + 1) * hourMs; hour < slot.until; hour += hourMs) times.push(hour)
    }
    const rows = times.map(assess)
    // A slot straddling twilight is not counted as a fully dark observation slot.
    const status = ['daylight', 'poor_weather', 'insufficient_data'].find(key => rows.some(row => row.status === key)) ?? 'suitable'
    counts[status]++
    if (!nightly.has(slot.night)) nightly.set(slot.night, {})
    const night = nightly.get(slot.night)
    night[status] = (night[status] ?? 0) + 1
    if (status !== 'suitable') continue
    const current = rows[1]
    suitable.push({ ...slot, point, current, ...(sky && { sky }), maxCloud: Math.max(...rows.map(row => row.cloud)),
      maxRain: Math.max(...rows.map(row => row.rain)),
      moonBurden: Math.max(...rows.map(row => Math.max(0, Math.sin(row.moonAltitude * Math.PI / 180)) * row.moonIllumination)) })
  }
  return { suitable, counts, nightly }
}

function orderSlots(a, b) {
  return a.maxCloud - b.maxCloud || a.maxRain - b.maxRain || a.moonBurden - b.moonBurden ||
    Number(b.current.lightBasis === 'monthly_regional') - Number(a.current.lightBasis === 'monthly_regional') ||
    a.current.light - b.current.light ||
    (a.journey?.totalSeconds ?? 0) - (b.journey?.totalSeconds ?? 0) || a.at - b.at || pointKey(a.point).localeCompare(pointKey(b.point))
}

function noteWeather(coverage, row) {
  const span = usableWeatherCoverage(row)
  if (span) coverage.through = Math.max(coverage.through, span.end)
  return span
}

function withBaseWeather(point, row, forecastDays, shared, search) {
  const key = pointKey(point)
  if (forecastDays === baseForecastDays) {
    shared.baseWeather.set(key, row)
    return row
  }
  const restored = restoreBaseWeather(row, shared.baseWeather.get(key))
  if (restored?.weather?.reused_base_weather) search.reused_base_weather = true
  return restored
}

async function rowsFor(points, rows, load) {
  const missing = [...new Map(points.filter(point => !rows.has(pointKey(point)))
    .map(point => [pointKey(point), point])).values()]
  const groups = []
  for (let i = 0; i < missing.length; i += 20) groups.push(missing.slice(i, i + 20))
  await mapLimited(groups, async group => {
    const inputs = await load(group)
    group.forEach((point, i) => rows.set(pointKey(point), inputs[i]))
  }, 2)
  return points.map(point => rows.get(pointKey(point)))
}

async function collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices,
  forecastDays, shared, coverage, radius, innerRadius, stageRouteBudget, stats, isExcludedOrigin, useDarkSky }) {
  const nearby = search.travel_search === 'nearby'
  const maxDrivingSeconds = nearby ? Infinity : args.max_travel_minutes * 60
  search.radius_meters = radius
  if (nearby) search.radius_stages_meters.push(radius)
  else search.max_travel_minutes = args.max_travel_minutes
  if (!shared.discovery.has(radius)) shared.discovery.set(radius, Promise.all([providers.space(origin, radius, signal),
    providers.discover(origin, radius, { requireMappedParking: true, ...(nearby && { innerRadiusMeters: innerRadius ?? 0 }) }, signal)]))
  const [space, named] = await shared.discovery.get(radius)
  if (!space.boundaryAvailable || !space.mapAvailable || named.discovery === 'unavailable') gap('discovery_data_missing')
  if (named.inRangeCount > named.candidates.length) gap('discovery_shortlist')
  const uniquePlaces = new Map()
  const published = providers.nightAccessCandidates?.(origin, radius, now) ?? []
  const darkSites = useDarkSky ? providers.nakedEyeCandidates?.(origin, radius) ?? [] : []
  for (const place of [...published, ...darkSites, ...named.candidates, ...space.grid]) {
    const point = place.observationCoordinates
    const key = pointKey(point)
    if (isExcludedOrigin(point)) continue
    const distance = haversineMeters(origin, point)
    if (!uniquePlaces.has(key) && (innerRadius === null || distance > innerRadius) && distance <= radius) {
      uniquePlaces.set(key, { place, point, distance })
    }
  }
  const discovered = [...uniquePlaces.values()]
  search.discovered_places += discovered.length
  const candidates = useDarkSky ? discovered.flatMap(row => {
    const assessment = assessNakedEyeSite(row.point, providers.nakedEyeEvidence?.(row.point) ?? row.place, now)
    stats.skyEvidence.set(pointKey(row.point), assessment.status)
    if (assessment.status === 'sky_evidence_missing' || assessment.status === 'sky_view_unverified') gap('naked_eye_evidence_missing')
    return assessment.status === 'documented_dark_open_sky' ? [{ ...row, sky: assessment }] : []
  }) : discovered
  // The bounded area can shift twilight by a few minutes. Keep borderline
  // slots here and check actual darkness at the selected point later.
  const nights = slots.filter(slot => moonConditionAt(origin.lat, origin.lng, { displayTime: '' }, slot.at).sunAltitude <= -16)
  async function loadForecasts(points) {
    const rows = await (providers.forecasts ? providers.forecasts(points, signal, { forecastDays }) :
      providers.conditions(points, signal, undefined, { forecastDays }))
    return useDarkSky ? rows.map((row, i) => withBaseWeather(points[i], row, forecastDays, shared, search)) : rows
  }
  const points = candidates.map(row => row.point)
  const rows = await rowsFor(points, stats.forecasts, loadForecasts)
  const regional = useDarkSky && candidates.length > 1 && providers.regionalData
    ? await providers.regionalData(points, now, { includeMap: false }) : []
  const monthly = useDarkSky && candidates.length > 1 && providers.screenLight
    ? await rowsFor(points, stats.lights, group => providers.screenLight(group, signal, now)) : []
  const today = observingNight(now)
  const best = args.timing_preference === 'best_available'
  const assessed = candidates.flatMap(({ place, point, distance, sky }, i) => {
    const row = rows[i]
    search.examined_places++
    const span = noteWeather(coverage, row)
    if (nights.some(slot => !span || slot.from < span.start || slot.until > span.end)) gap('candidate_forecast_missing')
    const estimate = slot => ({ slot, forecast: arrivalForecast(slot.at, row?.weather?.value, null).weather.weather })
    const estimates = nights.map(estimate)
    const partial = estimates.some(({ forecast }) => forecast.cloudCover === null || forecast.weatherCode === null ||
        forecast.precipitation === null || forecast.precipitationProbability === null || forecast.visibility === null)
    if (partial) gap('candidate_forecast_missing')
    const isClear = ({ forecast }) => Number.isFinite(forecast.cloudCover) && forecast.weatherCode !== null && !poorWeather(forecast)
    const clear = estimates.filter(isClear)
    if (!clear.length) {
      if (nearby && estimates.length && !partial) stats.nearestWeatherRejection = Math.min(stats.nearestWeatherRejection, distance)
      return []
    }
    search.weather_qualified_places++
    const possible = sky ? moonlessObservationSlots(point, nights, minimumSlotMs).map(estimate).filter(isClear) : clear
    if (!possible.length) return []
    const preferred = possible.sort((a, b) => (best ? 0 : Number(b.slot.night === today) - Number(a.slot.night === today)) ||
      a.forecast.cloudCover - b.forecast.cloudCover || a.forecast.precipitationProbability - b.forecast.precipitationProbability)[0]
    return [{ place, point, preferred, distance, sky, annual: regional[i]?.annual, monthly: monthly[i] }]
  }).sort((a, b) => (useDarkSky && !best ? Number(b.preferred.slot.night === today) - Number(a.preferred.slot.night === today) : 0) ||
    Number(Boolean(b.place.sources && b.place.pedestrianWayIds)) - Number(Boolean(a.place.sources && a.place.pedestrianWayIds)) ||
    (useDarkSky ? compareRegionalLight(a, b) : 0) || (nearby && !useDarkSky ? a.distance - b.distance : 0) ||
    (best ? 0 : Number(b.preferred.slot.night === today) - Number(a.preferred.slot.night === today)) ||
    a.preferred.forecast.cloudCover - b.preferred.forecast.cloudCover ||
    Number(Boolean(b.place.vehicleDestination)) - Number(Boolean(a.place.vehicleDestination)) ||
    a.distance - b.distance)
  const walkFailures = search.walk_failures
  function recordWalkFailure(reason) {
    walkFailures[reason] = (walkFailures[reason] ?? 0) + 1
    if (reason === 'outside_walk_extract' || reason === 'walk_dataset_unavailable') gap('walk_coverage_missing')
    else gap('night_access_unverified')
  }
  const withinWalkCoverage = assessed.filter(row => {
    const walkCoverage = providers.observationWalkCoverage?.(row.point, now)
    if (walkCoverage?.covered !== false) return true
    recordWalkFailure(walkCoverage.reason)
    return false
  })
  if (withinWalkCoverage.length > destinationLimit) gap('destination_limit')
  const prepared = await mapLimited(withinWalkCoverage.slice(0, destinationLimit), async row => {
    if (row.place.pedestrianWayIds) return { ...row, options: [row.place.parking] }
    const mapped = !useDarkSky && providers.nearbyWalkObservation?.({ point: row.point, radiusMeters: parkingRadius,
      at: now, nightAccessRequired: true })
    // The final location is weather-checked again at its own coordinates.
    const point = mapped ? { lat: mapped.lat, lng: mapped.lng } : row.point
    if (isExcludedOrigin(point) || haversineMeters(origin, point) > radius) return null
    const walkCoverage = providers.observationWalkCoverage?.(point, now)
    if (walkCoverage?.covered === false) { recordWalkFailure(walkCoverage.reason); return null }
    const { parking } = await providers.amenities(point, false, signal, parkingRadius)
    if (parking.status === 'unavailable') gap('parking_data_missing')
    const signedParking = row.place.vehicleDestination
    const options = parking.places.filter(lot => lot.kind === 'parking').sort((a, b) =>
      Number(b.lat === signedParking?.lat && b.lng === signedParking?.lng) -
      Number(a.lat === signedParking?.lat && a.lng === signedParking?.lng))
    if (options.length > 3) gap('parking_shortlist')
    return { ...row, point, options: options.slice(0, 3) }
  }, 2)
  const ready = prepared.filter(row => row?.options.length)
  search.access_rejected += prepared.filter(row => row && !row.options.length).length
  if (search.access_rejected) gap('night_access_unverified')
  const inputs = await rowsFor(ready.map(row => row.point), stats.conditions, async points => {
    const forecasts = await rowsFor(points, stats.forecasts, loadForecasts)
    const lights = useDarkSky && points.every(point => stats.lights.has(pointKey(point)))
      ? points.map(point => stats.lights.get(pointKey(point))) : undefined
    return providers.forecasts ? providers.conditions(points, signal, lights, { forecastDays, forecastRows: forecasts }) : forecasts
  })
  const routes = shared.routes
  const { driveAccepted, roundTrips, closedTrips } = stats
  const routeCeiling = Math.min(routeLimit, routes.size + stageRouteBudget)
  const routeFor = (approach, ceiling) => {
    const key = pointKey(approach)
    if (!routes.has(key)) {
      if (routes.size >= ceiling) { gap('driving_route_limit'); return null }
      const estimate = providers.route(origin, approach, signal, { fastest: true })
      routes.set(key, Promise.resolve(estimate).then(route => {
        if ((args.exclude_origin || useDarkSky) && route?.status === 'route_found' && Number.isFinite(route.duration_seconds) &&
          route.duration_seconds > maxDrivingSeconds) {
          shared.overLimit.add(key)
        }
        return route
      }))
    }
    return routes.get(key)
  }
  await mapLimited(ready, async (row, index) => {
    if (signal.aborted) return
    const point = { ...row.point, name: row.place.source === 'grid' ? '지도에 등록된 관측 보행 지점' : row.place.name }
    noteWeather(coverage, inputs[index])
    const assessed = assessSite(point, inputs[index], slots, now, row.sky)
    if (assessed.counts.insufficient_data) gap('candidate_data_missing')
    if (!assessed.suitable.length) return
    async function checkParking(parking, approach, ceiling) {
      signal.throwIfAborted()
      const route = await routeFor(approach, ceiling)
      if (!route) return
      signal.throwIfAborted()
      if (route.status !== 'route_found' || !Number.isFinite(route.duration_seconds) || route.duration_seconds < 0) {
        gap('route_data_missing'); return
      }
      if (route.duration_seconds > maxDrivingSeconds) return
      driveAccepted.add(pointKey(point))
      if (!nearby) search.driving_limit_qualified_places = driveAccepted.size
      const published = row.place.pedestrianWayIds ? row.place : null
      const walk = providers.observationWalk?.({ roadEndpoint: route.road_endpoint, parking, observation: point, at: now })
      if (!Number.isFinite(walk?.duration_seconds)) {
        search.access_rejected++
        recordWalkFailure(walk?.reason ?? 'walk_connection_unverified')
        stats.shortestAccessRejection = Math.min(stats.shortestAccessRejection, route.duration_seconds)
        return
      }
      const totalSeconds = route.duration_seconds + walk.duration_seconds
      const footStart = walk.legs?.parking_to_observation?.foot_start ?? parking
      let unverified, closing, usable = false
      for (const slot of assessed.suitable) {
        const latestArrival = useDarkSky ? slot.from : slot.at
        const latestDeparture = latestArrival - totalSeconds * 1000
        // Round the suggested departure down so the printed minute is usable.
        const depart = departure ?? Math.max(now, Math.floor(latestDeparture / 60_000) * 60_000)
        if (depart + totalSeconds * 1000 > latestArrival) continue
        const times = observationRoundTripTimes({ depart, drivingSeconds: route.duration_seconds, walk, observeAt: slot.at, observeUntil: slot.until })
        const managedSite = slot.current.site?.published_day_access_area
        const access = observationAccess({ walk, published, parking, times, evaluatedAt: now,
          managedSite })
        if (access.status === 'unverified') { unverified ??= access.reason; continue }
        if (access.status === 'closed') { closing ??= access.reason; continue }
        if (row.sky?.site.access) {
          const siteAccess = documentedObservationAccess(row.sky.site.access, managedSite, times.observationArrivalAt, slot.until, now)
          if (siteAccess === 'closed') { closing ??= 'site_closed_during_round_trip'; continue }
          if (siteAccess !== 'verified') { unverified ??= 'site_hours_unverified'; continue }
        }
        usable = true
        roundTrips.add(pointKey(point))
        search.round_trip_qualified_places = roundTrips.size
        const skyline = pointKey(row.place.observationCoordinates) === pointKey(point) ? row.place.skyline : undefined
        choices.push({ ...slot, skyline, journey: { totalSeconds, departure: depart, output: {
          mode: 'car', departure_at: formatTime(depart), driving_seconds: route.duration_seconds,
          walking_seconds: walk.duration_seconds, arrival_at: formatTime(times.observationArrivalAt),
          parking_arrival_at: formatTime(times.parkingArrivalAt), observation_end_at: formatTime(times.observationEndAt),
          return_walking_seconds: times.returnWalkingSeconds, parking_return_at: formatTime(times.parkingReturnAt),
          parking_exit_at: formatTime(times.parkingExitAt), parking_exit_basis: 'estimated_earliest_exit',
          parking: { name: parking.name, lat: parking.lat, lng: parking.lng },
          maps: { driving: kakaoDriveLink(origin, approach),
            parking: kakaoMapLink(parking, parking.name),
            walking: kakaoWalkLink({ ...footStart, name: '주차 후 보행 시작점' }, point), observation: kakaoMapLink(point, point.name),
            return_driving: kakaoDriveLink(parking, origin), return_walking: kakaoWalkLink(point, { ...footStart, name: parking.name }) },
          night_access_basis: access.basis, night_access_sources: access.sources,
          ...(access.checked_dates && { night_access_checked_dates: access.checked_dates }),
          ...(useDarkSky && args.travel_mode === undefined && { reference_only: true }),
          traffic_basis: route.source?.valid_for_future_departure === true ? 'departure_forecast' : 'current_at_lookup',
          traffic_retrieved_at: route.source?.retrieved_at ?? null,
        } } })
      }
      if (unverified) { search.access_rejected++; recordWalkFailure(unverified) }
      if (closing) { closedTrips.add(pointKey(point)); search.closed_round_trip_places = closedTrips.size }
      if (!usable && (unverified || closing)) stats.shortestAccessRejection = Math.min(stats.shortestAccessRejection, route.duration_seconds)
    }
    for (const parking of row.options) {
      const approach = parking.approach ? { ...parking.approach, name: parking.name } : parking
      if (useDarkSky && !routes.has(pointKey(approach)) && routes.size >= routeCeiling) {
        stats.deferredRoutes.push(ceiling => checkParking(parking, approach, ceiling))
      } else await checkParking(parking, approach, routeCeiling)
    }
  }, 2)
  signal.throwIfAborted()
}

function compareRegionalLight(a, b) {
  const first = a.monthly, second = b.monthly
  if (first?.status === 'available' && second?.status === 'available' && first.value?.period && first.value.period === second.value?.period &&
      Number.isFinite(first.value?.localSpatialRange?.high) && Number.isFinite(second.value?.localSpatialRange?.high)) {
    return first.value.localSpatialRange.high - second.value.localSpatialRange.high
  }
  a = a.annual
  b = b.annual
  if (a?.status !== 'available' || b?.status !== 'available' || a.year !== b.year || a.unit !== b.unit ||
      !Number.isFinite(a.spatial_range?.high) || !Number.isFinite(b.spatial_range?.high)) return 0
  return a.spatial_range.high - b.spatial_range.high
}

export function createObservationPlanner({ providers, clock, parseInstant }) {
  return async function planObservation(args, parent) {
    const now = clock()
    const deadline = AbortSignal.timeout(maxPlanningMs)
    const signal = parent ? AbortSignal.any([deadline, parent]) : deadline
    const base = { timezone: 'Asia/Seoul', evaluated_at: new Date(now).toISOString() }
    if (args.origin === undefined) return { ...base, status: 'location_required',
      reason: '별을 보고 싶은 동네나 가까운 역을 알려주세요.' }
    const useCampus = typeof args.origin === 'string' && daeguCampus.test(args.origin.trim())
    const resolved = await providers.resolve(useCampus ? '대구광역시 북구 대학로 80' : args.origin, signal)
    const origin = useCampus && !resolved.unresolved ? { ...resolved, name: '경북대학교 대구캠퍼스 대표 위치' } : resolved
    if (origin.unresolved) return { ...base, status: 'location_unresolved',
      reason: '출발지를 하나로 확인하지 못했습니다. 가까운 역이나 도로명 주소를 알려주세요.',
      alternatives: origin.alternatives?.slice(0, 4) ?? [] }
    const originPoint = { name: origin.name, lat: origin.lat, lng: origin.lng,
      ...(useCampus || origin.source?.representative_region ? { representative: true } : {}) }
    if (!inKorea(origin)) return { ...base, status: 'area_unsupported', origin: originPoint,
      reason: '국내 위치를 입력해 주세요.' }
    const useDarkSky = args.viewing_goal === 'naked_eye_sky'
    const excludeOrigin = args.exclude_origin === true
    const isExcludedOrigin = point => excludeOrigin && (pointKey(point) === pointKey(origin) ||
      (useCampus && inRing(point, daeguCampusBoundary.ring)))
    const canDrive = args.travel_mode === 'car' || (useDarkSky && args.travel_mode === undefined)
    const nearby = canDrive && args.max_travel_minutes === undefined
    const canTravel = useDarkSky || nearby || (args.travel_mode !== undefined && args.max_travel_minutes !== undefined)
    if (excludeOrigin && !canTravel) {
      const missing = [args.travel_mode === undefined ? '이동 수단' : null,
        args.max_travel_minutes === undefined ? '최대 이동 시간' : null].filter(Boolean).join('과 ')
      return { ...base, status: 'travel_options_required', origin: originPoint,
        reason: `다른 관측 장소를 찾으려면 ${missing}을 알려주세요.` }
    }

    const departure = args.depart_at === undefined ? null : Math.max(now, parseInstant(args.depart_at))
    const exact = args.observe_at === undefined ? null : parseInstant(args.observe_at)
    const earliest = Math.max(now, departure ?? now)
    const start = exact ?? Math.max(earliest, args.observe_from === undefined ? earliest : parseInstant(args.observe_from))
    const { requestedEnd, initialDays, extensionLimit } = observationForecastWindow(now, start, exact,
      args.observe_until === undefined ? null : parseInstant(args.observe_until))
    if ((exact === null ? args.observe_until !== undefined && requestedEnd < start : exact < earliest) ||
        args.depart_at !== undefined && parseInstant(args.depart_at) < now - 60_000) return { ...base,
      status: 'invalid_time_range', origin: originPoint, reason: '현재 이후의 출발·관측 시간대를 입력해 주세요.' }
    const today = observingNight(now)
    const best = args.timing_preference === 'best_available'
    const mayExtend = initialDays === baseForecastDays && requestedEnd > forecastLimitKst(now, baseForecastDays)
    const shared = { routes: new Map(), overLimit: new Set(), discovery: new Map(), baseWeather: new Map() }
    const radiusLimit = Math.min(args.search_radius_km ?? args.max_travel_minutes ?? 80, 80) * 1000
    const radii = nearby ? [...new Set(nearbyRadii.map(radius => Math.min(radius, radiusLimit)))] : [radiusLimit]

    async function evaluate(forecastDays) {
      const forecastLimit = forecastLimitKst(now, forecastDays)
      const end = Math.min(forecastLimit, requestedEnd)
      const slots = exact !== null && exact <= end
        ? [{ from: exact, until: exact, at: exact, night: observingNight(exact) }] : observationSlots(start, end)
      const search = { start_at: formatTime(start), end_at: end >= start ? formatTime(end) : null,
        forecast_horizon_end: formatTime(forecastLimit), forecast_days: forecastDays, examined_slots: slots.length,
        examined_places: 0, driving_routes_checked: 0, incomplete: false, gaps: [],
        ...(excludeOrigin && { exclude_origin: true }), ...(useDarkSky && { viewing_goal: args.viewing_goal }) }
      const result = { ...base, origin: originPoint, search }
      const gap = reason => { search.incomplete = true; if (!search.gaps.includes(reason)) search.gaps.push(reason) }
      if (requestedEnd > extensionLimit || start > extensionLimit) gap('requested_beyond_forecast')
      if (!slots.length) return { ...result, status: 'no_plan',
        reason: exact !== null ? '요청한 시각이 확인할 수 있는 예보 범위 밖입니다.' :
          '예보 범위와 지정한 시간대에 15분 이상 확인할 수 있는 관측 구간이 없습니다.' }

      const coverage = { through: -Infinity }
      const stats = { forecasts: new Map(), conditions: new Map(), lights: new Map(), driveAccepted: new Set(), roundTrips: new Set(),
        closedTrips: new Set(), nearestWeatherRejection: Infinity, shortestAccessRejection: Infinity, skyEvidence: new Map(), deferredRoutes: [] }
      let local, earlyPlan
      try {
        if (!excludeOrigin) {
          const originRecord = useDarkSky ? providers.nakedEyeEvidence?.(originPoint) : null
          const originSky = useDarkSky ? assessNakedEyeSite(originPoint, originRecord, now) : null
          if (originSky) {
            search.origin_sky_evidence = originSky.status
            stats.skyEvidence.set(pointKey(originPoint), originSky.status)
            if (['sky_evidence_missing', 'sky_view_unverified'].includes(originSky.status)) gap('naked_eye_evidence_missing')
          }
          if (!originSky || originSky.status === 'documented_dark_open_sky') {
            const [fetched] = await providers.conditions([origin], signal, undefined, { forecastDays })
            const input = useDarkSky ? withBaseWeather(origin, fetched, forecastDays, shared, search) : fetched
            const span = noteWeather(coverage, input)
            local = assessSite(originPoint, input, slots, now, originSky)
            search.examined_places = 1
            search.origin_slots = local.counts
            if (local.counts.insufficient_data || !span || span.end < end) gap('origin_data_missing')
            if (useDarkSky) {
              const onsite = originRecord?.site?.access
              const open = local.suitable.filter(slot => documentedObservationAccess(onsite,
                slot.current.site?.published_day_access_area, slot.from, slot.until, now) === 'verified')
              if (local.suitable.length && !open.length) gap('night_access_unverified')
              local.suitable = open.map(slot => ({ ...slot, onsiteSource: onsite.source }))
            } else earlyPlan = withSkyTargets(local.suitable.filter(slot => slot.night === today).sort(orderSlots))
          }
        }
      } catch (error) {
        if (parent?.aborted || !deadline.aborted) throw error
        gap('search_deadline')
      }
      const choices = [...(local?.suitable ?? [])]
      function usableChoices() {
        const completedAt = clock()
        return choices.filter(slot => slot.at >= completedAt &&
          (!slot.journey || slot.journey.departure >= (departure === null ? completedAt : completedAt - 60_000)))
      }
      if (!signal.aborted && canTravel && (best || !earlyPlan)) {
        if (canDrive) {
          Object.assign(search, { discovered_places: 0, weather_qualified_places: 0, walk_failures: {}, access_rejected: 0,
            round_trip_qualified_places: 0, closed_round_trip_places: 0,
            ...(nearby ? { travel_search: 'nearby', radius_stages_meters: [] } : { driving_limit_qualified_places: 0 }) })
          try {
            const forecastRouteBudget = (nearby || useDarkSky) && mayExtend && forecastDays === baseForecastDays
              ? routeLimit - extendedForecastRouteReserve : routeLimit
            for (const [index, radius] of radii.entries()) {
              // Preserve capacity for later areas and sites that only become suitable in the extended forecast.
              const stageRouteBudget = Math.floor((forecastRouteBudget - shared.routes.size) / (radii.length - index))
              await collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices,
                forecastDays, shared, coverage, radius, innerRadius: radii[index - 1] ?? null, stageRouteBudget, stats,
                isExcludedOrigin, useDarkSky })
              if (nearby && !useDarkSky && withSkyTargets(usableChoices().filter(slot => slot.journey))) break
            }
            // An empty outer area leaves its budget available for nearer candidates.
            await mapLimited(stats.deferredRoutes, check => check(forecastRouteBudget), 2)
          } catch (error) {
            if (parent?.aborted || !deadline.aborted) throw error
            gap('search_deadline')
          }
        } else {
          gap('route_mode_unavailable')
        }
      }
      search.driving_routes_checked = shared.routes.size
      if (search.travel_search === 'nearby') {
        search.examined_places = stats.forecasts.size + Number(Boolean(local) && !stats.forecasts.has(pointKey(origin)))
      }
      if (shared.overLimit.size) search.driving_routes_over_limit = shared.overLimit.size
      if (useDarkSky) {
        search.sky_evidence = {}
        for (const status of stats.skyEvidence.values()) search.sky_evidence[status] = (search.sky_evidence[status] ?? 0) + 1
      }
      search.forecast_checked_to = coverage.through >= start ? formatTime(Math.min(coverage.through, end)) : null

      const completedAt = clock()
      const ranked = usableChoices().sort((a, b) =>
        (best ? 0 : Number(b.night === today) - Number(a.night === today)) || orderSlots(a, b))
      const chosen = useDarkSky ? selectNakedEyePlan(ranked, best ? null : today) : (!best && earlyPlan?.at >= completedAt && earlyPlan) || (nearby
        ? selectNearbyPlan(ranked, args.timing_preference === 'today_first' ? today : null)
        : selectTravelPlan(ranked, today, best))
      if (!chosen) return { ...result, status: 'no_plan', reason: useDarkSky ? nakedEyeHoldReason(search) : ranked.length ?
        '관측 조건이 나은 시간은 있었지만 고도와 확인된 시야 조건을 통과한 밝은 별을 찾지 못했습니다.' :
        noPlanReason(local?.counts, search, canTravel) }
      const nearbyReason = !useDarkSky && nearby && chosen.journey ? nearbyPlanReason(chosen, origin, search, stats) : null
      return { ...result, status: chosen.night === today ? 'observe_today' : 'observe_later',
        ...(chosen.night !== today && (!useDarkSky || !best && slots.some(slot => slot.night === today)) && { tonight_reason: useDarkSky ?
          '오늘 밤은 확인한 범위에서 별이 많은 하늘과 야간 접근 조건을 함께 충족한 계획을 찾지 못했어요.' : nearby && chosen.journey &&
          withSkyTargets(ranked.filter(slot => slot.night === today)) ?
          '오늘도 가능한 후보가 있었어요. 이동 시간이 짧은 관측지에서 관측하기 좋은 시각을 골랐어요.' :
          tonightReason(local, slots, today, search, ranked) }),
        plan: { place: chosen.point, observe_at: formatTime(chosen.at), observing_night: chosen.night,
          window: { start_at: formatTime(chosen.from), end_at: formatTime(chosen.until) },
          conditions: summarizedConditions(chosen),
          sky_targets: useDarkSky ? skyTargets(chosen.point, chosen.at, chosen.skyline) : chosen.targets,
          ...(useDarkSky && { sky_quality: summarizedSkyQuality(chosen) }),
          ...(chosen.at > forecastLimitKst(now, baseForecastDays) && { forecast_recheck_recommended: true }),
          ...(chosen.journey ? { journey: chosen.journey.output } : {}),
          ...(nearbyReason && { nearby_reason: nearbyReason }),
          ...(chosen.travelValue && { travel_value: chosen.travelValue }) } }
    }

    const initial = await evaluate(initialDays)
    if (mayExtend && !signal.aborted && (useDarkSky ? best || initial.status !== 'observe_today' :
      initial.status === 'no_plan' && !initial.search.gaps.includes('route_mode_unavailable'))) {
      return evaluate(extendedForecastDays)
    }
    return initial
  }
}

function withSkyTargets(options, accept = () => true) {
  for (const slot of options) {
    if (!Object.hasOwn(slot, 'targets')) slot.targets = skyTargets(slot.point, slot.at, slot.skyline)
    if (slot.targets && accept(slot)) return slot
  }
  return null
}

function selectNearbyPlan(ranked, preferredNight) {
  const driving = slot => slot.journey?.output.driving_seconds ?? 0
  const walking = slot => slot.journey?.output.walking_seconds ?? 0
  const nearest = withSkyTargets([...ranked].sort((a, b) => driving(a) - driving(b) || walking(a) - walking(b) || orderSlots(a, b)))
  if (!nearest) return null
  const site = ranked.filter(slot => pointKey(slot.point) === pointKey(nearest.point) && driving(slot) === driving(nearest))
  return withSkyTargets(site.sort((a, b) => Number(b.night === preferredNight) - Number(a.night === preferredNight) || orderSlots(a, b)))
}

function selectNakedEyePlan(options, preferredNight) {
  const today = options.filter(slot => slot.night === preferredNight)
  const order = (a, b) => a.maxCloud - b.maxCloud || a.maxRain - b.maxRain ||
    b.current.visibility - a.current.visibility || a.at - b.at
  const candidates = (today.length ? today : [...options]).sort(order)
  const best = candidates[0]
  if (!best) return null
  // Reuse the existing 5-point travel-comparison band for comparable weather.
  const similar = candidates.filter(slot => slot.maxCloud <= best.maxCloud + 5 && slot.maxRain <= best.maxRain + 5)
  const measurement = best.sky.measurement
  const comparable = slot => {
    const other = slot.sky.measurement
    return measurement.kind === 'ground_sqm' && other.kind === measurement.kind && other.source === measurement.source &&
      other.observed_on === measurement.observed_on
  }
  const comparableMeasurements = similar.filter(comparable).map(slot => slot.sky.measurement)
    .filter(value => Number.isFinite(value.uncertainty_mpsas) && value.uncertainty_mpsas >= 0)
  const darkestLowerBound = Math.max(...comparableMeasurements.map(value => value.value - value.uncertainty_mpsas))
  return similar.filter(slot => {
    const other = slot.sky.measurement
    return !comparable(slot) || !Number.isFinite(other.uncertainty_mpsas) ||
      other.value + other.uncertainty_mpsas >= darkestLowerBound
  }).sort((a, b) => (a.journey?.totalSeconds ?? 0) - (b.journey?.totalSeconds ?? 0) || order(a, b))[0]
}

function summarizedSkyQuality(slot) {
  return { ...slot.sky, ...(slot.onsiteSource && { onsite_access_source: slot.onsiteSource }),
    moonless_window: true, moon_illumination_pct: Math.round(slot.current.moonIllumination),
    ...(slot.lastSet !== null && { moon_set_at: formatTime(slot.lastSet) }),
    ...(slot.nextRise !== null && { moon_rise_at: formatTime(slot.nextRise) }),
    regional_nightlight: slot.current.regionalLight }
}

function regionalLightEvidence(environment, input) {
  const basis = environment.regional_basis
  if (environment.monthly_valid) {
    const light = input.nightlight.value
    return { basis, value: light.radiance, period: light.period,
      source: source('nightlight').url, unit: 'nW/cm²/sr', resolution_arcsec: 15,
      period_end: new Date(light.measuredAt).toISOString(), spatial_range: light.localSpatialRange ?? null,
      center_observations: light.observations, surrounding_samples: light.neighborhoodSamples, sampling_distances_km: [2, 10] }
  }
  if (environment.annual_eligible) {
    const annual = environment.annual
    return { basis, value: annual.radiance, period: annual.year, period_end: annual.period_end,
      source: annual.source, unit: annual.unit, resolution_arcsec: annual.resolution_arcsec,
      spatial_range: annual.spatial_range, surrounding_samples: annual.valid_adjacent_cells }
  }
  return { basis, value: null }
}

function nakedEyeHoldReason(search) {
  if (search.gaps.includes('route_mode_unavailable')) return '요청한 이동 수단으로 관측 지점의 야간 접근을 확인하지 못했어요.'
  if (search.driving_routes_checked > 0 && search.driving_routes_over_limit === search.driving_routes_checked) {
    return `확인한 후보의 차량 경로가 모두 주행 한도 ${search.max_travel_minutes}분을 초과했어요.`
  }
  if (search.closed_round_trip_places || search.access_rejected || search.gaps.includes('night_access_unverified')) {
    return '어두운 하늘과 열린 시야의 근거가 있는 후보는 있었지만, 관측 시간에 출입하거나 왕복할 수 있는 계획을 확인하지 못했어요.'
  }
  if (search.gaps.includes('walk_coverage_missing') || search.gaps.includes('route_data_missing')) {
    return '별 보기 좋은 후보의 접근 경로를 확인할 자료가 부족해 방문을 권하기 어려워요.'
  }
  if (!search.sky_evidence?.documented_dark_open_sky) {
    return '확인한 후보에서 별이 많이 보일 만큼 어둡고 시야가 열린 곳을 뒷받침할 근거가 부족했어요.'
  }
  if (search.gaps.includes('search_deadline') || search.gaps.includes('driving_route_limit')) {
    return '조회 한도 안에서 하늘과 야간 접근 조건을 모두 확인한 계획을 찾지 못했어요.'
  }
  if (search.gaps.includes('candidate_forecast_missing') || search.gaps.includes('origin_data_missing')) {
    return '어두운 후보가 있었지만, 관측 시간에 필요한 기상 예보를 충분히 확인하지 못했어요.'
  }
  return '어두운 후보는 있었지만, 확인한 예보에서 맑고 달빛이 적은 시간과 야간 접근 조건이 함께 맞는 계획을 찾지 못했어요.'
}

function nearbyPlanReason(chosen, origin, search, stats) {
  if (stats.shortestAccessRejection < chosen.journey.output.driving_seconds) {
    return '차로 더 가까운 후보는 야간 이용이나 주차 후 왕복 조건을 확인하지 못했어요.'
  }
  if (stats.nearestWeatherRejection < haversineMeters(origin, chosen.point)) {
    return '출발지에 직선거리로 더 가까운 일부 후보는 관측할 만한 기상 시간대를 찾지 못했어요.'
  }
  return search.radius_stages_meters.length > 1 ?
    '더 가까운 범위에서는 관측과 야간 왕복 조건을 함께 확인한 계획을 찾지 못했어요.' : null
}

function viewingGains(better, other) {
  // Treat small forecast differences as comparable. These bands are a trip
  // preference, not a new safety gate or a probability of seeing stars.
  const gains = {}
  if (other.maxCloud - better.maxCloud > 5) gains.cloud_pct_points = Math.round(other.maxCloud - better.maxCloud)
  if (other.maxRain - better.maxRain > 5) gains.rain_probability_points = Math.round(other.maxRain - better.maxRain)
  if (other.moonBurden - better.moonBurden > .1) gains.less_moonlight = true
  if (better.targets?.primary.sightline && !other.targets?.primary.sightline) gains.documented_sightline = true
  const a = better.current, b = other.current
  if (a.lightPeriod && a.lightPeriod === b.lightPeriod && a.lightBasis === b.lightBasis &&
    Number.isFinite(a.light) && Number.isFinite(b.light) && b.light - a.light > Math.max(1, b.light * .2)) {
    gains.lower_regional_nightlight = true
  }
  return gains
}

function selectTravelPlan(ranked, today, best) {
  const top = withSkyTargets(ranked)
  if (!top?.journey) return top
  const travelSeconds = slot => slot.journey?.totalSeconds ?? 0
  const closer = ranked.filter(slot => travelSeconds(slot) < travelSeconds(top) &&
    pointKey(slot.point) !== pointKey(top.point) && (best || (slot.night === today) === (top.night === today)))
    .sort((a, b) => travelSeconds(a) - travelSeconds(b) || orderSlots(a, b))
  const nearest = withSkyTargets(closer)
  if (!nearest) return top
  const chosen = withSkyTargets(closer, slot => Object.keys(viewingGains(top, slot)).length === 0) ?? top
  if (travelSeconds(chosen) === travelSeconds(nearest)) return chosen
  const improvements = viewingGains(chosen, nearest)
  if (!Object.keys(improvements).length) return nearest
  return { ...chosen, travelValue: { compared_place: nearest.point.name,
    extra_outbound_seconds: travelSeconds(chosen) - travelSeconds(nearest), improvements } }
}

function summarizedConditions(slot) {
  return { cloud_cover_pct: slot.current.cloud, precipitation_probability_pct: slot.current.rain,
    visibility_meters: slot.current.visibility, moon_altitude_deg: Math.round(slot.current.moonAltitude),
    max_cloud_cover_pct: slot.maxCloud, nightlight_basis: slot.current.lightBasis,
    ground_visibility: 'unverified' }
}

function tonightReason(local, slots, today, search, ranked) {
  if (!slots.some(slot => slot.night === today)) return '요청·예보 범위에 오늘 밤 관측 시간이 없습니다.'
  const tonight = local?.nightly.get(today)
  if (withSkyTargets((local?.suitable ?? ranked).filter(slot => slot.night === today))) return '오늘도 가능하지만 전체 예보에서 더 좋은 시간을 골랐습니다.'
  if (tonight?.poor_weather && !tonight.suitable) return '오늘 밤 출발지 예보는 구름·강수 또는 시정 조건이 좋지 않습니다.'
  return search.incomplete ? '오늘 밤은 확인한 범위에서 추천할 근거가 충분한 계획을 찾지 못했습니다.' :
    '오늘 밤은 비교한 범위에서 관측과 접근 조건을 함께 만족하는 계획을 찾지 못했습니다.'
}

function noPlanReason(counts = {}, search, canTravel) {
  if (search.gaps.includes('route_mode_unavailable')) return search.exclude_origin ?
    '요청한 이동 수단으로 갈 수 있는 관측 장소의 경로와 야간 접근을 확인하지 못했습니다.' :
    '이동 수단의 경로와 야간 접근을 확인할 수 없고, 현재 위치에서도 추천할 시간대를 찾지 못했습니다.'
  if (search.gaps.includes('walk_coverage_missing')) return '예보가 좋은 후보가 있어도 일부 지역은 보행망 범위나 자료가 부족해, 주차 후 관측 지점까지의 왕복을 확인하지 못했습니다.'
  if (canTravel && search.access_rejected) return '별 보기 좋은 예보가 있는 후보도 있었지만, 야간 출입과 관측 지점까지의 경로를 확인하지 못했습니다.'
  if (search.closed_round_trip_places) return '일부 후보는 관측을 마치고 돌아올 때 출입·보행 또는 출차 가능 시간이 끝났습니다. 확인한 범위에서 왕복할 다른 계획을 찾지 못했습니다.'
  if (search.incomplete) return '확인한 범위에서 관측을 권할 충분한 근거를 찾지 못했습니다. 일부 자료 또는 탐색이 미완료입니다.'
  if (search.exclude_origin) {
    if (search.driving_routes_checked > 0 && search.driving_routes_over_limit === search.driving_routes_checked) {
      return `조회한 차량 경로가 모두 주행 한도 ${search.max_travel_minutes}분을 넘어 추천할 다른 장소를 찾지 못했습니다.`
    }
    return search.travel_search === 'nearby' ?
      '확인한 범위에서 관측과 야간 왕복 접근 조건을 함께 충족하는 장소를 찾지 못했어요.' :
      '확인한 범위에서 주행 한도와 관측·야간 접근 조건을 함께 충족하는 다른 장소를 찾지 못했습니다.'
  }
  if (counts.poor_weather && !counts.suitable && !search.weather_qualified_places) {
    return '확인한 예보에서 구름·강수·시정 조건을 함께 만족하는 관측 시간과 장소를 찾지 못했습니다.'
  }
  if (!counts.poor_weather && !counts.suitable && !search.weather_qualified_places) return '확인한 범위에 천문학적 밤의 관측 구간이 없습니다.'
  return '확인한 예보와 이동 범위에서 관측 조건을 충족하는 시간과 장소를 찾지 못했습니다.'
}
