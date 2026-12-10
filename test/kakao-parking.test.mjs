import assert from 'node:assert/strict'
import test from 'node:test'
import { createProviders } from '../src/providers.mjs'
import { readSnapshot } from '../src/osm-snapshot.mjs'
import { parkingRegionId } from '../src/parking-regions.mjs'

const candidate = { name: '산마루 정상 주차장', lat: 35.48163, lng: 127.98242 }
const mapPlace = { id: '12345', place_name: '산마루 정상주차장', category_group_code: 'PK6',
  x: '127.98242', y: '35.48164', place_url: 'http://place.map.kakao.com/12345' }
const geometry = { accessible: true, bounds: { west: 127.982, south: 35.481, east: 127.983, north: 35.482 },
  contains: place => place.lat === 35.48164 && place.lng === 127.98242 }
const signal = new AbortController().signal

function mockMap(t, documents, complete = true) {
  return t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url.origin, 'https://dapi.kakao.com')
    assert.equal(url.pathname, '/v2/local/search/category.json')
    assert.equal(url.searchParams.get('category_group_code'), 'PK6')
    assert.equal(url.searchParams.get('rect'), '127.982,35.481,127.983,35.482')
    for (const key of ['x', 'y', 'radius', 'sort']) assert.equal(url.searchParams.has(key), false)
    return Response.json({ meta: { is_end: complete }, documents })
  })
}

test('confirms a PK6 pin for the lot, normalizes its official link, and reuses the lookup', async t => {
  const fetch = mockMap(t, [{ ...mapPlace, category_group_code: 'AT4' }, mapPlace])
  const { confirmKakaoParking } = createProviders({ env: { KAKAO_REST_API_KEY: 'test-key' } })
  const expected = { status: 'verified', place: { id: '12345', name: '산마루 정상주차장', lat: 35.48164,
    lng: 127.98242, url: 'https://place.map.kakao.com/12345' } }
  assert.deepEqual(await confirmKakaoParking(candidate, signal, geometry), expected)
  assert.deepEqual(await confirmKakaoParking(candidate, signal, geometry), expected)
  assert.equal(fetch.mock.callCount(), 1)
})

test('distinguishes missing parking registrations from unverified Kakao results', async t => {
  const fixture = async (documents, complete = true) => {
    const fetch = mockMap(t, documents, complete)
    try {
      const current = createProviders({ env: { KAKAO_REST_API_KEY: 'test-key' } })
      return await current.confirmKakaoParking(candidate, signal, geometry)
    } finally {
      fetch.mock.restore()
    }
  }

  assert.deepEqual(await fixture([{ ...mapPlace, y: '35.482' }]), { status: 'unlisted' })
  assert.deepEqual(await fixture([{ ...mapPlace, y: '35.48165' }]), { status: 'unlisted' })
  assert.deepEqual(await fixture([]), { status: 'unlisted' })
  assert.deepEqual(await fixture([], false), { status: 'unavailable', reason: 'kakao-parking-lookup-incomplete' })
  assert.deepEqual(await fixture([{ ...mapPlace, place_url: 'https://place.map.kakao.com/11111' }]),
    { status: 'unavailable', reason: 'kakao-parking-lookup-incomplete' })
  assert.deepEqual(await fixture([mapPlace, { ...mapPlace, id: '67890', place_url: 'http://place.map.kakao.com/67890' }]),
    { status: 'unavailable', reason: 'kakao-parking-ambiguous' })

  const unauthenticated = createProviders({ env: {} })
  assert.deepEqual(await unauthenticated.confirmKakaoParking(candidate, signal, geometry),
    { status: 'unavailable', reason: 'kakao-key-missing' })
})

test('the packaged sky inventory covers mainland and island cells without loading parking data', async () => {
  let snapshotReads = 0
  const providers = createProviders({ snapshotLoader: () => { snapshotReads++; return readSnapshot() },
    clock: () => Date.parse('2026-12-10T12:00:00+09:00') })
  const origin = { lat: 35.821, lng: 128.643 }
  const regions = await providers.parkingRegions(origin, signal)
  assert.equal(snapshotReads, 0)
  assert.equal(regions[0].id, parkingRegionId(origin))
  const cellAt = (lat, lng) => regions.find(region => region.id === parkingRegionId({ lat, lng }))
  assert.ok(cellAt(37.484, 130.901), 'Ulleungdo has an independent land cell')
  assert.equal(cellAt(33.30739065, 126.4544826)?.publishedSite, true, 'Jeju has the documented parking area')

  const hwangmaeCell = cellAt(35.4816774, 127.9824555)
  assert.equal(hwangmaeCell?.publishedSite, true)
  const { available, candidates } = await providers.parkingCandidatesInRegion(hwangmaeCell, signal)
  assert.equal(snapshotReads, 1)
  assert.equal(available, true)
  assert.ok(candidates.every(({ parking }) => parkingRegionId(parking) === hwangmaeCell.id))
  const documented = candidates.find(({ parking }) => parking.name === '황매산 정상주차장')
  assert.equal(documented?.site.same_site, true)
  assert.equal(documented?.access.parking.hours.always_open, true)
  const footprint = providers.parkingGeometry(documented.parking, Date.parse('2026-12-10T12:00:00+09:00'))
  assert.ok(footprint?.bounds)
  assert.equal(footprint.contains(documented.parking), true)
})
