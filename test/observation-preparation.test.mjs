import assert from 'node:assert/strict'
import test from 'node:test'
import { observationAttire } from '../src/observation-attire.mjs'
import { observationSky } from '../src/sky-targets.mjs'

const kst = value => Date.parse(value + '+09:00')
const weather = {
  time: ['2026-12-11T22:00', '2026-12-11T23:00', '2026-12-12T00:00', '2026-12-12T01:00'],
  temperature_2m: [8, 4, 2, 3],
  apparent_temperature: [6, 0, -4, 2],
  wind_speed_10m: [8, 12, 24, 12],
}
const parking = { lat: 35.4816774, lng: 127.9824555 }

test('midnight attire uses interpolated parking arrival and the coldest observation point', () => {
  const attire = observationAttire(weather, '2026-12-11T23:15:00+09:00', kst('2026-12-11T23:30'), kst('2026-12-12T00:30'))
  assert.equal(attire.arrival_temperature_c, 3.5)
  assert.deepEqual(attire.observation_min, { kind: 'apparent_temperature', celsius: -4, at: '2026-12-12T00:00:00+09:00',
    coverage: 'complete' })
  assert.equal(attire.wind_speed_kmh, 24)
  assert.match(attire.summary, /도착 기온 약 3\.5°C.*최저 체감 약 -4°C.*장갑.*바람/)
})

test('partial feels-like observations disclose their times and temperature provides a fallback', () => {
  const from = kst('2026-12-11T23:00'), until = kst('2026-12-12T01:00')
  const arrival = '2026-12-11T22:55:00+09:00'
  const partial = observationAttire({ ...weather, apparent_temperature: [6, 0, null, 2] }, arrival, from, until)
  assert.equal(partial.observation_min.coverage, 'partial')
  assert.deepEqual(partial.observation_min.sampled_at, ['2026-12-11T23:00:00+09:00', '2026-12-12T01:00:00+09:00'])
  assert.match(partial.summary, /12월 11일 23:00.*12월 12일 01:00.*확인값 중 최저 체감/)
  const temperatureOnly = observationAttire({ ...weather, apparent_temperature: undefined }, arrival, from, until)
  assert.equal(temperatureOnly.observation_min.kind, 'temperature')
  assert.match(temperatureOnly.summary, /관측 중 최저 기온 약 2°C/)
  assert.equal(observationAttire({ time: weather.time }, arrival, from, until), undefined)
})

test('air temperature and arrival feels-like are shown when they drive colder clothing', () => {
  const mixed = { ...weather, temperature_2m: [18, 18, -5, 18], apparent_temperature: [18, 18, null, 18] }
  const attire = observationAttire(mixed, '2026-12-11T23:00:00+09:00', kst('2026-12-11T23:00'), kst('2026-12-12T00:00'))
  assert.deepEqual(attire.observation_air_fallback, { celsius: -5, at: '2026-12-12T00:00:00+09:00' })
  assert.match(attire.summary, /체감이 미확인인 12월 12일 00:00의 기온은 약 -5°C.*패딩/)
  const coldArrival = observationAttire({ ...weather, apparent_temperature: [-3, 2, 2, 2] },
    '2026-12-11T22:00:00+09:00', kst('2026-12-11T23:00'), kst('2026-12-12T00:00'))
  assert.match(coldArrival.summary, /도착 기온 약 8°C \(체감 약 -3°C\).*장갑/)
})

test('a historical close planetary pair and a visible star pattern are calculated for the same instant', () => {
  // NASA documented the 2024-08-14 Mars–Jupiter approach. At 03:00 KST
  // at this parking coordinate it is not yet at the global minimum.
  const { sky_targets: legacy, sky_highlights: highlights } = observationSky(parking, kst('2024-08-14T03:00'))
  assert.ok(legacy.primary)
  assert.deepEqual(highlights.map(target => target.kind), ['planet_pair', 'asterism'])
  const [pair, pattern] = highlights
  assert.match(pair.name, /목성.*화성/)
  assert.equal(pair.direction, '동쪽')
  assert.ok(pair.altitude_deg >= 20 && pair.separation_deg < 1)
  assert.equal(pattern.name, '여름철 대삼각형')
})

test('the pair is omitted when below the horizon or hidden by a documented skyline', () => {
  const evening = observationSky(parking, kst('2024-08-14T21:00')).sky_highlights
  assert.equal(evening.length, 1)
  assert.equal(evening[0].kind, 'asterism')
  const skyline = { source_url: 'https://example.org/skyline', checked_date_kst: '2024-08-13',
    sectors: [{ from_deg: 45, to_deg: 135, obstruction_deg: 35 }] }
  const blocked = observationSky(parking, kst('2024-08-14T03:00'), skyline).sky_highlights
  assert.ok(blocked.every(item => item.kind !== 'planet_pair'))
  const winter = observationSky(parking, kst('2026-12-11T02:30')).sky_highlights
  assert.equal(winter[0].name, '오리온자리')
  assert.match(winter[0].hint, /리겔.*베텔게우스/)
})
