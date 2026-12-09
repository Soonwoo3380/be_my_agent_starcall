import * as Astronomy from 'astronomy-engine'
import { haversineMeters } from '../core/discovery.ts'

const minute = 60_000
const day = 24 * 60 * minute
const supportedMetrics = {
  ground_sqm: { threshold: 21.2, unit: 'mag/arcsec²' },
  naked_eye_limit: { threshold: 6, unit: 'mag' },
  modelled_zenith_mpsas: { threshold: 21.2, unit: 'mag/arcsec²' },
}
export const skyBenchmarkSource = 'https://darksky.org/what-we-do/international-dark-sky-places/apply/0/'

const isSource = value => typeof value === 'string' && value.startsWith('https://')
function publishedBy(date, now) {
  if (typeof date !== 'string') return false
  const instant = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(date) ? date + 'T00:00:00+09:00' : date)
  return Number.isFinite(instant) && instant <= now
}
const exactPoint = (a, b) => Number.isFinite(b?.lat) && Number.isFinite(b.lng) &&
  a.lat.toFixed(6) === b.lat.toFixed(6) && a.lng.toFixed(6) === b.lng.toFixed(6)

export function assessNakedEyeSite(point, record, now) {
  if (!record || !exactPoint(point, record.observationCoordinates)) return { status: 'sky_evidence_missing' }
  const { measurement, site } = record
  const metric = supportedMetrics[measurement?.kind]
  if (!Number.isFinite(metric?.threshold) || measurement.unit !== metric.unit || !Number.isFinite(measurement.value) || !isSource(measurement.source) ||
    !publishedBy(measurement.observed_on, now) || !measurement.scope) return { status: 'sky_evidence_missing' }
  if (measurement.position && !exactPoint(point, measurement.position)) {
    const { lat, lng } = measurement.position
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !isSource(measurement.site_correlation_source) ||
      !Number.isFinite(measurement.applicable_offset_m) ||
      haversineMeters(point, measurement.position) > measurement.applicable_offset_m) return { status: 'sky_evidence_missing' }
  }
  const modeled = measurement.kind === 'modelled_zenith_mpsas'
  if (modeled && (!isSource(measurement.validation_source) || !Number.isFinite(measurement.uncertainty_mpsas) ||
    measurement.uncertainty_mpsas < 0 || !(measurement.resolution_m > 0))) return { status: 'sky_evidence_missing' }
  const lowerEstimate = measurement.value - (modeled ? measurement.uncertainty_mpsas : 0)
  if (lowerEstimate < metric.threshold) return { status: 'sky_below_benchmark', measurement }
  if (!site || !isSource(site.source) || !publishedBy(site.checked_on, now) || !site.scope) return { status: 'sky_view_unverified' }
  if (site.open_sky === false || site.direct_lighting === 'obstructive') return { status: 'sky_view_obstructed' }
  if (site.open_sky !== true || site.direct_lighting !== 'low_documented') return { status: 'sky_view_unverified' }
  return { status: 'documented_dark_open_sky', measurement, site, benchmark_source: skyBenchmarkSource }
}

function moonEvents(observer, from, until, direction) {
  const events = []
  for (let cursor = from; cursor < until;) {
    const event = Astronomy.SearchRiseSet(Astronomy.Body.Moon, observer, direction, new Date(cursor), (until - cursor) / day)
    if (!event) break
    const at = event.date.getTime()
    events.push({ at, rises: direction === 1 })
    cursor = at + minute
  }
  return events
}

// The dark-sky plan uses Moon-below-horizon windows, the observing condition
// used by DarkSky's field survey. Keep valid partial hours near moonset/rise.
export function moonlessObservationSlots(point, slots, minimumSlotMs) {
  if (!slots.length) return []
  const observer = new Astronomy.Observer(point.lat, point.lng, 0)
  const from = slots[0].from
  const until = slots.at(-1).until
  const events = [...moonEvents(observer, from - day, until + day, 1), ...moonEvents(observer, from - day, until + day, -1)]
    .sort((a, b) => a.at - b.at)
  return slots.flatMap(slot => {
    const previous = events.findLast(event => event.at <= slot.from)
    const next = events.find(event => event.at > slot.from)
    if (!previous && !next) return []
    let start = slot.from
    let end = slot.until
    let lastSet = previous?.rises === false ? previous.at : null
    let nextRise = next?.rises === true ? next.at : null
    const moonUp = previous ? previous.rises : !next.rises
    if (moonUp) {
      if (!next || next.rises || next.at >= end) return []
      start = Math.ceil(next.at / minute) * minute
      lastSet = next.at
      nextRise = events.find(event => event.rises && event.at > next.at)?.at ?? null
    } else if (nextRise !== null && nextRise <= end) {
      end = Math.floor((nextRise - 1) / minute) * minute
    }
    if (slot.from === slot.until) return [{ ...slot, lastSet, nextRise }]
    if (end - start < minimumSlotMs) return []
    return [{ ...slot, from: start, until: end, at: Math.floor((start + end) / (2 * minute)) * minute, lastSet, nextRise }]
  })
}
