import assert from 'node:assert/strict'
import test from 'node:test'
import { observationAccess, observationRoundTripTimes } from '../src/observation-access.mjs'

const instant = value => Date.parse(value + ':00+09:00')
const parking = { url: 'https://www.openstreetmap.org/way/1' }
const open = { always_open: true }
const walk = {
  status: 'mapped_connection', night_access: 'mapped_24_7', vehicle_parking_reached: true, duration_seconds: 300,
  legs: { parking_to_observation: { terminal_is_pedestrian_path: true, off_mapped_vehicle_area: true,
    osm_way_ids: [2], return_direction_verified: true, return_duration_seconds: 360 } },
}
const sources = { site: 'https://example.org/site', parking: 'https://example.org/parking' }
const publication = { parking, sources, pedestrianWayIds: [2] }
const checked = schedule => ({ ...schedule, checked_date_kst: '2026-12-23' })
const evidence = hours => ({ ...publication, hours: Object.fromEntries(Object.entries(hours).map(([part, rule]) => [part, checked(rule)])) })
const trip = { depart: instant('2026-12-24T23:00'), drivingSeconds: 1_200, walk,
  observeAt: instant('2026-12-24T23:30'), observeUntil: instant('2026-12-25T00:05') }
const times = observationRoundTripTimes(trip)

test('round-trip calculation reaches the site before viewing and returns after the entire window', () => {
  assert.deepEqual(times, { parkingArrivalAt: instant('2026-12-24T23:20'), observationArrivalAt: instant('2026-12-24T23:25'),
    observationEndAt: instant('2026-12-25T00:05'), parkingReturnAt: instant('2026-12-25T00:11'),
    parkingExitAt: instant('2026-12-25T00:11'), returnWalkingSeconds: 360 })
  assert.equal(observationRoundTripTimes({ ...trip, observeAt: instant('2026-12-24T23:24') }), null)
})

test('a forward-only connection cannot be treated as proof of a return path', () => {
  const forwardOnly = { ...walk, legs: { parking_to_observation: { ...walk.legs.parking_to_observation,
    return_direction_verified: false } } }
  assert.equal(observationRoundTripTimes({ ...trip, walk: forwardOnly }), null)
  assert.deepEqual(observationAccess({ walk: forwardOnly, parking, times }), { status: 'unverified', reason: 'walk_return_unverified' })
})

test('verified 24-hour map access continues to support returning after midnight', () => {
  assert.deepEqual(observationAccess({ walk, parking, times }), { status: 'verified',
    basis: 'map_24_7_parking_and_walk', sources: { parking: parking.url } })
})

test('an official parking exit restriction overrides generic 24-hour map access', () => {
  const published = evidence({ parking: open, site: open, walk: open,
    parking_exit: { weekly: { thu: [['06:00', '23:59']], fri: [['01:00', '23:59']] } } })
  assert.deepEqual(observationAccess({ walk, published, parking, times }),
    { status: 'closed', reason: 'parking_exit_closed_during_round_trip' })
})

test('an overnight schedule may span midnight, with explicit holiday closure taking precedence', () => {
  const overnight = { weekly: { thu: [['22:00', '01:00']], fri: [] } }
  const published = evidence({ parking: overnight, site: open, walk: open })
  const result = observationAccess({ walk, published, parking, times })
  assert.equal(result.status, 'verified')
  assert.equal(result.checked_dates.parking, '2026-12-23')
  const holiday = { ...overnight, holiday_dates: ['2026-12-25'], holidays: [] }
  assert.deepEqual(observationAccess({ walk, published: evidence({ parking: holiday, site: open, walk: open }), parking, times }),
    { status: 'closed', reason: 'parking_closed_during_round_trip' })
})

test('the parking lot must still be open at modeled car exit time', () => {
  const published = evidence({ site: open, walk: open, parking: { weekly: { thu: [['22:00', '00:11']], fri: [] } } })
  assert.deepEqual(observationAccess({ walk, published, parking, times }),
    { status: 'closed', reason: 'parking_closed_during_round_trip' })
})

test('way provenance and per-date hours are required when mapped nighttime access is unverified', () => {
  const unverified = { ...walk, night_access: 'unverified' }
  const mismatched = { ...evidence({ site: open, parking: open, walk: open }), pedestrianWayIds: [3] }
  assert.equal(observationAccess({ walk: unverified, published: mismatched, parking, times }).status, 'unverified')
  const missingFriday = evidence({ site: open, parking: open, walk: { weekly: { thu: [['00:00', '24:00']] } } })
  assert.deepEqual(observationAccess({ walk: unverified, published: missingFriday, parking, times }),
    { status: 'unverified', reason: 'walk_return_hours_unverified' })
  assert.equal(observationAccess({ walk: unverified, published: publication, parking, times }).status, 'unverified')
  const legacyPublication = { ...publication, checkedDateKst: '2026-12-23', legacyAllHours: true }
  assert.equal(observationAccess({ walk: unverified, published: legacyPublication, parking, times }).basis,
    'published_site_and_parking_with_mapped_walk')
})

test('an explicit but unchecked official restriction cannot fall back to map hours', () => {
  const published = { ...publication, hours: { parking: { always_open: true, checked_date_kst: '2026-12-24' } } }
  assert.deepEqual(observationAccess({ walk, published, parking, times, evaluatedAt: instant('2026-12-23T23:59') }),
    { status: 'unverified', reason: 'parking_hours_unverified' })
})

test('protected daytime-only areas constrain the entire visit even with affirmative 24-hour map data', () => {
  assert.deepEqual(observationAccess({ walk, parking, times, managedSite: { day_visit_hours_kst: [9, 18] } }),
    { status: 'closed', reason: 'managed_site_closed_during_round_trip' })
})
