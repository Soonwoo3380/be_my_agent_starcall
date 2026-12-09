import assert from 'node:assert/strict'
import test from 'node:test'
import * as Astronomy from 'astronomy-engine'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../src/server.mjs'
import { assessNakedEyeSite, moonlessObservationSlots } from '../src/naked-eye-sky.mjs'

const now = Date.parse('2026-12-08T17:00+09:00')
const origin = { name: '경북대', lat: 35.889, lng: 128.616 }
const near = { name: '합성 가까운 관측지', lat: 35.802, lng: 128.610 }
const far = { name: '합성 산간 관측지', lat: 35.625, lng: 128.605 }
const request = { origin: '경북대', viewing_goal: 'naked_eye_sky' }
const key = point => `${point.lat},${point.lng}`

function proof(point, value = 21.45) {
  return { observationCoordinates: point,
    measurement: { kind: 'ground_sqm', value, unit: 'mag/arcsec²', observed_on: '2026-10-15', scope: '합성 관측 지점',
      source: 'https://example.org/sky-survey' },
    site: { open_sky: true, direct_lighting: 'low_documented', checked_on: '2026-11-01', scope: '합성 야외 시야',
      source: 'https://example.org/site' } }
}

async function fixture(t, { sites = [near, far], records = [proof(origin, 18), proof(near), proof(far)], cloud = () => 8,
  visibility = () => 24_000, connected = () => true, recordedForecastDays = 7,
  routeMinutes = point => point.lat > 35.7 ? 25 : 45, overrides = {} } = {}) {
  const calls = { routes: [], radii: [], days: [] }
  const evidence = new Map(records.map(record => [key(record.observationCoordinates), record]))
  function rows(points, forecastDays) {
    const time = Array.from({ length: Math.min(forecastDays, recordedForecastDays) * 24 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 8, i)).toISOString().slice(0, 16))
    return points.map(point => {
      const cloudCover = time.map(at => cloud(at, point, forecastDays))
      return { weather: { status: 'available', value: { time, cloud_cover: cloudCover,
        weather_code: cloudCover.map(value => value > 50 ? 3 : 0), precipitation: time.map(() => 0),
        precipitation_probability: time.map(() => 5), visibility: time.map(at => visibility(at, point)) } },
      air: { status: 'no_valid_data', value: null },
      nightlight: { status: 'available', value: { measuredAt: now - 8 * 86_400_000,
        period: '합성 월간 자료', observations: 12, neighborhoodSamples: 12, radiance: point.lat === origin.lat ? 100 : 2,
        localRadiance: 2, fallback: false } } }
    })
  }
  const providers = {
    async resolve(value) { return typeof value === 'string' ? origin : { ...value, name: value.label ?? '입력 좌표' } },
    async forecasts(points, _, { forecastDays }) { calls.days.push(forecastDays); return rows(points, forecastDays) },
    async conditions(points, _, __, { forecastDays, forecastRows }) { return forecastRows ?? rows(points, forecastDays) },
    async space(_, radius) {
      calls.radii.push(radius)
      return { grid: sites.map(point => ({ name: point.name, observationCoordinates: point })), boundaryAvailable: true, mapAvailable: true }
    },
    async discover() { return { discovery: 'available_snapshot', inRangeCount: 0, candidates: [] } },
    nakedEyeEvidence(point) { return evidence.get(key(point)) },
    async amenities(point) { return { parking: { status: 'looked_up',
      places: [{ name: `${point.name} 주차장`, kind: 'parking', lat: point.lat + .001, lng: point.lng }] } } },
    async route(_, parking) {
      calls.routes.push(key(parking))
      return { status: 'route_found', duration_seconds: routeMinutes(parking) * 60, road_endpoint: parking }
    },
    observationWalk({ observation }) {
      if (!connected(observation)) return { status: 'partial_connection', reason: 'parking_to_network_gap' }
      return { status: 'mapped_connection', vehicle_parking_reached: true, night_access: 'mapped_24_7', duration_seconds: 95,
        legs: { parking_to_observation: { terminal_is_pedestrian_path: true, off_mapped_vehicle_area: true,
          return_direction_verified: true, return_duration_seconds: 95 } } }
    },
    ...overrides,
  }
  const server = createServer({ clock: () => now, providers })
  const client = new Client({ name: 'naked-eye-planning-test', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  t.after(async () => { await client.close(); await server.close() })
  await server.connect(remote)
  await client.connect(local)
  return { calls, async plan(args = request) {
    const response = await client.callTool({ name: 'plan_stargazing', arguments: args })
    assert.notEqual(response.isError, true)
    return { ...response.structuredContent, answer: response.content[0].text }
  } }
}

test('the same clear city data now picks a dark, accessible site for the general sky request', async t => {
  const { plan, calls } = await fixture(t)
  const legacy = await plan({ origin: '경북대' })
  assert.equal(legacy.plan.place.name, '경북대학교 대구캠퍼스 대표 위치')
  assert.equal(legacy.plan.sky_quality, undefined)
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.search.origin_sky_evidence, 'sky_below_benchmark')
  assert.deepEqual(calls.radii, [20_000, 40_000, 80_000])
  assert.equal(result.plan.sky_quality.measurement.value, 21.45)
  assert.equal(result.plan.sky_quality.moonless_window, true)
  assert.equal(result.plan.journey.reference_only, true)
  assert.equal(result.plan.journey.driving_seconds, 1500)
  assert.ok(Date.parse(result.plan.journey.arrival_at) <= Date.parse(result.plan.window.start_at))
  assert.ok(result.plan.journey.parking_exit_at && result.plan.journey.maps.return_driving)
  assert.ok(result.plan.sky_targets.primary.name)
  assert.match(result.answer, /별이 많이 보일 만한 이유/)
  assert.match(result.answer, /가는 길 · 차량 기준 참고/)
  assert.match(result.answer, /돌아오는 길/)
  assert.match(result.answer, /먼저 볼 별/)
  t.diagnostic(`동일 예보 → 기존 ${legacy.plan.place.name} / 새 ${result.plan.place.name} ${result.plan.observe_at}`)
})

test('the coordinates from current location begin the same search without choosing a travel mode', async t => {
  const { plan } = await fixture(t)
  const location = { lat: origin.lat, lng: origin.lng, label: '현재 위치' }
  const result = await plan({ ...request, origin: location })
  assert.deepEqual(result.origin, { ...origin, name: '현재 위치' })
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.search.max_travel_minutes, undefined)
})

test('the nearby future plan does not stop discovery of a farther plan for tonight', async t => {
  const { plan, calls } = await fixture(t, {
    cloud: (at, point) => point.lat === near.lat && at < '2026-12-09T06:00' ? 92 : 8,
  })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, far.name)
  assert.deepEqual(calls.radii, [20_000, 40_000, 80_000])
  assert.equal(result.search.forecast_days, 4)
})

test('when tonight fails, comparisons include a clearer site on day five even if day two qualifies', async t => {
  const { plan, calls } = await fixture(t, { cloud: (at, point) => point.lat === near.lat
    ? at >= '2026-12-09T06:00' ? 39 : 92 : at >= '2026-12-12T06:00' ? 4 : 92 })
  const result = await plan()
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, far.name)
  assert.equal(result.plan.observing_night, '2026-12-12')
  assert.equal(result.search.forecast_days, 7)
  assert.equal(result.plan.forecast_recheck_recommended, true)
  assert.ok(calls.days.includes(4) && calls.days.includes(7))
  assert.equal(calls.routes.length, new Set(calls.routes).size)
  t.diagnostic(`확장 예보 → ${result.plan.place.name} ${result.plan.observe_at}`)
})

test('a partial extended forecast retains earlier same-request values and honors a refreshed adverse forecast', async t => {
  let farRefresh = null
  const { plan } = await fixture(t, { cloud: (at, point, days) => {
    if (at < '2026-12-09T06:00') return 95
    if (at >= '2026-12-12T06:00') return 95
    if (point.lat === near.lat) return 39
    return days === 4 ? 2 : farRefresh
  } })
  const withMissing = await plan()
  assert.equal(withMissing.plan.place.name, far.name)
  assert.equal(withMissing.search.reused_base_weather, true)
  assert.equal(withMissing.plan.conditions.cloud_cover_pct, 2)
  farRefresh = 95
  const withWorse = await plan()
  assert.equal(withWorse.plan.place.name, near.name)
  assert.equal(withWorse.search.reused_base_weather, undefined)
})

test('an hourly sample inside a shifted viewing window can disqualify the whole requested window', async t => {
  const { plan } = await fixture(t, { visibility: at => at === '2026-12-08T21:00' ? 9000 : 24_000 })
  const result = await plan({ ...request, observe_from: '2026-12-08T20:45+09:00', observe_until: '2026-12-08T21:35+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
})

test('requesting a future-only window does not present a conclusion about tonight', async t => {
  const { plan } = await fixture(t)
  const result = await plan({ ...request, observe_from: '2026-12-10T21:00+09:00', observe_until: '2026-12-10T22:00+09:00' })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.tonight_reason, undefined)
  assert.doesNotMatch(result.answer, /오늘 밤은 확인한 범위/)
})

test('a farther and substantially clearer plan for tonight can win over an acceptable nearer sky', async t => {
  const { plan } = await fixture(t, { cloud: (_, point) => point.lat === near.lat ? 47 : 0 })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, far.name)
  assert.equal(result.plan.conditions.max_cloud_cover_pct, 0)
})

test('a low satellite value alone and a dark site without verified return both withhold a recommendation', async t => {
  const proxy = await fixture(t, { records: [] })
  const noEvidence = await proxy.plan()
  assert.equal(noEvidence.status, 'no_plan')
  assert.equal(noEvidence.search.sky_evidence.sky_evidence_missing, 3)
  assert.equal(noEvidence.search.driving_routes_checked, 0)
  assert.match(noEvidence.reason, /어둡고 시야가 열린 곳을 뒷받침할 근거/)
  assert.match(noEvidence.answer, /예보를 조회하지 않았어요/)
  const unconnected = await fixture(t, { connected: () => false })
  const noAccess = await unconnected.plan()
  assert.equal(noAccess.status, 'no_plan')
  assert.equal(noAccess.search.sky_evidence.documented_dark_open_sky, 2)
  assert.equal(noAccess.search.round_trip_qualified_places, 0)
  assert.match(noAccess.reason, /출입하거나 왕복할 수 있는 계획/)
})

test('a driving allowance remains a strict filter for the new sky plan', async t => {
  const { plan } = await fixture(t, { cloud: (_, point) => point.lat === near.lat ? 92 : 8 })
  const result = await plan({ ...request, travel_mode: 'car', max_travel_minutes: 30 })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.driving_routes_over_limit, 1)
  assert.match(result.reason, /주행 한도 30분/)
})

test('a site schedule can forbid an otherwise walk-connected visit', async t => {
  const record = proof(near)
  record.site.access = { source: 'https://example.org/open-hours', hours: { checked_date_kst: '2026-12-01',
    dates: { '2026-12-08': [['10:00', '16:00']] } } }
  const { plan } = await fixture(t, { sites: [near], records: [record] })
  const result = await plan({ ...request, observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T20:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.closed_round_trip_places, 1)
  assert.equal(result.search.round_trip_qualified_places, 0)
})

test('unused outer-area route budget returns to nearer candidates in the same forecast pass', async t => {
  const sites = Array.from({ length: 9 }, (_, i) => ({ name: `합성 지점 ${i + 1}`, lat: origin.lat - (i + 1) * .01, lng: origin.lng }))
  const { plan, calls } = await fixture(t, { sites, records: sites.map(site => proof(site)), connected: site => site.lat === sites[8].lat })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.search.forecast_days, 4)
  assert.equal(result.plan.place.name, sites[8].name)
  assert.equal(calls.routes.length, 9)
  assert.equal(result.search.gaps.includes('driving_route_limit'), false)
})

test('sky proof requires ground or validated model evidence attached to the observation spot', () => {
  const zenith = proof(near)
  assert.equal(assessNakedEyeSite(far, zenith, now).status, 'sky_evidence_missing')
  assert.equal(assessNakedEyeSite(near, { ...zenith, measurement: { ...zenith.measurement, unit: 'lux' } }, now).status,
    'sky_evidence_missing')
  assert.equal(assessNakedEyeSite(near, { ...zenith, measurement: { ...zenith.measurement,
    position: { lat: 33.45, lng: 126.57 }, applicable_offset_m: 39, site_correlation_source: 'https://example.org/scope' } }, now).status,
  'sky_evidence_missing')
  assert.equal(assessNakedEyeSite(near, { ...zenith, site: { ...zenith.site, open_sky: false } }, now).status, 'sky_view_obstructed')
  const model = { ...zenith, measurement: { ...zenith.measurement, kind: 'modelled_zenith_mpsas',
    value: 21.3, uncertainty_mpsas: .2, resolution_m: 300, validation_source: 'https://example.org/model-validation' } }
  assert.equal(assessNakedEyeSite(near, model, now).status, 'sky_below_benchmark')
  assert.equal(assessNakedEyeSite(near, { ...model, measurement: { ...model.measurement, value: 21.55 } }, now).status,
    'documented_dark_open_sky')
})

test('the moonless window can start after moonset within the same slot', () => {
  const observer = new Astronomy.Observer(origin.lat, origin.lng, 0)
  const moonset = Astronomy.SearchRiseSet(Astronomy.Body.Moon, observer, -1, new Date('2026-12-15T16:00+09:00'), 1).date.getTime()
  const from = moonset - 35 * 60_000
  const until = moonset + 25 * 60_000
  const [window] = moonlessObservationSlots(origin, [{ from, until, at: from + 30 * 60_000 }], 15 * 60_000)
  assert.ok(window.from >= moonset && window.from < moonset + 60_000)
  assert.equal(window.until, until)
  assert.ok(Math.abs(window.lastSet - moonset) < 1000)
  assert.equal(moonlessObservationSlots(origin, [{ from, until: moonset - 1000, at: from }], 15 * 60_000).length, 0)
})
