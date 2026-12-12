import { mapLimited } from '../core/data-client.ts'
import { scorePolicy } from '../core/observation-score.ts'
import { haversineMeters } from '../core/discovery.ts'
import { inRing } from '../core/observation-space.ts'
import { observingEnvironment } from '../core/observing-environment.mjs'
import { arrivalForecast, moonConditionAt } from '../core/observation-window.ts'
import { kakaoDriveLink, kakaoMapLink, kakaoWalkLink } from './kakao-maps.mjs'
import { hourMs, placeProviderErrors, source } from './providers.mjs'
import { observationSky, skyTargets } from './sky-targets.mjs'
import { observationAttire } from './observation-attire.mjs'
import { moonlessObservationSlots } from './naked-eye-sky.mjs'
import { observationAccess, observationRoundTripTimes } from './observation-access.mjs'
import { parkingSkyEvidence, parkingVisitAccess, publicApproachGeometry } from './parking-observation.mjs'
import { areaContains, coastalDistanceMeters, coastalEvidence, observationArea, observationAreaBoundary } from './observation-areas.mjs'
import { baseForecastDays, extendedForecastDays, recheckForecastDays, completeWeatherRanges, forecastLimitKst, observationForecastWindow, restoreBaseWeather,
  usableWeatherCoverage } from './observation-horizon.mjs'
import daeguCampusBoundary from '../data/knu-daegu-boundary.json' with { type: 'json' }

const koreaOffset = 9 * hourMs
const minimumSlotMs = 15 * 60_000
const meaningfulDriveSavingsSeconds = 15 * 60
// Default recommendation display only. Route searches and user limits are independent.
const defaultParkingRecommendationSeconds = 120 * 60
const shortViewingWindowMs = 30 * 60_000
const maxPlanningMs = 45_000
const destinationLimit = 12
const publicViewLimit = 4
const regionalForecastLimit = 72
const parkingRegionLimit = 12
const routeLimit = 18
const parkingLookupLimit = 24
const extendedForecastRouteReserve = 6
const parkingRadius = 500
const nearbyRadii = [20_000, 40_000, 80_000]
const minuteMs = 60_000
const departureGridMs = 5 * minuteMs

// Bright-star recommendation policy. These forecast ranges are conservative
// product criteria, not a measurement or probability of ground visibility.
const clearSky = { maxCloud: 50, maxRainProbability: 30, minVisibility: 10_000 }
const formatTime = ms => new Date(ms + koreaOffset).toISOString().slice(0, 19) + '+09:00'
const observingNight = ms => formatTime(ms - 6 * hourMs).slice(0, 10)
const pointKey = p => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`
const destinationPoint = candidate => candidate.publicView ?? candidate.parking

function distinctCandidatePlans(primary, slots, count, regional, preferredNight, previous = []) {
  const plans = [primary]
  const samePlace = (a, b) => Boolean(a.id && a.id === b.id) || pointKey(a) === pointKey(b) ||
    (haversineMeters(a, b) <= 100 && a.name.replace(/\s|주차장$/g, '') === b.name.replace(/\s|주차장$/g, ''))
  let remaining = slots.filter(slot => !samePlace(slot.destination, primary.place))
  while (remaining.length && plans.length < count) {
    const slot = regional ? remaining[0] : chooseParkingVisit(remaining, preferredNight).slot
    plans.push({ place: slot.destination, observe_at: formatTime(slot.at),
      window: { start_at: formatTime(slot.from), end_at: formatTime(slot.until) },
      conditions: summarizedConditions(slot), ...(slot.journey && { journey: slot.journey.output }),
      ...(slot.placeTypeEvidence && { place_type_evidence: slot.placeTypeEvidence }),
      ...(slot.site_access_source && { site_access_source: slot.site_access_source }) })
    remaining = remaining.filter(candidate => !samePlace(candidate.destination, slot.destination))
  }
  for (const candidate of previous) {
    if (plans.length >= count) break
    if (!plans.some(plan => samePlace(plan.place, candidate.place))) plans.push(candidate)
  }
  return plans
}

function regionDistance(origin, region) {
  const { bounds } = region
  const nearest = bounds ? { lat: Math.max(bounds.south, Math.min(bounds.north, origin.lat)),
    lng: Math.max(bounds.west, Math.min(bounds.east, origin.lng)) } : region
  return haversineMeters(origin, nearest)
}
const inKorea = p => p.lat >= 33 && p.lat <= 38.7 && p.lng >= 124 && p.lng <= 132

function approximateDriving(seconds) {
  if (seconds < 60) return '1분 미만'
  const minutes = Math.round(seconds / (seconds >= 30 * 60 ? 300 : 60)) * (seconds >= 30 * 60 ? 5 : 1)
  const hours = Math.floor(minutes / 60)
  return `약 ${[hours && `${hours}시간`, minutes % 60 && `${minutes % 60}분`].filter(Boolean).join(' ')}`
}

function parkingDeparture({ departure, drive, slot, candidate, geometry, now, completedAt }) {
  const latest = slot.from - drive * 1000
  const roundDown = (at, unit) => Math.floor(at / unit) * unit
  const departures = departure === null ? [
    roundDown(latest - 10 * minuteMs, departureGridMs),
    roundDown(latest - 5 * minuteMs, departureGridMs),
    roundDown(latest - 5 * minuteMs, minuteMs),
    roundDown(latest, minuteMs),
  ] : [departure]
  let failure = 'arrival_too_late'
  for (const depart of new Set(departures)) {
    if (depart > latest || depart < (departure === null ? completedAt : completedAt - minuteMs)) continue
    const arrive = depart + drive * 1000
    const access = parkingVisitAccess({ candidate, geometry, arrival: arrive, from: slot.from, until: slot.until, now })
    if (access === 'verified') return { depart, arrive, tightDeparture: departure === null && latest - depart < 5 * minuteMs }
    failure = access === 'closed' ? 'night_access_closed' : 'night_access_unverified'
  }
  return { failure }
}

function remainingViewingSlot({ slot, arrival, point, row, now, collectWeatherBlocked, candidate, geometry }) {
  const from = arrival <= slot.from ? slot.from : Math.ceil(arrival / minuteMs) * minuteMs
  if (from !== slot.from && slot.until - from < minimumSlotMs) return null
  let until = slot.until
  const accessThrough = end => parkingVisitAccess({ candidate, geometry, arrival, from, until: end, now })
  if (until - from > minimumSlotMs && accessThrough(until) === 'closed' && accessThrough(from + minimumSlotMs) === 'verified') {
    // With arrival fixed, every later end time includes the earlier visit.
    // Find the latest whole-minute exit that still fits the verified hours.
    let first = Math.ceil((from + minimumSlotMs) / minuteMs), last = Math.floor(until / minuteMs)
    until = from + minimumSlotMs
    while (first <= last) {
      const minute = Math.floor((first + last) / 2)
      if (accessThrough(minute * minuteMs) === 'verified') {
        until = minute * minuteMs
        first = minute + 1
      } else {
        last = minute - 1
      }
    }
  }
  if (from === slot.from && until === slot.until) return slot
  const remaining = { from, until, at: Math.floor((from + until) / (2 * minuteMs)) * minuteMs, night: slot.night }
  const reassessed = assessSite(point, row, [remaining], now, {}, collectWeatherBlocked)
  return reassessed.suitable[0] ?? reassessed.weatherBlocked[0] ?? (slot.moonBlocked ? { ...remaining, moonBlocked: true } : null)
}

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

function slotSampleTimes({ from, at, until }, includeHours) {
  const times = [from, at, until]
  if (includeHours) {
    for (let hour = (Math.floor(from / hourMs) + 1) * hourMs; hour < until; hour += hourMs) times.push(hour)
  }
  return times
}

export function parkingForecastSummary(row, from, until, sampleAt) {
  const samples = slotSampleTimes({ from, at: sampleAt, until }, true)
    .map(at => arrivalForecast(at, row?.weather?.value ?? null, null).weather.weather)
  const coverage = (field, reduce) => {
    const values = samples.map(sample => sample[field])
    return values.every(Number.isFinite) ? reduce(...values) : null
  }
  const clouds = coverage('cloudCover', Math.max)
  const rain = coverage('precipitationProbability', Math.max)
  const visibility = coverage('visibility', Math.min)
  if ([clouds, rain, visibility].every(value => value === null)) return null
  const complete = samples.every(weather =>
    [weather.cloudCover, weather.precipitationProbability, weather.visibility, weather.precipitation, weather.weatherCode].every(Number.isFinite))
  return {
    max_cloud_cover_pct: clouds,
    max_precipitation_probability_pct: rain,
    min_visibility_meters: visibility,
    weather_unfavorable: complete ? samples.some(poorWeather) : null,
  }
}

function assessSite(point, input, slots, now, sky, collectWeatherBlocked = false, filterMoon = true, compared) {
  const samples = new Map()
  function assess(at) {
    if (samples.has(at)) return samples.get(at)
    const forecast = arrivalForecast(at, input?.weather?.value, input?.air?.value)
    const moon = moonConditionAt(point.lat, point.lng, forecast.target, at)
    const { weather } = forecast.weather
    const environment = observingEnvironment({ weather, air: forecast.air, moon,
      screen: input?.nightlight, regional: input?.regional, now })
    const { cloudCover, precipitationProbability, visibility, precipitation, weatherCode } = weather
    const complete = [cloudCover, precipitationProbability, visibility, precipitation, weatherCode].every(Number.isFinite)
    const adequateData = environment.status === 'characterized' ||
      (sky && environment.status === 'regional_incomplete')
    const status = environment.status === 'twilight_or_day' ? 'daylight' :
      sky && !complete ? 'insufficient_data' :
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

  const windows = sky && filterMoon ? moonlessObservationSlots(point, slots, minimumSlotMs) : slots
  const suitable = [], weatherBlocked = [], counts = { daylight: 0, poor_weather: 0, insufficient_data: 0, suitable: 0,
    ...(sky && { moonlit_or_short: slots.length - windows.length }) }
  const nightly = new Map()
  for (const slot of windows) {
    const rows = slotSampleTimes(slot, sky).map(assess)
    // A slot straddling twilight is not counted as a fully dark observation slot.
    const status = (sky ? ['daylight', 'insufficient_data', 'poor_weather'] :
      ['daylight', 'poor_weather', 'insufficient_data']).find(key => rows.some(row => row.status === key)) ?? 'suitable'
    if (compared && (status === 'suitable' || status === 'poor_weather')) {
      compared.set(slot.from, Math.max(slot.until, compared.get(slot.from) ?? slot.until))
    }
    counts[status]++
    if (!nightly.has(slot.night)) nightly.set(slot.night, {})
    const night = nightly.get(slot.night)
    night[status] = (night[status] ?? 0) + 1
    if (status === 'poor_weather' && collectWeatherBlocked) weatherBlocked.push({ ...slot, current: rows[1], weatherBlocked: true })
    if (status !== 'suitable') continue
    const current = rows[1]
    suitable.push({ ...slot, point, current, ...(sky && { sky, minVisibility: Math.min(...rows.map(row => row.visibility)) }),
      maxCloud: Math.max(...rows.map(row => row.cloud)),
      maxRain: Math.max(...rows.map(row => row.rain)),
      moonBurden: Math.max(...rows.map(row => Math.max(0, Math.sin(row.moonAltitude * Math.PI / 180)) * row.moonIllumination)) })
  }
  return { suitable, counts, nightly, weatherBlocked }
}

// The union covers intervals compared at one or more sampled locations.
// Keep gaps between nights and missing hourly samples instead of treating
// the requested horizon or the last returned forecast row as coverage.
function comparedRanges(compared) {
  const spans = []
  for (const [start, end] of [...compared].sort((a, b) => a[0] - b[0])) {
    const previous = spans.at(-1)
    if (previous && previous.end >= start) previous.end = Math.max(previous.end, end)
    else spans.push({ start, end })
  }
  return spans.map(range => ({ start_at: formatTime(range.start), end_at: formatTime(range.end) }))
}

function orderSlots(a, b) {
  return a.maxCloud - b.maxCloud || a.maxRain - b.maxRain || a.moonBurden - b.moonBurden ||
    Number(b.current.lightBasis === 'monthly_regional') - Number(a.current.lightBasis === 'monthly_regional') ||
    a.current.light - b.current.light ||
    (a.journey?.totalSeconds ?? 0) - (b.journey?.totalSeconds ?? 0) || a.at - b.at || pointKey(a.point).localeCompare(pointKey(b.point))
}

function noteWeather(coverage, row, point) {
  const ranges = coverage.byPlace ? completeWeatherRanges(row) : null
  if (ranges && point) coverage.byPlace[pointKey(point)] = ranges.map(range => ({
    start_at: formatTime(range.start), end_at: formatTime(range.end),
  }))
  const span = ranges ? (ranges.length ? { start: ranges[0].start, end: ranges.at(-1).end } : null) : usableWeatherCoverage(row)
  if (span) coverage.through = Math.max(coverage.through, span.end)
  return span
}

function withBaseWeather(point, row, forecastDays, baseWeather, search) {
  const key = pointKey(point)
  if (forecastDays === baseForecastDays) {
    baseWeather.set(key, row)
    return row
  }
  const restored = restoreBaseWeather(row, baseWeather.get(key))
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

function hasVisitEvidence(candidate, slots, now) {
  if (!candidate.site?.same_site || !candidate.site.source?.startsWith('https://') || !candidate.site.access) return false
  return slots.some(slot => parkingVisitAccess({ candidate, geometry: candidate.geometry, now,
    arrival: slot.from, from: slot.from, until: slot.until }) === 'verified')
}

function markOriginCoverage(scope, reason) {
  if (!scope.gaps.includes(reason)) scope.gaps.push(reason)
}

async function collectPromisingRegions({ providers, origin, args, signal, slots, now, today, best, shared, coverage, search,
  gap, forecastDays, weatherBlockedOnly, scopeArea }) {
  shared.regions ??= await providers.parkingRegions(origin, signal, { searchArea: scopeArea })
  let regions = weatherBlockedOnly ? shared.regions.filter(region => shared.recheckRegions.has(region.id)) : shared.regions
  const limitedDrive = origin && args.max_travel_minutes !== undefined
  if (limitedDrive) regions = [...regions].sort((a, b) => regionDistance(origin, a) - regionDistance(origin, b))
  if (!regions.length) {
    if (!weatherBlockedOnly) gap('discovery_data_missing')
    return { promising: [], blocked: [] }
  }
  if (regions.length > regionalForecastLimit) gap('region_forecast_limit')
  const originRegions = regions.filter(region => region.origin_area)
  const sampled = [...originRegions, ...regions.filter(region => !region.origin_area)].slice(0, regionalForecastLimit)
  const [rows, regional] = await Promise.all([
    rowsFor(sampled, new Map(), async points => {
      const forecast = await providers.parkingRegionForecasts(points, forecastDays, signal)
      return points.map((point, i) => withBaseWeather(point, forecast[i] ?? {}, forecastDays, shared.regionalBaseWeather, search))
    }),
    providers.regionalData?.(sampled, now, { includeMap: false }) ?? [],
  ])
  const scope = search.discovery_scope
  if (originRegions.length) scope.origin_area = { forecast_regions: originRegions.length, forecast_regions_checked: 0,
    promising_regions: 0, weather_blocked_regions: 0, parking_regions_checked: 0, qualified_places: 0, gaps: [] }
  const originScope = scope.origin_area
  if (originRegions.some(region => !sampled.includes(region))) markOriginCoverage(originScope, 'region_forecast_limit')
  const promising = [], blocked = []
  for (const [i, region] of sampled.entries()) {
    signal.throwIfAborted()
    const row = { ...rows[i], regional: regional[i] ?? rows[i]?.regional }
    const ranges = completeWeatherRanges(row)
    const last = ranges.at(-1)
    const first = ranges[0]
    if (last) {
      scope.regions_checked++
      if (region.origin_area) originScope.forecast_regions_checked++
      if (scope.forecast_regions.length < 8 && !scope.forecast_regions.includes(region.name)) scope.forecast_regions.push(region.name)
      coverage.through = Math.max(coverage.through, last.end)
    }
    const assessed = assessSite(region, row, slots, now, {}, true, true, coverage.compared)
    const complete = first?.start <= slots[0].from && last?.end >= slots.at(-1).until && !assessed.counts.insufficient_data
    if (!complete) {
      gap('region_forecast_missing')
      if (region.origin_area) markOriginCoverage(originScope, 'region_forecast_missing')
    }
    const nightSlots = assessed.suitable.sort((a, b) =>
      (best ? 0 : Number(b.night === today) - Number(a.night === today)) || orderSlots(a, b))
    const environment = observingEnvironment({ regional: row.regional, now })
    const light = environment.annual_eligible ? environment.annual.spatial_range?.high ?? environment.annual.radiance : null
    const lightRank = !Number.isFinite(light) ? 1 : light < scorePolicy.brightRadiance ? 0 : 2
    // Only rank regions after their forecasts have qualified. Published and
    // already loaded lot records are hints; exact listing, sky and route
    // verification remain mandatory even for the first-ranked region.
    const reviewed = shared.regionalParkingHints.get(region.id)
    const candidates = (reviewed ?? region.publishedParking ?? []).filter(candidate => {
      const result = shared.listingOutcomes.get(pointKey(destinationPoint(candidate)))
      return !result || result.status === 'verified'
    })
    const evidenceRank = windows => candidates.some(candidate => hasVisitEvidence(candidate, windows, now)) ? 0 :
      reviewed ? 2 : 1
    if (nightSlots.length) {
      if (region.origin_area) originScope.promising_regions++
      const tonight = nightSlots.filter(slot => slot.night === today)
      const rank = evidenceRank(!best && tonight.length ? tonight : nightSlots)
      const laterVisitEvidence = evidenceRank(nightSlots.filter(slot => slot.night !== today)) === 0
      promising.push({ region, lightRank, evidenceRank: rank, laterVisitEvidence, windows: nightSlots, watch: nightSlots[0] })
    }
    else if (complete) {
      let weatherBlocked = assessed.weatherBlocked, moonBlocked = []
      if (!weatherBlocked.length && assessed.counts.moonlit_or_short > 0) {
        const atNight = assessSite(region, row, slots, now, {}, true, false, coverage.compared)
        weatherBlocked = atNight.weatherBlocked
        moonBlocked = atNight.suitable.filter(slot => slot.current.moonAltitude > 0)
      }
      const cloudy = weatherBlocked.length > 0
      const blockedWindows = cloudy ? weatherBlocked : moonBlocked
      if (region.origin_area && cloudy) originScope.weather_blocked_regions++
      if (blockedWindows.length) blocked.push({ region, lightRank, evidenceRank: evidenceRank(blockedWindows), windows: blockedWindows, cloudy })
    }
  }
  const bySky = (a, b) => a.lightRank - b.lightRank || Number(Boolean(b.region.publishedSite)) - Number(Boolean(a.region.publishedSite))
  promising.sort((a, b) => (best ? 0 : Number(b.watch.night === today) - Number(a.watch.night === today)) || a.evidenceRank - b.evidenceRank ||
    bySky(a, b) || orderSlots(a.watch, b.watch))
  blocked.sort((a, b) => a.evidenceRank - b.evidenceRank || bySky(a, b))
  scope.promising_regions = promising.length
  scope.weather_blocked_regions = blocked.filter(entry => entry.cloudy).length
  scope.other_blocked_regions = blocked.length - scope.weather_blocked_regions
  return { promising, blocked }
}

async function collectParkingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices,
  forecastDays, shared, coverage, region, routeBudget, stats, isExcludedOrigin, collectWeatherBlocked, clock,
  weatherBlockedOnly, regionalWindows, earlierKey, searchArea, scopeArea, scopeBoundary }) {
  const includePublic = args.require_verified_parking !== true
  if (!shared.discovery.has(region.id)) {
    shared.discovery.set(region.id, providers.parkingCandidatesInRegion(region, signal, {
      includePublic, searchArea: scopeArea, regionalOnly: Boolean(searchArea),
      lookupLiveViewpoints: [...shared.liveViewpoints.values()].filter(lookup => !lookup.checked).length < 2,
    }))
  }
  const discovery = await shared.discovery.get(region.id)
  if (discovery.liveViewpoints) {
    shared.liveViewpoints.set(region.id, discovery.liveViewpoints)
    if (!discovery.liveViewpoints.checked) gap('live_viewpoint_lookup_unavailable')
    else if (!discovery.liveViewpoints.complete) gap('live_viewpoint_lookup_incomplete')
  }
  const publicCandidates = includePublic ? discovery.publicCandidates ?? [] : []
  const scope = search.discovery_scope
  if (discovery.available || discovery.candidates.length || publicCandidates.length) {
    scope.parking_regions_checked++
    if (region.origin_area) scope.origin_area.parking_regions_checked++
    if (!scope.parking_regions.includes(region.name)) scope.parking_regions.push(region.name)
  }
  if (!discovery.available) gap('discovery_data_missing')
  if (discovery.incomplete) gap('discovery_shortlist')
  const byPoint = new Map()
  for (const candidate of [...discovery.candidates, ...publicCandidates]) {
    const point = destinationPoint(candidate)
    if ((point.kind !== 'parking' && point.kind !== 'public_view') || !point.url?.startsWith('https://') || isExcludedOrigin(point)) continue
    const key = pointKey(point)
    if (scopeBoundary && !areaContains(scopeBoundary, point)) continue
    if (weatherBlockedOnly && !shared.weatherBlockedPlaces.has(key) && !shared.moonBlockedPlaces.has(key)) continue
    if (!byPoint.has(key) || !byPoint.get(key).site?.same_site && candidate.site?.same_site) byPoint.set(key, candidate)
  }
  const candidates = [...byPoint.values()]
  const publicCount = candidates.filter(candidate => candidate.publicView).length
  search.discovered_places += candidates.length - publicCount
  if (publicCount) search.public_discovered_places = (search.public_discovered_places ?? 0) + publicCount
  if (!candidates.length && discovery.available && !discovery.incomplete && !weatherBlockedOnly) {
    scope.regions_with_no_mapped_parking = (scope.regions_with_no_mapped_parking ?? 0) + 1
  }
  const withSite = candidates.filter(candidate => {
    const point = destinationPoint(candidate)
    if (args.place_type === 'coastal') {
      const key = pointKey(point)
      if (!shared.coast.has(key)) shared.coast.set(key, coastalEvidence(point))
      if (!shared.coast.get(key)) {
        noteParkingOutcome(stats, 'coastal_site_unverified', key)
        return false
      }
    }
    if (candidate.site?.same_site) return true
    const key = pointKey(point)
    stats.skyEvidence.set(key, 'parking_view_unverified')
    noteParkingOutcome(stats, 'parking_view_unverified', key)
    gap('naked_eye_evidence_missing')
    return false
  })
  const prepared = withSite.flatMap(candidate => {
    const geometry = candidate.publicView ? candidate.geometry ?? publicApproachGeometry(candidate.approach) :
      candidate.geometry ?? providers.parkingGeometry?.(candidate.parking, now)
    if (!geometry?.accessible && !(searchArea && candidate.publicView)) {
      const reason = candidate.publicView ? 'public_approach_unverified' : 'parking_geometry_missing'
      noteParkingOutcome(stats, reason, pointKey(destinationPoint(candidate)))
      gap(reason)
      return []
    }
    return [{ candidate, geometry }]
  })
  if (discovery.available && !discovery.incomplete && !weatherBlockedOnly) {
    shared.regionalParkingHints.set(region.id, prepared.map(({ candidate, geometry }) => ({ ...candidate, geometry })))
  }
  if (!prepared.length) return
  const regional = await providers.regionalData?.(prepared.map(({ candidate }) => destinationPoint(candidate)), now, { includeMap: false }) ?? []
  const ranked = prepared.map((item, i) => ({ ...item, regional: regional[i],
    visitEvidence: hasVisitEvidence({ ...item.candidate, geometry: item.geometry }, regionalWindows, now) })).sort((a, b) =>
    Number(pointKey(destinationPoint(b.candidate)) === earlierKey) - Number(pointKey(destinationPoint(a.candidate)) === earlierKey) ||
    Number(b.visitEvidence) - Number(a.visitEvidence) ||
    (origin && args.max_travel_minutes !== undefined ? haversineMeters(origin, destinationPoint(a.candidate)) -
      haversineMeters(origin, destinationPoint(b.candidate)) : 0) ||
    Number((a.regional?.annual?.spatial_range?.high ?? 0) >= scorePolicy.brightRadiance) -
    Number((b.regional?.annual?.spatial_range?.high ?? 0) >= scorePolicy.brightRadiance) ||
    Number(Boolean(b.candidate.liveMatch)) - Number(Boolean(a.candidate.liveMatch)))
  const publicShortlist = ranked.filter(item => item.candidate.publicView).slice(0, publicViewLimit)
  const parkingShortlist = ranked.filter(item => !item.candidate.publicView).slice(0, destinationLimit - publicShortlist.length)
  const shortlist = ranked.filter(item => publicShortlist.includes(item) || parkingShortlist.includes(item))
  if (ranked.length > shortlist.length) gap('destination_limit')
  const lookedUp = await mapLimited(shortlist, async item => {
    const point = destinationPoint(item.candidate)
    const key = pointKey(point)
    signal.throwIfAborted()
    if (item.candidate.publicView) return { ...item, destination: point,
      assessment: { destination_id: point.id, public_view: true, region_id: region.id,
        forecast_days: forecastDays, forecast_status: 'not_checked', reasons: new Set() } }
    if (!shared.parkingChecks.has(key)) {
      if (shared.parkingChecks.size >= parkingLookupLimit) { gap('kakao_parking_limit'); return null }
      if (!providers.confirmKakaoParking) { gap('kakao_parking_unavailable'); return null }
      const lookup = Promise.resolve().then(() => providers.confirmKakaoParking(point, signal, item.geometry, item.candidate.kakao_registration))
        .then(result => {
          shared.listingOutcomes.set(key, result)
          return result
        }, error => {
          shared.listingOutcomes.set(key, { status: 'unavailable' })
          if (signal.aborted) throw error
          return { status: 'unavailable' }
        })
      shared.parkingChecks.set(key, lookup)
    }
    const listing = await shared.parkingChecks.get(key)
    signal.throwIfAborted()
    if (listing?.status === 'verified' && listing.place?.id) {
      const assessment = { destination_id: listing.place.id, kakao_place_id: listing.place.id, name: listing.place.name, region_id: region.id,
        forecast_days: forecastDays, forecast_status: 'not_checked', reasons: new Set() }
      if (!shared.matchedParkingAssessments.has(key)) shared.matchedParkingAssessments.set(key, assessment)
      const inScope = !scopeBoundary || areaContains(scopeBoundary, listing.place)
      const inCoastalType = args.place_type !== 'coastal' || coastalEvidence(listing.place)
      if (inScope && inCoastalType) {
        return { ...item, destination: { ...listing.place, kind: 'parking' }, assessment }
      }
      if (!inCoastalType) noteParkingOutcome(stats, 'coastal_site_unverified', key)
      return null
    }
    const reason = listing?.status === 'unlisted' ? 'kakao_parking_unlisted' :
      listing?.reason === 'kakao-parking-ambiguous' ? 'kakao_parking_ambiguous' : 'kakao_parking_unavailable'
    if (reason !== 'kakao_parking_unlisted') gap(reason)
    noteParkingOutcome(stats, reason, key)
    return null
  }, 2)
  const selected = lookedUp.filter(Boolean)
  if (!selected.length) return
  const points = selected.map(row => destinationPoint(row.candidate))
  const rows = await rowsFor(points, stats.forecasts, async batch => {
    const options = { forecastDays, includeAttire: forecastDays !== recheckForecastDays }
    const result = await (providers.forecasts ? providers.forecasts(batch, signal, options) :
      providers.conditions(batch, signal, undefined, options))
    return result.map((row, i) => withBaseWeather(batch[i], row, forecastDays, shared.baseWeather, search))
  })
  const lightPoints = selected.flatMap(({ candidate, regional }, i) =>
    candidate.site?.same_site && !rows[i]?.nightlight && (!regional?.annual?.spatial_range ||
      !observingEnvironment({ regional, now }).annual_eligible) ? [destinationPoint(candidate)] : [])
  if (lightPoints.length && providers.screenLight) {
    await rowsFor(lightPoints, shared.lights, batch => providers.screenLight(batch, signal, now))
  }
  const maxDrivingSeconds = (args.max_travel_minutes ?? Infinity) * 60
  await mapLimited(selected, async ({ candidate, geometry, regional, destination, assessment }, i) => {
    const point = destinationPoint(candidate)
    const publicAccess = Boolean(candidate.publicView)
    const key = pointKey(point)
    shared.matchedParkingAssessments.set(key, assessment)
    const row = { ...rows[i], regional: regional ?? rows[i]?.regional, nightlight: rows[i]?.nightlight ?? shared.lights.get(key) }
    stats.conditions.set(key, row)
    const span = noteWeather(coverage, row, point)
    search.examined_places++
    const assessed = assessSite(point, row, slots, now, {}, collectWeatherBlocked, true, coverage.compared)
    const end = slots.at(-1).until
    const forecastMissing = !span || span.start > slots[0].from || span.end < end || assessed.counts.insufficient_data > 0
    assessment.forecast_status = forecastMissing ? 'incomplete' : 'checked'
    if (span?.start <= end && span.end >= slots[0].from) {
      (publicAccess ? shared.examinedPublicForecasts : shared.examinedParkingForecasts).add(key)
    }
    if (forecastMissing) gap('candidate_forecast_missing')
    const recordOutcome = reason => {
      assessment.reasons.add(reason)
      noteParkingOutcome(stats, reason, key)
    }
    if (assessed.suitable.length) search.weather_qualified_places++
    if ((publicAccess || candidate.site?.map_point) && providers.regionalData) {
      const [view] = await providers.regionalData([candidate.site.map_point ?? point], now)
      const mapped = view?.site?.mapped_public_24h_area
      const managedSite = view?.site?.published_day_access_area
      if (publicAccess && managedSite) candidate = { ...candidate, managedSite }
      const mapDate = Date.parse(view?.site?.osm_base_at)
      if (!candidate.site.access && mapped && !managedSite && (!publicAccess || Number.isFinite(mapDate))) {
        const checkedDate = publicAccess ? formatTime(mapDate).slice(0, 10) : geometry.checkedDate
        candidate = { ...candidate, site: { ...candidate.site,
          access: { source: mapped, hours: { checked_date_kst: checkedDate, always_open: true } } } }
      }
    }
    const evidence = providers.nakedEyeEvidence?.(point)
    const sky = parkingSkyEvidence(point, evidence, candidate.site, row, now, publicAccess ? undefined : geometry)
    stats.skyEvidence.set(key, sky.status)
    if (!candidate.site?.same_site || !['documented_dark_open_sky', 'promising_parking_sky'].includes(sky.status)) {
      recordOutcome(sky.status)
      if (!['parking_light_bright', 'sky_below_benchmark', 'sky_view_obstructed'].includes(sky.status)) gap('naked_eye_evidence_missing')
      return
    }
    const skyline = candidate.site.skyline ?? sky.site?.skyline ?? evidence?.skyline
    const moonBlocked = collectWeatherBlocked && !forecastMissing && assessed.counts.moonlit_or_short > 0
      ? assessSite(point, row, slots, now, {}, false, false, coverage.compared).suitable.filter(slot => slot.current.moonAltitude > 0)
        .map(slot => ({ ...slot, moonBlocked: true })) : []
    const windows = [...assessed.suitable, ...(!forecastMissing ? assessed.weatherBlocked : []), ...moonBlocked]
    if (!windows.length) {
      if (forecastMissing) recordOutcome('forecast_missing')
      else if (assessed.counts.poor_weather) recordOutcome('parking_weather_unfavorable')
      else assessment.reasons.add('observation_window_unconfirmed')
      return
    }
    // Check the published hours before spending a vehicle request. Arrival
    // is checked again with the actual drive duration before a plan is built.
    let unverifiedHours = false
    let closedHours = false
    const accessible = windows.filter(slot => {
      const access = parkingVisitAccess({ candidate, geometry, arrival: slot.from, from: slot.from, until: slot.until, now })
      if (access === 'verified') return true
      // An explicit departure can reach a usable part of a wider requested window.
      if (departure !== null && slot.until - slot.from > minimumSlotMs) {
        const opensLater = parkingVisitAccess({ candidate, geometry,
          arrival: slot.until, from: slot.until, until: slot.until, now }) === 'verified'
        const closesSooner = parkingVisitAccess({ candidate, geometry,
          arrival: slot.from, from: slot.from, until: slot.from + minimumSlotMs, now }) === 'verified'
        if (opensLater || closesSooner) return true
      }
      if (access === 'unverified') {
        gap('night_access_unverified')
        unverifiedHours = true
      }
      if (access === 'closed') {
        stats.closedTrips.add(key)
        closedHours = true
      }
      return false
    })
    if (!accessible.length) {
      if (unverifiedHours) recordOutcome('night_access_unverified')
      else if (closedHours) recordOutcome('night_access_closed')
      if (publicAccess && searchArea && unverifiedHours && !closedHours && forecastDays !== recheckForecastDays) {
        const slot = assessed.suitable.sort(orderSlots)[0]
        if (slot) stats.referenceViews.set(destination.id, { slot, place: destination })
      }
      return
    }
    const eligible = accessible.filter(slot => !slot.weatherBlocked && !slot.moonBlocked)
    if (eligible.length < accessible.length) {
      if (accessible.some(slot => slot.weatherBlocked)) shared.weatherBlockedPlaces.add(key)
      if (accessible.some(slot => slot.moonBlocked)) shared.moonBlockedPlaces.add(key)
      shared.recheckRegions.add(region.id)
    }
    if (!eligible.length) {
      assessment.reasons.add(accessible.some(slot => slot.weatherBlocked) ? 'parking_weather_unfavorable' : 'moonlit_window')
      return
    }
    if (searchArea) {
      stats.roundTrips.add(key)
      assessment.qualified = true
      choices.push(...eligible.map(slot => ({ ...slot, destination, sky, skyline, placeTypeEvidence: shared.coast.get(key),
        site_access_source: candidate.site.access?.source })))
      return
    }
    async function checkRoute() {
      signal.throwIfAborted()
      const accessPoint = publicAccess ? candidate.approach : destination
      if (!shared.routes.has(destination.id)) {
        if (shared.routes.size >= routeBudget) {
          gap('driving_route_limit')
          assessment.reasons.add('driving_route_limit')
          return
        }
        shared.routes.set(destination.id, providers.route(origin, accessPoint, signal, { fastest: true, includeStraightLine: false }))
      }
      const route = await shared.routes.get(destination.id)
      signal.throwIfAborted()
      const drive = route?.duration_seconds
      if (route?.status !== 'route_found' || !Number.isFinite(drive) || drive < 0) {
        gap('route_data_missing')
        recordOutcome('route_data_missing')
        if (route?.route_result_code === 105) recordOutcome('origin_traffic_event')
        return
      }
      if (drive > defaultParkingRecommendationSeconds) shared.distantRouteIds.add(destination.id)
      if (!geometry.contains(route.road_endpoint)) {
        const reason = publicAccess ? 'public_approach_unverified' : 'parking_route_unverified'
        gap(reason)
        recordOutcome(reason)
        return
      }
      if (drive > maxDrivingSeconds) {
        shared.overLimit.add(destination.id)
        recordOutcome('driving_limit')
        return
      }
      stats.driveAccepted.add(key)
      let missedViewingWindow = false
      let reachedViewingWindow = false
      for (const window of eligible) {
        const slot = departure === null ? window : remainingViewingSlot({ slot: window, arrival: departure + drive * 1000,
          point, row, now, collectWeatherBlocked, candidate, geometry })
        if (!slot) {
          if (!window.weatherBlocked && !window.moonBlocked) missedViewingWindow = true
          continue
        }
        const suitable = !slot.weatherBlocked && !slot.moonBlocked
        const { depart, arrive, failure, tightDeparture } = parkingDeparture({ departure, drive, slot,
          candidate, geometry, now, completedAt: clock() })
        if (failure === 'arrival_too_late') {
          if (suitable) missedViewingWindow = true
          continue
        }
        if (suitable) reachedViewingWindow = true
        if (failure === 'night_access_closed') {
          stats.closedTrips.add(key)
        } else if (failure === 'night_access_unverified') {
          gap(failure)
        }
        if (failure) {
          if (suitable) recordOutcome(failure)
          continue
        }
        if (!suitable) continue
        stats.roundTrips.add(key)
        assessment.qualified = true
        choices.push({ ...slot, point, destination, sky, skyline, placeTypeEvidence: shared.coast.get(key), tightDeparture, originArea: region.origin_area,
          parkingAccess: { candidate, geometry, arrival: arrive, from: slot.from },
          journey: { totalSeconds: drive, departure: depart, output: {
          mode: 'car', departure_at: formatTime(depart), driving_seconds: drive,
          departure_user_specified: departure !== null, driving_display: approximateDriving(drive),
          ...(tightDeparture && { departure_is_latest_safe_minute: true }),
          arrival_at: formatTime(arrive), observation_end_at: formatTime(slot.until),
          ...(candidate.site.viewing_area && { viewing_area: candidate.site.viewing_area }),
          ...(publicAccess ? {
            public_access: true, parking_status: 'unverified', access_point: accessPoint,
            maps: { driving: kakaoDriveLink(origin, accessPoint) },
            night_access_basis: 'verified_public_viewing',
            night_access_sources: { site: candidate.site.access.source },
          } : {
            parking_only: true, parking_arrival_at: formatTime(arrive),
            parking_exit_at: formatTime(slot.until), parking_exit_basis: 'estimated_earliest_exit',
            parking: { name: destination.name, lat: destination.lat, lng: destination.lng,
              source: destination.url, kakao_place_id: destination.id },
            maps: { driving: kakaoDriveLink(origin, destination), parking: destination.url,
              return_driving: kakaoDriveLink(destination, origin) },
            night_access_basis: 'verified_parking_and_onsite_viewing',
            night_access_sources: { parking: candidate.access?.parking?.source ?? point.url, site: candidate.site.access.source,
              ...(candidate.access?.entry && { entry: candidate.access.entry.source }),
              ...(candidate.access?.exit && { exit: candidate.access.exit.source }) },
          }),
          ...(args.travel_mode === undefined && { reference_only: true }),
          traffic_basis: route.source?.valid_for_future_departure === true ? 'departure_forecast' : 'current_at_lookup',
          traffic_retrieved_at: route.source?.retrieved_at ?? null,
        } } })
      }
      if (missedViewingWindow && !reachedViewingWindow) recordOutcome('arrival_too_late')
    }
    await checkRoute()
  }, 2)
}

function noteParkingOutcome(stats, reason, key) {
  if (!stats.parkingOutcomes.has(reason)) stats.parkingOutcomes.set(reason, new Set())
  stats.parkingOutcomes.get(reason).add(key)
}

function mapLookupCounts(shared) {
  const matched = new Set()
  let unmatched = 0, failed = 0
  for (const result of shared.listingOutcomes.values()) {
    if (result?.status === 'verified' && result.place?.id) matched.add(result.place.id)
    else if (result?.status === 'unlisted' || result?.reason === 'kakao-parking-ambiguous') unmatched++
    else failed++
  }
  const checkedViewpoints = [...shared.liveViewpoints.values()].filter(lookup => lookup.checked)
  return { kakao_parking_checked: shared.parkingChecks.size, kakao_parking_matched: matched.size,
    kakao_parking_unmatched: unmatched, kakao_parking_failed: failed,
    ...(shared.liveViewpoints.size && { live_viewpoint_regions_checked: checkedViewpoints.length,
      live_viewpoint_map_matches: checkedViewpoints.reduce((sum, lookup) => sum + lookup.matched, 0) }) }
}

function matchedParkingReview(shared, allowDistant) {
  // The registration lookup can be reused across forecast passes. Keep the
  // last assessment that actually reached a result for each mapped lot.
  const matches = new Map()
  for (const assessment of shared.matchedParkingAssessments.values()) {
    if (assessment.public_view) continue
    const { kakao_place_id: id, qualified, reasons, region_id: _, destination_id: _destination, ...fields } = assessment
    if (!allowDistant && shared.distantRouteIds.has(id)) continue
    const previous = matches.get(id)
    if (previous && previous.forecast_days > fields.forecast_days) continue
    matches.set(id, { kakao_place_id: id, ...fields, route_lookup_attempted: shared.routes.has(id),
      reasons: qualified ? [] : [...reasons] })
  }
  return { matched_parking_outcomes: [...matches.values()], point_forecast_places_checked: shared.examinedParkingForecasts.size,
    ...(shared.examinedPublicForecasts.size && { public_point_forecasts_checked: shared.examinedPublicForecasts.size }) }
}

function reportedParkingForecasts(byPlace, shared, allowDistant) {
  if (!byPlace || allowDistant || !shared.distantRouteIds.size) return byPlace
  return Object.fromEntries(Object.entries(byPlace).filter(([key]) =>
    !shared.distantRouteIds.has(shared.matchedParkingAssessments.get(key)?.destination_id)))
}

function qualifiedParkingAndPublic(places) {
  const parking = new Set(), publicViews = new Set()
  for (const place of places) (place.kind === 'public_view' ? publicViews : parking).add(place.id)
  return { round_trip_qualified_places: parking.size,
    ...(publicViews.size && { public_access_qualified_places: publicViews.size }) }
}

async function collectRegionalParkingOptions(params) {
  const { gap, choices, collectWeatherBlocked, search, shared, earlierPlan, origin, args } = params
  const { promising, blocked } = await collectPromisingRegions(params)
  const earlierKey = earlierPlan && pointKey(earlierPlan.forecast_coordinates)
  const earlierRegionId = earlierKey && shared.matchedParkingAssessments.get(earlierKey)?.region_id
  const earlierRegion = earlierRegionId && shared.regions.find(region => region.id === earlierRegionId)
  // Recheck the exact weather of an already verified lot, even if the wider
  // regional forecast would drop it or use up the shortlist before it.
  const earlierEntry = earlierRegion && (promising.find(entry => entry.region.id === earlierRegionId) ?? {
    region: earlierRegion,
    windows: [{ from: Date.parse(earlierPlan.window.start_at), until: Date.parse(earlierPlan.window.end_at) }],
  })
  const coverage = search.discovery_scope.origin_area
  const other = promising.filter(entry => entry.region.id !== earlierRegionId)
  if (origin && args.max_travel_minutes !== undefined) {
    other.sort((a, b) => regionDistance(origin, a.region) - regionDistance(origin, b.region))
    search.discovery_scope.parking_search_priority = 'near_origin'
  }
  const near = other.filter(entry => entry.region.origin_area)
  const shortlist = [...(earlierEntry ? [earlierEntry] : []), ...near, ...other.filter(entry => !entry.region.origin_area)]
  const shortlisted = shortlist.slice(0, parkingRegionLimit)
  const deferred = shortlist.slice(parkingRegionLimit)
  if (deferred.length) gap('parking_region_limit')
  if (deferred.some(entry => entry.region.origin_area)) markOriginCoverage(coverage, 'parking_region_limit')
  function checkRegion({ region, windows }) {
    return collectParkingOptions({ ...params, region, regionalWindows: windows, earlierKey, gap: reason => {
      gap(reason)
      if (region.origin_area) markOriginCoverage(coverage, reason)
    } })
  }
  for (const [i, entry] of shortlisted.entries()) {
    let next = entry
    // Most of the budget stays with tonight. If those visits did not pan
    // out, the final slot can check a documented alternative on a later night.
    if (!params.best && !entry.region.origin_area && i === parkingRegionLimit - 1 && entry.watch?.night === params.today &&
        entry.evidenceRank > 0 && !choices.length) {
      next = deferred.find(item => item.evidenceRank === 0 || item.laterVisitEvidence) ?? entry
    }
    await checkRegion(next)
  }
  // A weather-blocked region is only checked for a possible extended-forecast
  // reference after the seven-day visit search has returned no usable plan.
  if (collectWeatherBlocked && !choices.length) {
    const remaining = parkingRegionLimit - shortlisted.length
    const uncheckedBlocked = blocked.filter(entry => entry.region.id !== earlierRegionId)
    if (uncheckedBlocked.length > remaining) gap('parking_region_limit')
    for (const entry of uncheckedBlocked.slice(0, remaining)) await checkRegion(entry)
  }
}

async function collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices,
  forecastDays, shared, coverage, radius, innerRadius, stageRouteBudget, stats, isExcludedOrigin }) {
  const nearby = search.travel_search === 'nearby'
  const maxDrivingSeconds = (args.max_travel_minutes ?? Infinity) * 60
  search.radius_meters = radius
  if (nearby) search.radius_stages_meters.push(radius)
  if (!nearby) search.max_travel_minutes = args.max_travel_minutes
  if (!shared.discovery.has(radius)) shared.discovery.set(radius, Promise.all([providers.space(origin, radius, signal),
    providers.discover(origin, radius, { requireMappedParking: true, ...((nearby) && { innerRadiusMeters: innerRadius ?? 0 }) }, signal)]))
  const [space, named] = await shared.discovery.get(radius)
  if (!space.boundaryAvailable || !space.mapAvailable || named.discovery === 'unavailable') gap('discovery_data_missing')
  if (named.inRangeCount > named.candidates.length) gap('discovery_shortlist')
  const uniquePlaces = new Map()
  const published = providers.nightAccessCandidates?.(origin, radius, now) ?? []
  for (const place of [...published, ...named.candidates, ...space.grid]) {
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
  const candidates = discovered
  // The bounded area can shift twilight by a few minutes. Keep borderline
  // slots here and check actual darkness at the selected point later.
  const nights = slots.filter(slot => moonConditionAt(origin.lat, origin.lng, { displayTime: '' }, slot.at).sunAltitude <= -16)
  async function loadForecasts(points) {
    const rows = await (providers.forecasts ? providers.forecasts(points, signal, { forecastDays }) :
      providers.conditions(points, signal, undefined, { forecastDays }))
    return rows
  }
  const points = candidates.map(row => row.point)
  const rows = await rowsFor(points, stats.forecasts, loadForecasts)
  const today = observingNight(now)
  const best = args.timing_preference === 'best_available'
  const assessed = candidates.flatMap(({ place, point, distance }, i) => {
    const row = rows[i]
    search.examined_places++
    const span = noteWeather(coverage, row, point)
    if (nights.some(slot => !span || slot.from < span.start || slot.until > span.end)) gap('candidate_forecast_missing')
    const estimate = slot => ({ slot, forecast: arrivalForecast(slot.at, row?.weather?.value, null).weather.weather })
    const estimates = nights.map(estimate)
    const partial = estimates.some(({ forecast }) => forecast.cloudCover === null || forecast.weatherCode === null ||
        forecast.precipitation === null || forecast.precipitationProbability === null || forecast.visibility === null)
    if (partial) gap('candidate_forecast_missing')
    const isClear = ({ forecast }) => Number.isFinite(forecast.cloudCover) && forecast.weatherCode !== null && !poorWeather(forecast)
    const clear = estimates.filter(isClear)
    if (!clear.length && nearby && estimates.length && !partial) {
      stats.nearestWeatherRejection = Math.min(stats.nearestWeatherRejection, distance)
    }
    if (clear.length) search.weather_qualified_places++
    if (!clear.length) return []
    const preferred = clear.sort((a, b) => (best ? 0 : Number(b.slot.night === today) - Number(a.slot.night === today)) ||
      a.forecast.cloudCover - b.forecast.cloudCover || a.forecast.precipitationProbability - b.forecast.precipitationProbability)[0]
    return [{ place, point, preferred, distance }]
  }).sort((a, b) =>
    Number(Boolean(b.place.sources && b.place.pedestrianWayIds)) - Number(Boolean(a.place.sources && a.place.pedestrianWayIds)) ||
    (nearby ? a.distance - b.distance : 0) ||
    (best ? 0 : Number(b.preferred.slot.night === today) - Number(a.preferred.slot.night === today)) ||
    (a.preferred?.forecast.cloudCover ?? Infinity) - (b.preferred?.forecast.cloudCover ?? Infinity) ||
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
    const mapped = providers.nearbyWalkObservation?.({ point: row.point, radiusMeters: parkingRadius,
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
    return providers.forecasts ? providers.conditions(points, signal, undefined, { forecastDays, forecastRows: forecasts }) : forecasts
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
        if (args.exclude_origin && route?.status === 'route_found' && Number.isFinite(route.duration_seconds) &&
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
    noteWeather(coverage, inputs[index], point)
    const assessed = assessSite(point, inputs[index], slots, now, null)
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
        const latestArrival = slot.at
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
      await checkParking(parking, approach, routeCeiling)
    }
  }, 2)
  signal.throwIfAborted()
}

export const carVisitScope = '별부름은 자동차로 접근할 수 있는 별 관측 장소를 안내해요.'

export function createObservationPlanner({ providers, clock, parseInstant }) {
  return async function planObservation(args, parent) {
    const now = clock()
    const deadline = AbortSignal.timeout(maxPlanningMs)
    const signal = parent ? AbortSignal.any([deadline, parent]) : deadline
    const requestedArea = observationArea(args.search_area)
    const useDarkSky = args.viewing_goal === 'naked_eye_sky' || args.search_area !== undefined ||
      args.place_type !== undefined || args.candidate_count !== undefined
    const originArea = useDarkSky && args.origin !== undefined ? observationArea(args.origin) : null
    const routeRequested = args.travel_mode !== undefined || args.depart_at !== undefined ||
      args.max_travel_minutes !== undefined || args.exclude_origin === true
    const defaultArea = args.viewing_goal === 'naked_eye_sky' && args.origin === undefined && args.search_area === undefined &&
      args.search_radius_km === undefined && !routeRequested ? observationArea('전국') : null
    const searchArea = routeRequested ? null : requestedArea ?? originArea ?? defaultArea
    const base = { timezone: 'Asia/Seoul', evaluated_at: new Date(now).toISOString(),
      request_context: defaultArea ? { ...args, search_area: defaultArea.name } : args,
      ...(args.place_type && { requested_place_type: args.place_type }) }
    const scopeArea = requestedArea ?? searchArea
    const scopeBoundary = scopeArea && scopeArea.id !== 'national' ? observationAreaBoundary(scopeArea) : null
    const allowDistant = args.allow_distant === true
    if (args.travel_mode === 'transit' || (useDarkSky && args.travel_mode && args.travel_mode !== 'car')) {
      return { ...base, status: 'no_plan', reason: carVisitScope }
    }
    if (args.search_area !== undefined && !requestedArea) return { ...base, status: 'area_unsupported',
      reason: '요청한 지역 경계를 하나로 확인하지 못했어요. 시·군·구와 소속 시·도를 알려주세요.' }
    if (!searchArea && (args.origin === undefined || routeRequested && originArea)) {
      return { ...base, status: 'location_required',
        reason: routeRequested ? '차량 경로를 확인하려면 출발할 동네나 가까운 역을 알려주세요.' :
          '별을 보고 싶은 동네나 가까운 역을 알려주세요.' }
    }
    const useCampus = !searchArea && typeof args.origin === 'string' && daeguCampus.test(args.origin.trim())
    const resolved = searchArea ? null : await providers.resolve(useCampus ? '대구광역시 북구 대학로 80' : args.origin, signal)
    const origin = useCampus && !resolved?.unresolved ? { ...resolved, name: '경북대학교 대구캠퍼스 대표 위치' } : resolved
    if (origin?.unresolved) return { ...base, status: 'location_unresolved',
      location_issue: origin.reason,
      reason: placeProviderErrors.has(origin.reason)
        ? '카카오 장소 조회를 사용할 수 없어 출발지 좌표를 확인하지 못했어요.'
        : '출발지를 하나로 확인하지 못했습니다. 가까운 역이나 도로명 주소를 알려주세요.',
      alternatives: origin.alternatives?.slice(0, 4) ?? [] }
    const originPoint = origin && { name: origin.name, lat: origin.lat, lng: origin.lng,
      ...(useCampus || origin.source?.representative_region || origin.source?.representative_station ? { representative: true } : {}) }
    if (origin && !inKorea(origin)) return { ...base, status: 'area_unsupported', origin: originPoint,
      reason: '국내 위치를 입력해 주세요.' }
    const excludeOrigin = args.exclude_origin === true
    const isExcludedOrigin = point => excludeOrigin && (pointKey(point) === pointKey(origin) ||
      (useCampus && inRing(point, daeguCampusBoundary.ring)))
    const canDrive = !searchArea && (args.travel_mode === 'car' || useDarkSky && args.travel_mode === undefined)
    const nearby = canDrive && args.max_travel_minutes === undefined
    const canTravel = useDarkSky || nearby || (args.travel_mode !== undefined && args.max_travel_minutes !== undefined)
    if (excludeOrigin && !canTravel) {
      const missing = [args.travel_mode === undefined ? '이동 수단' : null,
        args.max_travel_minutes === undefined ? '최대 이동 시간' : null].filter(Boolean).join('과 ')
      return { ...base, status: 'travel_options_required', origin: originPoint,
        reason: `다른 관측 장소를 찾으려면 ${missing}을 알려주세요.` }
    }

    const requestedDeparture = args.depart_at === undefined ? null : parseInstant(args.depart_at)
    const departure = requestedDeparture === null || useDarkSky ? requestedDeparture : Math.max(now, requestedDeparture)
    const exact = args.observe_at === undefined ? null : parseInstant(args.observe_at)
    const today = args.tonight_only ? formatTime(now).slice(0, 10) : observingNight(now)
    const nightStart = args.tonight_only ? Date.parse(`${today}T18:00:00+09:00`) : null
    const earliest = Math.max(now, departure ?? now, nightStart ?? now)
    const start = exact ?? Math.max(earliest, args.observe_from === undefined ? earliest : parseInstant(args.observe_from))
    const nightEnd = args.tonight_only ? Date.parse(`${today}T06:00:00+09:00`) + 24 * hourMs : null
    const specifiedUntil = args.observe_until === undefined ? nightEnd : Math.min(parseInstant(args.observe_until), nightEnd ?? Infinity)
    const horizon = observationForecastWindow(now, start, exact, specifiedUntil)
    const extensionLimit = useDarkSky ? forecastLimitKst(now, recheckForecastDays) : horizon.extensionLimit
    const departureNightEnd = useDarkSky && departure !== null && args.observe_from === undefined
      ? Date.parse(`${observingNight(departure)}T06:00:00+09:00`) + 24 * hourMs : null
    const requestedEnd = exact ?? specifiedUntil ?? departureNightEnd ?? extensionLimit
    const { initialDays } = horizon
    const location = searchArea ? { search_area: { name: searchArea.name } } : { origin: originPoint,
      ...(scopeArea && { search_scope: { name: scopeArea.name } }) }
    if ((exact === null ? specifiedUntil !== null && requestedEnd < start : exact < earliest || nightEnd !== null && exact >= nightEnd) ||
        requestedDeparture !== null && requestedDeparture < now - minuteMs) return { ...base,
      status: 'invalid_time_range', ...location, reason: '요청한 범위 안에서 현재 이후의 관측 시간대를 입력해 주세요.' }
    const best = args.timing_preference === 'best_available'
    const directExtended = useDarkSky && start > horizon.extensionLimit && start <= extensionLimit
    const mayExtend = initialDays === baseForecastDays && requestedEnd > forecastLimitKst(now, baseForecastDays)
    const shared = { routes: new Map(), parkingChecks: new Map(), listingOutcomes: new Map(), regionalParkingHints: new Map(), coast: new Map(),
      liveViewpoints: new Map(),
      matchedParkingAssessments: new Map(), examinedParkingForecasts: new Set(), examinedPublicForecasts: new Set(),
      comparedVisitRanges: new Map(), latestForecast: -Infinity,
      overLimit: new Set(), distantRouteIds: new Set(), discovery: new Map(), baseWeather: new Map(),
      regionalBaseWeather: new Map(), recheckRegions: new Set(), lights: new Map(), weatherBlockedPlaces: new Set(), moonBlockedPlaces: new Set() }
    async function evaluate(forecastDays, earlier) {
      const forecastLimit = forecastLimitKst(now, forecastDays)
      const end = Math.min(forecastLimit, requestedEnd)
      const recheckOnly = forecastDays === recheckForecastDays
      const collectWeatherBlocked = useDarkSky && forecastDays === extendedForecastDays && requestedEnd > horizon.extensionLimit
      const comparisonStart = recheckOnly && !directExtended ? Math.max(start, horizon.extensionLimit + 7 * hourMs) : start
      const slots = exact !== null && exact <= end
        ? [{ from: exact, until: exact, at: exact, night: observingNight(exact) }] : observationSlots(comparisonStart, end)
      const search = { start_at: formatTime(comparisonStart), end_at: end >= comparisonStart ? formatTime(end) : null,
        forecast_horizon_end: formatTime(forecastLimit), forecast_days: forecastDays, examined_slots: slots.length,
        examined_places: 0, driving_routes_checked: 0, incomplete: false, gaps: [],
        ...(args.place_type === 'coastal' && { coastal_distance_meters: coastalDistanceMeters }),
        ...(args.candidate_count !== undefined && { requested_candidate_count: args.candidate_count }),
        ...(excludeOrigin && { exclude_origin: true }), ...(useDarkSky && { viewing_goal: 'naked_eye_sky', parking_only: !searchArea,
          ...(!searchArea && !allowDistant && { default_recommendation_max_driving_minutes: defaultParkingRecommendationSeconds / 60 }),
          ...mapLookupCounts(shared), compared_ranges: [], forecast_available_to: null,
          discovery_scope: { regions_checked: 0, promising_regions: 0, parking_regions_checked: 0,
            forecast_regions: [], parking_regions: [] } }) }
      if (useDarkSky && args.max_travel_minutes !== undefined) search.max_travel_minutes = args.max_travel_minutes
      if (useDarkSky && departure !== null) search.departure_user_specified = true
      const result = { ...base, ...location, search, ...(args.candidate_count !== undefined && { candidates: [] }) }
      const gap = reason => { search.incomplete = true; if (!search.gaps.includes(reason)) search.gaps.push(reason) }
      if (requestedEnd > extensionLimit || start > Math.min(extensionLimit, forecastLimit)) gap('requested_beyond_forecast')
      if (!slots.length) return { ...result, status: 'no_plan',
        reason: useDarkSky && start > horizon.extensionLimit && start <= extensionLimit
          ? '요청한 날짜는 7일 방문 계획 범위 밖이에요. 날짜가 가까워지면 예보를 다시 확인해 주세요.'
          : exact !== null ? '요청한 시각이 확인할 수 있는 예보 범위 밖입니다.' :
          '예보 범위와 지정한 시간대에 15분 이상 확인할 수 있는 관측 구간이 없습니다.' }

      const coverage = { through: -Infinity, byPlace: useDarkSky ? {} : null,
        compared: recheckOnly ? new Map() : shared.comparedVisitRanges }
      const stats = { forecasts: new Map(), conditions: new Map(), driveAccepted: new Set(), roundTrips: new Set(),
        closedTrips: new Set(), nearestWeatherRejection: Infinity, shortestAccessRejection: Infinity,
        skyEvidence: new Map(), parkingOutcomes: new Map(), referenceViews: new Map() }
      let local, earlyPlan
      try {
        if (!excludeOrigin && !useDarkSky) {
          const [input] = await providers.conditions([origin], signal, undefined, { forecastDays })
          const span = noteWeather(coverage, input, origin)
          local = assessSite(originPoint, input, slots, now, null)
          search.examined_places = 1
          search.origin_slots = local.counts
          if (local.counts.insufficient_data || !span || span.end < end) gap('origin_data_missing')
          earlyPlan = withSkyTargets(local.suitable.filter(slot => slot.night === today).sort(orderSlots))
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
        if (canDrive || searchArea) {
          Object.assign(search, { discovered_places: 0, weather_qualified_places: 0, walk_failures: {}, access_rejected: 0,
            ...(!searchArea && { round_trip_qualified_places: 0, closed_round_trip_places: 0,
              ...(nearby ? { travel_search: 'nearby' } : { driving_limit_qualified_places: 0 }) }),
            ...(nearby && !useDarkSky && { radius_stages_meters: [] }) })
          try {
            const forecastRouteBudget = (nearby || useDarkSky) && mayExtend && forecastDays === baseForecastDays
              ? routeLimit - extendedForecastRouteReserve : routeLimit
            if (useDarkSky) {
              await collectRegionalParkingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices, searchArea,
                scopeArea, scopeBoundary, forecastDays, shared, coverage, routeBudget: forecastRouteBudget, stats, isExcludedOrigin,
                collectWeatherBlocked, clock, today, best, earlierPlan: earlier?.plan,
                weatherBlockedOnly: recheckOnly && !directExtended })
            } else {
              const limit = Math.min(args.search_radius_km ?? args.max_travel_minutes ?? 80, 80) * 1000
              const radii = nearby ? [...new Set(nearbyRadii.map(radius => Math.min(radius, limit)))] : [limit]
              for (const [index, radius] of radii.entries()) {
                const stageRouteBudget = Math.max(0, Math.floor((forecastRouteBudget - shared.routes.size) / (radii.length - index)))
                await collectDrivingOptions({ providers, origin, args, slots, now, departure, signal, search, gap, choices,
                  forecastDays, shared, coverage, radius, innerRadius: radii[index - 1] ?? null, stageRouteBudget, stats, isExcludedOrigin })
                if (nearby && withSkyTargets(usableChoices().filter(slot => slot.journey))) break
              }
            }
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
        Object.assign(search, mapLookupCounts(shared), matchedParkingReview(shared, allowDistant))
        for (const lookup of shared.liveViewpoints.values()) {
          if (!lookup.checked) gap('live_viewpoint_lookup_unavailable')
          else if (!lookup.complete) gap('live_viewpoint_lookup_incomplete')
        }
        search.compared_ranges = comparedRanges(coverage.compared)
        shared.latestForecast = Math.max(shared.latestForecast, coverage.through)
        search.forecast_available_to = Number.isFinite(shared.latestForecast) ? formatTime(shared.latestForecast) : null
        if (searchArea) {
          search.qualified_observation_places = new Set(choices.map(slot => slot.destination.id)).size
        } else {
          Object.assign(search, qualifiedParkingAndPublic(choices.map(slot => slot.destination)))
          search.closed_round_trip_places = stats.closedTrips.size
        }
        if (!nearby && canDrive) search.driving_limit_qualified_places = stats.driveAccepted.size
        search.forecast_coverage = reportedParkingForecasts(coverage.byPlace, shared, allowDistant)
        if (!recheckOnly && shared.weatherBlockedPlaces.size) search.weather_blocked_access_places = shared.weatherBlockedPlaces.size
        if (!recheckOnly && shared.moonBlockedPlaces.size) search.moon_blocked_access_places = shared.moonBlockedPlaces.size
        search.sky_evidence = {}
        for (const status of stats.skyEvidence.values()) search.sky_evidence[status] = (search.sky_evidence[status] ?? 0) + 1
        const outcomes = [...stats.parkingOutcomes].flatMap(([reason, keys]) => {
          const affected = [...keys].filter(key => !stats.roundTrips.has(key)).length
          return affected ? [[reason, affected]] : []
        })
        if (outcomes.length) search.parking_candidate_outcomes = Object.fromEntries(outcomes)
      }
      search.forecast_checked_to = coverage.through >= comparisonStart ? formatTime(Math.min(coverage.through, end)) : null

      const completedAt = clock()
      const references = [...stats.referenceViews.values()]
        .filter(({ slot }) => slot.at >= completedAt)
        .sort((a, b) => (best ? 0 : Number(b.slot.night === today) - Number(a.slot.night === today)) || orderSlots(a.slot, b.slot))
        .slice(0, args.candidate_count ?? 3)
        .map(({ place, slot }) => ({ place, window: { start_at: formatTime(slot.from), end_at: formatTime(slot.until) },
          conditions: summarizedConditions(slot), access_status: 'night_access_unverified' }))
      if (references.length) result.reference_candidates = references
      const ranked = usableChoices().sort((a, b) =>
        (best ? 0 : Number(b.night === today) - Number(a.night === today)) || orderSlots(a, b))
      const originCoverage = search.discovery_scope?.origin_area
      if (originCoverage) {
        originCoverage.qualified_places = new Set(ranked.filter(slot => slot.originArea).map(slot => slot.destination.id)).size
        if (search.gaps.includes('search_deadline') && originCoverage.parking_regions_checked < originCoverage.promising_regions) {
          markOriginCoverage(originCoverage, 'search_deadline')
        }
      }
      const recommendable = useDarkSky && !searchArea && !allowDistant
        ? ranked.filter(slot => slot.journey.totalSeconds <= defaultParkingRecommendationSeconds)
        : ranked
      if (recommendable.length < ranked.length) {
        search.distant_qualified_places = new Set(ranked.filter(slot =>
          slot.journey.totalSeconds > defaultParkingRecommendationSeconds).map(slot => slot.destination.id)).size
      }
      const parkingDecision = useDarkSky && !searchArea ? chooseParkingVisit(recommendable, best ? null : today) : null
      const chosen = searchArea ? ranked[0] : useDarkSky ? parkingDecision.slot : (!best && earlyPlan?.at >= completedAt && earlyPlan) || (nearby
        ? selectNearbyPlan(ranked, args.timing_preference === 'today_first' ? today : null)
        : selectTravelPlan(ranked, today, best))
      if (earlier?.plan?.sky_quality) {
        const { plan } = earlier
        const { place, window, sky_quality: sky, forecast_coordinates: assessmentPoint = place } = plan
        const from = Date.parse(window.start_at), until = Date.parse(window.end_at), at = Date.parse(plan.observe_at)
        const departureAt = plan.journey ? Date.parse(plan.journey.departure_at) : from
        const key = pointKey(assessmentPoint)
        const latest = stats.conditions.get(key) ?? stats.forecasts.get(key)
        const refreshed = latest && assessSite(assessmentPoint, latest, [{ from, until, at, night: plan.observing_night }], now, sky)
        const earlierTravel = plan.journey ? plan.journey.driving_seconds : 0
        const chosenTravel = chosen?.journey?.totalSeconds
        const preferEarlier = !chosen || !searchArea && (earlierTravel < chosenTravel || earlierTravel === chosenTravel &&
          !best && plan.observing_night === today && chosen.night !== today)
        if (preferEarlier && departureAt >= completedAt && (!refreshed || refreshed.suitable.length)) {
          const lastCompletedSearch = search.gaps.includes('search_deadline') ? earlier.search : search
          const gaps = [...new Set([...earlier.search.gaps, ...search.gaps])]
          const previous = earlier.candidates?.slice(1).filter(candidate => {
            const from = Date.parse(candidate.window.start_at), until = Date.parse(candidate.window.end_at)
            const at = Date.parse(candidate.observe_at)
            if (Date.parse(candidate.journey?.departure_at ?? candidate.window.start_at) < completedAt) return false
            const point = candidate.forecast_coordinates ?? candidate.place
            const key = pointKey(point)
            const latest = stats.conditions.get(key) ?? stats.forecasts.get(key)
            return !latest || assessSite(point, latest, [{ from, until, at, night: observingNight(at) }], now, {}).suitable.length > 0
          })
          const candidates = args.candidate_count !== undefined ? distinctCandidatePlans(plan, recommendable,
            args.candidate_count, searchArea, best ? null : today, previous) : undefined
          return { ...earlier, ...(candidates && { candidates }), ...(references.length && { reference_candidates: references }),
            search: { ...lastCompletedSearch, incomplete: gaps.length > 0, gaps,
            ...(plan.journey?.public_access && { parking_only: false, public_access: true }),
            ...(searchArea ? { qualified_observation_places: new Set([place, ...ranked.map(slot => slot.destination)]
              .map(candidate => candidate.id)).size } : qualifiedParkingAndPublic([place, ...ranked.map(slot => slot.destination)])),
            driving_routes_checked: shared.routes.size,
            ...mapLookupCounts(shared), ...matchedParkingReview(shared, allowDistant),
            compared_ranges: search.compared_ranges, forecast_available_to: search.forecast_available_to,
            forecast_coverage: reportedParkingForecasts({ ...earlier.search.forecast_coverage, ...coverage.byPlace }, shared, allowDistant),
          } }
        }
      }
      if (!chosen && directExtended) return { ...result, status: 'no_plan',
        reason: `요청한 날짜는 방문 계획을 확정하는 7일 범위 밖이에요. ${nakedEyeHoldReason(search, searchArea)} 날짜가 가까워지면 예보를 다시 확인해 주세요.` }
      if (!chosen) return { ...result, status: 'no_plan', reason: useDarkSky ? nakedEyeHoldReason(search, searchArea) : ranked.length ?
        '관측 조건이 나은 시간은 있었지만 고도와 확인된 시야 조건을 통과한 밝은 별을 찾지 못했습니다.' :
        noPlanReason(local?.counts, search, canTravel) }
      if (recheckOnly) return { ...result, status: 'no_plan',
        reason: directExtended ? '요청한 날짜는 방문 계획을 확정하는 7일 범위 밖이에요. 날짜가 가까워지면 다시 확인해 주세요.' :
          '7일 안에 관측할 만한 계획을 찾지 못했어요. 날짜가 가까워지면 예보를 다시 확인해 주세요.',
        recheck: { place: chosen.destination, observing_night: chosen.night,
          forecast_coverage: coverage.byPlace[pointKey(chosen.point)] } }
      const nearbyReason = nearby && !useDarkSky && chosen.journey ? nearbyPlanReason(chosen, origin, search, stats) : null
      const parkingNotes = parkingDecision ? parkingDecisionNotes(chosen, recommendable, best ? null : today, now) : {}
      const sky = useDarkSky ? observationSky(chosen.point, chosen.at, chosen.skyline) : { sky_targets: chosen.targets }
      const attire = useDarkSky && observationAttire(stats.conditions.get(pointKey(chosen.point))?.weather?.value,
        chosen.journey?.output.arrival_at ?? formatTime(chosen.from), chosen.from, chosen.until)
      if (chosen.journey?.output.public_access) {
        search.parking_only = false
        search.public_access = true
      }
      const plan = { place: chosen.destination ?? chosen.point, observe_at: formatTime(chosen.at), observing_night: chosen.night,
          window: { start_at: formatTime(chosen.from), end_at: formatTime(chosen.until) },
          conditions: { ...summarizedConditions(chosen), ...(useDarkSky && {
            max_precipitation_probability_pct: chosen.maxRain, min_visibility_meters: chosen.minVisibility }) },
          ...(useDarkSky && { sky_quality: summarizedSkyQuality(chosen),
            forecast_coordinates: { lat: chosen.point.lat, lng: chosen.point.lng },
            forecast_coverage: coverage.byPlace[pointKey(chosen.point)] }),
          ...(searchArea && chosen.site_access_source && { site_access_source: chosen.site_access_source }),
          ...(chosen.placeTypeEvidence && { place_type_evidence: chosen.placeTypeEvidence }),
          ...(chosen.journey?.totalSeconds > defaultParkingRecommendationSeconds && useDarkSky && { remote_alternative: true }),
          ...(parkingDecision?.todayComparison && { today_trip_comparison: parkingDecision.todayComparison }),
          ...(chosen.at > forecastLimitKst(now, baseForecastDays) && { forecast_recheck_recommended: true }),
          ...(chosen.journey ? { journey: chosen.journey.output } : {}),
          ...(attire && { attire }),
          ...sky,
          ...parkingNotes,
          ...(nearbyReason && { nearby_reason: nearbyReason }),
          ...(chosen.travelValue && { travel_value: chosen.travelValue }) }
      return { ...result, status: chosen.night === today ? 'observe_today' : 'observe_later',
        ...(chosen.night !== today && (!useDarkSky || !best && slots.some(slot => slot.night === today) && !recommendable.some(slot => slot.night === today)) && { tonight_reason: useDarkSky ?
          (searchArea ? '오늘 밤은 이 지역에서 관측을 추천할 곳을 확인하지 못했어요.' :
            '오늘 밤은 이번 탐색에서 가까운 방문 계획을 확정하지 못했어요.') : nearby && chosen.journey &&
          withSkyTargets(ranked.filter(slot => slot.night === today)) ?
          '오늘도 가능한 후보가 있었어요. 이동 시간이 짧은 관측지에서 관측하기 좋은 시각을 골랐어요.' :
          tonightReason(local, slots, today, search, ranked) }),
        plan, ...(args.candidate_count !== undefined && { candidates: distinctCandidatePlans(plan, recommendable,
          args.candidate_count, searchArea, best ? null : today) }) }
    }

    if (directExtended) return evaluate(recheckForecastDays)
    const initial = await evaluate(initialDays)
    if (!useDarkSky) {
      if (mayExtend && !signal.aborted && initial.status === 'no_plan' && !initial.search.gaps.includes('route_mode_unavailable')) {
        return evaluate(extendedForecastDays)
      }
      return initial
    }
    let weekly = initial
    if (mayExtend && !signal.aborted && shared.regions?.length) {
      shared.weatherBlockedPlaces.clear()
      shared.moonBlockedPlaces.clear()
      weekly = await evaluate(extendedForecastDays, initial)
    }
    if (!signal.aborted && weekly.search.forecast_days === extendedForecastDays && requestedEnd > horizon.extensionLimit &&
        weekly.status === 'no_plan' && !weekly.search.distant_qualified_places &&
        (shared.weatherBlockedPlaces.size || shared.moonBlockedPlaces.size)) {
      shared.baseWeather.clear()
      const recheck = await evaluate(recheckForecastDays)
      if (recheck.recheck) return recheck
      const gaps = [...new Set([...weekly.search.gaps, ...recheck.search.gaps])]
      const extended = { ...weekly.search, gaps, incomplete: gaps.length > 0, ...mapLookupCounts(shared),
        ...matchedParkingReview(shared, allowDistant),
        forecast_coverage: reportedParkingForecasts(weekly.search.forecast_coverage, shared, allowDistant),
        forecast_available_to: recheck.search.forecast_available_to ?? weekly.search.forecast_available_to,
        followup_forecast_checked_to: recheck.search.forecast_checked_to,
        followup_compared_ranges: recheck.search.compared_ranges,
        followup_forecast_coverage: recheck.search.forecast_coverage }
      return { ...weekly, search: extended }
    }
    return weekly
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
  return [...options].sort((a, b) =>
    a.journey.totalSeconds - b.journey.totalSeconds ||
    Number(Boolean(b.journey.output.parking_only)) - Number(Boolean(a.journey.output.parking_only)) ||
    Number(b.night === preferredNight) - Number(a.night === preferredNight) ||
    Number(b.tightDeparture === false) - Number(a.tightDeparture === false) ||
    a.maxCloud - b.maxCloud || a.maxRain - b.maxRain ||
    b.current.visibility - a.current.visibility || a.at - b.at || pointKey(a.point).localeCompare(pointKey(b.point)))[0]
}

function chooseParkingVisit(options, preferredNight) {
  const slot = selectNakedEyePlan(options, preferredNight)
  if (!slot || !preferredNight || slot.night === preferredNight) return { slot }
  const today = selectNakedEyePlan(options.filter(option => option.night === preferredNight), null)
  if (!today) return { slot }
  const saved = today.journey.totalSeconds - slot.journey.totalSeconds
  if (saved < meaningfulDriveSavingsSeconds) return { slot }
  return { slot, todayComparison: { place: today.destination,
  ...(today.journey.output.public_access && { parking_unverified: true }), window: {
    start_at: formatTime(today.from), end_at: formatTime(today.until),
  }, driving_seconds: today.journey.totalSeconds, driving_display: approximateDriving(today.journey.totalSeconds),
  saved_driving_seconds: saved, saved_driving_display: approximateDriving(saved) } }
}

function parkingDecisionNotes(chosen, verified, preferredNight, now) {
  const notes = {}
  const chosenKey = pointKey(chosen.point)
  const sameSite = verified.filter(slot => pointKey(slot.point) === chosenKey)
  const drive = chosen.journey.totalSeconds
  if (chosen.night === preferredNight) {
    const laterOptions = verified.filter(slot => slot.night > preferredNight)
    const clearer = selectNakedEyePlan(laterOptions.filter(slot =>
      slot.journey.totalSeconds <= drive && chosen.maxCloud - slot.maxCloud >= 15), null)
    if (clearer) notes.wait_alternative = {
      place: clearer.destination,
      observing_night: clearer.night,
      window: { start_at: formatTime(clearer.from), end_at: formatTime(clearer.until) },
      driving_seconds: clearer.journey.totalSeconds,
      saved_driving_seconds: drive - clearer.journey.totalSeconds,
      ...(clearer.journey.output.public_access && { parking_unverified: true }),
      reason: `최대 구름량이 약 ${Math.round(chosen.maxCloud - clearer.maxCloud)}%p 낮게 예보됐어요`,
      traffic_basis: clearer.journey.output.traffic_basis,
    }
  }
  const windowMs = chosen.until - chosen.from
  const canKeepViewing = sameSite.some(slot => slot.from <= chosen.until && slot.until > chosen.until)
  if (chosen.tightDeparture) {
    notes.short_window_note = '예상 도착과 관측 시작 사이의 여유가 짧아요. 출발 전에 차량 길찾기를 다시 확인해 주세요.'
  } else if (windowMs > 0 && windowMs <= shortViewingWindowMs && !canKeepViewing &&
      chosen.parkingAccess.arrival + minimumSlotMs >= chosen.from + windowMs / 2) {
    notes.short_window_note = '관측 구간이 짧아 출발이 늦어지면 볼 수 있는 시간이 크게 줄 수 있어요.'
  }
  if (chosen.journey.output.parking_only &&
      parkingVisitAccess({ ...chosen.parkingAccess, until: chosen.until + minimumSlotMs, now }) === 'closed') {
    notes.exit_timing_note = '야간 이용 가능 시간에 맞춰 안내한 관측 종료 시각에 출차하세요.'
  }
  return notes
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
      center_observations: light.observations, surrounding_samples: light.neighborhoodSamples }
  }
  if (environment.annual_eligible) {
    const annual = environment.annual
    return { basis, value: annual.radiance, period: annual.year, period_end: annual.period_end,
      source: annual.source, unit: annual.unit, resolution_arcsec: annual.resolution_arcsec,
      spatial_range: annual.spatial_range, surrounding_samples: annual.valid_adjacent_cells }
  }
  return { basis, value: null }
}

function nakedEyeHoldReason(search, searchArea) {
  if (search.gaps.includes('route_mode_unavailable')) return '요청한 이동 수단으로 주차 관측 계획을 확인할 수 없어요.'
  const limitStages = [
    ['region_forecast_limit', '지역 예보 검토'], ['parking_region_limit', searchArea ? '관측 장소 탐색 지역' : '주차장 탐색 지역'],
    ['destination_limit', searchArea ? '관측 장소 예보 검토' : '주차장 예보 검토'], ['discovery_shortlist', '지도 후보 검토'],
    ['kakao_parking_limit', '카카오맵 주차장 등록 확인'], ['driving_route_limit', '차량 경로 조회'],
    ['search_deadline', '전체 처리 시간'],
  ].filter(([key]) => search.gaps.includes(key)).map(([, label]) => label)
  const outcomes = search.parking_candidate_outcomes ?? {}
  const placeLabel = search.public_discovered_places ? '관측 후보' : '주차장'
  const findings = [
    outcomes.driving_limit && `차량 경로를 확인한 ${outcomes.driving_limit}곳은 주행 한도 ${search.max_travel_minutes}분을 초과했어요.`,
    outcomes.route_data_missing && `시야 근거가 있는 ${outcomes.route_data_missing}곳은 차량 경로를 조회하지 못했어요.${outcomes.origin_traffic_event
      ? ' 출발지 주변에 카카오 길찾기가 보고한 교통 장애가 있어요.' : ''}`,
    outcomes.arrival_too_late && (search.departure_user_specified ?
      `사용자가 정한 출발 시각으로는 확인한 ${outcomes.arrival_too_late}곳의 관측 시간대에 맞춰 도착할 수 없었어요.` :
      `확인한 ${outcomes.arrival_too_late}곳에는 관측 시작 전에 여유를 두고 도착하기 어려웠어요.`),
    outcomes.kakao_parking_unlisted && `검토한 ${outcomes.kakao_parking_unlisted}곳은 카카오맵에서 같은 주차장으로 확인되지 않았어요.`,
    outcomes.kakao_parking_unavailable && `검토한 ${outcomes.kakao_parking_unavailable}곳은 카카오맵 주차장 조회를 완료하지 못했어요.`,
    outcomes.kakao_parking_ambiguous && `검토한 ${outcomes.kakao_parking_ambiguous}곳은 카카오맵에 여러 주차장 핀이 있어 같은 주차장을 특정하지 못했어요.`,
    outcomes.night_access_closed && `시야 근거가 있는 ${outcomes.night_access_closed}곳에서는 검토한 관측 시간이 야간 이용·진입·출차 가능 시간과 맞지 않았어요.`,
    outcomes.parking_route_unverified && `시야 근거가 있는 ${outcomes.parking_route_unverified}곳은 차량 경로가 주차장 안까지 이어지는지 확인하지 못했어요.`,
    outcomes.public_approach_unverified && `공개 관측 후보 ${outcomes.public_approach_unverified}곳의 차량 접근 지점을 확인하지 못했어요.`,
    outcomes.night_access_unverified && (searchArea
      ? `시야 근거가 있는 ${outcomes.night_access_unverified}곳은 관측 시간의 야간 이용 여부를 확인하지 못했어요.`
      : `시야 근거가 있는 ${outcomes.night_access_unverified}곳은 관측 시간의 야간 진입·출차나 현장 이용 여부를 확인하지 못했어요.`),
    outcomes.parking_weather_unfavorable && `${placeLabel} ${outcomes.parking_weather_unfavorable}곳은 해당 좌표의 구름·강수·시정 예보가 관측 조건에 맞지 않았어요.`,
    outcomes.forecast_missing && `시야 근거가 있는 ${outcomes.forecast_missing}곳은 관측 시간대의 기상 예보가 부족했어요.`,
    outcomes.sky_view_obstructed && `하늘이 가려지는 근거가 있는 주차장 ${outcomes.sky_view_obstructed}곳은 제외했어요.`,
    outcomes.parking_light_bright && `${placeLabel} ${outcomes.parking_light_bright}곳은 야간광 자료가 관측 조건에 맞지 않았어요.`,
    outcomes.parking_geometry_missing && `주차장 ${outcomes.parking_geometry_missing}곳은 주차 구역의 경계를 확인하지 못했어요.`,
  ].filter(Boolean)
  if (search.coastal_distance_meters && outcomes.coastal_site_unverified) {
    findings.push(`후보 ${outcomes.coastal_site_unverified}곳은 지도 해안선 ${search.coastal_distance_meters}m 이내에서 확인되지 않았어요.`)
  }
  const scope = search.discovery_scope
  const regionalReason = !scope.regions_checked ? '관측에 쓸 지역 예보를 확보하지 못했어요.' :
    !scope.promising_regions && scope.weather_blocked_regions ? '확인한 지역 예보에서 방문할 만한 관측 시간대를 찾지 못했어요.' :
    !scope.promising_regions && scope.other_blocked_regions ? '확인한 지역에서 달빛이 적은 관측 시간대를 찾지 못했어요.' :
    !scope.promising_regions && search.gaps.includes('region_forecast_missing') ? '요청한 시간대의 지역 예보가 충분하지 않았어요.' :
    !scope.promising_regions ? '검토한 시간대에서 맨눈 관측에 적합한 밤하늘 조건을 확인하지 못했어요.' : null
  const siteReason = searchArea && outcomes.parking_view_unverified ?
    `후보 ${outcomes.parking_view_unverified}곳은 그 자리에서 하늘이 트여 있고 어두운지 확인할 근거가 부족했어요.` :
    outcomes.parking_view_unverified ?
    `주차장 ${outcomes.parking_view_unverified}곳은 같은 부지에서 하늘이 트여 있고 어두운지 확인할 근거가 부족했어요.` :
    scope.regions_with_no_mapped_parking > 0 && !search.discovered_places && !search.public_discovered_places
      ? '검토한 지역의 지도 데이터에서 주차장을 찾지 못했어요.' : null
  const details = [...findings,
    search.weather_blocked_access_places && '야간 이용을 확인한 구간 중 예보가 관측 조건에 맞지 않는 시간이 있었어요.',
    search.moon_blocked_access_places && '야간 이용을 확인한 구간 중 달빛 조건에 맞지 않는 시간이 있었어요.',
  ].filter(Boolean).slice(0, 2).join(' ')
  const incomplete = limitStages.length &&
    `조회 한도에 걸려 탐색을 마치지 못했어요. 미완료 단계는 ${limitStages.join('·')}입니다.`
  const siteGap = search.gaps.includes('naked_eye_evidence_missing') && (searchArea ?
    '검토한 후보의 시야와 어두움 근거가 부족했어요.' :
    '검토한 주차장에서 바로 별을 볼 수 있는 시야와 어두움의 근거가 부족했어요.')
  if (search.distant_qualified_places) {
    const distant = `관측과 접근 조건을 확인한 ${placeLabel}은 기본 추천 범위인 편도 ${search.default_recommendation_max_driving_minutes}분을 넘었어요.`
    const localWeather = scope.origin_area?.weather_blocked_regions && !scope.origin_area.promising_regions &&
      '출발 권역에서 확인한 지역 예보가 관측 조건에 맞지 않았어요.'
    return [distant, incomplete, details || localWeather || regionalReason || siteReason || siteGap].filter(Boolean).join(' ')
  }
  if (incomplete) {
    return `${incomplete} ${details || regionalReason || siteReason || siteGap || '확인한 후보 중 관측 조건과 야간 이용을 함께 충족한 주차장을 찾지 못했어요.'}`
  }
  if (search.driving_routes_checked > 0 && search.driving_routes_over_limit === search.driving_routes_checked &&
      findings.length === 1) {
    return `확인한 후보의 차량 경로가 모두 주행 한도 ${search.max_travel_minutes}분을 초과했어요.`
  }
  if (findings.length) return details
  const nightPlace = search.public_discovered_places ? '관측 장소가' : '주차장이'
  if (search.weather_blocked_access_places) {
    const overLimit = search.driving_routes_over_limit
      ? ` 일부 후보는 주행 한도 ${search.max_travel_minutes}분도 초과했어요.` : ''
    return `밤에 이용할 수 있는 ${nightPlace} 있었지만, 확인한 예보에서 방문할 만한 관측 시간대를 찾지 못했어요.${overLimit}`
  }
  if (search.moon_blocked_access_places) {
    return `밤에 이용할 수 있는 ${nightPlace} 있었지만, 달빛이 적은 관측 시간을 확인하지 못했어요.`
  }
  if (search.gaps.includes('route_data_missing') && search.weather_qualified_places) {
    return '조건이 맞는 시간이 있었지만, 관측 후보의 실제 주차장까지 이어지는 차량 경로를 확인하지 못했어요.'
  }
  if (!search.discovered_places && !search.public_discovered_places) return search.gaps.includes('discovery_data_missing')
    ? '관측 지역이나 실제 주차장을 확인할 지도 자료가 부족했어요.' :
      regionalReason ?? siteReason ?? '유망한 지역에서 검토할 실제 주차장 후보를 찾지 못했어요.'
  if (search.closed_round_trip_places || search.gaps.some(gap => ['night_access_unverified',
    'route_data_missing', 'parking_geometry_missing', 'parking_route_unverified'].includes(gap))) {
    if (search.public_discovered_places) return '관측 시간에 공개 장소를 이용할 수 있는지 또는 차량 접근이 가능한지 확인하지 못했어요.'
    return '관측 시간에 진입·출차할 수 있는 실제 주차장과 그 자리의 이용 근거를 확인하지 못했어요.'
  }
  if (siteReason) return siteReason
  if (search.gaps.includes('naked_eye_evidence_missing')) {
    return '주차장 후보는 있었지만, 그 자리에서 맨눈 관측을 권할 만큼 하늘이 트여 있고 어두운지 확인하지 못했어요.'
  }
  if (search.sky_evidence?.parking_light_bright || search.sky_evidence?.sky_below_benchmark || search.sky_evidence?.sky_view_obstructed) {
    return '확인한 주차장 중에는 조명과 하늘 밝기·열린 시야 조건을 충족하는 관측 장소를 찾지 못했어요.'
  }
  if (search.gaps.includes('candidate_forecast_missing')) return '주차장 후보의 관측 시간대에 필요한 기상 예보를 충분히 확인하지 못했어요.'
  return '확인한 예보와 지도 범위에서 하늘 조건과 야간 이용을 함께 충족하는 주차장을 찾지 못했어요.'
}

function nearbyPlanReason(chosen, origin, search, stats) {
  if (stats.shortestAccessRejection < chosen.journey.output.driving_seconds) {
    return '차로 더 가까운 후보는 야간 이용이나 주차 후 왕복 조건을 확인하지 못했어요.'
  }
  if (stats.nearestWeatherRejection < haversineMeters(origin, chosen.point)) {
    return '출발지에 직선거리로 더 가까운 일부 후보는 관측할 만한 기상 시간대를 찾지 못했어요.'
  }
  return !search.viewing_goal && search.radius_stages_meters?.length > 1 ?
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
