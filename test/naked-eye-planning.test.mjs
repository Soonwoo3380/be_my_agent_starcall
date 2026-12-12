import assert from 'node:assert/strict'
import test from 'node:test'
import * as Astronomy from 'astronomy-engine'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../src/server.mjs'
import { assessNakedEyeSite, moonlessObservationSlots } from '../src/naked-eye-sky.mjs'
import { parkingVisitAccess } from '../src/parking-observation.mjs'
import { createProviders } from '../src/providers.mjs'
import { parkingRegionId } from '../src/parking-regions.mjs'
import realParkingSites from '../data/parking-observation-sites.json' with { type: 'json' }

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
  publicView = false, routeMinutes = point => point.lat > 35.7 ? 25 : 45, onForecast = () => {},
  discoveryIncomplete = false, regionCloud = cloud, regionVisibility = visibility, originArea = () => undefined,
  publishedSite = () => false, roadViews = [], overrides = {}, clock = () => now } = {}) {
  const calls = { routes: [], regions: [], regionDays: [], days: [], parking: [], events: [] }
  const evidence = new Map(records.map(record => [key(record.observationCoordinates), record]))
  function rows(points, forecastDays, cloudy = cloud, visible = visibility) {
    const time = Array.from({ length: Math.min(forecastDays, recordedForecastDays) * 24 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 8, i)).toISOString().slice(0, 16))
    return points.map(point => {
      const cloudCover = time.map(at => cloudy(at, point, forecastDays))
      return { weather: { status: 'available', value: { time, cloud_cover: cloudCover,
        weather_code: cloudCover.map(value => value > 50 ? 3 : 0), precipitation: time.map(() => 0),
        precipitation_probability: time.map(() => 5), visibility: time.map(at => visible(at, point)) } },
      air: { status: 'no_valid_data', value: null },
      nightlight: { status: 'available', value: { measuredAt: now - 8 * 86_400_000,
        period: '합성 월간 자료', observations: 12, neighborhoodSamples: 12, radiance: point.lat === origin.lat ? 100 : 2,
        localRadiance: 2, fallback: false } } }
    })
  }
  const providers = {
    async resolve(value) { return typeof value === 'string' ? origin : { ...value, name: value.label ?? '입력 좌표' } },
    async forecasts(points, signal, { forecastDays }) {
      calls.days.push(forecastDays)
      calls.events.push('parking-forecast')
      onForecast(forecastDays)
      signal.throwIfAborted()
      return rows(points, forecastDays)
    },
    async conditions(points, _, __, { forecastDays, forecastRows }) { return forecastRows ?? rows(points, forecastDays) },
    async parkingRegions() {
      const points = [...sites, ...roadViews.map(candidate => candidate.publicView)]
      return (points.length ? points : [origin]).map((point, i) => ({ ...point, id: key(point),
        name: `합성 검토 지역 ${i + 1}`, origin_area: originArea(point), publishedSite: publishedSite(point) }))
    },
    async parkingRegionForecasts(points, days, signal) {
      calls.regionDays.push(days)
      calls.events.push('region-forecast')
      signal.throwIfAborted()
      return rows(points, days, regionCloud, regionVisibility)
    },
    async parkingCandidatesInRegion(region, _, { includePublic } = {}) {
      calls.regions.push(region.id)
      calls.events.push('parking-discovery')
      return { available: true, incomplete: discoveryIncomplete,
        publicCandidates: includePublic ? roadViews.filter(candidate => key(candidate.publicView) === region.id) : [],
        candidates: sites.flatMap(point => {
        if (key(point) !== region.id) return []
        const record = evidence.get(key(point))
        const hours = { source: 'https://example.org/night-parking', hours: { checked_date_kst: '2026-12-01', always_open: true } }
        return [{ parking: { ...point, kind: 'parking', url: `https://example.org/parking/${point.lat}` },
          site: record || publicView ? { same_site: true, source: 'https://example.org/view',
            access: connected(point) ? record?.site.access ?? hours : null } : null,
          access: { parking: hours } }]
      }) }
    },
    parkingGeometry(point) { return { accessible: true, contains: value => value && key(value) === key(point) } },
    async confirmKakaoParking(point) {
      calls.parking.push(key(point))
      calls.events.push('kakao-parking')
      const id = String(sites.findIndex(site => key(site) === key(point)) + 1)
      return { status: 'verified', place: { id, name: point.name, lat: point.lat, lng: point.lng,
        url: `https://place.map.kakao.com/${id}` } }
    },
    nakedEyeEvidence(point) { return evidence.get(key(point)) },
    observationWalk() { assert.fail('Parking-only routing must never use a walk') },
    async route(_, parking, signal, options) {
      assert.equal(options.includeStraightLine, false)
      calls.routes.push(key(parking))
      calls.events.push('vehicle-route')
      return { status: 'route_found', duration_seconds: routeMinutes(parking) * 60, road_endpoint: parking }
    },
    ...overrides,
  }
  const server = createServer({ clock, providers })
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

test('a regional tonight request compares viewpoints without resolving an origin or routing', async t => {
  const view = { id: 'regional-view', name: '합성 제주 전망대', kind: 'public_view', lat: 33.3, lng: 126.45,
    url: 'https://example.org/view' }
  const open = { source: view.url, hours: { checked_date_kst: '2026-12-01', always_open: true } }
  const { plan, calls } = await fixture(t, { sites: [], records: [proof(view)],
    roadViews: [{ publicView: view, site: { same_site: true, source: view.url, access: open } }],
    cloud: at => at < '2026-12-09T06:01' ? 8 : 0,
    overrides: { resolve() { assert.fail('A search area is not an origin') },
      route() { assert.fail('A regional result cannot have a route without an origin') } } })
  for (const area of [{ search_area: '제주' }, { origin: '제주특별자치도', viewing_goal: 'naked_eye_sky' }]) {
    const result = await plan({ ...area, tonight_only: true })
    assert.equal(result.status, 'observe_today')
    assert.equal(result.search_area.name, '제주')
    assert.equal(result.plan.place.name, view.name)
    assert.ok(Date.parse(result.plan.window.end_at) <= Date.parse('2026-12-09T06:00+09:00'))
    assert.equal(result.origin, undefined)
    assert.equal(result.plan.journey, undefined)
    assert.match(result.answer, /합성 제주 전망대.*관측 장소 위치/s)
    assert.doesNotMatch(result.answer, /출발하시나요|차량 길찾기/)
  }
  assert.equal(calls.routes.length, 0)
})

test('a cloudy regional tonight does not recommend another night or ask for an origin', async t => {
  const { plan } = await fixture(t, { cloud: at => at < '2026-12-09T06:01' ? 100 : 0,
    overrides: { resolve() { assert.fail('No origin should be resolved') } } })
  const result = await plan({ search_area: '제주', tonight_only: true })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.origin, undefined)
  assert.equal(result.plan, undefined)
  assert.match(result.answer, /제주에서 추천할 관측 장소를 확정하지 못했어요/)
  assert.doesNotMatch(result.answer, /출발하시나요/)
})

test('regional discovery returns weather-checked references without counting places with unverified or closed access', async t => {
  const unknown = { id: 'view-unknown', name: '합성 전망대', kind: 'public_view', lat: 33.3, lng: 126.45,
    url: 'https://example.org/unknown-view' }
  const closed = { ...unknown, id: 'view-closed', name: '합성 주간 전망대', lat: 33.35,
    url: 'https://example.org/day-only-view' }
  const managed = { ...unknown, id: 'managed-view-closed', name: '합성 관리 구역 전망대', lat: 33.38,
    url: 'https://example.org/managed-view' }
  const dayHours = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map(day => [day, [['09:00', '16:00']]]))
  const { plan, calls } = await fixture(t, { sites: [], records: [proof(unknown), proof(closed), proof(managed)], roadViews: [
    { publicView: unknown, site: { same_site: true, source: unknown.url } },
    { publicView: closed, site: { same_site: true, source: closed.url,
      access: { source: closed.url, hours: { checked_date_kst: '2026-12-01', weekly: dayHours } } } },
    { publicView: managed, site: { same_site: true, source: managed.url } },
  ], overrides: { async regionalData(points) {
    return points.map(point => key(point) === key(managed)
      ? { site: { published_day_access_area: { day_visit_hours_kst: [9, 16] } } } : {})
  } } })
  const result = await plan({ search_area: '제주', tonight_only: true, candidate_count: 3 })
  assert.equal(result.status, 'no_plan')
  assert.deepEqual(result.candidates, [])
  assert.deepEqual(result.reference_candidates?.map(({ place, access_status }) => [place.id, access_status]),
    [[unknown.id, 'night_access_unverified']])
  assert.equal(result.search.parking_candidate_outcomes.night_access_closed, 2)
  assert.match(result.answer, /하늘 조건을 확인한 지도 후보 · 야간 이용 및 현장 시야 미확인[\s\S]*합성 전망대/)
  assert.doesNotMatch(result.answer, /합성 주간 전망대|합성 관리 구역 전망대/)
  assert.equal(calls.routes.length, 0)
})

test('live viewpoint coverage includes unique regions from both forecast passes', async t => {
  const lookups = []
  const { plan } = await fixture(t, {
    regionCloud: (_, point, days) => (point.lat === near.lat ? days === 4 : days === 7) ? 8 : 95,
    overrides: {
      async parkingCandidatesInRegion(region) {
        lookups.push(region.id)
        return { available: true, candidates: [],
          liveViewpoints: { checked: true, complete: region.id === key(far), matched: 1 } }
      },
    },
  })
  const result = await plan({ search_area: '전국' })
  assert.deepEqual(lookups, [key(near), key(far)])
  assert.equal(result.search.live_viewpoint_regions_checked, 2)
  assert.equal(result.search.live_viewpoint_map_matches, 2)
  assert.ok(result.search.gaps.includes('live_viewpoint_lookup_incomplete'))
})

test('unscoped naked-eye discovery compares nationwide tonight while preserving explicit constraints', async t => {
  const west = { ...near, lat: 33.30738, lng: 126.45456 }
  const east = { ...far, lat: 33.458, lng: 126.94 }
  const { plan, calls } = await fixture(t, { sites: [west, east], records: [proof(west), proof(east)], overrides: {
    resolve() { assert.fail('An unscoped search must not choose a departure point') },
    route() { assert.fail('An unscoped search must not estimate a route') },
  } })
  const args = { viewing_goal: 'naked_eye_sky', tonight_only: true, candidate_count: 2 }
  const implicit = await plan(args)
  const explicit = await plan({ ...args, search_area: '전국' })
  assert.deepEqual(implicit, explicit)
  assert.equal(implicit.status, 'observe_today')
  assert.equal(implicit.search_area.name, '전국')
  assert.deepEqual(implicit.request_context, { ...args, search_area: '전국' })
  assert.equal(implicit.candidates.length, 2)
  assert.equal(implicit.plan.journey, undefined)
  assert.ok(Date.parse(implicit.plan.window.end_at) <= Date.parse('2026-12-09T06:00+09:00'))

  const discoveries = calls.regions.length
  for (const constraint of [{ travel_mode: 'car' }, { max_travel_minutes: 30 }, { search_radius_km: 10 }]) {
    const missing = await plan({ ...args, ...constraint })
    assert.equal(missing.status, 'location_required')
    assert.equal(missing.request_context.search_area, undefined)
  }
  const unknown = await plan({ ...args, search_area: '확인 불가 지역' })
  assert.equal(unknown.status, 'area_unsupported')
  assert.equal(calls.regions.length, discoveries)
})

test('an early morning search for tonight uses the coming evening on the Korean calendar', async t => {
  const site = { ...near, lat: 33.3, lng: 126.45 }
  const { plan } = await fixture(t, { sites: [site], records: [proof(site)], clock: () => Date.parse('2026-12-08T04:00+09:00') })
  const result = await plan({ search_area: '제주', tonight_only: true, observe_from: '2026-12-08T22:00+09:00' })
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.observing_night, '2026-12-08')
  assert.ok(Date.parse(result.plan.window.start_at) >= Date.parse('2026-12-08T22:00+09:00'))
  assert.ok(Date.parse(result.plan.window.end_at) <= Date.parse('2026-12-09T06:00+09:00'))
})

test('search keeps city, east-side and coastal restrictions and returns distinct qualified candidates', async t => {
  const west = { name: '거린사슴 쪽 합성 전망대', lat: 33.30738, lng: 126.45456 }
  const east = { name: '성산 쪽 합성 해안 전망대', lat: 33.458, lng: 126.94 }
  const inland = { name: '성산 쪽 합성 내륙 전망대', lat: 33.444, lng: 126.914 }
  const outsideCity = { name: '제주시 쪽 합성 전망대', lat: 33.49, lng: 126.53 }
  const sites = [west, east, inland, outsideCity]
  const { plan, calls } = await fixture(t, { sites, records: sites.map(point => proof(point)),
    overrides: { resolve() { return { ...west, name: '서귀포시청' } } } })
  const city = await plan({ search_area: '서귀포시', candidate_count: 2, tonight_only: true })
  assert.equal(city.search_area.name, '제주특별자치도 서귀포시')
  assert.equal(city.candidates.length, 2)
  assert.equal(new Set(city.candidates.map(candidate => candidate.place.name)).size, 2)
  assert.ok(city.candidates.every(candidate => candidate.place.name !== outsideCity.name))
  assert.match(city.answer, /함께 확인한 후보/)

  const eastern = await plan({ search_area: '제주 동쪽', place_type: 'coastal', candidate_count: 2, tonight_only: true })
  assert.deepEqual(eastern.candidates.map(candidate => candidate.place.name), [east.name])
  assert.equal(eastern.plan.place_type_evidence.type, 'coastal')
  assert.match(eastern.answer, /동경 126\.70° 이상.*해안선.*500m 이내.*요청한 2곳 중 추천 조건을 충족한 곳은 1곳/s)
  const empty = await plan({ search_area: '영양군', candidate_count: 2, tonight_only: true })
  assert.deepEqual(empty.candidates, [])
  assert.match(empty.answer, /영양군.*요청한 2곳 중 추천 조건을 충족한 곳은 0곳/s)

  const boundedTrip = await plan({ search_area: '제주 동쪽', origin: '서귀포시청', travel_mode: 'car',
    max_travel_minutes: 60, place_type: 'coastal', tonight_only: true })
  assert.match(boundedTrip.search_scope.name, /제주 동쪽/)
  assert.equal(boundedTrip.plan.place.name, east.name)
  assert.equal(boundedTrip.plan.journey.driving_seconds, 45 * 60)
  assert.deepEqual(calls.routes, [key(east)])
})

test('a driving limit prioritizes nearby actual routes and separates origin-road problems from overruns', async t => {
  const routeOrder = []
  const { plan, calls } = await fixture(t, { sites: [far, near], overrides: {
    async route(_, destination) {
      routeOrder.push(destination.name)
      if (destination.name === near.name) return { status: 'unavailable', route_result_code: 105 }
      return { status: 'route_found', duration_seconds: 45 * 60, road_endpoint: destination }
    },
  } })
  const result = await plan({ ...request, max_travel_minutes: 30, tonight_only: true })
  assert.deepEqual(calls.regions, [key(near), key(far)])
  assert.deepEqual(routeOrder, [near.name, far.name])
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.parking_candidate_outcomes.route_data_missing, 1)
  assert.equal(result.search.parking_candidate_outcomes.origin_traffic_event, 1)
  assert.equal(result.search.parking_candidate_outcomes.driving_limit, 1)
  assert.match(result.reason, /한도 30분을 초과.*차량 경로를 조회하지 못했어요/s)
})

test('a closer public viewpoint can lead without a parking registration or an exit instruction', async t => {
  const publicView = { id: 'public:test', name: '합성 야외 전망대', kind: 'public_view', lat: 35.83, lng: 128.49,
    url: 'https://example.org/view' }
  const approach = { lat: 35.83008, lng: 128.4901, name: '합성 전망대 접근 지점', source: publicView.url }
  const open = { source: publicView.url, hours: { checked_date_kst: '2026-12-01', always_open: true } }
  const candidate = { publicView, approach, site: { same_site: true, source: publicView.url, access: open } }
  const { plan, calls } = await fixture(t, { sites: [far], roadViews: [candidate],
    routeMinutes: point => point.name === approach.name ? 27 : 45 })
  const result = await plan()
  assert.equal(result.plan.place.name, publicView.name)
  assert.equal(result.plan.journey.public_access, true)
  assert.equal(result.plan.journey.parking_status, 'unverified')
  assert.equal(result.plan.journey.driving_seconds, 27 * 60)
  assert.ok(result.plan.journey.maps.driving.endsWith(`,${approach.lat},${approach.lng}`))
  assert.equal(result.plan.journey.parking_exit_at, undefined)
  assert.equal(result.search.round_trip_qualified_places, 1)
  assert.equal(result.search.public_access_qualified_places, 1)
  assert.deepEqual(calls.parking, [key(far)])
  assert.deepEqual([...calls.routes].sort(), [key(approach), key(far)].sort())
  assert.match(result.answer, /차량 접근 가능 · 주차 미확인/)
  assert.match(result.answer, /접근 지점 길찾기/)
  assert.doesNotMatch(result.answer, /권장 출발|관측 종료·출차|카카오맵 주차장/)

  const parking = await plan({ ...request, require_verified_parking: true })
  assert.equal(parking.plan.place.name, far.name)
  assert.equal(parking.plan.journey.parking_only, true)
  const overLimit = await plan({ ...request, max_travel_minutes: 25 })
  assert.equal(overLimit.status, 'no_plan')

  const closed = await fixture(t, { sites: [], roadViews: [{ ...candidate, site: { ...candidate.site,
    access: { ...open, hours: { ...open.hours, always_open: false, weekly: { tue: [['09:00', '17:00']] } } } } }] })
  assert.equal((await closed.plan({ ...request, observe_at: '2026-12-08T21:00+09:00' })).status, 'no_plan')
  assert.equal(closed.calls.routes.length, 0)

  const offSite = await fixture(t, { sites: [], roadViews: [candidate], overrides: {
    async route() { return { status: 'route_found', duration_seconds: 25 * 60, road_endpoint: { ...approach, lat: 35.84 } } },
  } })
  const unverified = await offSite.plan()
  assert.equal(unverified.status, 'no_plan')
  assert.ok(unverified.search.gaps.includes('public_approach_unverified'))
})

test('the same clear city data now picks a dark, accessible site for the general sky request', async t => {
  const { plan, calls } = await fixture(t)
  const legacy = await plan({ origin: '경북대' })
  assert.equal(legacy.plan.place.name, '경북대학교 대구캠퍼스 대표 위치')
  assert.equal(legacy.plan.sky_quality, undefined)
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.search.parking_only, true)
  assert.deepEqual([...calls.regions].sort(), [key(far), key(near)])
  assert.deepEqual(calls.events.slice(0, 5), ['region-forecast', 'parking-discovery', 'kakao-parking', 'parking-forecast', 'vehicle-route'])
  assert.equal(result.plan.sky_quality.measurement.value, 21.45)
  assert.equal(result.plan.sky_quality.moonless_window, true)
  assert.equal(result.plan.journey.reference_only, true)
  assert.equal(result.plan.journey.driving_seconds, 1500)
  assert.ok(Date.parse(result.plan.journey.arrival_at) <= Date.parse(result.plan.window.start_at))
  assert.ok(result.plan.journey.parking_exit_at && result.plan.journey.maps.return_driving)
  assert.equal(result.plan.journey.walking_seconds, undefined)
  assert.equal(result.plan.journey.maps.walking, undefined)
  assert.doesNotMatch(result.answer, /도보|보행/)
  assert.ok(result.plan.sky_targets.primary.name)
  assert.match(result.answer, /^\*\*합성 가까운 관측지/)
  assert.match(result.answer, /맨눈 관측 유망/)
  assert.match(result.answer, /가는 길.*약 25분/)
  assert.equal(result.plan.journey.maps.parking, 'https://place.map.kakao.com/1')
  assert.ok(result.answer.includes(result.plan.journey.maps.driving))
  assert.doesNotMatch(result.answer, /확인 내역|먼저 볼 별/)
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

test('a verified long drive appears only with consent and still respects a driving limit', async t => {
  const { plan, calls } = await fixture(t, { records: [proof(far)], routeMinutes: () => 235, discoveryIncomplete: true })
  const result = await plan()
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.search.default_recommendation_max_driving_minutes, 120)
  assert.equal(result.search.distant_qualified_places, 1)
  assert.equal(result.search.round_trip_qualified_places, 1)
  assert.deepEqual(calls.routes, [key(far)])
  assert.match(result.answer, /^\*\*경북대학교 대구캠퍼스 대표 위치 주변에서 방문할 곳을 확정하지 못했어요/)
  assert.match(result.reason, /조회 한도/)
  assert.doesNotMatch(JSON.stringify(result), /합성 산간 관측지|길찾기|driving_limit_qualified_places/)
  assert.deepEqual(result.search.forecast_coverage, {})

  const accepted = await plan({ ...request, allow_distant: true })
  assert.equal(accepted.plan.place.name, far.name)
  assert.equal(accepted.plan.remote_alternative, true)
  assert.match(accepted.answer, /^\*\*원거리 대안.*편도 약 3시간 55분/)
  const limited = await plan({ ...request, allow_distant: true, max_travel_minutes: 60 })
  assert.equal(limited.status, 'no_plan')
  assert.match(limited.reason, /60분을 초과/)
})

test('origin-area coverage keeps a valid closer parking lot in the same 12-region budget', async t => {
  const other = Array.from({ length: 11 }, (_, i) => ({ lat: 35.452 + i / 1000, lng: 128.52, name: `지역 ${i}` }))
  const conditions = { sites: [far, ...other, near], records: [proof(near), proof(far)],
    regionCloud: (_, point) => key(point) === key(near) ? 40 : 2,
    publishedSite: point => key(point) === key(far),
    routeMinutes: point => key(point) === key(near) ? 25 : 235 }
  const input = { ...request, allow_distant: true, observe_until: '2026-12-09T06:00+09:00' }
  const baseline = await fixture(t, conditions)
  assert.equal((await baseline.plan(input)).plan.place.name, far.name)
  assert.deepEqual(baseline.calls.routes, [key(far)])

  const local = await fixture(t, { ...conditions, originArea: point => key(point) === key(near) })
  const result = await local.plan(input)
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.search.discovery_scope.parking_regions_checked, 12)
  assert.equal(result.search.discovery_scope.origin_area.qualified_places, 1)
  assert.deepEqual(local.calls.routes, [key(near), key(far)])
  assert.ok(result.answer.includes(result.plan.journey.maps.driving))
  t.diagnostic(`같은 예보와 차량 시간: ${far.name} 235분 → ${near.name} 25분`)
})

test('a distant today plan rechecks the origin area for the following nights without changing a requested cutoff', async t => {
  const { plan, calls } = await fixture(t, { originArea: point => key(point) === key(near),
    cloud: (at, point) => key(point) === key(near) && at < '2026-12-12T06:00' ? 95 : 5,
    routeMinutes: point => key(point) === key(near) ? 50 : 240 })
  const flexible = await plan()
  assert.equal(flexible.status, 'observe_later')
  assert.equal(flexible.plan.place.name, near.name)
  assert.equal(flexible.plan.journey.driving_seconds, 50 * 60)
  assert.equal(flexible.plan.today_trip_comparison, undefined)
  assert.deepEqual(calls.regionDays, [4, 7])
  assert.doesNotMatch(JSON.stringify(flexible), /합성 산간 관측지/)
  t.diagnostic(`같은 고정 예보·차량 경로: 오늘 편도 4시간 또는 5일째 편도 50분 → ${flexible.answer.split('\n')[0]}`)

  calls.regionDays.length = 0
  const cutoff = { ...request, observe_until: '2026-12-09T06:00+09:00' }
  const held = await plan(cutoff)
  assert.equal(held.status, 'no_plan')
  assert.equal(held.plan, undefined)
  assert.deepEqual(calls.regionDays, [4])
  assert.match(held.reason, /기본 추천 범위인 편도 120분을 넘었어요/)
  assert.match(held.reason, /예보가 관측 조건에 맞지 않았어요/)
  calls.regionDays.length = 0
  const tonight = await plan({ ...cutoff, allow_distant: true })
  assert.equal(tonight.status, 'observe_today')
  assert.equal(tonight.plan.remote_alternative, true)
  assert.deepEqual(calls.regionDays, [4])
  assert.match(tonight.answer, /^\*\*원거리 대안.*편도 약 4시간/)
  assert.doesNotMatch(tonight.answer, /미루면/)
})

test('the legacy radius is ignored and parking trips display no straight-distance fields', async t => {
  const distant = { name: '합성 남해안 주차장', lat: 34.98, lng: 128.61 }
  const { plan, calls } = await fixture(t, { sites: [distant], records: [proof(distant)], routeMinutes: () => 6059 / 60 })
  const input = { ...request, search_radius_km: 80,
    observe_from: '2026-12-08T21:00+09:00', observe_until: '2026-12-08T22:00+09:00' }
  const result = await plan(input)
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, distant.name)
  assert.deepEqual(calls.regions, [key(distant)])
  assert.doesNotMatch(JSON.stringify(result), /radius_meters|radius_stages_meters|farthest_candidate_meters|straight_line_meters|sampling_distances_km|직선/)
  assert.equal(result.plan.journey.driving_seconds, 6059)
  assert.equal(result.plan.journey.driving_display, '약 1시간 40분')
  assert.ok(Date.parse(result.plan.window.start_at) - Date.parse(result.plan.journey.arrival_at) >= 10 * 60_000)
  assert.match(result.answer, /오후 7:05 무렵 출발.*약 1시간 40분/)
  assert.doesNotMatch(result.answer, /59초|직선 반경/)
  assert.equal((await plan({ ...input, max_travel_minutes: 100 })).status, 'no_plan')
  t.diagnostic(result.answer.split('\n\n').slice(0, 3).join(' | '))
})

test('actual driving time wins along a different origin and Kakao supplies the displayed ID', async t => {
  const origin = { lat: 37.50, lng: 127.02, label: '합성 수도권 현재 위치' }
  const direct = { name: '지도상 가까운 곳', lat: 37.44, lng: 127.02 }
  const quick = { name: '진입로가 빠른 곳', lat: 37.31, lng: 127.02 }
  const { plan } = await fixture(t, { sites: [direct, quick], records: [proof(direct), proof(quick)],
    routeMinutes: point => point.lat === quick.lat ? 25 : 50 })
  const result = await plan({ ...request, origin })
  assert.equal(result.status, 'observe_today')
  assert.equal(result.origin.name, origin.label)
  assert.equal(result.plan.place.name, quick.name)
  assert.equal(result.plan.journey.parking.kakao_place_id, '2')
  assert.ok(result.plan.journey.maps.driving.includes(`${quick.lat},${quick.lng}`))
})

test('clear regional weather gates parking discovery and tightens the candidate forecast afterwards', async t => {
  const bright = { name: '합성 근처 주차장', lat: 35.82, lng: 128.60 }
  const local = { lat: origin.lat, lng: origin.lng, label: '합성 남동권 현재 위치' }
  const { plan, calls } = await fixture(t, { sites: [bright, near, far], records: [proof(bright), proof(near), proof(far)],
    regionCloud: (_, point) => point.lat === bright.lat ? 100 : point.lat === near.lat ? 2 : 8,
    cloud: (_, point) => point.lat === near.lat ? 100 : 8 })
  const result = await plan({ ...request, origin: local, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, far.name)
  assert.deepEqual(calls.regions, [key(near), key(far)])
  assert.deepEqual(calls.routes, [key(far)])
  assert.equal(result.search.discovery_scope.regions_checked, 3)
  assert.equal(result.search.discovery_scope.promising_regions, 2)
  assert.deepEqual(calls.events, ['region-forecast', 'parking-discovery', 'kakao-parking', 'parking-forecast', 'parking-discovery',
    'kakao-parking', 'parking-forecast', 'vehicle-route'])
  t.diagnostic(`지역 예보 ${calls.regionDays.length}회, 주차장 후보 예보 ${calls.days.length}회, 카카오맵 주차장 확인 ${calls.parking.length}회, 차량 경로 ${calls.routes.length}회`)
})

test('the parking forecast can recover tonight inside a region shortlisted for another night', async t => {
  const tonight = at => at < '2026-12-09T06:00'
  const { plan, calls } = await fixture(t, { sites: [near], regionCloud: at => tonight(at) ? 100 : 8,
    cloud: at => tonight(at) ? 8 : 100 })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, near.name)
  assert.deepEqual(calls.days, [4, 7])
})

test('a local weather hold is explicit when a broad region is clear but its parking lot is cloudy', async t => {
  const { plan, calls } = await fixture(t, { sites: [near], regionCloud: () => 8, cloud: () => 100 })
  const result = await plan({ ...request, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.deepEqual(result.search.parking_candidate_outcomes, { parking_weather_unfavorable: 1 })
  assert.match(result.answer, /해당 좌표의 구름·강수·시정 예보가 관측 조건에 맞지/)
  assert.equal(calls.routes.length, 0)
})

test('regional parking lookup limits give the actual incomplete stage without suggesting a driving limit', async t => {
  const sites = Array.from({ length: 13 }, (_, i) => ({ name: `합성 지점 ${i + 1}`, lat: origin.lat - (i + 1) * .01, lng: origin.lng }))
  const { plan, calls } = await fixture(t, { sites, records: [], publicView: true, connected: () => false })
  const result = await plan({ ...request, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.discovery_scope.regions_checked, 13)
  assert.equal(result.search.discovery_scope.parking_regions_checked, 12)
  assert.ok(result.search.gaps.includes('parking_region_limit'))
  assert.match(result.answer, /주차장 탐색 지역/)
  assert.doesNotMatch(result.answer, /직선|운전 한도를.*알려/)
  assert.equal(calls.routes.length, 0)
})

test('missing Kakao listing skips that lot and provider outage is reported separately', async t => {
  const { plan, calls } = await fixture(t, { overrides: { async confirmKakaoParking(point) {
    if (point.lat === near.lat) return { status: 'unlisted' }
    return { status: 'verified', place: { ...point, name: '카카오 공식 주차장명', id: '456', url: 'https://place.map.kakao.com/456' } }
  } } })
  const selected = await plan()
  assert.equal(selected.plan.place.name, '카카오 공식 주차장명')
  assert.equal(selected.plan.journey.maps.parking, 'https://place.map.kakao.com/456')
  assert.equal(selected.search.kakao_parking_checked, 2)
  assert.equal(selected.search.kakao_parking_matched, 1)
  assert.equal(selected.search.kakao_parking_unmatched, 1)
  assert.equal(selected.search.kakao_parking_failed, 0)
  assert.deepEqual(calls.routes, [key(far)])
  for (const status of ['unlisted', 'unavailable']) {
    const { plan, calls } = await fixture(t, { sites: [near], overrides: {
      async confirmKakaoParking() { return { status } },
    } })
    const held = await plan()
    assert.equal(held.status, 'no_plan')
    assert.equal(held.search.incomplete, status === 'unavailable')
    assert.equal(held.search.kakao_parking_checked, 1)
    assert.equal(held.search.kakao_parking_matched, 0)
    assert.equal(held.search.kakao_parking_unmatched, Number(status === 'unlisted'))
    assert.equal(held.search.kakao_parking_failed, Number(status === 'unavailable'))
    assert.match(held.answer, /등록 조회 1건 시도/)
    assert.match(held.answer, /등록 일치 0곳/)
    assert.match(held.reason, status === 'unlisted' ? /카카오맵에서 같은 주차장으로 확인되지/ : /카카오맵 주차장 조회를 완료하지/)
    assert.deepEqual(calls.routes, [])
  }
})

test('a failed lookup in the first documented region proceeds to a documented lot past the former cutoff', async t => {
  const sites = Array.from({ length: 13 }, (_, i) => ({ name: `합성 주차장 ${i + 1}`, lat: 35.8 - i * .01, lng: 128.5 }))
  const first = sites[0], eligible = sites.at(-1)
  const hours = { source: 'https://example.org/hours', hours: { checked_date_kst: '2026-12-01', always_open: true } }
  const { plan, calls } = await fixture(t, { sites, records: [proof(first), proof(eligible)],
    regionCloud: (_, point) => point.lat === eligible.lat ? 30 : point.lat === first.lat ? 2 : 4,
    overrides: {
      async parkingRegions() {
        return sites.map(point => ({ ...point, id: key(point), publishedSite: true,
          publishedParking: [{ parking: point, site: { same_site: true, source: hours.source,
            access: [first, eligible].includes(point) ? hours : null }, access: { parking: hours } }] }))
      },
      async confirmKakaoParking(point) {
        calls.events.push('kakao-parking')
        if (point.lat === first.lat) return { status: 'unlisted' }
        return { status: 'verified', place: { ...point, id: '930', url: 'https://place.map.kakao.com/930' } }
      },
    } })
  const input = { origin: '범물2동', viewing_goal: 'naked_eye_sky', observe_from: '2026-12-08T22:00+09:00',
    observe_until: '2026-12-08T23:00+09:00' }
  const result = await plan(input)
  t.diagnostic(JSON.stringify({ status: result.status, place: result.plan?.place.name, time: result.plan?.window,
    regions: result.search.discovery_scope.parking_regions_checked, attempts: result.search.kakao_parking_checked,
    matches: result.search.kakao_parking_matched, routes: result.search.driving_routes_checked,
    firstLine: result.answer.split('\n')[0] }))
  assert.equal(result.plan?.place.name, eligible.name)
  assert.equal(result.plan.journey.maps.parking, 'https://place.map.kakao.com/930')
  assert.deepEqual(calls.regions.slice(0, 2), [key(first), key(eligible)])
  assert.equal(calls.events[0], 'region-forecast')
  assert.ok(calls.events.indexOf('parking-forecast') < calls.events.indexOf('vehicle-route'))
  assert.deepEqual(calls.routes, [key(eligible)])
  assert.equal(result.search.discovery_scope.parking_regions_checked, 12)
  assert.ok(result.search.gaps.includes('parking_region_limit'))
})

test('equivalent Beommul requests preserve hold, registration outcomes and the exact Korean answer', async t => {
  let attempts = 0
  const options = { sites: [near], overrides: {
    async resolve() { return { name: '범물2동', lat: 35.81753, lng: 128.64343 } },
    async confirmKakaoParking() { attempts++; return { status: 'unlisted' } },
  } }
  const first = await fixture(t, options), second = await fixture(t, options)
  const args = { origin: '범물2동', viewing_goal: 'naked_eye_sky' }
  const a = await first.plan(args)
  const b = await second.plan({ ...args, travel_mode: 'car', timing_preference: 'today_first' })
  assert.equal(a.status, 'no_plan')
  assert.equal(a.status, b.status)
  assert.equal(a.reason, b.reason)
  assert.equal(a.answer, b.answer)
  assert.equal(attempts, 2, 'the seven-day extension reuses the earlier lookup in each independent request')
  assert.equal(a.search.kakao_parking_checked, 1)
  assert.equal(a.search.kakao_parking_matched, 0)
  assert.match(a.answer, /등록 조회 1건 시도/)
})

test('duplicate Kakao IDs count as a single confirmed place and provider failures remain separate', async t => {
  const sites = [near, far, { ...near, lat: near.lat + .02 }, { ...far, lat: far.lat + .02 }]
  const { plan } = await fixture(t, { sites, publicView: true, overrides: {
    async confirmKakaoParking(point) {
      if (point.lat === sites[2].lat) return { status: 'unavailable', reason: 'kakao-parking-ambiguous' }
      if (point.lat === sites[3].lat) throw new Error('fixed provider failure')
      return { status: 'verified', place: { ...near, id: '1000', url: 'https://place.map.kakao.com/1000' } }
    },
  } })
  const { search } = await plan()
  assert.equal(search.kakao_parking_checked, 4)
  assert.equal(search.kakao_parking_matched, 1)
  assert.equal(search.kakao_parking_unmatched, 1)
  assert.equal(search.kakao_parking_failed, 1)
  assert.equal(search.driving_routes_checked, 1)
})

test('observed forecast coverage preserves hourly holes and is separate from the latest acquired row', async t => {
  const { plan } = await fixture(t, { sites: [near], visibility: at => at === '2026-12-08T22:00' ? null : 24_000 })
  const { search } = await plan({ ...request, observe_from: '2026-12-08T20:00+09:00', observe_until: '2026-12-09T00:00+09:00' })
  assert.deepEqual(search.compared_ranges, [
    { start_at: '2026-12-08T20:00:00+09:00', end_at: '2026-12-08T21:00:00+09:00' },
    { start_at: '2026-12-08T23:00:00+09:00', end_at: '2026-12-09T00:00:00+09:00' },
  ])
  assert.equal(search.forecast_checked_to, '2026-12-09T00:00:00+09:00')
  assert.equal(search.forecast_available_to, '2026-12-11T23:00:00+09:00')
  assert.ok(search.gaps.includes('region_forecast_missing'))
})

test('qualifying tonight regions keep priority and a documented later region can use the last free slot', async t => {
  const sites = Array.from({ length: 13 }, (_, i) => ({ name: `합성 후보 ${i}`, lat: 35.805 - i * .008, lng: 128.51 }))
  const later = sites.at(-1), tonight = sites[0]
  const hours = { source: 'https://example.org/access', hours: { checked_date_kst: '2026-12-01', always_open: true } }
  const cloud = (time, point) => point.lat === later.lat && time < '2026-12-09T06:00' ? 96 : point.lat === tonight.lat ? 3 : 6
  for (const hasTonightLot of [true, false]) {
    const { plan, calls } = await fixture(t, { sites, cloud,
      records: hasTonightLot ? [proof(tonight), proof(later)] : [proof(later)], overrides: {
        async parkingRegions() { return sites.map(point => ({ ...point, id: key(point),
          publishedParking: point === later ? [{ parking: point, site: { same_site: true, source: hours.source,
            access: hours }, access: { parking: hours } }] : [] })) },
      } })
    const result = await plan({ ...request, observe_until: '2026-12-10T06:00+09:00' })
    assert.equal(result.status, hasTonightLot ? 'observe_today' : 'observe_later')
    assert.equal(result.plan.place.name, hasTonightLot ? tonight.name : later.name)
    assert.equal(result.search.discovery_scope.parking_regions_checked, 12)
    assert.notEqual(calls.regions[0], key(later))
  }
})

test('buffered arrival does not recommend entering before the parking opening time', async t => {
  let opening = '19:55'
  const { plan } = await fixture(t, { sites: [near], overrides: {
    parkingGeometry(point) { return { accessible: true, openingHours: `${opening}-21:00`, checkedDate: '2026-12-01',
      contains: value => value && key(value) === key(point) } },
  } })
  const input = { ...request, observe_from: '2026-12-08T20:00+09:00', observe_until: '2026-12-08T20:30+09:00' }
  const result = await plan(input)
  assert.equal(result.plan.journey.departure_at, '2026-12-08T19:30:00+09:00')
  assert.equal(result.plan.journey.parking_arrival_at, '2026-12-08T19:55:00+09:00')
  const explicit = await plan({ ...input, depart_at: '2026-12-08T19:31+09:00' })
  assert.equal(explicit.plan.journey.departure_at, '2026-12-08T19:31:00+09:00')
  assert.doesNotMatch(explicit.answer, /무렵 출발/)
  opening = '19:57'
  const tight = await plan(input)
  assert.equal(tight.plan.journey.departure_at, '2026-12-08T19:35:00+09:00')
  assert.match(tight.answer, /오후 7:35까지 출발/)
  assert.match(tight.answer, /관측 시작 사이의 여유가 짧아요/)
})

test('explicit departure can still use the remaining part of a requested viewing range that night', async t => {
  const { plan } = await fixture(t, { sites: [near] })
  const depart_at = '2026-12-08T20:00+09:00'
  const args = { ...request, depart_at, observe_from: depart_at, observe_until: '2026-12-08T21:00+09:00' }
  const trip = await plan(args)
  assert.equal(trip.plan.journey.departure_at, '2026-12-08T20:00:00+09:00')
  assert.equal(trip.plan.window.start_at, '2026-12-08T20:25:00+09:00')
  assert.equal(trip.plan.window.end_at, '2026-12-08T21:00:00+09:00')
  const closesEarly = await fixture(t, { sites: [near], overrides: {
    parkingGeometry(point) { return { accessible: true, openingHours: '18:00-20:45', checkedDate: '2026-12-01',
      contains: value => value && key(value) === key(point) } },
  } })
  const shortened = await closesEarly.plan(args)
  assert.equal(shortened.plan.window.start_at, '2026-12-08T20:25:00+09:00')
  assert.equal(shortened.plan.journey.parking_exit_at, '2026-12-08T20:44:00+09:00')
  const exact = await plan({ ...request, depart_at, observe_at: '2026-12-08T20:10+09:00' })
  assert.equal(exact.status, 'no_plan')
  const windyTonight = await fixture(t, { sites: [near], cloud: at => at < '2026-12-09T06:00' ? 92 : 8 })
  assert.equal((await windyTonight.plan({ ...request, depart_at })).status, 'no_plan')
})

test('a trip one second beyond the driving limit is withheld before display rounding', async t => {
  const { plan } = await fixture(t, { sites: [near], routeMinutes: () => 1801 / 60 })
  const held = await plan({ ...request, max_travel_minutes: 30 })
  assert.equal(held.status, 'no_plan')
  assert.match(held.reason, /30분을 초과/)
  assert.equal((await plan()).plan.journey.driving_display, '약 30분')
})

test('a parking plan uses direction-specific visibility evidence for its sky highlights', async t => {
  const record = proof(near)
  const input = { ...request, observe_from: '2026-12-11T02:00+09:00', observe_until: '2026-12-11T03:00+09:00' }
  const withoutSkyline = await fixture(t, { sites: [near], records: [record] })
  const baseline = await withoutSkyline.plan(input)
  assert.equal(baseline.plan.sky_highlights[0].name, '오리온자리')
  record.skyline = { source_url: 'https://example.org/skyline', checked_date_kst: '2026-12-08',
    sectors: [{ from_deg: 180, to_deg: 270, obstruction_deg: 80 }] }
  const withSkyline = await fixture(t, { sites: [near], records: [record] })
  const result = await withSkyline.plan(input)
  assert.equal(result.plan.place.name, baseline.plan.place.name)
  assert.ok(result.plan.sky_highlights.every(highlight => highlight.name !== '오리온자리'))
})

test('a closer later trip outranks today unless the request limits the date', async t => {
  const { plan, calls } = await fixture(t, {
    cloud: (at, point) => point.lat === near.lat && at < '2026-12-12T06:00' ? 92 : 8,
  })
  const defaultPlan = await plan()
  assert.equal(defaultPlan.status, 'observe_later')
  assert.equal(defaultPlan.plan.place.name, near.name)
  assert.equal(defaultPlan.plan.today_trip_comparison.saved_driving_seconds, 20 * 60)
  calls.regions.length = 0
  calls.routes.length = 0
  calls.parking.length = 0
  const result = await plan({ ...request, timing_preference: 'best_available' })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.plan.observing_night, '2026-12-12')
  assert.equal(result.search.forecast_days, 7)
  assert.equal(calls.regions.length, 2)
  assert.equal(calls.routes.length, new Set(calls.routes).size)
  assert.equal(calls.parking.length, new Set(calls.parking).size)
  assert.match(result.answer, /차량 이동이 가장 짧아요/)
  assert.equal(result.tonight_reason, undefined)

  const tonight = await plan({ ...request, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(tonight.status, 'observe_today')
  assert.equal(tonight.plan.place.name, far.name)
  assert.equal(tonight.search.forecast_days, 4)
  t.diagnostic(`가까움 우선 ${result.plan.place.name} ${result.plan.observing_night} / 오늘만 ${tonight.plan.place.name}`)
})

test('the best interval is chosen across the forecast when asked to compare all dates', async t => {
  const { plan } = await fixture(t, { cloud: (at, point) => point.lat === near.lat
    ? at >= '2026-12-12T06:00' ? 7 : 39 : 0 })
  const result = await plan({ ...request, timing_preference: 'best_available' })
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.plan.observing_night, '2026-12-12')
  assert.equal(result.plan.forecast_recheck_recommended, true)
})

test('a verified shorter trip tomorrow is the plan and a meaningful time saving is explained', async t => {
  const cloud = (at, point) => point.lat === near.lat && at < '2026-12-09T06:00' ? 92 : 8
  const { plan, calls } = await fixture(t, { cloud })
  const result = await plan()
  t.diagnostic(result.answer.split('\n\n').filter(line => /합성|가는 길/.test(line)).join(' | '))
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.plan.observing_night, '2026-12-09')
  assert.equal(result.plan.today_trip_comparison.saved_driving_seconds, 20 * 60)
  assert.match(result.answer, /안내한 날짜로 미루면 편도 약 20분 줄어요/)
  assert.deepEqual([...new Set(calls.days)], [4, 7])
  assert.equal(calls.routes.length, 2)
  assert.equal(calls.parking.length, 2)

  const tonight = await plan({ ...request, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(tonight.plan.place.name, far.name)
  assert.equal(tonight.plan.today_trip_comparison, undefined)
  const slight = await fixture(t, { cloud, routeMinutes: p => p.lat === near.lat ? 35 : 45 })
  assert.equal((await slight.plan()).plan.today_trip_comparison, undefined)
  const unverified = await fixture(t, { cloud, connected: p => p.lat !== near.lat })
  assert.equal((await unverified.plan()).plan.place.name, far.name)
})

test('a substantially clearer next night can be a verified alternative at the same lot', async t => {
  const { plan } = await fixture(t, { sites: [near], cloud: at => at < '2026-12-09T06:00' ? 35 : 8 })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.wait_alternative.place.name, near.name)
  assert.equal(result.plan.wait_alternative.saved_driving_seconds, 0)
  assert.match(result.answer, /구름량이 약 27%p 낮게 예보/)
})

test('a short viewing window calls out lost time when a late arrival matters', async t => {
  const { plan } = await fixture(t, { sites: [near] })
  const input = { ...request, observe_from: '2026-12-08T20:00+09:00', observe_until: '2026-12-08T20:25+09:00' }
  const result = await plan(input)
  assert.equal(result.plan.journey.departure_at, '2026-12-08T19:25:00+09:00')
  assert.match(result.answer, /오후 7:25 무렵 출발/)
  const early = await plan({ ...input, depart_at: '2026-12-08T19:15+09:00' })
  assert.equal(early.plan.short_window_note, undefined)
  const longer = await plan({ ...input, observe_until: '2026-12-08T21:00+09:00' })
  assert.equal(longer.plan.short_window_note, undefined)
})

test('a partial extended forecast retains earlier same-request values and honors a refreshed adverse forecast', async t => {
  let farRefresh = null
  const { plan } = await fixture(t, { cloud: (at, point, days) => {
    if (at < '2026-12-09T06:00') return 95
    if (at >= '2026-12-12T06:00') return 95
    if (point.lat === far.lat) return 39
    return days === 4 ? 2 : farRefresh
  } })
  const withMissing = await plan()
  assert.equal(withMissing.plan.place.name, near.name)
  assert.equal(withMissing.search.reused_base_weather, true)
  assert.equal(withMissing.plan.conditions.cloud_cover_pct, 2)
  farRefresh = 95
  const withWorse = await plan()
  assert.equal(withWorse.plan.place.name, far.name)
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

test('nearer wins when both skies pass and darker still wins when the nearer proof fails', async t => {
  const { plan } = await fixture(t, { cloud: (_, point) => point.lat === near.lat ? 47 : 0 })
  const result = await plan()
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.plan.conditions.max_cloud_cover_pct, 47)
  const tooBright = await fixture(t, { records: [proof(near, 18), proof(far)], routeMinutes: p => p.lat === far.lat ? 45 : 15 })
  const farther = await tooBright.plan()
  assert.equal(farther.plan.place.name, far.name)
  assert.equal(farther.plan.nearby_reason, undefined)
  const blocked = await fixture(t, { connected: p => p.lat === far.lat, routeMinutes: p => p.lat === far.lat ? 45 : 15 })
  const safe = await blocked.plan()
  assert.equal(safe.plan.place.name, far.name)
  assert.ok(safe.search.gaps.includes('night_access_unverified'))
})

test('a low satellite value alone and a dark site without verified return both withhold a recommendation', async t => {
  const proxy = await fixture(t, { records: [] })
  const noEvidence = await proxy.plan()
  assert.equal(noEvidence.status, 'no_plan')
  assert.equal(noEvidence.search.sky_evidence.parking_view_unverified, 2)
  assert.equal(noEvidence.search.driving_routes_checked, 0)
  assert.match(noEvidence.reason, /하늘이 트여 있고 어두운지/)
  assert.equal(noEvidence.search.examined_places, 0)
  assert.equal(noEvidence.search.discovery_scope.regions_checked, 2)
  assert.ok(noEvidence.search.forecast_checked_to)
  const unconnected = await fixture(t, { connected: () => false })
  const noAccess = await unconnected.plan()
  assert.equal(noAccess.status, 'no_plan')
  assert.equal(noAccess.search.sky_evidence.documented_dark_open_sky, 2)
  assert.equal(noAccess.search.round_trip_qualified_places, 0)
  assert.match(noAccess.reason, /진입·출차/)
})

test('a driving allowance remains a strict filter for the new sky plan', async t => {
  const { plan } = await fixture(t, { cloud: (_, point) => point.lat === near.lat ? 92 : 8 })
  const result = await plan({ ...request, travel_mode: 'car', max_travel_minutes: 30, observe_until: '2026-12-09T06:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.driving_routes_over_limit, 1)
  assert.match(result.reason, /주행 한도 30분/)
})

test('a site schedule can forbid a visit with an available parking lot', async t => {
  const record = proof(near)
  record.site.access = { source: 'https://example.org/open-hours', hours: { checked_date_kst: '2026-12-01',
    dates: { '2026-12-08': [['10:00', '16:00']] } } }
  const { plan } = await fixture(t, { sites: [near], records: [record] })
  const result = await plan({ ...request, observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T20:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.closed_round_trip_places, 1)
  assert.equal(result.search.round_trip_qualified_places, 0)
})

test('ineligible regions leave route budget available for a later suitable one', async t => {
  const sites = Array.from({ length: 9 }, (_, i) => ({ name: `합성 지점 ${i + 1}`, lat: origin.lat - (i + 1) * .01, lng: origin.lng }))
  const { plan, calls } = await fixture(t, { sites, records: sites.map(site => proof(site)), connected: site => site.lat === sites[8].lat })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.search.forecast_days, 7)
  assert.equal(result.plan.place.name, sites[8].name)
  assert.equal(calls.routes.length, 1)
  assert.equal(result.search.gaps.includes('driving_route_limit'), false)
})

test('an explicit driving cap does not shrink discovery or include parking-to-site walking', async t => {
  const outer = { name: '합성 고속도로 관측지', lat: 35.542, lng: 128.616 }
  const { plan } = await fixture(t, { sites: [outer], records: [proof(outer)], routeMinutes: () => 29 })
  const result = await plan({ ...request, travel_mode: 'car', max_travel_minutes: 30 })
  assert.equal(result.plan.place.name, outer.name)
  assert.equal(result.plan.journey.driving_seconds, 29 * 60)
  assert.equal(result.plan.journey.walking_seconds, undefined)
  assert.equal(result.search.discovery_scope.parking_regions_checked, 1)
})

test('day ten is a recheck only when a reachable dark site was blocked by weekly weather', async t => {
  const cloud = at => at >= '2026-12-17T18:00' && at < '2026-12-18T06:00' ? 8 : 92
  const setup = { sites: [near], records: [proof(near)], recordedForecastDays: 14, cloud }
  const yes = await fixture(t, setup)
  const recheck = await yes.plan()
  assert.equal(recheck.status, 'no_plan')
  assert.equal(recheck.plan, undefined)
  assert.equal(recheck.recheck.place.name, near.name)
  assert.equal(recheck.recheck.observing_night, '2026-12-17')
  assert.deepEqual(yes.calls.regionDays, [4, 7, 14])
  assert.deepEqual(yes.calls.days, [7, 14])
  assert.equal(yes.calls.routes.length, 1)
  assert.match(recheck.answer, /다시 확인할 후보/)
  assert.doesNotMatch(recheck.answer, /출발 ·|관측 추천/)
  t.diagnostic(recheck.answer.split('\n')[0])

  const noAccess = await fixture(t, { ...setup, connected: () => false })
  assert.equal((await noAccess.plan()).recheck, undefined)
  assert.deepEqual(noAccess.calls.days, [7])
  assert.equal(noAccess.calls.routes.length, 0)

  const noSky = await fixture(t, { ...setup, records: [] })
  assert.equal((await noSky.plan()).recheck, undefined)
  assert.deepEqual(noSky.calls.days, [])
  assert.deepEqual(noSky.calls.regionDays, [4, 7])

  const missingWeek = await fixture(t, { ...setup, recordedForecastDays: 6 })
  assert.equal((await missingWeek.plan()).recheck, undefined)
  assert.deepEqual(missingWeek.calls.regionDays, [4, 7])
  assert.equal(missingWeek.calls.routes.length, 0)

  const missingLong = await fixture(t, { ...setup, regionVisibility: () => 24_000, visibility: at => cloud(at) === 8 ? null : 24_000 })
  const hold = await missingLong.plan()
  assert.equal(hold.recheck, undefined)
  assert.ok(hold.search.gaps.includes('candidate_forecast_missing'))
  assert.ok(Object.values(hold.search.followup_forecast_coverage)[0].length > 1)
})

test('a week-lookup deadline preserves a usable four-day plan and marks coverage incomplete', async t => {
  const timer = AbortSignal.timeout
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', delay => delay === 45_000 ? deadline.signal : timer(delay))
  const { plan } = await fixture(t, { sites: [near], records: [proof(near)], onForecast(days) {
    if (days === 7) deadline.abort(new DOMException('fixed deadline', 'TimeoutError'))
  } })
  const result = await plan({ ...request, timing_preference: 'best_available' })
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.search.forecast_days, 4)
  assert.equal(result.search.incomplete, true)
  assert.ok(result.search.gaps.includes('search_deadline'))
})

test('a week-lookup deadline still compares a closer cached plan with a newly checked plan', async t => {
  const timer = AbortSignal.timeout
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', delay => delay === 45_000 ? deadline.signal : timer(delay))
  let weeklyLookups = 0
  const { plan } = await fixture(t, {
    routeMinutes: p => p.lat > 35.7 ? 45 : 25,
    onForecast(days) {
      if (days === 7 && ++weeklyLookups === 2) deadline.abort(new DOMException('fixed deadline', 'TimeoutError'))
    },
  })
  const result = await plan({ ...request, timing_preference: 'best_available' })
  assert.equal(result.plan.place.name, far.name)
  assert.equal(result.plan.journey.driving_seconds, 1500)
  assert.ok(result.search.gaps.includes('search_deadline'))
})

test('a verified four-day plan stays in the comparison if the wider regional screen omits its lot', async t => {
  const { plan, calls } = await fixture(t, { originArea: point => key(point) === key(near),
    regionCloud: (_, point, days) => key(point) === key(near) && days === 7 ? 95 : 8 })
  const result = await plan()
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, near.name)
  assert.equal(result.plan.journey.driving_seconds, 25 * 60)
  assert.equal(result.search.forecast_days, 7)
  assert.deepEqual(calls.regionDays, [4, 7])
})

test('a distant-only seven-day hold stays the default answer when a closer lot might clear next week', async t => {
  const { plan, calls } = await fixture(t, { originArea: point => key(point) === key(near), recordedForecastDays: 14,
    cloud: (at, point) => key(point) === key(near) && at < '2026-12-17T06:00' ? 95 : 5,
    routeMinutes: point => key(point) === key(near) ? 50 : 240 })
  const result = await plan()
  assert.equal(result.status, 'no_plan')
  assert.equal(result.recheck, undefined)
  assert.equal(result.search.distant_qualified_places, 1)
  assert.deepEqual(calls.regionDays, [4, 7])
  assert.match(result.answer, /주변에서 방문할 곳을 확정하지 못했어요/)
  assert.doesNotMatch(JSON.stringify(result), /합성 산간 관측지|차량 길찾기/)
})

test('an explicit day ten is checked as a reference without a confirmed visit', async t => {
  const { plan, calls } = await fixture(t, { recordedForecastDays: 14 })
  const result = await plan({ ...request, observe_from: '2026-12-17T18:00+09:00',
    observe_until: '2026-12-18T06:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.recheck.observing_night, '2026-12-17')
  assert.match(result.reason, /방문 계획을 확정하는 7일 범위 밖/)
  assert.deepEqual([...new Set(calls.days)], [14])
})

test('a remote route first discovered in the recheck does not expose the parking coordinates', async t => {
  const { plan, calls } = await fixture(t, { sites: [far], recordedForecastDays: 14,
    cloud: at => at < '2026-12-17T06:00' ? 95 : 5, routeMinutes: () => 240 })
  const result = await plan()
  assert.equal(result.status, 'no_plan')
  assert.equal(result.recheck, undefined)
  assert.deepEqual(calls.regionDays, [4, 7, 14])
  assert.deepEqual(result.search.forecast_coverage, {})
  assert.deepEqual(result.search.followup_forecast_coverage, {})
  assert.doesNotMatch(JSON.stringify(result), /합성 산간 관측지|35\.625000|차량 길찾기/)
})

test('a remote date still explains the seven-day visit limit when the reference forecast finds no candidate', async t => {
  const { plan } = await fixture(t, { recordedForecastDays: 14, cloud: () => 92 })
  const result = await plan({ ...request, observe_from: '2026-12-17T22:00+09:00', observe_until: '2026-12-18T00:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.recheck, undefined)
  assert.match(result.answer, /방문 계획을 확정하는 7일 범위 밖/)
  assert.match(result.answer, /참고 예보/)
  assert.match(result.answer, /확인한 지역 예보에서 방문할 만한 관측 시간대를 찾지 못했어요/)
  assert.doesNotMatch(result.answer, /검토할 실제 주차장 후보를 찾지 못했어요/)
  assert.doesNotMatch(result.answer, /길찾기|가는 길/)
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

test('unregistered sites can be promising using their public view and valid nightlight across regions', async t => {
  for (const origin of [{ lat: 37.6, lng: 126.8 }, { lat: 35.7, lng: 126.8 }, { lat: 33.42, lng: 126.55 }]) {
    const parking = { name: '합성 전망 공간 주차장', lat: origin.lat + .045, lng: origin.lng }
    const { plan, calls } = await fixture(t, { sites: [parking], records: [], publicView: true })
    const result = await plan({ ...request, origin })
    assert.equal(result.status, 'observe_today')
    assert.equal(result.plan.place.name, parking.name)
    assert.equal(result.plan.sky_quality.status, 'promising_parking_sky')
    assert.equal(result.plan.sky_quality.measurement, undefined)
    assert.match(result.answer, /맨눈 관측 유망/)
    assert.match(result.answer, /실제 맨눈 가시성은 현장에서 확인하지 못했어요/)
    assert.equal(calls.routes.length, 1)
  }
})

test('mainland and Jeju requests reach their own regional lot with the same fixed forecast and drive', async t => {
  const mainland = { name: '합성 내륙 관측 주차장', lat: 35.48, lng: 127.98 }
  const island = { name: '합성 제주 관측 주차장', lat: 33.31, lng: 126.45 }
  const sites = [mainland, island]
  const origins = new Map([
    ['범물2동', { name: '범물2동', lat: 35.8175, lng: 128.6434 }],
    ['제주시청', { name: '제주시청', lat: 33.4996, lng: 126.5312 }],
  ])
  const regionalProvider = createProviders({ clock: () => now })
  for (const [index, [input, start]] of [...origins].entries()) {
    const expected = sites[index]
    const { plan, calls } = await fixture(t, {
      sites, records: sites.map(point => proof(point)), routeMinutes: () => 35,
      overrides: {
        async resolve(name) {
          assert.equal(name, input)
          return start
        },
        async parkingRegions(point, signal) {
          const regions = await regionalProvider.parkingRegions(point, signal)
          return sites.flatMap(site => {
            const region = regions.find(row => row.id === parkingRegionId(site))
            return region ? [{ ...region, ...site, id: key(site) }] : []
          })
        },
      },
    })
    const result = await plan({ ...request, origin: input })
    assert.equal(result.status, 'observe_today')
    assert.deepEqual(calls.parking, [key(expected)])
    assert.deepEqual(calls.routes, [key(expected)])
    assert.deepEqual(calls.events.slice(0, 5), ['region-forecast', 'parking-discovery', 'kakao-parking', 'parking-forecast', 'vehicle-route'])
    assert.equal(result.search.matched_parking_outcomes[0].forecast_status, 'checked')
    assert.equal(result.plan.place.name, expected.name)
    assert.ok(result.answer.includes(result.plan.journey.maps.driving))
  }
})

test('documented parking is required and the route must end there', async t => {
  const badParking = await fixture(t, { sites: [near], overrides: {
    async parkingCandidatesInRegion() { return { available: true, candidates: [{ parking: { ...near, kind: 'facility' } }] } },
  } })
  assert.equal((await badParking.plan()).status, 'no_plan')
  assert.equal(badParking.calls.routes.length, 0)

  const offsetPin = { ...near, id: '1', lng: near.lng + 0.01, url: 'https://place.map.kakao.com/1' }
  for (const roadEndpoint of [near, offsetPin]) {
    const setup = await fixture(t, { sites: [near], overrides: {
      async confirmKakaoParking() { return { status: 'verified', place: offsetPin } },
      async route(_, destination) {
        assert.equal(destination.lng, offsetPin.lng)
        return { status: 'route_found', duration_seconds: 1300, road_endpoint: roadEndpoint }
      },
    } })
    const result = await setup.plan()
    if (roadEndpoint === near) {
      assert.equal(result.status, 'observe_today')
      assert.equal(result.plan.place.name, near.name)
    } else {
      assert.equal(result.status, 'no_plan')
      assert.ok(result.search.gaps.includes('parking_route_unverified'))
      assert.match(result.answer, /차량 경로가 주차장 안까지 이어지는지 확인하지 못했어요/)
    }
  }
})

test('published parking exit restrictions block a visit even if the view remains open', async t => {
  const setup = await fixture(t, { overrides: {
    async parkingCandidatesInRegion(region) {
      if (region.id !== key(near)) return { available: true, candidates: [] }
      const active = { source: 'https://example.org/hours', hours: { checked_date_kst: '2026-12-01', always_open: true } }
      const exit = { source: 'https://example.org/exit-hours', hours: { checked_date_kst: '2026-12-01',
        dates: { '2026-12-08': [['09:00', '20:00']] } } }
      return { available: true, candidates: [{ parking: { ...near, kind: 'parking', url: 'https://example.org/lot' },
        site: { same_site: true, source: active.source, access: active }, access: { parking: active, exit } }] }
    },
  } })
  const result = await setup.plan({ ...request, observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T20:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.closed_round_trip_places, 1)
  const beforeClosing = await setup.plan({ ...request, observe_from: '2026-12-08T19:00+09:00',
    observe_until: '2026-12-08T19:50+09:00' })
  assert.equal(beforeClosing.status, 'observe_today')
  assert.match(beforeClosing.answer, /관측 종료·출차.+오후 7:50/)
  assert.match(beforeClosing.answer, /\[야간 주차 이용 근거\]\(https:\/\/example\.org\/hours\)/)
  assert.match(beforeClosing.answer, /\[출차 시간 근거\]\(https:\/\/example\.org\/exit-hours\)/)
})

test('confirmed parking hours are separate from tourism descriptions and map restrictions', () => {
  const candidate = realParkingSites.find(record => record.parking.name === '황매산 정상주차장')
  const now = Date.parse('2026-12-09T17:00:00+09:00')
  const from = Date.parse('2026-12-09T20:00:00+09:00')
  const until = Date.parse('2026-12-09T21:00:00+09:00')
  const args = { candidate, from, until, arrival: from, now }
  assert.equal(parkingVisitAccess(args), 'verified')
  assert.equal(parkingVisitAccess({ ...args, geometry: { openingHours: '09:00-18:00', checkedDate: '2026-12-02' } }), 'closed')
  assert.equal(parkingVisitAccess({ ...args, geometry: { openingHours: 'Mo-Sa 09:00-18:00', checkedDate: '2026-12-02' } }), 'unverified')

  const partial = realParkingSites.find(record => record.parking.name === '거린사슴전망대 주차장')
  assert.equal(parkingVisitAccess({ ...args, candidate: partial }), 'unverified')
  const closed = realParkingSites.find(record => record.parking.name === '육백마지기 상부 주차장')
  assert.equal(parkingVisitAccess({ ...args, candidate: closed }), 'closed')
})

test('a cloudy first four days leads to a later visit only if conditions improve', async t => {
  const later = await fixture(t, { sites: [near], cloud: at => at < '2026-12-12T06:00' ? 92 : 8 })
  const plan = await later.plan()
  assert.equal(plan.status, 'observe_later')
  assert.equal(plan.plan.observing_night, '2026-12-12')
  assert.deepEqual(later.calls.regionDays, [4, 7])
  assert.deepEqual(later.calls.days, [7])
  assert.match(plan.tonight_reason, /오늘 밤/)
  const cloudy = await fixture(t, { sites: [near], cloud: () => 92, recordedForecastDays: 14 })
  const hold = await cloudy.plan()
  assert.equal(hold.status, 'no_plan')
  assert.equal(hold.recheck, undefined)
  assert.match(hold.reason, /확인한 예보에서/)
  assert.equal(hold.search.forecast_checked_to, '2026-12-14T23:00:00+09:00')
  assert.equal(hold.search.followup_forecast_checked_to, '2026-12-21T23:00:00+09:00')
  t.diagnostic(`다른 날 추천 → ${plan.answer.split('\n\n')[0]} / 이후도 흐림 → ${hold.answer.split('\n\n').slice(0, 2).join(' ')}`)
})

test('parking holds distinguish weather, unverified access, and incomplete lookup', async t => {
  const weather = await fixture(t, { sites: [near], cloud: () => 92, recordedForecastDays: 14 })
  const access = await fixture(t, { sites: [near], connected: () => false })
  const limit = await fixture(t, { sites: [], overrides: {
    async parkingCandidatesInRegion() { return { available: true, incomplete: true, candidates: [] } },
  } })
  for (const [setup, reason, incomplete] of [
    [weather, /확인한 예보에서 방문할 만한/, false],
    [access, /진입·출차/, true],
    [limit, /조회 한도에 걸려 탐색을 마치지 못했어요/, true],
  ]) {
    const result = await setup.plan()
    assert.equal(result.status, 'no_plan')
    assert.equal(result.search.incomplete, incomplete)
    assert.match(result.answer.split('\n\n')[0], reason)
    assert.match(result.answer, /확인 범위/)
    assert.doesNotMatch(result.answer, /차량 길찾기/)
  }
})

test('the same midnight trip preserves the exit and distinguishes the shorter limit and late departure', async t => {
  const { plan } = await fixture(t, { sites: [near], routeMinutes: () => 43.5, discoveryIncomplete: true })
  const args = { ...request, travel_mode: 'car',
    observe_from: '2026-12-11T23:00+09:00', observe_until: '2026-12-12T00:00+09:00' }
  const sixty = await plan({ ...args, max_travel_minutes: 60 })
  assert.equal(sixty.plan.journey.departure_at, '2026-12-11T22:05:00+09:00')
  assert.equal(sixty.plan.journey.driving_seconds, 2610)
  assert.equal(sixty.plan.journey.parking_exit_at, '2026-12-12T00:00:00+09:00')
  assert.equal(sixty.plan.exit_timing_note, undefined)
  assert.match(sixty.answer, /관측 종료·출차.+12월 12일 오전 12:00.+야간 주차 이용 근거/)

  const thirty = await plan({ ...args, max_travel_minutes: 30 })
  assert.equal(thirty.status, 'no_plan')
  assert.deepEqual(thirty.search.parking_candidate_outcomes, { driving_limit: 1 })
  assert.match(thirty.answer, /조회 한도.*주행 한도 30분을 초과했어요/)
  assert.doesNotMatch(thirty.answer, /야간 이용·진입·출차|차량 길찾기/)

  const late = await plan({ ...args, depart_at: '2026-12-11T23:45+09:00' })
  assert.equal(late.status, 'no_plan')
  assert.deepEqual(late.search.parking_candidate_outcomes, { arrival_too_late: 1 })
  assert.match(late.answer, /정한 출발 시각.+관측 시간대에 맞춰 도착할 수 없었어요/)
  assert.doesNotMatch(late.answer, /가는 길/)
})

test('a lookup cap preserves the reason a promising lot failed route or nighttime verification', async t => {
  const wrongEndpoint = await fixture(t, { sites: [near], discoveryIncomplete: true, overrides: {
    async route() { return { status: 'route_found', duration_seconds: 1200, road_endpoint: far } },
  } })
  const accessUnknown = await fixture(t, { sites: [near], discoveryIncomplete: true, connected: () => false })
  for (const [setup, outcome, reason] of [
    [wrongEndpoint, 'parking_route_unverified', /차량 경로가 주차장 안까지 이어지는지 확인하지 못했어요/],
    [accessUnknown, 'night_access_unverified', /야간 진입·출차나 현장 이용 여부를 확인하지 못했어요/],
  ]) {
    const result = await setup.plan()
    assert.equal(result.status, 'no_plan')
    assert.deepEqual(result.search.parking_candidate_outcomes, { [outcome]: 1 })
    assert.match(result.answer, /조회 한도/)
    assert.match(result.answer, reason)
  }
})

test('a closed window does not imply an over-limit lot fails nighttime access in every window', async t => {
  const record = proof(near)
  record.site.access = { source: 'https://example.org/hours',
    hours: { checked_date_kst: '2026-12-01', dates: { '2026-12-08': [['20:00', '22:30']] } } }
  const { plan } = await fixture(t, { sites: [near], records: [record], discoveryIncomplete: true, routeMinutes: () => 45 })
  const result = await plan({ ...request, travel_mode: 'car', max_travel_minutes: 30,
    observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T22:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.closed_round_trip_places, 1)
  assert.deepEqual(result.search.parking_candidate_outcomes, { driving_limit: 1 })
  assert.match(result.answer, /주행 한도 30분/)
  assert.doesNotMatch(result.answer, /야간 이용·진입·출차/)
})

test('different lots can explain a driving limit breach and missing nighttime access together', async t => {
  const { plan } = await fixture(t, { connected: p => p.lat === far.lat })
  const result = await plan({ ...request, travel_mode: 'car', max_travel_minutes: 30,
    observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T22:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.deepEqual(result.search.parking_candidate_outcomes, { night_access_unverified: 1, driving_limit: 1 })
  assert.match(result.answer, /1곳은 주행 한도 30분을 초과했어요/)
  assert.match(result.answer, /1곳은 관측 시간의 야간 진입·출차나 현장 이용 여부를 확인하지 못했어요/)
  assert.match(result.answer, /합성 가까운 관측지[^\n]+야간 진입·출차/)
  assert.match(result.answer, /합성 산간 관측지[^\n]+주행 한도 30분을 초과/)
})

test('a matched lot keeps its own pre-route reason when a longer forecast checks other regions', async t => {
  const sites = [near, ...Array.from({ length: 12 }, (_, i) => ({
    name: `합성 검토 주차장 ${i + 1}`, lat: 35.42 + i * .01, lng: 128.50,
  }))]
  const { plan, calls } = await fixture(t, {
    sites, records: [proof(near), proof(sites[1])], connected: () => false,
    regionCloud: (_, point, days) => point.lat === near.lat ? (days === 4 ? 0 : 100) : 15,
    overrides: {
      async resolve() { return { name: '범물2동', lat: 35.81753, lng: 128.64343 } },
      async confirmKakaoParking(point) {
        return point.lat === near.lat ? { status: 'verified', place: {
          ...point, name: '합성 등록 주차장', id: '501', url: 'https://place.map.kakao.com/501',
        } } : { status: 'unlisted' }
      },
    },
  })
  const result = await plan({ origin: '범물2동', viewing_goal: 'naked_eye_sky' })
  const { search } = result
  t.diagnostic(JSON.stringify({ status: result.status, final_pass_points: search.examined_places,
    matched: search.kakao_parking_matched, routes: search.driving_routes_checked,
    reasons: search.parking_candidate_outcomes, matched_outcomes: search.matched_parking_outcomes,
    answer: result.answer }))
  assert.equal(result.status, 'no_plan')
  assert.deepEqual(calls.days, [4])
  assert.equal(search.examined_places, 0)
  assert.equal(search.kakao_parking_matched, 1)
  assert.equal(search.driving_routes_checked, 0)
  assert.equal(search.point_forecast_places_checked, 1)
  assert.deepEqual(search.matched_parking_outcomes, [{
    kakao_place_id: '501', name: '합성 등록 주차장', forecast_days: 4, forecast_status: 'checked',
    route_lookup_attempted: false, reasons: ['night_access_unverified'],
  }])
  assert.match(result.answer, /합성 등록 주차장.*4일 예보 검토 결과.*야간 진입·출차/)
  assert.doesNotMatch(result.answer, /합성 등록 주차장[^\n]+등록 미확인/)
})

test('a region with clear skies tonight can still qualify as the documented fallback for another night', async t => {
  const sites = Array.from({ length: 13 }, (_, i) => ({
    name: `합성 야간 관측지 ${i + 1}`, lat: 35.8 - i * .01, lng: 128.5,
  }))
  const later = sites.at(-1)
  const alwaysOpen = { source: 'https://example.org/parking', hours: { checked_date_kst: '2026-12-01', always_open: true } }
  const laterHours = { source: 'https://example.org/viewing', hours: {
    checked_date_kst: '2026-12-08', dates: { '2026-12-08': [], '2026-12-09': [['18:00', '24:00']] },
  } }
  const record = proof(later)
  record.site.access = laterHours
  const { plan, calls } = await fixture(t, { sites, records: [record],
    cloud: (_, point) => point.lat === later.lat ? 28 : 4,
    overrides: {
      async parkingRegions() {
        return sites.map(point => ({ ...point, id: key(point), name: point.name,
          publishedParking: point === later ? [{
            parking: point, access: { parking: alwaysOpen },
            site: { same_site: true, source: laterHours.source, access: laterHours },
          }] : [] }))
      },
    },
  })
  const result = await plan({ ...request, observe_until: '2026-12-10T06:00+09:00' })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, later.name)
  assert.equal(result.plan.observing_night, '2026-12-09')
  assert.equal(calls.regions.length, 12)
  assert.deepEqual(calls.routes, [key(later)])
  assert.match(result.answer, /합성 야간 관측지 13.*12월 9일/)
  assert.match(result.answer, /차량.*길찾기/)
  t.diagnostic(`같은 12개 지역 예산 → ${result.status}, ${result.answer.split('\n')[0]}, 차량 경로 ${calls.routes.length}건`)
})
