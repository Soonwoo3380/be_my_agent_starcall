import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../src/server.mjs'
import { observationWalk } from '../src/observation-walk.mjs'
import { skyTargets } from '../src/sky-targets.mjs'
import { loadCandidates } from '../core/discovery.ts'
import publishedNightRoutes from '../data/published-night-routes.json' with { type: 'json' }

const clock = () => Date.parse('2026-12-08T17:00:00+09:00')
const hours = Array.from({ length: 168 }, (_, i) => new Date(Date.UTC(2026, 11, 8, i)).toISOString().slice(0, 16))
const origin = { name: '출발지', lat: 35.889, lng: 128.616 }
const point = { name: '합성 관측 공원', lat: 35.790, lng: 128.510 }
const parking = { name: '합성 공원 주차장', kind: 'parking', lat: 35.791, lng: 128.510,
  url: 'https://www.openstreetmap.org/way/100000000' }
const request = { origin: '경북대 근처', travel_mode: 'car', max_travel_minutes: 60 }
const suseo = { ...origin, name: '수서역' }
const suseoRequest = { ...request, origin: suseo.name }
const awayFromSuseo = { ...suseoRequest, exclude_origin: true }
const nearbyCampus = { origin: '경북대', travel_mode: 'car', exclude_origin: true, timing_preference: 'best_available' }
const resolveSuseo = async () => suseo
const endOfTonight = '2026-12-09T06:00'

function fixture({ originCloud = 96, destinationCloud = () => 8, nightAccess = 'mapped_24_7',
  routeTime = 35 * 60 + 18, mapAvailable = true, forecastRows = hours.length, originRadiance = 60 } = {}) {
  const calls = { resolve: [], route: 0, discover: 0 }
  function conditions(points) {
    return points.map(p => {
      const time = hours.slice(0, forecastRows)
      const cloud = time.map(at => p.lat === origin.lat ? originCloud : destinationCloud(at, p))
      return { weather: { status: 'available', value: { time, cloud_cover: cloud,
        weather_code: cloud.map(v => v > 50 ? 3 : 0), precipitation: time.map(() => 0),
        precipitation_probability: time.map(() => 12), visibility: time.map(() => 20_000) } },
      air: { status: 'no_valid_data', value: null },
      nightlight: { status: 'available', value: { measuredAt: Date.UTC(2026, 10, 30), observations: 12,
        neighborhoodSamples: 12, radiance: p.lat === origin.lat ? originRadiance : 8, localRadiance: 8,
        period: '2026년 11월', fallback: false } } }
    })
  }
  return { calls, providers: {
    async resolve(name) { calls.resolve.push(name); return origin }, conditions, forecasts: conditions,
    async space() { return { grid: [{ name: point.name, observationCoordinates: point }], boundaryAvailable: true, mapAvailable } },
    async discover() { calls.discover++; return { discovery: 'available_snapshot', inRangeCount: 0, candidates: [] } },
    async amenities() { return { parking: { status: 'looked_up', places: [parking] } } },
    async route() { calls.route++; return { status: 'route_found', duration_seconds: routeTime, road_endpoint: parking,
      source: { valid_for_future_departure: false, retrieved_at: new Date(clock()).toISOString() } } },
    observationWalk() { return { status: 'mapped_connection', vehicle_parking_reached: true, night_access: nightAccess,
      duration_seconds: 95, legs: { parking_to_observation: { terminal_is_pedestrian_path: true, off_mapped_vehicle_area: true,
        return_direction_verified: true, return_duration_seconds: 95 } } } },
  } }
}

async function connect(t, scenario, overrides = {}) {
  const { providers, calls } = fixture(scenario)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createServer({ providers: { ...providers, ...overrides }, clock })
  const client = new Client({ name: 'observation-plan-test', version: '1' })
  t.after(async () => { await client.close(); await server.close() })
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return { client, calls }
}

async function plan(client, args = request) {
  const response = await client.callTool({ name: 'plan_stargazing', arguments: args })
  assert.notEqual(response.isError, true)
  const answer = response.content[0].text
  assert.ok(Buffer.byteLength(answer) < 3200, 'agent-facing answer stays compact')
  return { answer, result: response.structuredContent }
}

test('legacy mode inputs outside the car visit scope cannot start a search or return a trip', async t => {
  const { client, calls } = await connect(t, {})
  const { tools } = await client.listTools()
  for (const [name, args] of [
    ['plan_stargazing', { viewing_goal: 'naked_eye_sky' }],
    ['find_stargazing_spots', { observe_at: '2026-12-08T22:00+09:00' }],
  ]) {
    const schema = tools.find(tool => tool.name === name).inputSchema
    assert.deepEqual(schema.properties.travel_mode.enum, ['car', 'walk', 'bicycle'])
    const reply = await client.callTool({ name, arguments: { ...args, origin: '강릉역', travel_mode: 'transit' } })
    assert.notEqual(reply.isError, true)
    assert.equal(reply.structuredContent.status, 'no_plan')
    assert.match(reply.structuredContent.reason, /자동차로 접근할 수 있는 별 관측 장소/)
    assert.equal(reply.structuredContent.plan, undefined)
    assert.deepEqual(reply.structuredContent.candidates ?? [], [])
    assert.doesNotMatch(reply.content[0].text, /60분|택시|출발하세요/)
  }
  assert.deepEqual(calls.resolve, [])
  assert.equal(calls.route, 0)
})

test('a named origin during a location provider failure is distinguished from a missing origin', async t => {
  const { client } = await connect(t, {}, {
    resolve: async query => ({ unresolved: true, query, reason: 'kakao-key-missing' }),
  })
  const named = await plan(client, { origin: '범물2동', viewing_goal: 'naked_eye_sky' })
  assert.equal(named.result.status, 'location_unresolved')
  assert.equal(named.result.location_issue, 'kakao-key-missing')
  assert.match(named.answer, /카카오 장소 조회/)
  assert.doesNotMatch(named.answer, /알려주세요|날씨|운전 한도/)
  const missing = await plan(client, { viewing_goal: 'naked_eye_sky', travel_mode: 'car' })
  assert.equal(missing.result.status, 'location_required')
  assert.match(missing.answer, /동네나 가까운 역/)
})

function assertJourney({ answer, result }) {
  const { plan: recommendation } = result
  const { journey, sky_targets: targets } = recommendation
  assert.equal(recommendation.place.name, point.name)
  assert.equal(journey.driving_seconds, 2118)
  assert.equal(journey.walking_seconds, 95)
  assert.equal(journey.night_access_basis, 'map_24_7_parking_and_walk')
  assert.equal(journey.traffic_basis, 'current_at_lookup')
  assert.equal(Date.parse(journey.arrival_at) - Date.parse(journey.departure_at), 2_213_000)
  assert.ok(Date.parse(journey.arrival_at) <= Date.parse(recommendation.observe_at))
  assert.equal(Date.parse(journey.parking_return_at) - Date.parse(journey.observation_end_at), 95_000)
  assert.equal(journey.parking_return_at, journey.parking_exit_at)
  assert.equal(targets.primary.kind, 'star')
  assert.ok(targets.primary.altitude_deg >= 20 && targets.primary.altitude_deg <= 90)
  assert.ok(targets.additional.length <= 2)
  assert.match(answer, /출발.*차량 약 35분 18초.*합성 공원 주차장.*도보 약 1분 35초/)
  assert.match(answer, /\/link\/by\/car\/.*\/link\/by\/walk\//)
  assert.match(answer, /24시간 개방 근거/)
  assert.match(answer, /조회 시점의 교통/)
  assert.match(answer, /돌아오는 길.*귀가 차량 길찾기/)
  assert.ok(answer.includes(targets.primary.name) && answer.includes(targets.primary.direction))
  assert.ok(answer.includes(`${targets.primary.altitude_deg}°`))
}

test('missing regional walking data is reported before unnecessary route calls', async t => {
  const { client, calls } = await connect(t, {}, { resolve: resolveSuseo,
    observationWalkCoverage: () => ({ covered: false, reason: 'outside_walk_extract' }) })
  const { answer, result } = await plan(client, awayFromSuseo)
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.incomplete, true)
  assert.equal(result.search.walk_failures.outside_walk_extract, 1)
  assert.equal(result.search.driving_routes_checked, 0)
  assert.equal(calls.route, 0)
  assert.match(answer, /보행망 범위나 자료가 부족/)
  t.diagnostic(`수서역 출발 60분, 합성 보행망 결측 → ${answer.split('\n')[0]}`)
})

test('observing from a clear location is withheld if the parking exit closes before the return', async t => {
  const allDay = { always_open: true, checked_date_kst: '2026-12-07' }
  const stopBeforeReturn = { dates: { '2026-12-08': [['17:00', '20:00']] }, checked_date_kst: '2026-12-07' }
  const site = { name: point.name, observationCoordinates: point, parking, pedestrianWayIds: [10],
    sources: { site: 'https://example.org/site', parking: 'https://example.org/parking' },
    hours: { site: allDay, parking: allDay, walk: allDay, parking_exit: stopBeforeReturn } }
  const { client } = await connect(t, {}, { resolve: resolveSuseo, nightAccessCandidates: () => [site],
    observationWalk: () => ({ status: 'mapped_connection', vehicle_parking_reached: true,
      night_access: 'mapped_24_7', duration_seconds: 95, legs: { parking_to_observation: {
        osm_way_ids: [10], terminal_is_pedestrian_path: true, off_mapped_vehicle_area: true,
        return_direction_verified: true, return_duration_seconds: 95 } } }) })
  const { result, answer } = await plan(client, { ...awayFromSuseo, observe_from: '2026-12-08T19:00+09:00', observe_until: '2026-12-08T20:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.driving_limit_qualified_places, 1)
  assert.equal(result.search.round_trip_qualified_places, 0)
  assert.equal(result.search.closed_round_trip_places, 1)
  assert.equal(result.search.incomplete, false)
  assert.match(answer, /출차 가능 시간이 끝났습니다/)
  t.diagnostic(`합성 주차장 출차 마감 20:00 → ${answer.split('\n')[0]}`)
})

test('within the weather comparison band, prefer the nearer trip and explain a material farther option', async t => {
  const near = { name: '합성 근거리', lat: 35.857, lng: 128.598 }
  const lot = { ...parking, name: '근거리 주차장', lat: near.lat + .001, lng: near.lng }
  let nearCloud = 10
  const { client } = await connect(t, { destinationCloud: (_, p) => p.lat === near.lat ? nearCloud : 8 }, {
    resolve: resolveSuseo,
    async space() { return { grid: [near, point].map(p => ({ name: p.name, observationCoordinates: p })), boundaryAvailable: true, mapAvailable: true } },
    async amenities(p) { return { parking: { status: 'looked_up', places: [p.lat === near.lat ? lot : parking] } } },
    async route(_, p) { return { status: 'route_found', duration_seconds: (p.lat === lot.lat ? 20 : 50) * 60, road_endpoint: p } },
  })
  const args = { ...awayFromSuseo, observe_at: '2026-12-08T19:30+09:00' }
  const close = await plan(client, args)
  assert.equal(close.result.plan.place.name, near.name)
  assert.equal(close.result.plan.journey.driving_seconds, 20 * 60)
  nearCloud = 35
  const farther = await plan(client, args)
  assert.equal(farther.result.plan.place.name, point.name)
  assert.equal(farther.result.plan.travel_value.extra_outbound_seconds, 30 * 60)
  assert.equal(farther.result.plan.travel_value.improvements.cloud_pct_points, 27)
  assert.match(farther.answer, /이동 비교.*편도 약 30분.*구름량 약 27%p 감소/)
  t.diagnostic('같은 수서역 60분 입력: 구름 10% 대 8% → 20분, 구름 35% 대 8% → 50분 및 이동 근거')
})

test('an allowed origin competes as a zero-travel option at a future observation time', async t => {
  const { client } = await connect(t, { originCloud: 10, originRadiance: 8 }, { resolve: resolveSuseo })
  const { result } = await plan(client, { ...suseoRequest, timing_preference: 'best_available',
    observe_at: '2026-12-09T19:30+09:00' })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, '수서역')
  assert.equal(result.plan.journey, undefined)
})

test('recorded skyline obstruction replaces a blocked star while absent evidence stays unverified', () => {
  const time = Date.parse('2026-12-08T19:30+09:00')
  const first = skyTargets(point, time).primary
  assert.equal(first.sightline, undefined)
  const blocked = { from_deg: (first.azimuth_deg + 350) % 360, to_deg: (first.azimuth_deg + 10) % 360, obstruction_deg: 90 }
  const verified = skyTargets(point, time, { checked_date_kst: '2026-12-08', source_url: 'https://example.org/synthetic',
    sectors: [blocked, { from_deg: 0, to_deg: 360, obstruction_deg: 10 }] })
  assert.notEqual(verified.primary.name, first.name)
  assert.equal(verified.primary.sightline, 'above_documented_obstruction')
  assert.equal(verified.additional.some(target => target.name === first.name), false)
})

test('an explicit destination excludes both the origin alias and a point mapped back to the origin', async t => {
  const samePoint = { ...origin, name: '수서역 역사' }
  const remapped = { ...origin, name: '인근 후보', lat: origin.lat + .001 }
  const { client, calls } = await connect(t, { originCloud: 2 }, {
    resolve: resolveSuseo,
    async space() {
      const grid = [samePoint, remapped, point].map(site => ({ name: site.name, observationCoordinates: site }))
      return { grid, boundaryAvailable: true, mapAvailable: true }
    },
    nearbyWalkObservation({ point: candidate }) { return candidate.lat === remapped.lat ? origin : null },
  })
  const output = await plan(client, awayFromSuseo)
  assert.equal(output.result.origin.name, '수서역')
  assert.equal(output.result.status, 'observe_today')
  assert.equal(output.result.search.exclude_origin, true)
  assert.equal(output.result.search.discovered_places, 2)
  assert.equal(calls.discover, 1, 'clear conditions at the origin do not skip the requested destination search')
  assert.equal(calls.route, 1)
  assert.match(output.answer, /출발 기준은 수서역/)
  assert.match(output.answer, /차량 주행 한도 60분 · 지도 탐색 직선 반경 60km · 출발지 제외/)
  assert.ok(decodeURIComponent(output.result.plan.journey.maps.driving).includes('수서역'))
  assertJourney(output)
  t.diagnostic(`${JSON.stringify(awayFromSuseo)} → ${output.answer.split('\n')[0]} ${output.result.plan.journey.departure_at} 출발`)
})

test('a travel allowance alone keeps the origin fallback and shortcut', async t => {
  const { client, calls } = await connect(t, { originCloud: 2 }, { resolve: resolveSuseo })
  const { answer, result } = await plan(client, suseoRequest)
  assert.equal(result.status, 'observe_today')
  assert.equal(result.plan.place.name, '수서역')
  assert.equal(result.plan.journey, undefined)
  assert.equal(result.search.exclude_origin, undefined)
  assert.equal(calls.discover, 0)
  assert.match(answer, /^\*\*.*수서역에서 별을 보는 걸 추천/)
  t.diagnostic(`${JSON.stringify(suseoRequest)} → ${answer.split('\n')[0]}`)
})

test('a completed away-only search reports the over-limit route and withholds a plan', async t => {
  const { client } = await connect(t, { originCloud: 2, routeTime: 61 * 60 }, { resolve: resolveSuseo })
  const { answer, result } = await plan(client, awayFromSuseo)
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.search.incomplete, false)
  assert.equal(result.search.driving_routes_over_limit, 1)
  assert.match(answer, /차량 경로가 모두 주행 한도 60분을 넘어/)
  assert.match(answer, /탐색을 마쳤습니다/)
  assert.doesNotMatch(answer, /수서역에서 별을 보는 걸 추천|길찾기/)
  t.diagnostic(answer.split('\n')[0])
})

test('away-only search reports incomplete night access without falling back to the origin', async t => {
  const { client } = await connect(t, { originCloud: 2, nightAccess: 'unverified' }, { resolve: resolveSuseo })
  const { answer, result } = await plan(client, awayFromSuseo)
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.search.incomplete, true)
  assert.deepEqual(result.search.gaps, ['night_access_unverified'])
  assert.match(answer, /야간 출입과 관측 지점까지의 경로를 확인하지 못했습니다/)
  assert.match(answer, /탐색 미완료/)
  assert.doesNotMatch(answer, /수서역에서 별을 보는 걸 추천|길찾기/)
  t.diagnostic(answer.split('\n')[0])
})

test('away-only plans preserve timing preference and ask for a missing travel mode', async t => {
  const { client, calls } = await connect(t, { originCloud: 2, destinationCloud: at => at < endOfTonight ? 40 : 5 }, { resolve: resolveSuseo })
  const missing = await plan(client, { origin: '수서역', exclude_origin: true })
  assert.equal(missing.result.status, 'travel_options_required')
  assert.equal(missing.result.plan, undefined)
  assert.equal(calls.discover, 0)
  assert.match(missing.answer, /이동 수단과 최대 이동 시간을 알려주세요/)
  assert.equal((await plan(client, awayFromSuseo)).result.status, 'observe_today')
  const best = await plan(client, { ...awayFromSuseo, timing_preference: 'best_available' })
  assert.equal(best.result.status, 'observe_later')
  assert.equal(best.result.plan.place.name, point.name)
  assert.match(best.answer, /오늘도 가능하지만 전체 예보에서 더 좋은 시간/)
})

test('both campus prompts map to one nearby call and rank reachable places by actual driving time', async t => {
  const shorter = { name: '합성 25분 관측지', lat: origin.lat + 0.12, lng: origin.lng }
  const longer = { name: '합성 45분 관측지', lat: origin.lat + 0.04, lng: origin.lng }
  const radii = []
  const sites = [{ ...origin, name: '경북대 별칭' }, shorter, longer]
  const { client, calls } = await connect(t, { destinationCloud: (at, p) => p.lat === longer.lat ? 3 :
    ['2026-12-08T21:00', '2026-12-08T22:00'].includes(at) ? 12 : 38 }, {
    async space(_, radius) {
      radii.push(radius)
      return { grid: sites.map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true }
    },
    async amenities(p) { return { parking: { status: 'looked_up', places: [{ ...parking, lat: p.lat + .001, lng: p.lng }] } } },
    async route(_, p) {
      return { status: 'route_found', duration_seconds: (p.lat === shorter.lat + .001 ? 25 : 45) * 60, road_endpoint: p }
    },
  })
  for (const prompt of ['운전 한도 생략', '시간 제한 없음']) {
    const { answer, result } = await plan(client, nearbyCampus)
    assert.equal(result.search.exclude_origin, true)
    assert.equal(result.origin.name, '경북대학교 대구캠퍼스 대표 위치')
    assert.equal(result.search.max_travel_minutes, undefined)
    assert.deepEqual(result.search.radius_stages_meters, [20_000])
    assert.equal(result.search.examined_places, 2)
    assert.equal(result.search.driving_routes_checked, 2)
    assert.equal(result.plan.place.name, shorter.name)
    assert.equal(result.plan.observe_at, '2026-12-08T21:30:00+09:00')
    assert.equal(result.plan.journey.driving_seconds, 25 * 60)
    assert.match(answer, /확인한 관측 후보 중 가장 가깝고, 차로 약 25분 걸려요/)
    assert.match(answer, /먼저 볼 별/)
    assert.match(answer, /돌아오는 길/)
    assert.doesNotMatch(answer, /차량 주행 한도|최대 이동 시간/)
    t.diagnostic(`${prompt} ${JSON.stringify(nearbyCampus)} → ${answer.split('\n')[0]}`)
  }
  assert.deepEqual(calls.resolve, ['대구광역시 북구 대학로 80', '대구광역시 북구 대학로 80'])
  assert.deepEqual(radii, [20_000, 20_000])
})

test('nearby search expands past poor weather and retains an explicit driving limit', async t => {
  const cloudy = { name: '합성 가까운 관측지', lat: origin.lat + .05, lng: origin.lng }
  const clear = { name: '합성 45분 관측지', lat: origin.lat - .26, lng: origin.lng }
  const radii = [], routes = []
  const { client } = await connect(t, { destinationCloud: (_, p) => p.lat === cloudy.lat ? 93 : 8 }, {
    async space(_, radius) {
      radii.push(radius)
      return { grid: [cloudy, clear].map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true }
    },
    async amenities(p) { return { parking: { status: 'looked_up', places: [{ ...parking, lat: p.lat + .001, lng: p.lng }] } } },
    async route(_, p) { routes.push(p); return { status: 'route_found', duration_seconds: 45 * 60, road_endpoint: p } },
  })
  const { answer, result } = await plan(client, nearbyCampus)
  assert.deepEqual(radii, [20_000, 40_000])
  assert.equal(routes.length, 1)
  assert.equal(result.search.examined_places, 2)
  assert.equal(result.plan.place.name, clear.name)
  assert.equal(result.plan.journey.driving_seconds, 45 * 60)
  assert.match(answer, /더 가까운 일부 후보는 관측할 만한 기상 시간대/)
  assert.match(answer, /지도 탐색 직선 반경 40km/)

  const limited = await plan(client, { ...nearbyCampus, max_travel_minutes: 30 })
  assert.equal(limited.result.status, 'no_plan')
  assert.equal(limited.result.search.round_trip_qualified_places, 0)
  assert.match(limited.answer, /모두 주행 한도 30분을 넘어/)
  assert.doesNotMatch(limited.answer, /45분 관측지에서 별을 보는 걸 추천/)
  t.diagnostic(`한도 생략 → ${answer.split('\n')[0]} / 한도 30분 → ${limited.answer.split('\n')[0]}`)
})

test('an away-only campus request excludes the mapped campus before and after snapping to a walking point', async t => {
  const inside = { name: '합성 교내 관측지', lat: 35.893, lng: 128.612 }
  const outside = { name: '합성 교외 후보', lat: 35.900, lng: 128.616 }
  const { client, calls } = await connect(t, {}, {
    async space() { return { grid: [inside, outside, point].map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true } },
    nearbyWalkObservation({ point: candidate }) { return candidate.lat === outside.lat ? inside : null },
  })
  const { result } = await plan(client, nearbyCampus)
  assert.equal(result.plan.place.name, point.name)
  assert.equal(result.search.discovered_places, 2)
  assert.equal(calls.route, 1)
})

test('nearby search reuses a shared parking route across areas and forecasts and withholds unverified access', async t => {
  const inner = { name: '합성 가까운 관측지', lat: origin.lat + .178, lng: origin.lng }
  const outer = { name: '합성 바깥 관측지', lat: origin.lat + .181, lng: origin.lng }
  const sharedParking = { ...parking, lat: origin.lat + .18, lng: origin.lng }
  const radii = [], forecasts = [], walks = []
  const { providers } = fixture()
  const { client, calls } = await connect(t, {}, {
    async space(_, radius) {
      radii.push(radius)
      return { grid: [inner, outer].map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true }
    },
    async forecasts(points, _, { forecastDays }) {
      forecasts.push(...points.map(point => [point.lat, forecastDays]))
      return providers.forecasts(points)
    },
    async amenities() { return { parking: { status: 'looked_up', places: [sharedParking] } } },
    observationWalk({ observation }) { walks.push(observation.name); return { reason: 'parking_to_network_gap' } },
  })
  const { answer, result } = await plan(client, nearbyCampus)
  assert.deepEqual(radii, [20_000, 40_000, 80_000])
  assert.deepEqual(forecasts, [[inner.lat, 4], [outer.lat, 4], [inner.lat, 7], [outer.lat, 7]])
  assert.deepEqual(walks, [inner.name, outer.name, inner.name, outer.name])
  assert.equal(calls.route, 1)
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.forecast_days, 7)
  assert.equal(result.search.driving_routes_checked, 1)
  assert.equal(result.search.round_trip_qualified_places, 0)
  assert.equal(result.search.incomplete, true)
  assert.match(answer, /야간 출입과 관측 지점까지의 경로를 확인하지 못했습니다/)
  assert.match(answer, /지도 탐색 직선 반경 80km/)
  assert.doesNotMatch(answer, /최대 이동 시간/)
})

test('expanded named discovery shortlists outer sites independently of dense inner sites', () => {
  const outer = { name: '합성 20~40km 전망 지점', lat: origin.lat + .26, lng: origin.lng }
  const sites = [...Array.from({ length: 20 }, (_, i) => ({ name: `합성 가까운 전망 지점 ${i}`,
    lat: origin.lat + .02 + i * .004, lng: origin.lng })), outer]
  const elements = sites.flatMap((site, i) => [
    { type: 'node', id: i * 2, lat: site.lat, lon: site.lng, tags: { name: site.name, tourism: 'viewpoint' } },
    { type: 'node', id: i * 2 + 1, lat: site.lat + .0005, lon: site.lng, tags: { amenity: 'parking' } },
  ])
  const options = { requireMappedParking: true, kinds: ['전망 지점'] }
  const ordinary = loadCandidates(origin, 40_000, elements, options)
  assert.equal(ordinary.inRangeCount, 21)
  assert.equal(ordinary.candidates.some(site => site.name === outer.name), false)
  const expanded = loadCandidates(origin, 40_000, elements, { ...options, innerRadiusMeters: 20_000 })
  assert.deepEqual(expanded.candidates.map(site => site.name), [outer.name])
})

test('nearby plans honor the requested today preference and explain a shorter inaccessible route', async t => {
  const short = { name: '합성 접근 미확인 장소', lat: origin.lat + .04, lng: origin.lng }
  const usable = { name: '합성 접근 확인 장소', lat: origin.lat + .05, lng: origin.lng }
  const { providers } = fixture()
  const { client } = await connect(t, { destinationCloud: at => at < endOfTonight ? 40 : 5 }, {
    async space() { return { grid: [short, usable].map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true } },
    async amenities(p) { return { parking: { status: 'looked_up', places: [{ ...parking, lat: p.lat + .001, lng: p.lng }] } } },
    async route(_, p) { return { status: 'route_found', duration_seconds: (p.lat === short.lat + .001 ? 25 : 45) * 60, road_endpoint: p } },
    observationWalk(args) { return args.observation.lat === short.lat ? { reason: 'parking_to_network_gap' } : providers.observationWalk(args) },
  })
  const today = await plan(client, { ...nearbyCampus, timing_preference: 'today_first' })
  assert.equal(today.result.status, 'observe_today')
  assert.equal(today.result.plan.place.name, usable.name)
  assert.match(today.answer, /차로 더 가까운 후보는 야간 이용이나 주차 후 왕복 조건을 확인하지 못했어요/)
  const better = await plan(client, nearbyCampus)
  assert.equal(better.result.status, 'observe_later')
  assert.equal(better.result.plan.place.name, usable.name)
})

test('automatic search keeps road lookups available for a nearer site that only clears after day four', async t => {
  const late = { name: '합성 5일차 관측지', lat: origin.lat + .01, lng: origin.lng }
  const other = [.02, .19, .37].flatMap(start => Array.from({ length: 6 }, (_, i) => ({ name: `합성 접근 제한 ${start} ${i}`,
    lat: origin.lat + start + i * .007, lng: origin.lng })))
  const requested = []
  const { providers } = fixture()
  const { client } = await connect(t, { destinationCloud: (at, p) => p.lat === late.lat && at < '2026-12-12T06:00' ? 95 : 8 }, {
    async space() { return { grid: [late, ...other].map(site => ({ name: site.name, observationCoordinates: site })), boundaryAvailable: true, mapAvailable: true } },
    async amenities(p) { return { parking: { status: 'looked_up', places: [{ ...parking, lat: p.lat + .001, lng: p.lng }] } } },
    async route(_, p) { requested.push(p.lat); return { status: 'route_found', duration_seconds: 25 * 60, road_endpoint: p } },
    observationWalk(args) { return args.observation.lat === late.lat ? providers.observationWalk(args) : { reason: 'parking_to_network_gap' } },
  })
  const { result } = await plan(client, nearbyCampus)
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, late.name)
  assert.equal(result.plan.forecast_recheck_recommended, true)
  assert.equal(result.search.forecast_days, 7)
  assert.deepEqual(result.search.radius_stages_meters, [20_000])
  assert.equal(requested.indexOf(late.lat + .001), 12)
  assert.equal(requested.length, new Set(requested).size)
  assert.ok(requested.length <= 18)
})

test('same request, tonight is suitable and drive, walk and star appear in one answer', async t => {
  const { client, calls } = await connect(t)
  const output = await plan(client)
  assert.equal(output.result.status, 'observe_today')
  assert.equal(output.result.plan.observing_night, '2026-12-08')
  assert.match(output.answer, /^\*\*12월 8일 \(화\) 오후 7:30/)
  assert.deepEqual(calls.resolve, ['대구광역시 북구 대학로 80'])
  assert.equal(calls.route, 1, 'one route estimate is reused across evaluated nights')
  assertJourney(output)
  t.diagnostic(output.answer.replaceAll(/\]\([^)]+\)/g, ']').replaceAll('\n\n', ' / '))
})

test('same request, tomorrow uses tomorrow weather, departure and target direction', async t => {
  const { client } = await connect(t, { destinationCloud: at => at < endOfTonight ? 92.5 : 8 })
  const output = await plan(client)
  assert.equal(output.result.status, 'observe_later')
  assert.equal(output.result.plan.observing_night, '2026-12-09')
  assert.equal(output.result.plan.journey.departure_at.slice(0, 10), '2026-12-09')
  assert.match(output.answer, /^\*\*12월 9일 \(수\) 오후 7:30/)
  assert.match(output.answer, /오늘 밤.*조건이 좋지 않습니다/)
  assertJourney(output)
  t.diagnostic(output.answer.replaceAll(/\]\([^)]+\)/g, ']').replaceAll('\n\n', ' / '))
})

test('same request, 92.5% cloud is insufficient even at a darker destination', async t => {
  const { client, calls } = await connect(t, { destinationCloud: () => 92.5 })
  const { answer, result } = await plan(client)
  assert.equal(result.status, 'no_plan')
  assert.equal(result.plan, undefined)
  assert.equal(result.search.incomplete, false)
  assert.equal(calls.route, 0)
  assert.match(answer, /구름·강수·시정 조건/)
  assert.match(answer, /\*\*탐색 시간 범위\*\* 12월 8일 .*12월 14일/)
  assert.match(answer, /\*\*탐색 조건\*\* 차량 주행 한도 60분 · 지도 탐색 직선 반경 60km/)
  assert.match(answer, /\*\*확인 내역\*\* 예보 검토 지점 2곳 · 기상 조건에 맞는 후보 0곳 · 차량 경로 조회 시도 0건.*탐색을 마쳤습니다/)
  assert.doesNotMatch(answer, /카카오\.com|합성 관측 공원/)
  t.diagnostic(answer.replaceAll('\n\n', ' / '))
})

test('clearer destination with unknown nighttime access is withheld and marked incomplete', async t => {
  const { client } = await connect(t, { nightAccess: 'unverified', mapAvailable: false })
  const { answer, result } = await plan(client)
  assert.equal(result.status, 'no_plan')
  assert.ok(result.search.gaps.includes('night_access_unverified'))
  assert.equal(result.search.incomplete, true)
  assert.match(answer, /야간 출입.*확인하지 못했습니다/)
  assert.match(answer, /탐색 미완료/)
  assert.doesNotMatch(answer, /길찾기|합성 관측 공원/)
})

test('too-long route is excluded, and no location yields a single question', async t => {
  const { client, calls } = await connect(t, { routeTime: 61 * 60 })
  const { answer, result } = await plan(client, { ...request, search_radius_km: 25 })
  assert.equal(result.status, 'no_plan')
  assert.equal(calls.route, 1)
  assert.match(answer, /\*\*탐색 조건\*\* 차량 주행 한도 60분 · 지도 탐색 직선 반경 25km/)
  assert.match(answer, /\*\*확인 내역\*\* 예보 검토 지점 2곳 · 기상 조건에 맞는 후보 1곳 · 차량 경로 조회 시도 1건/)
  assert.doesNotMatch(answer, /합성 관측 공원|길찾기/)
  const ask = await plan(client, {})
  assert.equal(ask.result.status, 'location_required')
  assert.equal(ask.answer, '별을 보고 싶은 동네나 가까운 역을 알려주세요.')
})

test('a location-only request stays at its input point and honors a short requested interval', async t => {
  const { client, calls } = await connect(t, { originCloud: 10 })
  const { result } = await plan(client, { origin: '경북대학교 경상대학',
    observe_from: '2026-12-09T20:55+09:00', observe_until: '2026-12-09T21:10+09:00' })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.place.name, origin.name)
  assert.equal(result.plan.journey, undefined)
  assert.equal(result.plan.window.start_at, '2026-12-09T20:55:00+09:00')
  assert.equal(result.plan.window.end_at, '2026-12-09T21:10:00+09:00')
  assert.equal(calls.discover, 0)
})

test('a requested exact observing time does not move to a later clearer night', async t => {
  const { client } = await connect(t, { destinationCloud: at => at < endOfTonight ? 92.5 : 8 })
  const tonight = await plan(client, { ...request, observe_at: '2026-12-08T20:55+09:00' })
  assert.equal(tonight.result.status, 'no_plan')
  const later = await plan(client, { ...request, observe_at: '2026-12-09T20:55+09:00' })
  assert.equal(later.result.status, 'observe_later')
  assert.equal(later.result.plan.observe_at, '2026-12-09T20:55:00+09:00')
})

test('the MCP recommendation renders December 11 as Friday in Korean time', async t => {
  const { client } = await connect(t, { originCloud: 10 })
  const { answer, result } = await plan(client, { origin: '경북대', observe_at: '2026-12-11T12:30:00Z' })
  assert.equal(result.plan.observe_at, '2026-12-11T21:30:00+09:00')
  assert.match(answer, /^\*\*12월 11일 \(금\) 오후 9:30/)
})

test('today-first and best-available choose different nights from the same forecast', async t => {
  const { client } = await connect(t, { destinationCloud: at => at < endOfTonight ? 40 : 5 })
  assert.equal((await plan(client)).result.status, 'observe_today')
  assert.equal((await plan(client, { ...request, timing_preference: 'best_available' })).result.status, 'observe_later')
})

test('an explicitly requested time beyond the returned forecast is reported as incomplete', async t => {
  const { client } = await connect(t, { forecastRows: 24 })
  const { answer, result } = await plan(client, { origin: '경북대', observe_from: '2026-12-12T21:00+09:00',
    observe_until: '2026-12-12T22:00+09:00' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.incomplete, true)
  assert.match(answer, /출발지 예보.*부족/)
})

test('published night access still requires the real map to connect the recorded parking and outdoor path', async t => {
  const [site] = publishedNightRoutes
  const { client } = await connect(t, {}, {
    nightAccessCandidates: () => [site], observationWalk,
    route: (_, approach) => ({ status: 'route_found', duration_seconds: 2300, road_endpoint: approach,
      source: { valid_for_future_departure: false } }),
  })
  const { answer, result } = await plan(client)
  assert.equal(result.plan?.journey.night_access_basis, 'published_site_and_parking_with_mapped_walk')
  assert.equal(result.plan.journey.walking_seconds, 426)
  assert.equal(result.plan.place.name, site.name)
  assert.match(answer, /야외 야간 이용/)
  assert.ok(answer.includes(site.sources.parking))
  assert.ok(answer.includes(site.sources.site))
  t.diagnostic(`실제 지도 자료로 확인한 디아크 보행 ${result.plan.journey.walking_seconds}초, 차량 경로·예보 입력은 합성`)
})

test('published opening hours do not replace proof that the driving route reaches the parking lot', async t => {
  const [site] = publishedNightRoutes
  const { client } = await connect(t, {}, { nightAccessCandidates: () => [site], observationWalk,
    route: () => ({ status: 'route_found', duration_seconds: 2300, road_endpoint: { lat: 35.8426, lng: 128.4686 } }),
  })
  const { answer, result } = await plan(client)
  assert.equal(result.status, 'no_plan')
  assert.match(answer, /야간 출입과 관측 지점까지의 경로를 확인하지 못했습니다/)
  assert.equal(result.plan, undefined)
})

test('published MCP instructions and tool metadata use no specific regional examples', async t => {
  const { client } = await connect(t, {})
  const { tools } = await client.listTools()
  const localNames = /서울|부산|대구|인천|광주|대전|울산|세종|경기도|강원|충청|충[남북]|전라|전[남북]|경상|경[남북]|제주|서귀포/
  const instructions = client.getInstructions()
  assert.match(instructions, /search_area=전국/)
  assert.doesNotMatch(instructions, localNames)
  for (const tool of tools) {
    assert.doesNotMatch(JSON.stringify(tool), localNames, tool.name)
  }
})

test('the legacy evaluation remains callable and exposes its JSON payload unchanged', async t => {
  const { client } = await connect(t, { originCloud: 15 })
  const { tools } = await client.listTools()
  for (const name of ['compare_locations', 'evaluate_location', 'find_nearest_stargazing_spot',
    'find_stargazing_spots', 'get_best_time', 'lookup_observation_amenities', 'plan_stargazing']) {
    assert.ok(tools.some(tool => tool.name === name))
  }
  const result = await client.callTool({ name: 'evaluate_location', arguments: {
    location: '대구역', observe_at: '2026-12-08T21:00+09:00',
  } })
  assert.notEqual(result.isError, true)
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
})
