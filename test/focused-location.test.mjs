import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../src/server.mjs'
import { createProviders } from '../src/providers.mjs'

const weatherTime = '2026-12-12T21:00'
const directionTime = '2026-12-10T22:00'
const locations = {
  '황매산 정상주차장': { name: '황매산 정상주차장', lat: 35.4816774, lng: 127.9824555 },
  '수서역': { name: '수서역', lat: 37.4875, lng: 127.1013 },
}
const fixedWeather = { time: [directionTime, weatherTime], cloud_cover: [92, 0],
  weather_code: [3, 0], visibility: [17000, 22000], precipitation: [0, 0], precipitation_probability: [47, 0] }

async function connect(t) {
  const calls = { cloud: 0, full: 0 }
  const providers = {
    async resolve(name) { return locations[name] ?? { unresolved: true, reason: 'location-not-found', query: name } },
    async cloudForecast() { calls.cloud++; return fixedWeather },
    async cloudPrecipitationForecast() { return fixedWeather },
    async conditions() {
      calls.full++
      return [{ weather: { value: fixedWeather, status: 'available' },
        air: { value: null, status: 'no_valid_data' }, nightlight: { value: null, status: 'no_valid_data' } }]
    },
  }
  const server = createServer({ providers, clock: () => Date.parse('2026-12-10T16:00:00+09:00') })
  const client = new Client({ name: 'focused-query-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  t.after(async () => { await client.close(); await server.close() })
  return { calls, evaluate: args => client.callTool({ name: 'evaluate_location', arguments: args }) }
}

test('clouds and moon only share the legacy calculation, expose a short Korean answer and request only weather', async t => {
  const { evaluate, calls } = await connect(t)
  const args = { location: '황매산 정상주차장', observe_at: weatherTime }
  const legacy = await evaluate(args)
  const focused = await evaluate({ ...args, focus: 'clouds_and_moon' })
  assert.equal(legacy.content[0].text, JSON.stringify(legacy.structuredContent))
  assert.equal(calls.full, 1)
  assert.equal(calls.cloud, 1)
  const value = focused.structuredContent
  assert.equal(value.answer, focused.content[0].text)
  assert.equal(value.cloud_cover_pct, legacy.structuredContent.cloud_cover_pct)
  assert.equal(value.moon_altitude_deg, legacy.structuredContent.moon_altitude_deg)
  assert.equal(value.moon_altitude_deg, -12.2)
  assert.match(value.answer, /황매산 정상주차장.*12월 12일 21:00.*구름은 0%.*달은 지평선 아래/)
  assert.doesNotMatch(value.answer, /점수|대기질|이동|야간 이용/)
  for (const field of ['air_quality', 'score', 'access', 'nightlight']) assert.equal(field in value, false)
})

test('requesting cloud and precipitation reports both fields without moonlight', async t => {
  const { evaluate, calls } = await connect(t)
  const result = (await evaluate({ location: '수서역', observe_at: directionTime,
    focus: 'clouds_and_precipitation' })).structuredContent
  assert.equal(result.cloud_cover_pct, 92)
  assert.equal(result.precipitation_probability_pct, 47)
  assert.match(result.answer, /구름은 92%.*강수확률은 47%/)
  assert.doesNotMatch(result.answer, /달|점수/)
  assert.deepEqual(calls, { cloud: 0, full: 0 })
})

test('one direction query resolves aliases and preserves available results beside unknown targets', async t => {
  const { evaluate, calls } = await connect(t)
  const result = (await evaluate({ location: '수서역', observe_at: directionTime, focus: 'target_direction',
    target_names: ['Orion', '목성', '시리우스별', '미등록 천체'] })).structuredContent
  assert.equal(result.status, 'partial_direction')
  assert.deepEqual(result.target_directions.map(target => target.name ?? target.requested_name),
    ['오리온자리', '목성', '시리우스', '미등록 천체'])
  assert.match(result.answer, /오리온자리.*방향.*목성.*방향.*시리우스.*방향.*미등록 천체의 방향을 계산할 천체 자료를 확인하지 못했어요/s)
  assert.deepEqual(calls, { cloud: 1, full: 0 })
})

test('Orion gives a calculated reference star direction before cloudy-weather visibility, even at 92% clouds', async t => {
  const { evaluate, calls } = await connect(t)
  const response = await evaluate({ location: '수서역', observe_at: directionTime, focus: 'target_direction', target_name: '오리온자리' })
  const value = response.structuredContent
  assert.equal(value.status, 'direction_calculated')
  assert.equal(value.answer, response.content[0].text)
  assert.equal(value.target_direction.reference_name, '리겔')
  assert.equal(value.target_direction.direction, '남동쪽')
  assert.ok(value.target_direction.altitude_deg > 25 && value.target_direction.altitude_deg < 40)
  assert.match(value.answer, /오리온자리.*리겔 기준.*남동쪽.*고도.*\n구름은 92%.*가려/)
  assert.deepEqual(calls, { cloud: 1, full: 0 })
})

test('explicit targets can be below the horizon, have missing forecast, or lack a catalogued position', async t => {
  const { evaluate, calls } = await connect(t)
  const args = { location: '수서역', observe_at: '2026-12-11T12:15', focus: 'target_direction' }
  const below = (await evaluate({ ...args, target_name: '시리우스' })).structuredContent
  assert.equal(below.target_direction.above_horizon, false)
  assert.ok(below.target_direction.altitude_deg < 0)
  assert.match(below.answer, /지평선 아래.*\n해당 시각의 구름 예보는 확인하지 못했어요/)
  const unknown = (await evaluate({ ...args, target_name: '미등록 천체' })).structuredContent
  assert.equal(unknown.status, 'target_unavailable')
  assert.match(unknown.answer, /방향을 계산할 천체 자료를 확인하지 못했어요/)
  assert.deepEqual(calls, { cloud: 1, full: 0 })
})

test('forecast sample time and exact celestial instant remain distinct; unresolved location returns one answer', async t => {
  const { evaluate } = await connect(t)
  const value = (await evaluate({ location: '수서역', observe_at: directionTime.slice(0, -2) + '25',
    focus: 'clouds_and_moon' })).structuredContent
  assert.equal(value.forecast_sample_at, directionTime + '+09:00')
  assert.notEqual(value.observe_at, value.forecast_sample_at)
  assert.match(value.answer, /22:25.*22:00 기준 구름은 92%/)
  const missing = await evaluate({ location: '미확인 장소', observe_at: weatherTime, focus: 'clouds_and_moon' })
  assert.equal(missing.content[0].text, missing.structuredContent.message)
})

test('focused provider requests cloud cover only and a missing provider result leaves ephemerides usable', async t => {
  const calls = []
  const point = locations['수서역']
  const signal = new AbortController().signal
  const provider = createProviders({ env: {} })
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname, searchParams } = new URL(url)
    calls.push([pathname, searchParams.get('hourly'), searchParams.get('forecast_days')])
    if (calls.length > 1) return new Response('', { status: 503 })
    return Response.json({ timezone: 'Asia/Seoul', hourly: { time: [directionTime], cloud_cover: [92] },
      hourly_units: { cloud_cover: '%' } })
  })
  assert.deepEqual(await provider.cloudForecast(point, 4, signal), { time: [directionTime], cloud_cover: [92] })
  assert.equal(await provider.cloudForecast(point, 7, signal), null)
  assert.deepEqual(calls, [['/v1/forecast', 'cloud_cover', '4'], ['/v1/forecast', 'cloud_cover', '7']])
})
