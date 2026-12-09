import assert from 'node:assert/strict'
import test from 'node:test'
import { baseForecastDays, extendedForecastDays, forecastLimitKst, observationForecastWindow, usableWeatherCoverage } from '../src/observation-horizon.mjs'
import { createObservationPlanner } from '../src/plan-observation.mjs'
import { airFields, createProviders, weatherFields } from '../src/providers.mjs'

const kst = value => Date.parse(value + '+09:00')
const now = kst('2026-12-09T00:30')
const points = [{ lat: 37.487, lng: 127.101 }]
const signal = new AbortController().signal

function forecastHours(days, fields) {
  const time = Array.from({ length: days * 24 }, (_, i) => new Date(Date.UTC(2026, 11, 9, i)).toISOString().slice(0, 16))
  const hourly = { time, ...Object.fromEntries(Object.keys(fields).map(key => [key, time.map(() => 1)])) }
  return { timezone: 'Asia/Seoul', hourly, hourly_units: fields }
}

test('forecast horizon starts at the Korean calendar day and plans an optional expansion', () => {
  assert.equal(forecastLimitKst(now, baseForecastDays), kst('2026-12-12T23:00'))
  assert.equal(forecastLimitKst(now, extendedForecastDays), kst('2026-12-15T23:00'))
  const standard = observationForecastWindow(now, now)
  assert.equal(standard.initialDays, 4)
  assert.equal(standard.requestedEnd, standard.extensionLimit)
  const explicitEnd = kst('2026-12-10T23:00')
  const short = observationForecastWindow(now, now, null, explicitEnd)
  assert.equal(short.initialDays, 4)
  assert.equal(short.requestedEnd, explicitEnd)
  const explicitStart = kst('2026-12-13T00:30')
  const late = observationForecastWindow(now, explicitStart)
  assert.equal(late.initialDays, 7)
  assert.equal(late.requestedEnd, late.extensionLimit)
  const beyond = kst('2026-12-16T00:30')
  const unsupported = observationForecastWindow(now, beyond, beyond)
  assert.equal(unsupported.initialDays, 7)
  assert.ok(unsupported.requestedEnd > unsupported.extensionLimit)
})

test('forecast coverage uses actual weather values and excludes null tail samples', () => {
  const { hourly } = forecastHours(7, weatherFields)
  hourly.cloud_cover[0] = null
  hourly.visibility.fill(null, 120)
  assert.deepEqual(usableWeatherCoverage({ weather: { value: hourly } }), {
    start: kst('2026-12-09T01:00'), end: kst('2026-12-13T23:00'),
  })
  assert.equal(usableWeatherCoverage({ weather: { value: null } }), null)
})

test('provider caches 4- and 7-day weather and air quality batches independently', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname, searchParams } = new URL(url)
    const days = Number(searchParams.get('forecast_days'))
    requests.push([pathname, days])
    return Response.json(forecastHours(days, pathname === '/v1/forecast' ? weatherFields : airFields))
  })
  const api = createProviders({ env: {}, clock: () => now })
  assert.equal((await api.forecasts(points, signal))[0].weather.value.time.length, 96)
  const [extended] = await api.conditions(points, signal, [{ status: 'available', value: null }], { forecastDays: 7 })
  assert.equal(extended.weather.value.time.length, 168)
  assert.equal(extended.air.value.time.length, 120)
  assert.equal((await api.forecasts(points, signal))[0].weather.value.time.length, 96)
  assert.equal((await api.forecasts(points, signal, { forecastDays: 7 }))[0].weather.value.time.length, 168)
  assert.deepEqual(requests, [['/v1/forecast', 4], ['/v1/air-quality', 4], ['/v1/forecast', 7], ['/v1/air-quality', 5]])
})

test('a partial seven-day provider result remains usable for its delivered hours and is refreshed on retry', async t => {
  let weatherCalls = 0
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url)
    if (pathname === '/v1/forecast') return Response.json(forecastHours(++weatherCalls === 1 ? 4 : 7, weatherFields))
    return Response.json(forecastHours(5, airFields))
  })
  const api = createProviders({ env: {}, clock: () => now })
  const options = { forecastDays: 7 }
  const [partial] = await api.forecasts(points, signal, options)
  const [full] = await api.forecasts(points, signal, options)
  assert.equal(usableWeatherCoverage(partial).end, kst('2026-12-12T23:00'))
  assert.equal(usableWeatherCoverage(full).end, kst('2026-12-15T23:00'))
  assert.equal(weatherCalls, 2)
})

function plannerWithLocalForecast(clearAfter, deliveredDays = extendedForecastDays) {
  const requestedDays = []
  const providers = {
    async resolve() { return { ...points[0], name: '합성 출발지' } },
    async conditions(_, _signal, _lights, { forecastDays = baseForecastDays } = {}) {
      requestedDays.push(forecastDays)
      const { hourly } = forecastHours(Math.min(forecastDays, deliveredDays), weatherFields)
      hourly.cloud_cover = hourly.time.map(time => time >= clearAfter ? 6 : 95)
      hourly.weather_code = hourly.cloud_cover.map(cloud => cloud > 50 ? 3 : 0)
      hourly.precipitation.fill(0)
      hourly.precipitation_probability.fill(5)
      hourly.visibility.fill(20_000)
      return [{ weather: { status: 'available', value: hourly }, air: { value: null },
        nightlight: { status: 'available', value: {
          measuredAt: kst('2026-11-30T00:00'), observations: 12, neighborhoodSamples: 12,
          radiance: 8, localRadiance: 8, period: '2026년 11월', fallback: false,
        } } }]
    },
  }
  return { plan: createObservationPlanner({ providers, clock: () => now, parseInstant: Date.parse }), requestedDays }
}

test('a feasible default search stays inside the four-day horizon', async () => {
  const { plan, requestedDays } = plannerWithLocalForecast('2026-12-09T00:00')
  const result = await plan({ origin: '합성 출발지' })
  assert.ok(result.plan)
  assert.equal(result.search.incomplete, false)
  assert.match(result.search.end_at, /^2026-12-12T23:00/)
  assert.deepEqual(requestedDays, [4])
})

test('the default search tries another three days when only later weather is viable', async () => {
  const { plan, requestedDays } = plannerWithLocalForecast('2026-12-13T00:00')
  const result = await plan({ origin: '합성 출발지' })
  assert.equal(result.status, 'observe_later')
  assert.match(result.plan.observe_at, /^2026-12-1[345]T/)
  assert.match(result.search.end_at, /^2026-12-15T23:00/)
  assert.deepEqual(requestedDays, [4, 7])
})

test('an explicit feasible time on day five goes directly to the extended forecast', async () => {
  const { plan, requestedDays } = plannerWithLocalForecast('2026-12-09T00:00')
  const observeAt = '2026-12-13T21:00:00+09:00'
  const result = await plan({ origin: '합성 출발지', observe_at: observeAt })
  assert.equal(result.status, 'observe_later')
  assert.equal(result.plan.observe_at, observeAt)
  assert.deepEqual(requestedDays, [7])
})

test('an explicit early cutoff never expands and an exact time beyond seven days is withheld', async () => {
  const { plan, requestedDays } = plannerWithLocalForecast('2026-12-13T00:00')
  const short = await plan({ origin: '합성 출발지', observe_until: '2026-12-11T23:00+09:00' })
  assert.equal(short.status, 'no_plan')
  assert.match(short.search.end_at, /^2026-12-11T23:00/)
  const beyond = await plan({ origin: '합성 출발지', observe_at: '2026-12-16T00:30+09:00' })
  assert.equal(beyond.status, 'no_plan')
  assert.ok(beyond.search.gaps.includes('requested_beyond_forecast'))
  const lateStart = await plan({ origin: '합성 출발지', observe_from: '2026-12-16T00:30+09:00' })
  assert.equal(lateStart.status, 'no_plan')
  assert.ok(lateStart.search.gaps.includes('requested_beyond_forecast'))
  assert.deepEqual(requestedDays, [4])
})

test('an extended query reports the last complete weather hour when its provider supplies only four days', async () => {
  const { plan, requestedDays } = plannerWithLocalForecast('2026-12-13T00:00', 4)
  const result = await plan({ origin: '합성 출발지' })
  assert.equal(result.status, 'no_plan')
  assert.equal(result.search.incomplete, true)
  assert.equal(result.search.forecast_checked_to, '2026-12-12T23:00:00+09:00')
  assert.deepEqual(requestedDays, [4, 7])
})
