import assert from 'node:assert/strict'
import test from 'node:test'
import { createProviders } from '../src/providers.mjs'
import { readSnapshot } from '../src/osm-snapshot.mjs'
import { parkingRegionId } from '../src/parking-regions.mjs'
import { observationArea } from '../src/observation-areas.mjs'

const candidate = { name: '산마루 정상 주차장', lat: 35.48163, lng: 127.98242 }
const mapPlace = { id: '12345', place_name: '산마루 정상주차장', category_group_code: 'PK6',
  x: '127.98242', y: '35.48164', place_url: 'http://place.map.kakao.com/12345' }
const geometry = { accessible: true, bounds: { west: 127.982, south: 35.481, east: 127.983, north: 35.482 },
  contains: place => place.lat === 35.48164 && place.lng === 127.98242 }
const signal = new AbortController().signal

test('administrative searches include verified viewpoints inside their own province without an origin', async () => {
  const provider = createProviders({ env: {} })
  const jejuPoint = { lat: 33.3073805, lng: 126.4545616 }
  const gapyeongPoint = { lat: 37.9970827, lng: 127.5263578 }
  for (const [name, inside, outside, id] of [
    ['제주', jejuPoint, gapyeongPoint, 'public:jeju-georinsaseum-viewpoint'],
    ['경기도', gapyeongPoint, jejuPoint, 'public:gapyeong-starlight-garden'],
  ]) {
    const searchArea = observationArea(name)
    const regions = await provider.parkingRegions(null, signal, { searchArea, includePublic: true })
    const grid = regions.find(region => region.id === parkingRegionId(inside))
    assert.ok(grid.includesParking(inside))
    assert.ok(!grid.includesParking(outside))
    assert.ok(regions.every(region => !region.origin_area && region.includesParking(region)))
    const discovery = await provider.parkingCandidatesInRegion(grid, signal, { searchArea, includePublic: true })
    assert.ok(discovery.publicCandidates.some(candidate => candidate.publicView.id === id))
    if (name === '제주') {
      const driving = await provider.parkingCandidatesInRegion(grid, signal, { includePublic: true })
      assert.ok(driving.publicCandidates.some(candidate => candidate.publicView.id === id))
    }
  }
})

test('the public inventory can include a roadside open viewpoint without requiring a Kakao parking pin', async () => {
  const provider = createProviders()
  const region = { id: parkingRegionId({ lat: 37.9970827, lng: 127.5263578 }) }
  const broad = await provider.parkingCandidatesInRegion(region, signal, { includePublic: true })
  const garden = broad.publicCandidates.find(candidate => candidate.publicView.id === 'public:gapyeong-starlight-garden')
  assert.equal(garden.publicView.name, '가평 별빛정원')
  assert.notEqual(garden.publicView.lng, garden.approach.lng)
  assert.equal(garden.site.access.hours.always_open, true)
  const strict = await provider.parkingCandidatesInRegion(region, signal, { includePublic: false })
  assert.equal(strict.publicCandidates.length, 0)
})

test('each regional lookup finds an unregistered viewpoint while retaining the independent map coordinates', async t => {
  const point = { lat: 37.5510849, lng: 128.0591723 }
  const bounds = { west: 128, south: 37.5, east: 128.5, north: 38 }
  const region = { id: parkingRegionId(point), bounds }
  const category_name = '여행 > 관광,명소 > 전망대'
  const document = { id: '12345', place_name: '호수길 전망대', category_name, category_group_code: 'AT4',
    x: '128.0592', y: '37.5512', place_url: 'https://place.map.kakao.com/12345' }
  let documents = [document, { ...document, id: '54321', place_name: '다른 지도에 없는 전망대',
    place_url: 'https://place.map.kakao.com/54321' }]
  const fetch = t.mock.method(globalThis, 'fetch', url => {
    assert.equal(url.origin, 'https://dapi.kakao.com')
    assert.equal(url.searchParams.get('rect'), '128,37.5,128.5,38')
    assert.equal(url.searchParams.get('query'), '전망대')
    return Response.json({ meta: { is_end: true }, documents })
  })
  const provider = createProviders({ env: { KAKAO_REST_API_KEY: 'test-key' } })
  const query = () => provider.parkingCandidatesInRegion(region, signal, { includePublic: true, regionalOnly: true })
  const first = await query()
  const view = first.publicCandidates.find(({ publicView }) => publicView.name === '호수길전망대')
  assert.equal(view.liveMatch, true)
  assert.equal(view.publicView.lat, point.lat)
  assert.equal(view.publicView.lng, point.lng)
  assert.match(view.publicView.url, /^https:\/\/www\.openstreetmap\.org\//)
  assert.equal(view.site.access, undefined)
  assert.ok(!first.publicCandidates.some(({ publicView }) => publicView.name === '다른 지도에 없는 전망대'))

  documents = []
  const second = await query()
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(second.liveViewpoints.matched, 0)
  assert.ok(second.publicCandidates.some(({ publicView }) => publicView.id === view.publicView.id))
})

test('a shared station approach can resolve an unqualified transfer station without picking the parking pin', async t => {
  const document = (name, address, x, y) => ({ place_name: name, road_address_name: address, x, y })
  const airport = document('검암역 공항철도', '인천 서해구 검바위로 26', '126.6736422', '37.5692528')
  let subway = document('검암역 인천2호선', '인천 서해구 검바위로 4', '126.6756754', '37.5686773')
  const parking = document('검암역 주차장', '인천 서해구 검암동 399-21', '126.6724565', '37.5686044')
  t.mock.method(globalThis, 'fetch', url => Response.json({ documents: url.pathname.endsWith('/keyword.json') ?
    [parking, airport, subway] : [] }))
  const provider = createProviders({ env: { KAKAO_REST_API_KEY: 'test-key' } })
  const station = await provider.resolve('인천 검암역', signal)
  assert.equal(station.name, airport.place_name)
  assert.equal(station.source.representative_station, true)
  assert.equal((await provider.resolve('검암역 주차장', signal)).name, parking.place_name)

  subway = { ...subway, road_address_name: '인천 서해구 한들로 4', x: '126.69' }
  const separate = await provider.resolve('인천 검암역', signal)
  assert.equal(separate.reason, 'ambiguous-location')
  assert.deepEqual(separate.alternatives.map(item => item.name), [airport.place_name, subway.place_name])
})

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

test('the packaged sky inventory separates ferry-only main islands without loading parking data', async () => {
  let snapshotReads = 0
  const providers = createProviders({ snapshotLoader: () => { snapshotReads++; return readSnapshot() },
    clock: () => Date.parse('2026-12-10T12:00:00+09:00') })
  const origin = { lat: 35.821, lng: 128.643 }
  const regions = await providers.parkingRegions(origin, signal)
  const jeju = await providers.parkingRegions({ lat: 33.4996, lng: 126.5312 }, signal)
  const ulleung = await providers.parkingRegions({ lat: 37.484, lng: 130.901 }, signal)
  assert.equal(snapshotReads, 0)
  assert.equal(regions[0].id, parkingRegionId(origin))
  const cellAt = (lat, lng) => regions.find(region => region.id === parkingRegionId({ lat, lng }))
  assert.equal(cellAt(37.484, 130.901), undefined)
  assert.equal(cellAt(33.30739065, 126.4544826), undefined)
  assert.ok(cellAt(34.88, 128.62), 'a bridge-connected coastal island stays eligible')
  assert.ok(ulleung.some(region => region.id === parkingRegionId({ lat: 37.484, lng: 130.901 })))
  assert.ok(jeju.some(region => region.publishedParking.some(site => site.parking.name.includes('거린사슴'))))
  assert.ok(!jeju.some(region => region.id === parkingRegionId(origin)))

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

test('validates an outside Kakao pin only with a documented PK6 ID, exact name and road address', async t => {
  const roadAddress = '경남 합천군 황매산공원길 331'
  const registration = { id: '12345', road_address: roadAddress }
  let response = { ...mapPlace, x: '127.9832', road_address_name: roadAddress }
  const calls = t.mock.method(globalThis, 'fetch', url => {
    const keyword = url.pathname.endsWith('/keyword.json')
    assert.equal(url.searchParams.get('category_group_code'), 'PK6')
    if (keyword) assert.equal(url.searchParams.get('query'), candidate.name)
    return Response.json({ meta: { is_end: true }, documents: keyword ? [response] : [] })
  })
  const makeProviders = () => createProviders({ env: { KAKAO_REST_API_KEY: 'test-key' } })
  const generic = await makeProviders().confirmKakaoParking(candidate, signal, geometry)
  assert.equal(generic.status, 'unlisted')
  assert.equal(calls.mock.callCount(), 1)
  const documented = await makeProviders().confirmKakaoParking(candidate, signal, geometry, registration)
  assert.equal(documented.status, 'verified')
  assert.equal(documented.place.id, '12345')
  assert.equal(geometry.contains(documented.place), false)

  for (const other of [
    { id: '9988', place_url: 'http://place.map.kakao.com/9988' },
    { road_address_name: '경남 합천군 황매산공원길 22' },
    { place_name: '다른 주차장' },
  ]) {
    const original = response
    response = { ...response, ...other }
    assert.equal((await makeProviders().confirmKakaoParking(candidate, signal, geometry, registration)).status, 'unlisted')
    response = original
  }
})
