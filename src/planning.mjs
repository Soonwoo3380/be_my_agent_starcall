import {observingEnvironment, regionalComparison, spatialContrast} from '../core/observing-environment.mjs'
import { calculateObservationScore, relativeObservationQuality, scorePolicy } from '../core/observation-score.ts'
import { arrivalForecast, moonConditionAt, observationSnapshotAt, preparationMinutes, targetAt } from '../core/observation-window.ts'
import { mapLimited } from '../core/data-client.ts'
import { haversineMeters } from '../core/discovery.ts'
import { hourMs, placeProviderErrors, source } from './providers.mjs'
import { kakaoDriveLink, kakaoMapLink } from './kakao-maps.mjs'
import { lightingSources } from './local-light.mjs'
import { carVisitScope, createObservationPlanner } from './plan-observation.mjs'
import { baseForecastDays, extendedForecastDays, forecastLimitKst } from './observation-horizon.mjs'
import { namedSkyDirection } from './sky-targets.mjs'

const legacyReferenceThreshold = 90
const operationTimeoutMs = 52_000
const routeBudget = 12
const iso = ms => new Date(ms).toISOString()
const local = ms => {
  const stamp = iso(ms + 9 * hourMs)
  const precision = ms % 60_000 === 0 ? 16 : ms % 1000 === 0 ? 19 : 23
  return stamp.slice(0, precision) + '+09:00'
}
const hourlyFloor = ms => Math.floor(ms / hourMs) * hourMs
const hourlyCeil = ms => Math.ceil(ms / hourMs) * hourMs
const forecastFields = ['weather', 'air']
const round = n => Math.round(n * 10) / 10
const pct = (x, lo = 0, hi = 100) => Number.isFinite(x) && x >= lo && x <= hi
const inKorea = p => p.lat >= 33 && p.lat <= 38.7 && p.lng >= 124 && p.lng <= 132
const noRows = { weather: { value: null, status: 'not_requested' }, air: { value: null, status: 'not_requested' },
  nightlight: { value: null, status: 'not_requested' } }
const commonLimits = [
  '관측 점수는 기존 약한 별 관측용 정책 지표입니다. 단위는 점이며 실제 성공 확률이 아닙니다.',
  '기상·대기질 모델 예보와 월간 위성 야간광을 사용합니다. 현장의 하늘과 개별 조명은 달라질 수 있습니다.',
]
const weatherBlocksObservation = weather => weather?.cloudCover === 100 || weather?.visibility === 0 ||
  [45, 48].includes(weather?.weatherCode) || weather?.weatherCode >= 51 || weather?.precipitation >= 0.1
const nearestLimits = { routes: 18, routeConcurrency: 3, radiusKm: 30, travelMinutes: 45 }
const routeAccessErrors = new Set(['road-unreachable', 'route-unavailable', 'same-location', 'ferry-required'])

function pointSources(data) {
  return Object.fromEntries([
    ...forecastFields.map(key => {
      const { value, retrievedAt, status } = data[key]
      return [key, source(key, { status, retrieved_at: retrievedAt ?? null, model_issue_time: null,
        first_hour: value ? value.time[0] + '+09:00' : null,
        last_hour: value ? value.time.at(-1) + '+09:00' : null })]
    }),
    ['nightlight', source('nightlight', { status: data.nightlight.status, retrieved_at: data.nightlight.retrievedAt ?? null,
      measurement_month: data.nightlight.value?.period ?? null,
      measurement_period_end: data.nightlight.value ? iso(data.nightlight.value.measuredAt) : null })],
    ['astronomy', source('astronomy', { status: 'calculated' })],
  ])
}

function observation(point, time, data, now, withDetails = true) {
  const sampleHour = hourlyFloor(time)
  const forecastTarget = targetAt(sampleHour)
  const snapshot = observationSnapshotAt(point, forecastTarget, data.weather.value, data.air.value, data.nightlight.value, time)
  const weather = snapshot.weather.weather ?? null
  // The original score permits partial reference scores. Publish a reference
  // only while a real weather sample with cloud cover is present for this hour.
  const score = weather && pct(weather.cloudCover)
    ? calculateObservationScore(snapshot.weather, snapshot.air, snapshot.moon, snapshot.nightlight, now) : null
  const relativeQuality = relativeObservationQuality(score, data.nightlight.value)
  const { sunAltitude, altitude, illumination, aboveHorizon } = snapshot.moon
  const environment = observingEnvironment({weather, air:snapshot.air, moon:snapshot.moon, screen:data.nightlight, regional:data.regional, now})
  const row = {
    ...(withDetails ? {environment, direct_light:data.directLight ?? {status:'local_exposure_unknown'}} : {environment_status:environment.status}),
    observe_at: local(time), forecast_sample_at: weather ? local(sampleHour) : null,
    status: score?.dataUsable ? 'evaluated' : environment.status==='characterized' ? 'environment_assessed' : weather ? 'insufficient_data' : 'forecast_unavailable',
    score: score?.total ?? null, score_status: score?.dataUsable ? 'usable' : score ? 'reference_only' : 'unavailable',
    relative_quality: relativeQuality === null ? null : round(relativeQuality), weather_blocks_observation: weatherBlocksObservation(weather),
    input_coverage_pct: score?.coverage ?? null, cloud_cover_pct: weather?.cloudCover ?? null,
    precipitation_probability_pct: weather?.precipitationProbability ?? null, precipitation_mm: weather?.precipitation ?? null,
    moon_altitude_deg: round(altitude), moon_illumination_pct: round(illumination), sun_altitude_deg: round(sunAltitude),
    astronomical_night: sunAltitude <= -18,
  }
  if (!withDetails) return row
  return {
    ...row,
    weather: weather && { weather_code: weather.weatherCode, visibility_meters: weather.visibility },
    air_quality: snapshot.air.status === 'ready' ? { pm25_ug_m3: snapshot.air.pm25, pm10_ug_m3: snapshot.air.pm10 } : null,
    nightlight: data.nightlight.value && {
      measurement_month: data.nightlight.value.period, unit: 'nW/cm²/sr',
      local_radiance: data.nightlight.value.localRadiance, neighborhood_adjusted_radiance: data.nightlight.value.radiance,
      cloud_free_observations: data.nightlight.value.observations, surrounding_samples: data.nightlight.value.neighborhoodSamples,
      older_month_fallback: data.nightlight.value.fallback,
    },
    moon_above_horizon: aboveHorizon,
    limiting_factors: score?.limits ?? [],
    favorable_factors: score?.components.filter(c => c.points >= 0.9 * c.maximum).map(c => c.label) ?? [],
    uncertainties: [
      ...(score?.limitations ?? []), ...(score?.notes ?? []),
      ...(!weather ? ['해당 시각의 기상 예보 표본을 확보하지 못했습니다.'] : []),
      ...(!data.nightlight.value ? ['해당 지점의 위성 야간광 값을 확보하지 못했습니다.'] : []),
    ],
    sources: pointSources(data),
  }
}

function makeWindow(a, b) {
  if (![a,b].every(row => row.astronomical_night && ['characterized','weather_obstructed'].includes(row.environment_status))) return null
  const score = [a,b].every(row => row.score_status === 'usable') ? Math.min(a.score,b.score) : null
  return {
    start: a.observe_at, end: b.observe_at, score,
    threshold_met: score === null ? null : score >= legacyReferenceThreshold,
    relative_quality: [a,b].every(row => Number.isFinite(row.relative_quality)) ? Math.min(a.relative_quality,b.relative_quality) : null,
    observation_conditions: a.weather_blocks_observation || b.weather_blocks_observation ? 'poor_weather' : 'assessable',
    reason: '두 정시의 기상 장해와 지역 자료를 확인했습니다. 기존 점수는 양쪽에 유효한 값이 있을 때만 표시합니다.',
    endpoints: [a, b],
  }
}

function missing(location) {
  return { status: 'location_unresolved', ...location,
    message: '위치를 하나로 확인할 수 없습니다. 도로명 주소 또는 WGS84 좌표를 입력해 주세요.' }
}

function unresolvedLocation(location) {
  if (!placeProviderErrors.has(location.reason)) return missing(location)
  return { ...location, status: 'external_api_error',
    message: '카카오 장소·주소 조회를 사용할 수 없습니다. WGS84 좌표로 위치를 지정할 수 있습니다.' }
}

function accessStatus(candidate) {
  const parking = candidate ? {
    status: candidate.vehicleDestination.kind === 'parking' ? 'map_registered' : 'catalogue_note_only',
    name: candidate.parkingName, distance_to_observation_straight_line_meters: candidate.parkingDistanceMeters,
    mapped_fee: candidate.parkingFee, opening_and_availability: 'unverified',
  } : { status: 'unverified', opening_and_availability: 'unverified' }
  return {
    visitability: 'unverified', private_property: 'unverified', nighttime_access: 'unverified', onsite_safety: 'unverified',
    parking, walking_connection: 'unverified', ...(candidate ? { notes: candidate.sourceNote } : {}),
  }
}

function ranked(candidates) {
  return candidates.sort((a, b) => {
    const group = c => c.status === 'qualified_conditions' ? 0 : c.travel_budget === 'within' ? 1 : 2
    return group(a) - group(b) ||
      (a.travel.distance_meters ?? Infinity) - (b.travel.distance_meters ?? Infinity) ||
      a.travel.straight_line_meters - b.travel.straight_line_meters || a.name.localeCompare(b.name, 'ko')
  })
}

export function arrivalObservation(point, instant, input, now) {
  const sample = arrivalForecast(instant, input.weather.value, input.air.value)
  const { weather, air } = sample
  const moon = moonConditionAt(point.lat, point.lng, sample.target, instant)
  const light = input.nightlight.value
  const score = calculateObservationScore(weather, air, moon, light && { ...light, status: 'ready' }, now)
  const quality = relativeObservationQuality(score, light)
  const extremes = quality === null ? [] : [hourlyFloor(instant), hourlyCeil(instant)].map(t => {
    if (t === instant) return quality
    const neighbor = arrivalForecast(t, input.weather.value, input.air.value)
    const snapshot = calculateObservationScore({ ...neighbor.weather, time: moon.time }, { ...neighbor.air, time: moon.time },
      moon, light && { ...light, status: 'ready' }, now)
    return relativeObservationQuality(snapshot, light)
  })
  const scoreUsable = quality !== null && extremes.every(q => q !== null)
  const environment = observingEnvironment({weather:weather.weather, air, moon, screen:input.nightlight, regional:input.regional, now})
  const usable = ['characterized','weather_obstructed'].includes(environment.status)
  const poorWeather = environment.status==='weather_obstructed'
  const astronomy = { sun_altitude_deg: round(moon.sunAltitude), moon_altitude_deg: round(moon.altitude),
    moon_illumination_pct: round(moon.illumination) }
  return {
    astronomical_night: moon.sunAltitude <= -18, usable, environment, score: scoreUsable ? round(quality) : null,
    quality_range: scoreUsable ? { low: Math.floor(Math.min(quality, ...extremes) * 10) / 10,
      high: Math.ceil(Math.max(quality, ...extremes) * 10) / 10 } : null,
    status: moon.sunAltitude > -18 ? 'not_astronomical_night' : !usable ? 'insufficient_data' :
      poorWeather ? 'poor_weather' : 'comparable',
    legacy_policy_score: score?.dataUsable ? score.total : null,
    forecast_sample_hours: [...new Set([sample.from, sample.to])].map(t => t + '+09:00'),
    cloud_cover_pct: weather.weather.cloudCover === null ? null : round(weather.weather.cloudCover),
    precipitation_probability_pct: weather.weather.precipitationProbability, precipitation_mm: weather.weather.precipitation,
    weather_code: weather.weather.weatherCode,
    visibility_meters: weather.weather.visibility === null ? null : Math.round(weather.weather.visibility), ...astronomy,
    pm25_ug_m3: air.pm25 === null ? null : round(air.pm25), pm10_ug_m3: air.pm10 === null ? null : round(air.pm10),
    nightlight: light ? { unit: 'nW/cm²/sr', local_radiance: light.localRadiance,
      local_spatial_range: light.localSpatialRange ?? null, adjusted_radiance: light.radiance, cloud_free_observations: light.observations, surrounding_samples: light.neighborhoodSamples } : null,
    direct_light: input.directLight ?? { status: 'local_exposure_unknown' },
    ground_sky_brightness_mag_arcsec2: null, naked_eye_limiting_magnitude: null,
    uncertainties: [...(score?.limitations ?? []), ...(score?.notes ?? []),
      ...(quality !== null && !scoreUsable ? ['인접 시간의 예보 표본이 부족해 조건 차이를 비교할 수 없습니다.'] : [])],
  }
}

// Over a half-hour interval altitude changes by under 4° from the nearest endpoint.
// Allow another 2° for the search area (up to 80.5 km) and calculation margin.
function canReachAstronomicalNight(origin, start, end) {
  const halfHour = hourMs / 2
  for (let t = start; t < end; t += halfHour) {
    if (moonConditionAt(origin.lat, origin.lng, targetAt(t), t).sunAltitude <= -12) return true
  }
  return moonConditionAt(origin.lat, origin.lng, targetAt(end), end).sunAltitude <= -12
}

export function relativeImprovement(origin, destination, minimumQuality) {
  if (destination.status !== 'comparable' || !origin.usable || !origin.astronomical_night ||
    minimumQuality !== undefined && (!destination.quality_range || destination.quality_range.low < minimumQuality)) return null
  const conservative = destination.quality_range && origin.quality_range
    ? round(destination.quality_range.low-origin.quality_range.high) : null
  const weatherImproved = origin.status === 'poor_weather'
  const regional = regionalComparison(origin,destination)
  const contrast = regional?.darker ? regional.basis : null
  if (!weatherImproved && !contrast) return null
  // A darker regional layer alone does not outweigh a clearly worse cloud forecast.
  const cloudChange = [destination.cloud_cover_pct,origin.cloud_cover_pct].every(Number.isFinite) ? round(destination.cloud_cover_pct-origin.cloud_cover_pct) : null
  if (cloudChange!==null && cloudChange>0 || (weatherImproved && regional?.brighter)) return null
  // Compare only inventories with positive local records at both points.
  // Missing registers or an incomplete match cannot establish lower exposure.
  const left = origin.direct_light.by_source ?? {}, right = destination.direct_light.by_source ?? {}
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter(k => left[k]?.nearest_m != null || right[k]?.nearest_m != null)
  const comparable = keys.length > 0 && keys.every(k => left[k]?.nearest_m != null && right[k]?.nearest_m != null)
  const closer = keys.some(k => left[k]?.nearest_m != null && right[k]?.nearest_m != null &&
    right[k].nearest_m < left[k].nearest_m)
  const direct = closer ? 'closer_registered_source' : comparable ? 'registered_sources_no_closer' : 'unknown'
  const oa=origin.environment, da=destination.environment
  const monthlyCorroboration=oa.monthly_period && oa.monthly_period===da.monthly_period &&
    Number.isFinite(oa.monthly_centre_radiance) && Number.isFinite(da.monthly_centre_radiance) &&
    da.monthly_centre_radiance<oa.monthly_centre_radiance
  return { annual_gain_corroborated:contrast==='annual_persistent' ? Boolean(weatherImproved || monthlyCorroboration) : null,
    score_delta: destination.score!==null && origin.score!==null ? round(destination.score - origin.score) : null, conservative_gain: conservative, weather_improved: weatherImproved,
    separated_regional_radiance: Boolean(contrast), comparison_layer:contrast, local_light_comparison: direct,
    cloud_cover_change_pct: cloudChange,
    adjusted_nightlight_change: contrast==='monthly_regional' ? round(destination.nightlight.adjusted_radiance - origin.nightlight.adjusted_radiance) : null }
}

export function nearestOnFrontier(rows) {
  // Travel time is primary once the comparison establishes a gain. Keep only
  // candidates that improve on all earlier travel times for their gain type.
  const gainOrder = (a, b) => Number(b.improvement.weather_improved) - Number(a.improvement.weather_improved) ||
    b.improvement.conservative_gain - a.improvement.conservative_gain
  const graded = rows.filter(row => journeyGrade(row) !== 'reference')
  if (graded.length) {
    graded.sort((a,b) => (a.travel.duration_seconds+a.walkSeconds)-(b.travel.duration_seconds+b.walkSeconds) ||
      a.place.id.localeCompare(b.place.id))
    return {chosen:graded[0],count:graded.length}
  }
  const supported = rows.filter(row => row.improvement.local_light_comparison === 'registered_sources_no_closer')
  const ordered = [...(supported.length ? supported : rows)].sort((a, b) => a.travel.duration_seconds - b.travel.duration_seconds ||
    gainOrder(a, b) || a.place.id.localeCompare(b.place.id))
  const frontier = []
  for (const item of ordered) {
    if (!frontier.length || gainOrder(item, frontier.at(-1)) < 0) frontier.push(item)
  }
  return { chosen: frontier[0] ?? null, count: frontier.length }
}

function journeyGrade(item) {
  if (!item || !Number.isFinite(item.walkSeconds) || item.improvement.local_light_comparison === 'closer_registered_source') return 'reference'
  if (item.improvement.annual_gain_corroborated===false) return 'reference'
  const terminal=item.walk?.legs?.parking_to_observation
  if (!terminal?.terminal_is_pedestrian_path || !terminal.off_mapped_vehicle_area) return 'reference'
  const site = item.observation.environment.site
  const hours=site.published_day_access_area?.day_visit_hours_kst
  const localHour=new Date(item.at+9*hourMs).getUTCHours()
  if (hours && (localHour<hours[0] || localHour>=hours[1])) return 'reference'
  if (item.improvement.comparison_layer === 'monthly_regional' && item.walk?.night_access === 'mapped_24_7' && site.mapped_public_24h_area &&
      item.improvement.local_light_comparison === 'registered_sources_no_closer' &&
      !site.mapped_features?.some(f => ['lit_yes','wood','building'].includes(f))) return 'recommended'
  return 'conditional'
}

function sameObservationArrival(point, destination, travel) {
  const endpoint = travel.road_endpoint
  return endpoint && haversineMeters(point, destination) <= 1 && haversineMeters(point, endpoint) <= 1
}

export function createPlanning({ providers, clock = Date.now }) {
  function context(parent, relative = false) {
    const now = clock()
    const deadline = AbortSignal.timeout(operationTimeoutMs)
    return { now, signal: parent ? AbortSignal.any([parent, deadline]) : deadline,
      base: { timezone: 'Asia/Seoul', evaluated_at: iso(now), ...(relative ? {} : {
        score_policy: scorePolicy.version, legacy_reference_threshold: legacyReferenceThreshold, limitations: commonLimits }) } }
  }

  async function evaluateFocus(point, time, focus, targetName, targetNames, now, signal, base) {
    const stamp = targetAt(time)
    const result = { ...base, location: point, observe_at: local(time), focus }
    const directions = focus === 'target_direction' ? (targetNames ?? [targetName]).map(requested_name => {
      const direction = namedSkyDirection(point, time, requested_name)
      return { requested_name, status: direction ? 'direction_calculated' : 'target_unavailable', ...(direction ?? {}) }
    }) : []
    const notFound = name => `${name}의 방향을 계산할 천체 자료를 확인하지 못했어요.`
    if (directions.length && directions.every(direction => direction.status === 'target_unavailable')) {
      return { ...result, status: 'target_unavailable',
        ...(targetNames ? { target_directions: directions } : { target_name: targetName }),
        answer: directions.map(direction => notFound(direction.requested_name)).join('\n') }
    }
    const days = time <= forecastLimitKst(now, baseForecastDays) ? baseForecastDays : extendedForecastDays
    const sampleTime = hourlyFloor(time)
    const needsPrecipitation = focus === 'clouds_and_precipitation'
    const series = sampleTime >= hourlyFloor(now) && time <= forecastLimitKst(now, days)
      ? await (needsPrecipitation ? providers.cloudPrecipitationForecast?.(point, days, signal) :
        providers.cloudForecast(point, days, signal)) : null
    const sample = targetAt(sampleTime)
    const snapshot = observationSnapshotAt(point, sample, series, null, null, time)
    const { altitude, illumination, aboveHorizon, sunAltitude } = snapshot.moon
    const value = snapshot.weather.weather?.cloudCover
    const clouds = pct(value) ? round(value) : null
    const weather = { cloud_cover_pct: clouds, forecast_sample_at: clouds === null ? null : local(sampleTime) }
    const sampleLabel = time !== sampleTime ? `${sample.displayTime} 기준 ` : ''
    const cloudText = clouds === null ? '해당 시각의 구름 예보는 확인하지 못했어요.' :
      `${sampleLabel}구름은 ${clouds}%로 예보됐어요.`
    const placeTime = `${point.name} · ${stamp.displayTime}`
    if (needsPrecipitation) {
      const value = snapshot.weather.weather?.precipitationProbability
      const rain = pct(value) ? round(value) : null
      const rainText = rain === null ? '강수확률 예보는 확인하지 못했어요.' : `${sampleLabel}강수확률은 ${rain}%예요.`
      return { ...result, ...weather, precipitation_probability_pct: rain,
        forecast_sample_at: clouds !== null || rain !== null ? local(sampleTime) : null,
        status: clouds !== null && rain !== null ? 'evaluated' : clouds !== null || rain !== null ? 'partial_forecast' : 'forecast_unavailable',
        answer: `${placeTime}. ${cloudText} ${rainText}` }
    }
    if (directions.length) {
      const positions = directions.map(direction => {
        if (direction.status === 'target_unavailable') return notFound(direction.requested_name)
        const anchor = direction.reference_name ? ` (${direction.reference_name} 기준)` : ''
        const position = `${direction.name}${anchor} 방향은 ${direction.direction}, 고도 약 ${direction.altitude_deg}°예요.`
        const limitation = !direction.above_horizon ? ' 기준 천체가 지평선 아래에 있어요.' :
          direction.members?.some(member => !member.above_horizon) ? ' 일부 구성 별은 아직 지평선 아래에 있어요.' : ''
        return `${position}${limitation}${direction.hint ? ' ' + direction.hint : ''}`
      })
      const visibility = sunAltitude >= 0 ? ' 해가 떠 있어 맨눈으로 찾기 어려워요.' :
        clouds === null ? '' : clouds > 50 ? ' 구름에 가려 맨눈으로 찾기 어려울 수 있어요.' : ''
      const [{ requested_name, status, ...singleDirection }] = directions
      return { ...result, ...weather, status: directions.some(direction => direction.status === 'target_unavailable')
        ? 'partial_direction' : 'direction_calculated',
        ...(targetNames ? { target_directions: directions } : { target_direction: singleDirection }),
        answer: `${placeTime}.${targetNames ? '\n' : ' '}${positions.join('\n')}\n${cloudText}${visibility}` }
    }
    const moonText = aboveHorizon ? `달은 고도 ${round(altitude)}°에 떠 있고 밝은 면은 약 ${round(illumination)}%예요.` :
      `달은 지평선 아래(고도 ${round(altitude)}°)에 있어 달빛 방해가 적어요.`
    const cloudAssessment = clouds !== null && clouds > 50 ? ' 구름에 별이 가려질 수 있어요.' : ''
    return { ...result, ...weather, status: clouds === null ? 'forecast_unavailable' : 'evaluated',
      moon_altitude_deg: round(altitude), moon_illumination_pct: round(illumination), moon_above_horizon: aboveHorizon,
      answer: `${placeTime}. ${cloudText} ${moonText}${cloudAssessment}` }
  }

  async function evaluateLocation({ location, observe_at, focus, target_name, target_names }, parent) {
    const { now, signal, base } = context(parent, Boolean(focus))
    const time = parseInstant(observe_at)
    const point = await providers.resolve(location, signal)
    if (point.unresolved) {
      const unresolved = unresolvedLocation(point)
      return { ...base, ...unresolved, ...(focus && { focus, answer: unresolved.message }) }
    }
    if (focus) return evaluateFocus(point, time, focus, target_name, target_names, now, signal, base)
    const current = time >= hourlyFloor(now) && time < hourlyFloor(now) + 96 * hourMs && Math.abs(point.lat) < 89
    const [[data],direct] = current ? await Promise.all([providers.conditions([point], signal),providers.localLighting?.([point]) ?? []]) : [[noRows],[]]
    return { ...base, location: point, ...observation(point, time, {...data,directLight:direct[0]}, now), access: accessStatus() }
  }

  async function bestTime({ location, start_at, end_at }, parent) {
    const { now, signal, base } = context(parent)
    const start = parseInstant(start_at), end = parseInstant(end_at)
    if (end <= start || end - start > 72 * hourMs) return { ...base, status: 'invalid_time_range',
      message: '종료 시각은 시작 이후여야 하며 탐색 구간은 최대 72시간입니다.' }
    const point = await providers.resolve(location, signal)
    if (point.unresolved) return { ...base, ...unresolvedLocation(point) }
    const overlap = end >= now && start < hourlyFloor(now) + 96 * hourMs && Math.abs(point.lat) < 89
    const [data] = overlap ? await providers.conditions([point], signal) : [noRows]
    const rows = []
    const hours = Math.max(0, Math.floor((end - hourlyCeil(start)) / hourMs) + 1)
    for (let i = 0; i < hours; i++) {
      const at = hourlyCeil(start) + i * hourMs
      rows.push(observation(point, at, at < now ? noRows : data, now, false))
    }
    const windows = rows.slice(0, -1).map((row, i) => makeWindow(row, rows[i + 1])).filter(Boolean)
    // 00:00–05:59 belongs to the preceding evening.
    const nightly = new Map()
    for (const w of windows.sort((a, b) => Number(b.observation_conditions === 'assessable') - Number(a.observation_conditions === 'assessable') ||
      b.relative_quality - a.relative_quality || a.start.localeCompare(b.start))) {
      const night = local(parseInstant(w.start) - 6 * hourMs).slice(0, 10)
      if (!nightly.has(night)) nightly.set(night, { observing_night: night, ...w })
    }
    const recommendations = [...nightly.values()]
    const shortSamples = hours < 2 ? [...new Set(hours ? [start, hourlyCeil(start), end] : [start, end])]
      .map(at => observation(point, at, at < now ? noRows : data, now, false)) : []
    const shortConditions = shortSamples.length === 0 ? null :
      shortSamples.some(row => row.astronomical_night && row.weather_blocks_observation) ? 'poor_weather' :
      shortSamples.every(row => row.environment_status === 'characterized') ? 'assessable' : 'unconfirmed'
    const hasForecast = [...rows, ...shortSamples].some(r => r.forecast_sample_at)
    return { ...base, status: shortConditions === 'assessable' || recommendations.some(w => w.observation_conditions === 'assessable')
      ? 'evaluated' : shortConditions === 'poor_weather' || recommendations.length ? 'poor_observing_conditions' :
      hasForecast ? 'no_usable_dark_window' : 'forecast_unavailable',
    location: point, requested_range: { start: local(start), end: local(end) },
    sources: pointSources(data), recommended_windows: recommendations, hourly: rows, access: accessStatus(),
    ...(shortConditions && { requested_interval_assessment: {
      start: local(start), end: local(end), observation_conditions: shortConditions,
      forecast_samples_at: [...new Set(shortSamples.map(row => row.forecast_sample_at).filter(Boolean))],
      endpoints: shortSamples,
      reason: '요청 구간의 양 끝과 포함된 정시를 예보와 대조했습니다. 분 단위 기상 변화는 확인하지 못합니다.',
    } }),
    uncertainty: '정시 예보에서 비교한 참고 시간입니다. threshold_met은 기존 점수의 호환 표기입니다.' }
  }

  async function lookupAmenities({ location, include_lodging = false, parking_radius_meters, lodging_radius_meters }, parent) {
    const { signal, base } = context(parent)
    const point = await providers.resolve(location, signal)
    if (point.unresolved) return { ...base, ...unresolvedLocation(point) }
    if (!inKorea(point)) return { ...base, status: 'area_unsupported', location: point }
    const amenities = await providers.amenities(point, include_lodging, signal, parking_radius_meters, lodging_radius_meters)
    return { ...base, status: [amenities.parking, amenities.lodging].some(p => p.status === 'unavailable') ? 'insufficient_data' : 'looked_up',
      location: point, amenities: { ...amenities, parking: { ...amenities.parking, places: amenities.parking.places.slice(0, 5) } },
      access: accessStatus(), reason: '반경 내 지도 등록 시설입니다. 개방·예약·주차 공간과 보행 연결은 미확인입니다.' }
  }

  async function findNearest({ origin: location, depart_at, max_travel_minutes, search_radius_km, include_lodging = false,
    min_observation_quality, observe_from, observe_until }, parent) {
    const { now, signal, base } = context(parent, true)
    const maxSeconds = (max_travel_minutes ?? nearestLimits.travelMinutes) * 60
    const radius = (search_radius_km ?? nearestLimits.radiusKm) * 1000
    const departure = depart_at === undefined ? now : parseInstant(depart_at)
    const requestedStart = observe_from === undefined ? null : parseInstant(observe_from)
    const requestedEnd = observe_until === undefined ? null : parseInstant(observe_until)
    const start = Math.max(departure, requestedStart ?? departure)
    const end = Math.min(Math.max(start, departure + maxSeconds * 1000), requestedEnd === null ? Infinity : requestedEnd - 1)
    const origin = await providers.resolve(location, signal)
    if (origin.unresolved) return { ...base, ...unresolvedLocation(origin) }
    const search = { radius_meters: radius, max_travel_minutes: maxSeconds / 60, route_cap: nearestLimits.routes,
      in_radius: null, screened: 0, routes_checked: 0, routes_found: 0, incomplete: true,
      selection_scope: 'checked_grid_and_routes', radius_basis: 'observation_coordinates', parking_radius_meters: 500 }
    const counts = { insufficient_data: 0, provider_failure: 0, access_unverified: 0, poor_observing_conditions: 0,
      travel_budget_exceeded: 0, observation_window_exceeded: 0, no_robust_improvement: 0,
      user_quality_condition_unmet: 0, route_cap_skipped: 0 }
    const summary = { ...base, score_policy: 'physical-environment-v3', recommendation_status:'withheld', travel_advice: 'withhold',
      ground_visibility_verified: false, minimum_requested_quality: min_observation_quality ?? null,
      ...(requestedStart !== null || requestedEnd !== null ? { requested_observation_window: {
        start: requestedStart === null ? null : local(requestedStart), end: requestedEnd === null ? null : local(requestedEnd),
      } } : {}),
      origin, departure_at: local(departure), origin_observation: null, search, counts }
    const stop = (status, reason) => ({ ...summary, status, reason, candidate: null,
      recommendation_status:status==='stay_at_origin' && !search.incomplete ? 'stay' : 'withheld',
      withholding_reason:status==='stay_at_origin' ? (search.incomplete?'incomplete_comparison':'no_verified_gain') :
        status==='unsuitable_time'?'twilight_or_day':summary.origin_observation?.status==='poor_weather' && status==='no_qualified_candidates' ? 'poor_weather' : status })
    if (!inKorea(origin)) return stop('area_unsupported', '대한민국 지도와 차량 경로 범위의 출발지를 입력하세요.')
    if (departure < now - 60_000) return stop('past_departure', '출발 예정 시각이 지났습니다.')
    if (requestedEnd !== null && start >= requestedEnd)
      return stop('observation_window_missed', '출발 시각 이후에 관측할 수 있는 시간이 남지 않았습니다.')
    if (start >= hourlyFloor(now) + 96 * hourMs) return stop('insufficient_data', '관측 판단을 시작할 시각이 기상 예보 범위 밖입니다.')
    if (!canReachAstronomicalNight(origin, start, end)) {
      summary.origin_observation = { ...arrivalObservation(origin, start, noRows, now), observe_at: local(start) }
      return stop('unsuitable_time', '요청에서 확인한 시각 범위가 천문학적 밤에 닿지 않습니다.')
    }

    const discovery = await providers.space(origin, radius, signal)
    const places = discovery.grid
    const workSignal = AbortSignal.any([signal, AbortSignal.timeout(38_000)])
    const diagnostics = []
    const walkedAlternatives = []
    const routeCandidates = []
    let reference = null
    let originInput
    let originAt
    search.discovery = discovery.sources
    search.direct_lighting_sources = lightingSources
    search.in_radius = places.length
    search.grid = { spacing_meters: Math.round(discovery.spacing), sampled_land_points: places.length, screened: 0 }
    const available = []
    const reasons = {}
    let comparableForecasts = 0, poorWeatherGrids = 0
    try {
      const comparisonPoints = [origin, ...places.map(place => place.observationCoordinates)]
      const groups = []
      for (let i=0;i<places.length;i+=20) groups.push(places.slice(i,i+20).map(place=>({place})))
      if (!groups.length) groups.push([])
      const batchPoints = groups.map((group,index)=>[
        ...(index===0?[origin]:[]), ...group.map(item=>item.place.observationCoordinates)])
      // Forecast and satellite archives have independent inputs. Preserve identical batch order.
      const [light,direct,regional,forecasts] = await Promise.all([
        providers.screenLight(comparisonPoints,workSignal,now),providers.localLighting?.(comparisonPoints)??[],
        providers.regionalData?.(comparisonPoints,now)??[],
        providers.forecasts ? mapLimited(batchPoints,points=>providers.forecasts(points,workSignal),2) : null])
      search.screened = search.grid.screened = Math.max(0, light.length-1)
      const period = light.find(row=>row.source)?.source
      search.nightlight = source('nightlight',{measurement_period_end:period?.periodEnd??null,
        measurement_month:period?`${period.year}-${String(period.month).padStart(2,'0')}`:null,
        screening_method:'monthly_then_separate_annual_persistent_lights',data_gaps:reasons})
      let offset=1
      for (const group of groups) for (const item of group){
        item.light=light[offset]; item.directLight=direct[offset]; item.regional=regional[offset]
        if (item.light?.status!=='available'){
          const reason=item.light?.reason??'unavailable'
          reasons[reason]=(reasons[reason]??0)+1
        }
        available.push(item); offset++
      }
      search.forecast_candidates=places.length
      search.annual_fallback_candidates=available.filter(item=>item.light?.status!=='available'&&item.regional?.annual?.status==='available').length
      const originLight=light[0]
      if(originLight?.status!=='available')search.nightlight.origin_data_gap=originLight?.reason??'unavailable'
      const inputs = await mapLimited(groups,async(group,index)=>{
        const lights=group.map(item=>item.light)
        const regions=group.map(item=>item.regional)
        if(index===0){lights.unshift(originLight);regions.unshift(regional[0])}
        if(forecasts)return forecasts[index].map((row,i)=>({...row,regional:regions[i],nightlight:{...lights[i],retrievedAt:lights[i]?.value?.retrievedAt??null}}))
        return providers.conditions(batchPoints[index],workSignal,lights)
      },2)
      originInput = inputs[0][0] ?? noRows
      if ([originInput.weather, originInput.air].some(row => row.status === 'provider_unavailable')) {
        const [retry] = await providers.conditions([origin], workSignal, [originLight])
        if (retry) originInput = { ...originInput, ...Object.fromEntries(forecastFields
          .filter(key => originInput[key].status === 'provider_unavailable').map(key => [key, retry[key]])) }
      }
      originInput = { ...originInput, directLight: direct[0] }
      const originCache = new Map()
      originAt = time => {
        if (!originCache.has(time)) originCache.set(time, arrivalObservation(origin, time, originInput, now))
        return originCache.get(time)
      }
      summary.origin_observation = { ...originAt(start), observe_at: local(start), sources: pointSources(originInput) }
      if (discovery.boundaryAvailable && !places.length) {
        const reason = radius < discovery.spacing
          ? '탐색 반경이 최소 격자 간격보다 작아 비교할 주변 좌표를 생성하지 못했습니다.'
          : '탐색 반경에서 비교할 육지 격자 좌표를 확보하지 못했습니다.'
        return stop('search_incomplete', reason)
      }
      const times = [start]
      for (let t = Math.ceil((start + 1) / (hourMs / 4)) * (hourMs / 4); t < end; t += hourMs / 4) times.push(t)
      if (end > start) times.push(end)
      if (!times.some(time => originAt(time).usable)) {
        if (summary.origin_observation.environment.status==='regional_incomplete') {
          summary.origin_partial_environment=summary.origin_observation
          summary.origin_observation=null
        }
        return stop([originInput.weather, originInput.air].some(x => x.status === 'provider_unavailable') ? 'external_api_error' : 'insufficient_data',
          '출발지의 지역 야간광 또는 해당 시간 예보가 부족해 같은 시각의 관측 조건을 비교할 수 없습니다.')
      }
      // Between adjacent hourly endpoints, continuous forecast fields are linear
      // and interval rain/codes come from the containing hour. If every bounding
      // hour is unobstructed, driving cannot remove a weather block in this window.
      let originMayBeBlocked = false
      for (let t = hourlyFloor(start); t <= hourlyCeil(end); t += hourMs) {
        const sample = originAt(t)
        if (!sample.usable || sample.status !== 'comparable') originMayBeBlocked = true
      }
      search.grids_without_possible_physical_gain = 0
      const contexts = []
      for (const [batchIndex, group] of groups.entries()) {
        for (const [index, { place }] of group.entries()) {
          const input = { ...(inputs[batchIndex][index + (batchIndex === 0 ? 1 : 0)] ?? noRows), directLight: group[index].directLight }
          const point = place.observationCoordinates
          const samples = times.map(at => ({ at, observation: arrivalObservation(point, at, input, now) }))
          if (!samples.some(sample => sample.observation.usable)) {
            counts[[input.weather, input.air].some(x => x.status === 'provider_unavailable') ? 'provider_failure' : 'insufficient_data']++
            continue
          }
          comparableForecasts++
          if(samples.every(sample=>sample.observation.status==='poor_weather')) poorWeatherGrids++
          const preview = samples.map(sample => ({ ...sample, improvement: relativeImprovement(originAt(sample.at), sample.observation, min_observation_quality) }))
            .find(sample => sample.improvement)
          if (!preview) {
            if (samples.every(sample => sample.observation.status === 'poor_weather' || sample.observation.status === 'not_astronomical_night')) counts.poor_observing_conditions++
            else if (min_observation_quality !== undefined && samples.every(sample => !sample.observation.quality_range || sample.observation.quality_range.low < min_observation_quality)) counts.user_quality_condition_unmet++
            else counts.no_robust_improvement++
            if (samples.some(sample => !sample.observation.usable || !originAt(sample.at).usable)) counts.insufficient_data++
          }
          if (!originMayBeBlocked && !spatialContrast(originAt(start), samples[0].observation)) {
            if (!regionalComparison(originAt(start),samples[0].observation)) counts.insufficient_data++
            search.grids_without_possible_physical_gain++
            continue
          }
          contexts.push({ place, input, preview })
        }
      }
      // Before spending route requests, prioritize grid points with a sampled
      // improvement. Other grid points remain eligible for exact ETA checks.
      const priority = item => !item.preview ? 0 :
        item.preview.improvement.local_light_comparison === 'registered_sources_no_closer' ? 2 : 1
      contexts.sort((a, b) => priority(b) - priority(a))
      reference = contexts.find(item => item.preview) ?? null
      if (discovery.mapAvailable) {
        const parkingRows = await mapLimited(contexts, (item) =>
          providers.amenities(item.place.observationCoordinates, false, workSignal), 3)
        const pairs = []
        const unique = new Map()
        const destinationKey = destination => `${destination.lat},${destination.lng}`
        for (let offset = 0; parkingRows.some(row => row.parking.places.length > offset); offset++) {
          for (const [index, row] of parkingRows.entries()) {
            const destination = row.parking.places[offset]
            if (!destination) continue
            const key = destinationKey(destination)
            if (!unique.has(key) && unique.size >= nearestLimits.routes) { counts.route_cap_skipped++; continue }
            unique.set(key, destination)
            pairs.push({ ...contexts[index], destination, key, parking: row.parking })
          }
        }
        counts.access_unverified += contexts.filter((item, index) => item.preview && !parkingRows[index].parking.places.length).length
        const additional = new Map()
        const byDestination = new Map()
        const groupsByDestination = new Map()
        for (const pair of pairs) {
          if (!groupsByDestination.has(pair.key)) groupsByDestination.set(pair.key, [])
          groupsByDestination.get(pair.key).push(pair)
        }
        await mapLimited([...unique], async ([key, destination]) => {
          if (workSignal.aborted) return
          let travel
          try { travel = await providers.route(origin, destination, workSignal, { fastest: true }) }
          catch (error) {
            if (parent?.aborted) throw error
            if (workSignal.aborted) { search.deadline_hit = true; return }
            counts.provider_failure++
            return
          }
          byDestination.set(key, travel)
          if (travel.status !== 'route_found' || !Number.isFinite(travel.duration_seconds) || travel.duration_seconds < 0) {
            counts[routeAccessErrors.has(travel.reason) ? 'access_unverified' : 'provider_failure']++
            return
          }
          if (travel.duration_seconds > maxSeconds) { counts.travel_budget_exceeded++; return }
          const vehicleAt = departure + travel.duration_seconds * 1000
          if (requestedEnd !== null && vehicleAt >= requestedEnd) { counts.observation_window_exceeded++; return }
          for (const item of groupsByDestination.get(key)) {
            const point = item.place.observationCoordinates
            const walkTo = observation => providers.observationWalk?.({roadEndpoint:travel.road_endpoint,
              parking:destination, observation, at:vehicleAt})
            const walk = walkTo(point)
            evaluateJourney(item, travel, vehicleAt, walk)
            const terminal=walk?.legs?.parking_to_observation
            if (!walk?.vehicle_parking_reached || terminal?.terminal_is_pedestrian_path && terminal.off_mapped_vehicle_area) continue
            const nearby = providers.nearbyWalkObservation?.({point,radiusMeters:500,at:vehicleAt})
            if (!nearby || haversineMeters(origin,nearby)>radius || haversineMeters(destination,nearby)>500) continue
            const link = walkTo(nearby)
            if (link?.status !== 'mapped_connection') continue
            const anchor = {lat:nearby.lat,lng:nearby.lng}
            const id = 'walk:'+anchor.lat+','+anchor.lng
            const place = {...item.place,id,name:'보행로 위 관측 후보',observationCoordinates:anchor,
              mapUrl:nearby.osm_way_url, grid_anchor:point}
            additional.set(key+'|'+id,{...item,place,destination:{...destination,distance_meters:Math.round(haversineMeters(destination,anchor))},travel,vehicleAt,walk:link})
          }
        }, nearestLimits.routeConcurrency)
        function evaluateJourney(item, travel, vehicleAt, walk) {
          const point = item.place.observationCoordinates
          const walkSeconds = walk?.status === 'mapped_connection' ? walk.duration_seconds :
            sameObservationArrival(point,item.destination,travel) && (!walk || walk.vehicle_parking_reached) ? 0 : null
          const reachedAt = vehicleAt + (walkSeconds ?? 0) * 1000
          if (requestedEnd !== null && reachedAt >= requestedEnd) { counts.observation_window_exceeded++; return }
          const at = Math.max(reachedAt, start)
          const baseline = originAt(at)
          const observation = arrivalObservation(point, at, item.input, now)
          const improvement = relativeImprovement(baseline, observation, min_observation_quality)
          if (walk?.status === 'mapped_connection') walkedAlternatives.push({observation:point,
            parking_url:item.destination.url, drive_seconds:travel.duration_seconds, walk_seconds:walkSeconds,
            comparison_at:local(at),origin_status:baseline.status,candidate_status:observation.status,
            physical_gain:improvement,cloud_pct:[baseline.cloud_cover_pct,observation.cloud_cover_pct],
            light_ranges:[baseline.nightlight?.local_spatial_range,observation.nightlight?.local_spatial_range]})
          if (improvement) routeCandidates.push({...item, travel, vehicleAt, reachedAt, at, walkSeconds, walk, observation, baseline, improvement})
          else if (!observation.usable || !baseline.usable) counts.insufficient_data++
          else if (observation.status !== 'comparable') counts.poor_observing_conditions++
          else if (min_observation_quality !== undefined && (!observation.quality_range || observation.quality_range.low < min_observation_quality)) counts.user_quality_condition_unmet++
          else counts.no_robust_improvement++
          if (providers.recordSearch) diagnostics.push({place:item.place, at:local(at), drive_seconds:travel.duration_seconds,
            walk_seconds:walkSeconds,legacy_quality:observation.legacy_policy_score,quality_range:observation.quality_range,
            origin_quality_range:baseline.quality_range,origin_status:baseline.status,regional_range:observation.nightlight?.local_spatial_range,
            origin_range:baseline.nightlight?.local_spatial_range,direct:observation.direct_light,quality:observation.score,origin_quality:baseline.score,condition_status:observation.status,improvement})
        }
        const extras=[...additional.values()]
        search.additional_connected_points=extras.length
        if (extras.length) {
          const points=extras.map(row=>row.place.observationCoordinates)
          const [lights,direct]=await Promise.all([providers.screenLight(points,workSignal,now),providers.localLighting(points)])
          const inputs=await providers.conditions(points,workSignal,lights)
          extras.forEach((item,i)=>evaluateJourney({...item,input:{...inputs[i],directLight:direct[i]}},item.travel,item.vehicleAt,item.walk))
        }
        search.routes_checked = byDestination.size
        search.routes_found = [...byDestination.values()].filter(route => route.status === 'route_found').length
        const failedRoutes = [...byDestination.values()].filter(route => route.status !== 'route_found')
        search.route_failures = Object.fromEntries(Object.entries(Object.groupBy(failedRoutes, route => route.reason ?? 'unknown'))
          .map(([reason, routes]) => [reason, routes.length]))
      }
    } catch (error) {
      if (!workSignal.aborted || parent?.aborted) throw error
      search.deadline_hit = true
    }
    providers.recordSearch?.(diagnostics)
    const { chosen, count } = nearestOnFrontier(routeCandidates)
    search.pareto_candidates = count
    search.improving_routes = routeCandidates.length
    search.connected_alternatives = walkedAlternatives.sort((a,b)=>a.drive_seconds+a.walk_seconds-b.drive_seconds-b.walk_seconds).slice(0,5)
    search.grid.comparable_forecasts = comparableForecasts
    search.grid.poor_weather_at_all_sample_times = poorWeatherGrids
    search.incomplete = Boolean(!discovery.boundaryAvailable || !discovery.mapAvailable || search.deadline_hit ||
      counts.route_cap_skipped || counts.insufficient_data || counts.provider_failure || counts.access_unverified)
    if (!chosen && reference && counts.observation_window_exceeded)
      return stop('observation_window_missed', '관측 조건이 나아지는 참고 좌표는 있었지만, 확인한 경로에서 관측 가능 시각을 함께 충족한 곳은 확인하지 못했습니다.')
    if (!chosen && !reference) {
      if (!summary.origin_observation || !discovery.boundaryAvailable || counts.provider_failure && !available.length) {
        return stop(search.deadline_hit ? 'search_incomplete' : 'external_api_error', '지도 또는 예보 자료를 충분히 받지 못했습니다.')
      }
      if (places.length && !comparableForecasts) {
        return stop(search.deadline_hit ? 'search_incomplete' : counts.provider_failure ? 'external_api_error' : 'insufficient_data',
          '주변 격자에서 출발지와 비교할 관측 자료를 충분히 확보하지 못했습니다.')
      }
      if(summary.origin_observation.status==='poor_weather' && poorWeatherGrids===places.length)
        return stop('no_qualified_candidates','검사한 시간대와 격자의 예보가 관측에 불리합니다.')
      if (summary.origin_observation.status === 'comparable' && (min_observation_quality === undefined ||
          summary.origin_observation.quality_range?.low >= min_observation_quality)) {
        if (counts.insufficient_data && counts.insufficient_data>=places.length)
          return stop('insufficient_data','지역 자료의 시점 또는 공간 범위가 달라 같은 기준으로 비교할 수 없습니다.')
        return stop('stay_at_origin', search.incomplete ?
          '관측 자료 또는 경로 확인 범위가 제한됩니다. 확인한 범위에서 이동을 권할 근거를 확보하지 못했습니다.' :
          '확인한 범위에서 출발지보다 나은 조건과 주행 시간을 함께 확인한 곳이 없습니다. 이동을 권하지 않습니다.')
      }
      if (search.deadline_hit || counts.route_cap_skipped) return stop('search_incomplete', '호출 또는 시간 한도에서 개선과 주행을 함께 확인한 후보가 없습니다.')
      if (counts.insufficient_data) return stop('insufficient_data', '일부 좌표의 자료가 부족해 주변 전체의 조건을 판정할 수 없습니다.')
      return stop('no_qualified_candidates', '검사한 범위에서 출발지보다 관측 조건의 개선 근거가 있는 후보를 확인하지 못했습니다.')
    }

    const item = chosen ?? reference
    const { place, input } = item
    const point = place.observationCoordinates
    const nearestName = await providers.nearbyName?.(point, signal) ?? null
    const amenities = await providers.amenities(point, include_lodging, signal)
    const { observation, at, improvement } = chosen ?? item.preview
    const connected = chosen != null && chosen.walkSeconds !== null
    const grade = journeyGrade(chosen)
    const maps = { observation: kakaoMapLink(point, place.name) }
    if (chosen) {
      const { destination } = chosen
      if (destination.lat !== point.lat || destination.lng !== point.lng) {
        maps.parking = kakaoMapLink(destination, destination.name)
      }
      maps.directions = kakaoDriveLink(origin, destination)
      maps.directions_app = 'Kakao Map'
    }
    const closerLamp = improvement.local_light_comparison === 'closer_registered_source'
    const lightCaveat = closerLamp ? '일부 등록 조명이 출발지보다 가깝습니다. 직접광이 더 강할 수 있습니다.' :
      improvement.local_light_comparison === 'unknown' ? '두 좌표의 직접 조명 노출을 비교할 기록이 부족합니다.' :
      '비교한 등록 조명까지의 거리는 줄지 않았습니다. 점등·방향·차폐는 미확인입니다.'
    return { ...summary, status: !chosen ? 'observing_conditions_only' : closerLamp ? 'lighting_tradeoff' : 'relative_candidate',
      recommendation_status:grade, travel_advice:grade==='recommended'?'recommend':grade==='conditional'?'conditional':'withhold',
      local_lighting_note: lightCaveat,
      reason: grade === 'recommended' ? '조사한 후보에서 관측 조건 개선과 주차·보행 경로, 지도상 상시 개방 근거를 확인했습니다.' :
        grade === 'conditional' ? '차량과 보행 시간을 합친 도착 시각에도 출발지보다 관측 조건이 유리합니다. 방문 전 현장 조명과 야간 개방을 확인하세요.' :
        chosen ? '지역 야간광 또는 기상 장해의 차이가 있는 참고 좌표입니다. 비교 가능한 조명 기록과 주행 시간을 고려했습니다. 현장 하늘 밝기와 직접광을 확인할 수 없어 이동 권고를 보류합니다.' :
        '같은 시각 출발지보다 관측 조건이 나은 참고 좌표입니다. 이동 시간 조건을 충족한 차량 경로는 확인하지 못했습니다.',
      candidate: { name: place.name, nearby_name: nearestName,
        nearby_facility_note:nearestName?.published_day_access ? '인근 시설의 일반 일일 개장은 09~18시입니다. 관측 후보와 시설의 위치 및 이용 조건을 구분하세요.' : null, discovery_type: place.grid_anchor ? 'grid_nearby_walk' : 'grid', grid_anchor:place.grid_anchor??null, coordinates: point,
        vehicle_destination: chosen?.destination ?? null, estimated_drive_seconds: chosen?.travel.duration_seconds ?? null,
        estimated_arrival_at_vehicle: chosen ? local(chosen.vehicleAt) : null, estimated_arrival_at_observation: connected ? local(chosen.reachedAt) : null,
        observation_reference_at: local(at), evaluated_at_vehicle_arrival: Boolean(chosen && at === chosen.vehicleAt),
        walking_time_to_observation_seconds: connected ? chosen.walkSeconds : null, total_travel_seconds:connected ? chosen.travel.duration_seconds+chosen.walkSeconds : null, visit_recommended: grade==='recommended',
        walk:chosen?.walk??null,
        travel: chosen?.travel ?? null, observation, origin_at_comparison: chosen?.baseline ?? originAt(at), improvement,
        selection_basis: { strategy: connected && grade!=='reference' ? 'shortest_drive_plus_walk_among_checked_suitable' : chosen ? 'reference_by_lighting_and_drive_only' : 'relative_conditions_without_route',
          comparable_time: local(at), pareto_candidates: count },
        maps, access: { ...accessStatus(), walking_connection: chosen?.walk?.status==='mapped_connection' ? 'mapped_connection' : connected ? 'same_coordinate_with_mapped_road_endpoint' : 'unverified',
          parking: { status: amenities.parking.places.length ? 'map_registered' : amenities.parking.status,
            opening_and_availability: 'unverified' } }, sources: pointSources(input),
        amenities: { parking: { ...amenities.parking, places: amenities.parking.places.slice(0, 5) }, lodging: amenities.lodging } },
      uncertainty: '같은 시각의 예보와 같은 제품의 지역 야간광을 비교합니다. 현장 별 가시성과 야간 이용은 미확인입니다. 차량 도착만 확인한 경우 보행 이후 시각은 미확인입니다.' }
  }

  async function findSpots(args, parent) {
    const { now, signal, base } = context(parent)
    if (args.travel_mode === 'transit') return { ...base, status: 'no_plan', candidates: [],
      nearest_qualified_by_road_distance: null, reason: carVisitScope }
    const origin = await providers.resolve(args.origin, signal)
    if (origin.unresolved) return { ...base, ...unresolvedLocation(origin) }
    if (!inKorea(origin)) return { ...base, status: 'area_unsupported', origin, message: '후보 탐색은 대한민국을 위한 기능입니다.' }
    const mode = args.travel_mode
    const maxMeters = args.max_distance_km === undefined ? null : args.max_distance_km * 1000
    const maxSeconds = args.max_travel_minutes === undefined ? null : args.max_travel_minutes * 60
    const radius = Math.min(maxMeters ?? Infinity, maxSeconds === null ? 80_000 : maxSeconds * 20, 80_000)
    const requested = parseInstant(args.observe_at)
    const slotStart = hourlyCeil(requested)
    const hoursToCheck = args.flexible_hours ?? 0
    const slotTimes = Array.from({ length: hoursToCheck + 2 }, (_, i) => slotStart + i * hourMs)
    const discovery = await providers.discover(origin, radius,
      { kinds: args.kinds, requireMappedParking: args.require_mapped_parking }, signal)
    const shortlist = discovery.candidates
    const futureSlot = slotStart >= now && slotStart < hourlyFloor(now) + 96 * hourMs
    const data = futureSlot && shortlist.length ? await providers.conditions(shortlist.map(c => c.observationCoordinates), signal) : []
    const contexts = shortlist.map((c, i) => {
      const input = data[i] ?? noRows
      const rows = slotTimes.map(time => observation(c.observationCoordinates, time, input, now, false))
      const windows = rows.slice(0, -1).map((r, j) => makeWindow(r, rows[j + 1])).filter(Boolean)
      return { c, input, rows, windows }
    }).sort((a, b) => Number(b.windows.some(w => w.observation_conditions === 'assessable')) - Number(a.windows.some(w => w.observation_conditions === 'assessable')) ||
      a.c.directDistanceMeters - b.c.directDistanceMeters)
    const active = contexts.slice(0, mode === 'car' ? routeBudget : contexts.length)
    // Alternative modes support straight-line exploration, with an explicit
    // unknown travel budget. No time or road distance is generated.
    const evaluated = await mapLimited(active, async ({ c, input, rows, windows }) => {
      const straight = Math.round(haversineMeters(origin, c.vehicleDestination))
      const travel = mode === 'car' ? await providers.route(origin, c.vehicleDestination, signal) :
        { status: 'mode_unavailable', reason: 'no-routing-for-mode', straight_line_meters: straight,
          distance_meters: null, duration_seconds: null, source: null }
      const budget = travel.status !== 'route_found' ? 'unverified' :
        (maxMeters !== null && travel.distance_meters > maxMeters) || (maxSeconds !== null && travel.duration_seconds > maxSeconds) ? 'outside' : 'within'
      const arrival = travel.status === 'route_found' ? now + travel.duration_seconds * 1000 + preparationMinutes * 60_000 : Infinity
      const windowOrder = (a, b) => Number(b.observation_conditions === 'assessable') - Number(a.observation_conditions === 'assessable') ||
        b.relative_quality - a.relative_quality || a.start.localeCompare(b.start)
      const viable = windows.filter(w => parseInstant(w.start) >= arrival).sort(windowOrder)
      const best = viable[0] ?? [...windows].sort(windowOrder)[0] ?? null
      const qualified = viable[0]?.observation_conditions === 'assessable' && budget === 'within'
      const assessment = qualified ? 'weather_assessable' : budget === 'outside' ? 'travel_budget_exceeded' :
        budget === 'unverified' ? 'insufficient_data' : viable.length ? 'poor_observing_conditions' :
          rows.some(row => ['weather_incomplete','regional_incomplete','astronomy_unknown'].includes(row.environment_status))
            ? 'insufficient_data' : 'no_reachable_dark_window'
      return { name: c.name, kind: c.kind, assessment,
        status: qualified ? 'qualified_conditions' : 'preview',
        coordinates: c.observationCoordinates, vehicle_destination: c.vehicleDestination, travel_budget: budget, travel,
        arrival_window: viable[0] ? { ...viable[0], latest_departure: local(parseInstant(viable[0].start) -
          travel.duration_seconds * 1000 - preparationMinutes * 60_000) } : null,
        conditions_window: best, first_hour_conditions: rows[0], sources: pointSources(input),
        access: accessStatus(c),
        selection_basis: { data_type: c.catalogue ? 'catalogue_candidate' : 'map_discovery', provider: c.sourceLabel,
          url: c.osmUrl, related_sources: c.sourceLinks ?? [] } }
    }, 2)
    const inScope = ranked(evaluated.filter(c => c.travel_budget !== 'outside'))
    const qualified = inScope.filter(c => c.status === 'qualified_conditions')
    const routeConfirmed = evaluated.filter(c => c.travel.status === 'route_found').length
    const assessed = inScope.filter(c => c.assessment !== 'insufficient_data')
    const incomplete = inScope.length > assessed.length || discovery.discovery === 'unavailable' ||
      contexts.length > active.length || discovery.inRangeCount > shortlist.length
    const status = qualified.length ? 'qualified_candidates' : assessed.length ? 'no_qualified_candidates' :
      inScope.length || discovery.discovery === 'unavailable' ? 'insufficient_data' : 'no_candidates_within_checked_scope'
    return { ...base, status,
    origin, observe_at: local(requested), first_evaluated_hour: local(slotStart),
    search: { travel_mode: mode, max_travel_minutes: args.max_travel_minutes ?? null, max_distance_km: args.max_distance_km ?? null,
      radius_meters: radius, radius_basis: 'bounded_straight_line_search_area_only', possible_unchecked_candidates: true,
      discovery: source('discovery', { status: discovery.discovery, read_at: discovery.retrievedAt, osm_base_at: discovery.osmBase, snapshot_url: discovery.snapshotUrl, license: discovery.license }), discovery_counts: discovery.counts,
      in_radius_before_shortlist: discovery.inRangeCount, shortlisted: shortlist.length, routed_or_previewed: active.length,
      confirmed_routes: routeConfirmed, excluded_by_route_budget_constraint: evaluated.filter(c => c.travel_budget === 'outside').length,
      missing_routes: active.length - routeConfirmed, skipped_by_request_cap: contexts.length - active.length,
      assessed_in_scope: assessed.length, insufficient_in_scope: inScope.length - assessed.length, incomplete },
    travel_advice: 'withhold', ground_visibility_verified: false,
    candidates: inScope.slice(0, 5),
    nearest_qualified_by_road_distance: qualified[0]?.name ?? null,
    uncertainty: '관측 조건과 예상 주행을 확인할 수 있습니다. 출입·사유지·주차 운영·안전 상태는 모든 후보에서 미확인입니다. 이동 조건 미확인 후보는 참고로만 제공합니다.' }
  }

  async function compareLocations({ locations, observe_at, origin }, parent) {
    const { now, signal, base } = context(parent)
    const instant = parseInstant(observe_at)
    const [points, start] = await Promise.all([
      mapLimited(locations, p => providers.resolve(p, signal), 2),
      origin ? providers.resolve(origin, signal) : null,
    ])
    const supported = points.filter(p => !p.unresolved && Math.abs(p.lat) < 89)
    const useForecast = instant >= hourlyFloor(now) && instant < hourlyFloor(now) + 96 * hourMs
    const values = useForecast ? await providers.conditions(supported, signal) : []
    const byPoint = new Map(supported.map((p, i) => [p, values[i] ?? noRows]))
    const rows = await mapLimited(points, async point => {
      if (point.unresolved) return unresolvedLocation(point)
      let travel = null
      if (start && !start.unresolved) travel = inKorea(start) && inKorea(point) ? await providers.route(start, point, signal) :
        { status: 'area_unsupported', straight_line_meters: Math.round(haversineMeters(start, point)),
          distance_meters: null, duration_seconds: null }
      return { location: point, ...observation(point, instant, byPoint.get(point) ?? noRows, now), travel,
        access: accessStatus() }
    }, 2)
    const usable = rows.filter(r => r.score_status === 'usable').sort((a, b) => b.score - a.score)
    const physical = rows.filter(r=>['characterized','weather_obstructed'].includes(r.environment?.status))
    return { ...base, assessed_locations:physical.length,status: physical.length >= 2 ? 'compared' : 'insufficient_comparable_data',
      observe_at: local(instant), origin: start, sites: rows,
      highest_usable_scores: usable.filter(r => r.score === usable[0].score).map(r => r.location.name),
      highest_relative_quality: usable.filter(r => r.relative_quality === Math.max(...usable.map(row => row.relative_quality))).map(r => r.location.name),
      uncertainty: '같은 시각의 물리 지표를 장소별로 반환합니다. 점수 순위는 기존 정책의 참고값입니다. 경로는 입력 좌표까지이며 출입·주차 운영은 미확인입니다.' }
  }

  return { evaluate_location: evaluateLocation, get_best_time: bestTime, find_stargazing_spots: findSpots,
    compare_locations: compareLocations, find_nearest_stargazing_spot: findNearest, lookup_observation_amenities: lookupAmenities,
    plan_stargazing: createObservationPlanner({ providers, clock, parseInstant }) }
}

export function parseInstant(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::([0-5]\d)(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value)
  if (!match) throw new RangeError('날짜와 시간은 ISO 8601 형식으로 입력해 주세요.')
  const stamp = `${match[1]}T${match[2]}:${match[3] ?? '00'}Z`
  const date = new Date(stamp)
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 19) !== stamp.slice(0, 19) ||
    +match[1].slice(0, 4) < 1970 || +match[1].slice(0, 4) > 2099) throw new RangeError('유효한 날짜와 시간을 입력해 주세요.')
  const result = Date.parse(value + (match[4] ? '' : '+09:00'))
  if (!Number.isFinite(result)) throw new RangeError('UTC 오프셋을 확인해 주세요.')
  return result
}
