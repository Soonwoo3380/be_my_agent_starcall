import { mapLimited } from '../core/data-client.ts'
import { haversineMeters } from '../core/discovery.ts'
import { observingEnvironment } from '../core/observing-environment.mjs'
import { arrivalForecast, moonConditionAt } from '../core/observation-window.ts'
import { kakaoDriveLink, kakaoMapLink, kakaoWalkLink } from './kakao-maps.mjs'
import { hourMs } from './providers.mjs'
import { skyTargets } from './sky-targets.mjs'

const dayMs = 24 * hourMs
const koreaOffset = 9 * hourMs
const minimumSlotMs = 15 * 60_000
const maxPlanningMs = 45_000
const destinationLimit = 12
const routeLimit = 18
const parkingRadius = 500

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

function assessSite(point, input, slots, now) {
  const samples = new Map()
  function assess(at) {
    if (samples.has(at)) return samples.get(at)
    const forecast = arrivalForecast(at, input?.weather?.value, input?.air?.value)
    const moon = moonConditionAt(point.lat, point.lng, forecast.target, at)
    const { weather } = forecast.weather
    const environment = observingEnvironment({ weather, air: forecast.air, moon,
      screen: input?.nightlight, regional: input?.regional, now })
    const { cloudCover, precipitationProbability, visibility } = weather
    const status = environment.status === 'twilight_or_day' ? 'daylight' :
      environment.status === 'weather_obstructed' || poorWeather(weather)
        ? 'poor_weather' : environment.status !== 'characterized' || precipitationProbability === null || visibility === null
          ? 'insufficient_data' : 'suitable'
    const result = { status, cloud: cloudCover, rain: precipitationProbability, visibility,
      moonAltitude: moon.altitude, moonIllumination: moon.illumination,
      light: environment.monthly_valid ? input.nightlight.value.radiance : environment.annual?.radiance ?? null,
      lightBasis: environment.regional_basis, site: environment.site }
    samples.set(at, result)
    return result
  }

  const suitable = [], counts = { daylight: 0, poor_weather: 0, insufficient_data: 0, suitable: 0 }
  const nightly = new Map()
  for (const slot of slots) {
    const rows = [slot.from, slot.at, slot.until].map(assess)
    // A slot straddling twilight is not counted as a fully dark observation slot.
    const status = ['daylight', 'poor_weather', 'insufficient_data'].find(key => rows.some(row => row.status === key)) ?? 'suitable'
    counts[status]++
    if (!nightly.has(slot.night)) nightly.set(slot.night, {})
    const night = nightly.get(slot.night)
    night[status] = (night[status] ?? 0) + 1
    if (status !== 'suitable') continue
    const current = rows[1]
    suitable.push({ ...slot, point, current, maxCloud: Math.max(...rows.map(row => row.cloud)),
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

function hasMappedConnection(walk) {
  const end = walk?.legs?.parking_to_observation
  return walk?.status === 'mapped_connection' && walk.vehicle_parking_reached === true &&
    Number.isFinite(walk.duration_seconds) && walk.duration_seconds >= 0 &&
    end?.terminal_is_pedestrian_path === true && end.off_mapped_vehicle_area === true
}

function nightAccessFor(walk, slot, published, parking) {
  const hours = slot.current.site?.published_day_access_area?.day_visit_hours_kst
  if (hours) {
    const hour = Number(formatTime(slot.at).slice(11, 13))
    if (hour < hours[0] || hour >= hours[1]) return null
  }
  if (!hasMappedConnection(walk)) return null
  if (walk.night_access === 'mapped_24_7') return { basis: 'map_24_7_parking_and_walk',
    sources: { parking: walk.legs.road_to_parking?.parking_url ?? parking.url } }
  const wayIds = walk.legs.parking_to_observation.osm_way_ids
  if (published && parking.url === published.parking.url && wayIds?.length &&
      wayIds.every(id => published.pedestrianWayIds.includes(id))) {
    return { basis: 'published_site_and_parking_with_mapped_walk', sources: published.sources }
  }
  return null
}

async function collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices }) {
  const radius = Math.min(args.search_radius_km ?? args.max_travel_minutes, 80) * 1000
  const maxDrivingSeconds = args.max_travel_minutes * 60
  const excludedPoint = args.exclude_origin ? pointKey(origin) : null
  search.radius_meters = radius
  search.max_travel_minutes = args.max_travel_minutes
  const [space, named] = await Promise.all([providers.space(origin, radius, signal),
    providers.discover(origin, radius, { requireMappedParking: true }, signal)])
  if (!space.boundaryAvailable || !space.mapAvailable || named.discovery === 'unavailable') gap('discovery_data_missing')
  if (named.inRangeCount > named.candidates.length) gap('discovery_shortlist')
  const uniquePlaces = new Map()
  const published = providers.nightAccessCandidates?.(origin, radius, now) ?? []
  for (const place of [...published, ...named.candidates, ...space.grid]) {
    const point = place.observationCoordinates
    const key = pointKey(point)
    if (key === excludedPoint) continue
    if (!uniquePlaces.has(key) && haversineMeters(origin, point) <= radius) uniquePlaces.set(key, place)
  }
  const candidates = [...uniquePlaces.values()]
  search.discovered_places = candidates.length
  // The bounded area can shift twilight by a few minutes. Keep borderline
  // slots here and check actual darkness at the selected point later.
  const nights = slots.filter(slot => moonConditionAt(origin.lat, origin.lng, { displayTime: '' }, slot.at).sunAltitude <= -16)
  const groups = []
  for (let i = 0; i < candidates.length; i += 20) groups.push(candidates.slice(i, i + 20))
  const batches = await mapLimited(groups, async group => {
    const points = group.map(place => place.observationCoordinates)
    const rows = await (providers.forecasts ? providers.forecasts(points, signal) : providers.conditions(points, signal))
    return group.map((place, i) => ({ place, point: place.observationCoordinates, weather: rows[i]?.weather?.value }))
  }, 2)
  const assessed = batches.flat().flatMap(row => {
    search.examined_places++
    const samples = row.weather?.time ?? []
    const first = samples[0] ? Date.parse(samples[0] + '+09:00') : Infinity
    const last = samples.length ? Date.parse(samples.at(-1) + '+09:00') : -Infinity
    if (nights.some(slot => slot.from < first || slot.until > last)) gap('candidate_forecast_missing')
    const estimates = nights.map(slot => ({ slot, forecast: arrivalForecast(slot.at, row.weather, null).weather.weather }))
    if (estimates.some(({ forecast }) => forecast.cloudCover === null || forecast.weatherCode === null ||
        forecast.precipitation === null || forecast.precipitationProbability === null || forecast.visibility === null)) gap('candidate_forecast_missing')
    const clear = estimates.filter(({ forecast }) => Number.isFinite(forecast.cloudCover) &&
      forecast.weatherCode !== null && !poorWeather(forecast))
    if (!clear.length) return []
    const today = observingNight(now)
    const best = args.timing_preference === 'best_available'
    const preferred = [...clear].sort((a, b) => (best ? 0 : Number(b.slot.night === today) - Number(a.slot.night === today)) ||
      a.forecast.cloudCover - b.forecast.cloudCover || a.forecast.precipitationProbability - b.forecast.precipitationProbability)[0]
    return [{ ...row, preferred }]
  }).sort((a, b) => Number(Boolean(b.place.sources && b.place.pedestrianWayIds)) -
    Number(Boolean(a.place.sources && a.place.pedestrianWayIds)) || (args.timing_preference === 'best_available' ? 0 :
    Number(b.preferred.slot.night === observingNight(now)) - Number(a.preferred.slot.night === observingNight(now))) ||
    a.preferred.forecast.cloudCover - b.preferred.forecast.cloudCover ||
    Number(Boolean(b.place.vehicleDestination)) - Number(Boolean(a.place.vehicleDestination)) ||
    haversineMeters(origin, a.point) - haversineMeters(origin, b.point))
  search.weather_qualified_places = assessed.length
  if (assessed.length > destinationLimit) gap('destination_limit')
  const prepared = await mapLimited(assessed.slice(0, destinationLimit), async row => {
    if (row.place.pedestrianWayIds) return { place: row.place, point: row.point, options: [row.place.parking] }
    const mapped = providers.nearbyWalkObservation?.({ point: row.point, radiusMeters: parkingRadius,
      at: now, nightAccessRequired: true })
    // The final location is weather-checked again at its own coordinates.
    const point = mapped ? { lat: mapped.lat, lng: mapped.lng } : row.point
    if ((excludedPoint && pointKey(point) === excludedPoint) || haversineMeters(origin, point) > radius) return null
    const { parking } = await providers.amenities(point, false, signal, parkingRadius)
    if (parking.status === 'unavailable') gap('parking_data_missing')
    const signedParking = row.place.vehicleDestination
    const options = parking.places.filter(lot => lot.kind === 'parking').sort((a, b) =>
      Number(b.lat === signedParking?.lat && b.lng === signedParking?.lng) -
      Number(a.lat === signedParking?.lat && a.lng === signedParking?.lng))
    if (options.length > 3) gap('parking_shortlist')
    return { place: row.place, point, options: options.slice(0, 3) }
  }, 2)
  const ready = prepared.filter(row => row?.options.length)
  search.access_rejected = prepared.filter(row => row && !row.options.length).length
  if (search.access_rejected) gap('night_access_unverified')
  const inputs = ready.length ? await providers.conditions(ready.map(row => row.point), signal) : []
  const routes = new Map()
  const routeFor = parking => {
    const approach = parking.approach ? { ...parking.approach, name: parking.name } : parking
    const key = pointKey(approach)
    if (!routes.has(key)) {
      if (routes.size >= routeLimit) { gap('driving_route_limit'); return null }
      search.driving_routes_checked++
      const estimate = providers.route(origin, approach, signal, { fastest: true })
      routes.set(key, Promise.resolve(estimate).then(route => {
        if (excludedPoint && route?.status === 'route_found' && Number.isFinite(route.duration_seconds) &&
          route.duration_seconds > maxDrivingSeconds) {
          search.driving_routes_over_limit = (search.driving_routes_over_limit ?? 0) + 1
        }
        return route
      }))
    }
    return routes.get(key)
  }
  await mapLimited(ready, async (row, index) => {
    if (signal.aborted) return
    const point = { ...row.point, name: row.place.source === 'grid' ? '지도에 등록된 관측 보행 지점' : row.place.name }
    const assessed = assessSite(point, inputs[index], slots, now)
    if (assessed.counts.insufficient_data) gap('candidate_data_missing')
    if (!assessed.suitable.length) return
    for (const parking of row.options) {
      signal.throwIfAborted()
      const route = await routeFor(parking)
      if (!route) continue
      signal.throwIfAborted()
      if (route.status !== 'route_found' || !Number.isFinite(route.duration_seconds) || route.duration_seconds < 0) {
        gap('route_data_missing'); continue
      }
      if (route.duration_seconds > maxDrivingSeconds) continue
      const walk = providers.observationWalk?.({ roadEndpoint: route.road_endpoint, parking, observation: point, at: now })
      const published = row.place.pedestrianWayIds ? row.place : null
      const accessible = assessed.suitable.flatMap(slot => {
        const access = nightAccessFor(walk, slot, published, parking)
        return access ? [{ slot, access }] : []
      })
      if (!accessible.length) { search.access_rejected++; gap('night_access_unverified'); continue }
      const totalSeconds = route.duration_seconds + walk.duration_seconds
      const footStart = walk.legs.parking_to_observation.foot_start ?? parking
      for (const { slot, access } of accessible) {
        const latestDeparture = slot.at - totalSeconds * 1000
        // Round the suggested departure down so the printed minute is usable.
        const depart = departure ?? Math.max(now, Math.floor(latestDeparture / 60_000) * 60_000)
        if (depart + totalSeconds * 1000 > slot.at) continue
        choices.push({ ...slot, journey: { totalSeconds, departure: depart, output: {
          mode: 'car', departure_at: formatTime(depart), driving_seconds: route.duration_seconds,
          walking_seconds: walk.duration_seconds, arrival_at: formatTime(depart + totalSeconds * 1000),
          parking: { name: parking.name, lat: parking.lat, lng: parking.lng },
          maps: { driving: kakaoDriveLink(origin, parking.approach ? { ...parking.approach, name: parking.name } : parking),
            parking: kakaoMapLink(parking, parking.name),
            walking: kakaoWalkLink({ ...footStart, name: '주차 후 보행 시작점' }, point), observation: kakaoMapLink(point, point.name) },
          night_access_basis: access.basis, night_access_sources: access.sources,
          traffic_basis: route.source?.valid_for_future_departure === true ? 'departure_forecast' : 'current_at_lookup',
          traffic_retrieved_at: route.source?.retrieved_at ?? null,
        } } })
      }
    }
  }, 2)
  signal.throwIfAborted()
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
    const excludeOrigin = args.exclude_origin === true
    const canTravel = args.travel_mode !== undefined && args.max_travel_minutes !== undefined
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
    const forecastLimit = Math.floor((now + koreaOffset) / dayMs) * dayMs - koreaOffset + 4 * dayMs - hourMs
    const requestedEnd = exact ?? (args.observe_until === undefined ? forecastLimit : parseInstant(args.observe_until))
    if ((exact === null ? requestedEnd < start : exact < earliest) ||
        args.depart_at !== undefined && parseInstant(args.depart_at) < now - 60_000) return { ...base,
      status: 'invalid_time_range', origin: originPoint, reason: '현재 이후의 출발·관측 시간대를 입력해 주세요.' }
    const end = Math.min(forecastLimit, requestedEnd)
    const slots = exact !== null && exact <= forecastLimit
      ? [{ from: exact, until: exact, at: exact, night: observingNight(exact) }] : observationSlots(start, end)
    const today = observingNight(now)
    const search = { start_at: formatTime(start), end_at: end >= start ? formatTime(end) : null,
      forecast_horizon_end: formatTime(forecastLimit), examined_slots: slots.length,
      examined_places: 0, driving_routes_checked: 0, incomplete: false, gaps: [],
      ...(excludeOrigin && { exclude_origin: true }) }
    const result = { ...base, origin: originPoint, search }
    const gap = reason => { search.incomplete = true; if (!search.gaps.includes(reason)) search.gaps.push(reason) }
    if (requestedEnd > forecastLimit || start > forecastLimit) gap('requested_beyond_forecast')
    if (!slots.length) return { ...result, status: 'no_plan',
      reason: exact !== null ? '요청한 시각이 확인할 수 있는 예보 범위 밖입니다.' :
        '예보 범위와 지정한 시간대에 15분 이상 확인할 수 있는 관측 구간이 없습니다.' }

    let local, earlyPlan
    if (!excludeOrigin) {
      const [input] = await providers.conditions([origin], signal)
      local = assessSite(originPoint, input, slots, now)
      search.examined_places = 1
      search.origin_slots = local.counts
      if (local.counts.insufficient_data) gap('origin_data_missing')
      earlyPlan = withSkyTargets(local.suitable.filter(slot => slot.night === today).sort(orderSlots))
    }
    const best = args.timing_preference === 'best_available'
    const choices = [...(local?.suitable ?? [])]
    if (canTravel && (best || !earlyPlan)) {
      if (args.travel_mode === 'car') {
        try { await collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices }) }
        catch (error) {
          if (parent?.aborted || !deadline.aborted) throw error
          gap('search_deadline')
        }
      } else {
        gap('route_mode_unavailable')
      }
    }

    const completedAt = clock()
    const ranked = choices.filter(slot => slot.at >= completedAt &&
      (!slot.journey || slot.journey.departure >= (departure === null ? completedAt : completedAt - 60_000))).sort((a, b) =>
      (best ? 0 : Number(b.night === today) - Number(a.night === today)) || orderSlots(a, b))
    const chosen = (!best && earlyPlan?.at >= completedAt && earlyPlan) || withSkyTargets(ranked)
    if (!chosen) return { ...result, status: 'no_plan', reason: ranked.length ?
      '관측 조건이 나은 시간은 있었지만 맨눈 관측 대상으로 안내할 밝은 별을 충분한 고도에서 확인하지 못했습니다.' :
      noPlanReason(local?.counts, search, canTravel) }
    return { ...result, status: chosen.night === today ? 'observe_today' : 'observe_later',
      ...(chosen.night !== today && { tonight_reason: tonightReason(local, slots, today, search, ranked) }),
      plan: { place: chosen.point, observe_at: formatTime(chosen.at), observing_night: chosen.night,
        window: { start_at: formatTime(chosen.from), end_at: formatTime(chosen.until) },
        conditions: summarizedConditions(chosen), sky_targets: chosen.targets,
        ...(chosen.journey ? { journey: chosen.journey.output } : {}) } }
  }
}

function withSkyTargets(options) {
  for (const slot of options) {
    const targets = skyTargets(slot.point, slot.at)
    if (targets) return { ...slot, targets }
  }
  return null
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

function noPlanReason(counts, search, canTravel) {
  if (search.gaps.includes('route_mode_unavailable')) return search.exclude_origin ?
    '요청한 이동 수단으로 갈 수 있는 관측 장소의 경로와 야간 접근을 확인하지 못했습니다.' :
    '이동 수단의 경로와 야간 접근을 확인할 수 없고, 현재 위치에서도 추천할 시간대를 찾지 못했습니다.'
  if (canTravel && search.access_rejected) return '별 보기 좋은 예보가 있는 후보도 있었지만, 야간 출입과 관측 지점까지의 경로를 확인하지 못했습니다.'
  if (search.incomplete) return '확인한 범위에서 관측을 권할 충분한 근거를 찾지 못했습니다. 일부 자료 또는 탐색이 미완료입니다.'
  if (search.exclude_origin) {
    if (search.driving_routes_checked > 0 && search.driving_routes_over_limit === search.driving_routes_checked) {
      return `조회한 차량 경로가 모두 주행 한도 ${search.max_travel_minutes}분을 넘어 추천할 다른 장소를 찾지 못했습니다.`
    }
    return '확인한 범위에서 주행 한도와 관측·야간 접근 조건을 함께 충족하는 다른 장소를 찾지 못했습니다.'
  }
  if (counts.poor_weather && !counts.suitable && !search.weather_qualified_places) {
    return '확인한 예보에서 구름·강수·시정 조건을 함께 만족하는 관측 시간과 장소를 찾지 못했습니다.'
  }
  if (!counts.poor_weather && !counts.suitable && !search.weather_qualified_places) return '확인한 범위에 천문학적 밤의 관측 구간이 없습니다.'
  return '확인한 예보와 이동 범위에서 관측 조건을 충족하는 시간과 장소를 찾지 못했습니다.'
}
