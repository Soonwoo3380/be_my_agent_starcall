import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { nearbyWalkObservation, observationWalk, observationWalkCoverage } from '../src/observation-walk.mjs'
import publishedNightRoutes from '../data/published-night-routes.json' with { type: 'json' }

const at = '2026-12-09T21:00:00+09:00'
const samples = [
  ['수도권 수서역', { lat: 37.4875, lng: 127.1019 }, 1583665383],
  ['광역시 대구 달성', { lat: 35.83872353, lng: 128.46754992 }, 299783686],
  ['산간 경북 영양', { lat: 36.6667, lng: 129.1123 }, 1071433346],
  ['해안 강릉 경포호', { lat: 37.791, lng: 128.9 }, 845323650],
  ['제주 시내', { lat: 33.4996, lng: 126.5311 }, 1107985387],
]

test('regional walking tiles find mapped geometry at five actual Korean map points', t => {
  for (const [name, point, way] of samples) {
    assert.deepEqual(observationWalkCoverage(point, at), { covered: true, reason: null }, name)
    const candidate = nearbyWalkObservation({ point, at })
    assert.equal(candidate?.osm_way_url, `https://www.openstreetmap.org/way/${way}`, name)
    assert.equal(candidate?.site_use_and_sky_view, 'unverified', name)
    assert.equal(nearbyWalkObservation({ point, at, nightAccessRequired: true }), null, name)
    t.diagnostic(`${name} (${point.lat}, ${point.lng}) → OSM way ${way}, 입력 좌표와 ${candidate.grid_offset_meters}m 차이, 야간 개방 미확인`)
  }
})

test('walking coverage differentiates an area without mapped geometry and an unsupported area', () => {
  const within = { lat: 37.752, lng: 128.876 }
  const outside = { lat: 32, lng: 125 }
  assert.deepEqual(observationWalkCoverage(within, at), { covered: true, reason: null })
  assert.equal(nearbyWalkObservation({ point: within, at }), null)
  assert.deepEqual(observationWalkCoverage(outside, at), { covered: false, reason: 'outside_walk_extract' })
  assert.deepEqual(observationWalkCoverage(within, '2026-12-01T12:00:00+09:00'),
    { covered: false, reason: 'snapshot_postdates_observation' })
})

test('a missing or corrupt regional shard reports unavailable coverage', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'starcall-walk-shard-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const src = join(directory, 'src')
  const tiles = join(directory, 'data', 'kr-walk-tiles')
  mkdirSync(src)
  mkdirSync(tiles, { recursive: true })
  const moduleFile = join(src, 'observation-walk.mjs')
  copyFileSync(new URL('../src/observation-walk.mjs', import.meta.url), moduleFile)
  copyFileSync(new URL('../data/kr-walk-tiles/index.json', import.meta.url), join(tiles, 'index.json'))
  const walk = await import(pathToFileURL(moduleFile))
  const point = samples[0][1]
  const unavailable = { covered: false, reason: 'walk_dataset_unavailable' }
  assert.deepEqual(walk.observationWalkCoverage(point, at), unavailable)
  writeFileSync(join(tiles, '127_37.sqlite'), 'corrupt')
  assert.deepEqual(walk.observationWalkCoverage(point, at), unavailable)
})

test('Diarc verifies equal modeled walk durations in both directions only after reaching the lot', () => {
  const site = publishedNightRoutes.find(row => row.parking.url.endsWith('/way/609528215'))
  const route = { parking: site.parking, observation: site.observationCoordinates, at }
  const connected = observationWalk({ ...route, roadEndpoint: site.parking.approach })
  assert.equal(connected.status, 'mapped_connection')
  assert.equal(connected.duration_seconds, 426)
  assert.equal(connected.legs.parking_to_observation.return_direction_verified, true)
  assert.equal(connected.legs.parking_to_observation.return_duration_seconds, 426)
  assert.deepEqual(connected.legs.parking_to_observation.osm_way_ids, site.pedestrianWayIds)

  const missedLot = observationWalk({ ...route, roadEndpoint: site.observationCoordinates })
  assert.equal(missedLot.reason, 'road_endpoint_outside_mapped_parking')
  assert.equal(missedLot.legs.parking_to_observation.return_direction_verified, undefined)
})

test('a residential endpoint near the public Yulhyeon Park lot cannot verify arrival inside it', () => {
  const route = observationWalk({
    roadEndpoint: { lat: 37.4739693968, lng: 127.1145659649 },
    parking: { lat: 37.473623, lng: 127.1145126, url: 'https://www.openstreetmap.org/way/611926636' },
    observation: { lat: 37.4755514, lng: 127.1142824 },
    at,
  })
  assert.equal(route.reason, 'road_endpoint_outside_mapped_parking')
  assert.equal(route.vehicle_parking_reached, false)
  assert.equal(route.legs.parking_to_observation.return_direction_verified, undefined)
})
