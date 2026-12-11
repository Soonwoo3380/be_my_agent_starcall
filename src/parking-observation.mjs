import { scorePolicy } from '../core/observation-score.ts'
import { observingEnvironment } from '../core/observing-environment.mjs'
import { assessNakedEyeSite } from './naked-eye-sky.mjs'
import { documentedObservationAccess } from './observation-access.mjs'
import { haversineMeters } from '../core/discovery.ts'

const publishedSource = value => typeof value === 'string' && value.startsWith('https://')
// A routing engine may snap a mapped entrance to the adjacent public road.
const maximumApproachSnapMeters = 40

export function publicApproachGeometry(approach) {
  if (!publishedSource(approach?.source) || ![approach.lat, approach.lng].every(Number.isFinite)) return null
  return { accessible: true, contains: endpoint => Number.isFinite(endpoint?.lat) && Number.isFinite(endpoint?.lng) &&
    haversineMeters(approach, endpoint) <= maximumApproachSnapMeters }
}

export function mappedDailyAccess(source, openingHours, checkedDate) {
  const daily = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(openingHours ?? '')
  if (openingHours !== '24/7' && !daily) return null
  return { source, hours: { checked_date_kst: checkedDate,
    ...(daily ? { weekly: Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
      .map(day => [day, [daily.slice(1)]])) } : { always_open: true }) } }
}

export function parkingSkyEvidence(point, record, site, input, now, geometry) {
  const measured = assessNakedEyeSite(point, record, now, geometry)
  if (measured.status === 'documented_dark_open_sky' || measured.status === 'sky_below_benchmark' ||
      measured.status === 'sky_view_obstructed') return measured
  if (!site?.same_site || !publishedSource(site.source)) return { status: 'parking_view_unverified' }

  const environment = observingEnvironment({ screen: input?.nightlight, regional: input?.regional, now })
  const annual = environment.annual
  const monthly = input?.nightlight?.value
  // Use the existing bright-light reference only to reject bright screening
  // inputs. It is not a conversion from satellite radiance to sky brightness.
  const light = environment.monthly_valid ? Math.max(monthly.radiance, monthly.localSpatialRange?.high ?? 0) :
    environment.annual_eligible ? annual.spatial_range?.high : null
  if (!Number.isFinite(light)) return { status: 'parking_light_unverified' }
  if (light >= scorePolicy.brightRadiance) return { status: 'parking_light_bright' }
  return { status: 'promising_parking_sky', site,
    limitations: ['field_visibility_unverified', ...(site.direct_lighting === 'low_documented' ? [] : ['local_lighting_unverified'])] }
}

export function parkingVisitAccess({ candidate, geometry, arrival, from, until, now }) {
  if (!candidate.site?.same_site) return 'unverified'
  const { access, parking, site, closure } = candidate
  if (publishedSource(closure?.source) && Number.isFinite(Date.parse(closure.from)) &&
      Date.parse(closure.from) <= until && Date.parse(closure.through) >= arrival) return 'closed'
  if (candidate.publicView) return documentedObservationAccess(site.access, candidate.managedSite, arrival, until, now)
  const mappedRule = geometry?.openingHours
  const mappedHours = mappedDailyAccess(parking.url, mappedRule, geometry?.checkedDate)
  if (mappedRule && !mappedHours) return 'unverified'
  const checks = [
    [access?.parking ?? mappedHours, arrival, until],
    ...(access?.parking && mappedHours ? [[mappedHours, arrival, until]] : []),
    [site.access, from, until],
    ...(access?.entry ? [[access.entry, arrival, arrival]] : []),
    ...(access?.exit ? [[access.exit, until, until]] : []),
  ]
  const states = checks.map(([evidence, start, end]) => documentedObservationAccess(evidence, null, start, end, now))
  return states.includes('closed') ? 'closed' : states.includes('unverified') ? 'unverified' : 'verified'
}
