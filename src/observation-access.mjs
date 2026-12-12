const minute = 60_000
const day = 24 * 60 * minute
const koreaOffset = 9 * 60 * minute
const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function hasMappedConnection(walk) {
  const leg = walk?.legs?.parking_to_observation
  return walk?.status === 'mapped_connection' && walk.vehicle_parking_reached === true &&
    Number.isFinite(walk.duration_seconds) && walk.duration_seconds >= 0 &&
    leg?.terminal_is_pedestrian_path === true && leg.off_mapped_vehicle_area === true
}

export function observationRoundTripTimes({ depart, drivingSeconds, walk, observeAt, observeUntil }) {
  const leg = walk?.legs?.parking_to_observation
  const returnWalkingSeconds = leg?.return_duration_seconds
  if (!hasMappedConnection(walk) || leg?.return_direction_verified !== true ||
      ![depart, drivingSeconds, observeAt, observeUntil, returnWalkingSeconds].every(Number.isFinite) ||
      drivingSeconds < 0 || returnWalkingSeconds < 0 || observeUntil < observeAt) return null
  const parkingArrivalAt = depart + drivingSeconds * 1000
  const observationArrivalAt = parkingArrivalAt + walk.duration_seconds * 1000
  if (observationArrivalAt > observeAt) return null
  const parkingReturnAt = observeUntil + returnWalkingSeconds * 1000
  // Road routing establishes arrival at the car park, not a queue or exit maneuver time.
  return { parkingArrivalAt, observationArrivalAt, observationEndAt: observeUntil,
    parkingReturnAt, parkingExitAt: parkingReturnAt, returnWalkingSeconds }
}

function timeOfDay(value, closing = false) {
  if (closing && value === '24:00') return day
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null
  const [hours, minutes] = value.split(':').map(Number)
  return (hours * 60 + minutes) * minute
}

function dailyRule(schedule, start) {
  const date = new Date(start + koreaOffset)
  const key = date.toISOString().slice(0, 10)
  if (Object.hasOwn(schedule.dates ?? {}, key)) return { hours: schedule.dates[key], override: true }
  if (schedule.holiday_dates?.includes(key)) return { hours: schedule.holidays, override: true }
  if (schedule.always_open === true) return { hours: [['00:00', '24:00']], override: false }
  return { hours: schedule.weekly?.[weekdays[date.getUTCDay()]], override: false }
}

function intervals(hours) {
  if (!Array.isArray(hours)) return null
  const windows = []
  for (const entry of hours) {
    if (!Array.isArray(entry) || entry.length !== 2) return null
    const start = timeOfDay(entry[0])
    let end = timeOfDay(entry[1], true)
    if (start === null || end === null || start === end) return null
    if (end < start) end += day
    windows.push([start, end])
  }
  return windows
}

// Each local day consumes the minutes explicitly open on that day plus any
// carryover from the previous shift. Explicit holiday/date rules replace it.
function timeCoverage(schedule, from, until) {
  if (!schedule || !Number.isFinite(from) || !Number.isFinite(until) || from > until) return 'unverified'
  if (schedule.always_open === true && !schedule.dates && !schedule.holiday_dates) return 'verified'
  const firstDay = Math.floor((from + koreaOffset) / day) * day - koreaOffset
  for (let start = firstDay; start <= until; start += day) {
    const localFrom = Math.max(from - start, 0)
    // Leave before closing, including an exact point at midnight if the visit crosses it.
    const localUntil = Math.min(until - start + 1, day)
    const { hours, override } = dailyRule(schedule, start)
    const today = intervals(hours)
    const previous = override ? [] : intervals(dailyRule(schedule, start - day).hours)
    const carried = (previous ?? []).filter(([, end]) => end > day).map(([, end]) => [0, end - day])
    const windows = [...(today ?? []), ...carried].sort((a, b) => a[0] - b[0])
    let coveredUntil = localFrom
    for (const [open, close] of windows) {
      if (open > coveredUntil) break
      coveredUntil = Math.max(coveredUntil, close)
    }
    if (coveredUntil >= localUntil) continue
    if (!today) return 'unverified'
    return 'closed'
  }
  return 'verified'
}

function sourceExists(value) {
  return typeof value === 'string' && /^https?:\/\//.test(value)
}

function checkedSchedule(schedule, at) {
  const date = schedule?.checked_date_kst
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return null
  const checked = Date.parse(date + 'T00:00:00+09:00')
  return Number.isFinite(checked) && checked <= at && new Date(checked + koreaOffset).toISOString().slice(0, 10) === date
    ? schedule : null
}

function managedHours(site) {
  const hours = site?.day_visit_hours_kst
  if (!Array.isArray(hours) || hours.length !== 2 || !hours.every(hour => Number.isInteger(hour) && hour >= 0 && hour <= 24) ||
      hours[0] >= hours[1]) return null
  const daily = [hours.map(hour => String(hour).padStart(2, '0') + ':00')]
  return { weekly: Object.fromEntries(weekdays.map(weekday => [weekday, daily])) }
}

const alwaysOpen = { always_open: true }

export function documentedObservationAccess(evidence, managedSite, from, until, evaluatedAt) {
  const hours = sourceExists(evidence?.source) ? checkedSchedule(evidence.hours, Math.min(from, evaluatedAt)) : null
  const status = timeCoverage(hours, from, until)
  if (status === 'closed' || !managedSite?.day_visit_hours_kst) return status
  const managedStatus = timeCoverage(managedHours(managedSite), from, until)
  return status === 'verified' || managedStatus === 'closed' ? managedStatus : status
}

// Published schedules carry a check date per component. Weekly keys use
// sun–sat, with YYYY-MM-DD overrides for known holidays and closures.
export function observationAccess({ walk, published, parking, managedSite, times, evaluatedAt }) {
  if (!hasMappedConnection(walk)) return { status: 'unverified', reason: walk?.reason ?? 'walk_connection_unverified' }
  if (walk.legs.parking_to_observation.return_direction_verified !== true) {
    return { status: 'unverified', reason: 'walk_return_unverified' }
  }
  if (!times) return { status: 'unverified', reason: 'round_trip_time_unavailable' }
  const { parkingArrivalAt, observationArrivalAt, observationEndAt, parkingReturnAt, parkingExitAt } = times
  const wayIds = walk.legs.parking_to_observation.osm_way_ids
  const publishedMatch = published && parking.url === published.parking?.url && wayIds?.length &&
    wayIds.every(id => published.pedestrianWayIds?.includes(id)) && sourceExists(published.sources?.site) &&
    sourceExists(published.sources?.parking)
  const mapped = walk.night_access === 'mapped_24_7'
  const managed = managedHours(managedSite)
  const rules = publishedMatch ? published.hours : null
  const evidenceCutoff = Math.min(evaluatedAt ?? parkingArrivalAt, parkingArrivalAt)
  const legacyPublished = publishedMatch && !rules && published.legacyAllHours === true &&
    checkedSchedule({ checked_date_kst: published.checkedDateKst }, evidenceCutoff)
  const fallback = mapped || legacyPublished ? alwaysOpen : null
  const site = rules?.site ? checkedSchedule(rules.site, evidenceCutoff) : fallback
  const lot = rules?.parking ? checkedSchedule(rules.parking, evidenceCutoff) : fallback
  const path = rules?.walk ? checkedSchedule(rules.walk, evidenceCutoff) : fallback
  const checks = [
    ['parking', lot, parkingArrivalAt, parkingExitAt],
    ['site', site, observationArrivalAt, observationEndAt],
    ['walk_outbound', path, parkingArrivalAt, observationArrivalAt],
    ['walk_return', path, observationEndAt, parkingReturnAt],
  ]
  // Official local limitations apply even when the map records 24/7 access.
  if (managedSite?.day_visit_hours_kst) checks.push(['managed_site', managed, parkingArrivalAt, parkingReturnAt])
  if (rules?.parking_entry) checks.push(['parking_entry', checkedSchedule(rules.parking_entry, evidenceCutoff), parkingArrivalAt, parkingArrivalAt])
  if (rules?.parking_exit) checks.push(['parking_exit', checkedSchedule(rules.parking_exit, evidenceCutoff), parkingExitAt, parkingExitAt])
  let unknown
  for (const [label, schedule, from, until] of checks) {
    const status = timeCoverage(schedule, from, until)
    if (status === 'closed') return { status, reason: `${label}_closed_during_round_trip` }
    if (status === 'unverified') unknown ??= `${label}_hours_unverified`
  }
  if (unknown) return { status: 'unverified', reason: unknown }
  const checkedDates = rules ? Object.fromEntries(Object.entries(rules).map(([part, schedule]) => [part, schedule?.checked_date_kst])) :
    legacyPublished && published.checkedDateKst ? { site: published.checkedDateKst, parking: published.checkedDateKst } : null
  return publishedMatch && (rules || !mapped)
    ? { status: 'verified', basis: 'published_site_and_parking_with_mapped_walk', sources: published.sources,
      ...(checkedDates ? { checked_dates: checkedDates } : {}) }
    : { status: 'verified', basis: 'map_24_7_parking_and_walk', sources: { parking: walk.legs.road_to_parking?.parking_url ?? parking.url } }
}
