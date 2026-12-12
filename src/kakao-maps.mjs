import { requestJson } from '../core/data-client.ts'

export const kakaoLocalUrl = 'https://developers.kakao.com/docs/ko/local/dev-guide'
export const kakaoRoutingUrl = 'https://developers.kakaomobility.com/guide/navi-api/directions.html'

const label = value => encodeURIComponent(value).replace(/[()]/g, c => c === '(' ? '%28' : '%29')
const mapPoint = (point, name) => `${label(name)},${point.lat},${point.lng}`
export const kakaoMapLink = (point, name) => `https://map.kakao.com/link/map/${mapPoint(point, name)}`
export const kakaoDriveLink = (origin, destination) =>
  `https://map.kakao.com/link/by/car/${mapPoint(origin, origin.name)}/${mapPoint(destination, destination.name)}`
export const kakaoWalkLink = (origin, destination) =>
  `https://map.kakao.com/link/by/walk/${mapPoint(origin, origin.name)}/${mapPoint(destination, destination.name)}`

const configuredInt = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback
const nonnegative = value => Number.isFinite(value) && value >= 0
const validPoint = (lng, lat) => Number.isFinite(lng) && Number.isFinite(lat) && lng >= 124 && lng <= 132 && lat >= 32 && lat <= 39.5
const decimal = value => typeof value === 'string' && value.trim() ? Number(value) : NaN
const parkingCategory = 'PK6'
const placeDetailUrl = /^https?:\/\/place\.map\.kakao\.com\/(\d+)\/?$/
const parkingCacheLifetimeMs = 120_000
const routeFailures = new Map([[1, 'route-unavailable'], [101, 'road-unreachable'],
  [102, 'road-unreachable'], [103, 'road-unreachable'], [104, 'same-location'], [105, 'road-unreachable'],
  [106, 'road-unreachable'], [107, 'road-unreachable']])

function failure(reason) {
  return Object.assign(new Error(reason), { reason })
}

export function createKakaoMaps(env, clock) {
  const localKey = env.KAKAO_REST_API_KEY?.trim()
  const routeKey = env.KAKAO_MOBILITY_REST_API_KEY?.trim() || localKey
  const timeoutMs = configuredInt(env.LOCATION_SEARCH_TIMEOUT_MS, 8000)
  const dailyBudget = configuredInt(env.LOCATION_SEARCH_DAILY_BUDGET, 500)
  let day = '', calls = 0
  const routes = new Map()
  const parkingLookups = new Map()

  async function request(url, key, signal) {
    signal.throwIfAborted()
    if (!key) throw failure('kakao-key-missing')
    const today = new Date(clock() + 9 * 3_600_000).toISOString().slice(0, 10)
    if (day !== today) { day = today; calls = 0 }
    if (calls >= dailyBudget) throw failure('rate-limit')
    calls++
    try {
      return await requestJson(url, { headers: { Authorization: `KakaoAK ${key}`, Accept: 'application/json' },
        signal, redirect: 'error' }, timeoutMs)
    } catch (error) {
      signal.throwIfAborted()
      if (error.status === 429) throw failure('rate-limit')
      if (error.status === 401 || error.status === 403) throw failure('kakao-auth')
      throw failure('provider-unavailable')
    }
  }

  async function places(query, kind, signal) {
    const url = new URL(`https://dapi.kakao.com/v2/local/search/${kind}.json`)
    url.search = new URLSearchParams({ query, size: '10' }).toString()
    const result = await request(url, localKey, signal)
    if (!Array.isArray(result?.documents)) throw failure('geocoding-unavailable')
    return result.documents.flatMap(item => {
      const lat = decimal(item?.y), lng = decimal(item?.x)
      const name = kind === 'address' ? item?.address_name : item?.place_name
      const address = item?.road_address?.address_name || item?.road_address_name || item?.address_name
      if (typeof name !== 'string' || !name.trim() || !validPoint(lng, lat)) return []
      return [{ name, address: typeof address === 'string' && address ? address : name, lat, lng, kind,
        source: kind === 'address' ? 'Kakao Local Address Search' : 'Kakao Local Keyword Search' }]
    })
  }

  async function parkingLookup(kind, parameters, signal) {
    signal.throwIfAborted()
    const key = `${kind}:${parameters}`
    const cached = parkingLookups.get(key)
    const age = cached ? clock() - cached.at : Infinity
    if (age >= 0 && age < parkingCacheLifetimeMs) return cached.value

    const url = new URL(`https://dapi.kakao.com/v2/local/search/${kind}.json`)
    url.search = parameters.toString()
    const result = await request(url, localKey, signal)
    if (!Array.isArray(result?.documents) || typeof result.meta?.is_end !== 'boolean') throw failure('kakao-parking-response')
    const places = result.documents.flatMap(item => {
      const lat = decimal(item?.y), lng = decimal(item?.x)
      const name = typeof item?.place_name === 'string' && item.place_name.trim()
      const id = typeof item?.id === 'string' && item.id
      if (item?.category_group_code !== parkingCategory || !id || typeof item.place_url !== 'string' ||
          placeDetailUrl.exec(item.place_url)?.[1] !== id ||
          !name || !validPoint(lng, lat)) return []
      return [{ id, name, lat, lng, url: `https://place.map.kakao.com/${id}`,
        ...(kind === 'keyword' && { road_address: typeof item.road_address_name === 'string' ? item.road_address_name : '' }) }]
    })
    const value = { places, complete: result.meta.is_end && places.length === result.documents.length }
    if (parkingLookups.size >= 64) parkingLookups.delete(parkingLookups.keys().next().value)
    parkingLookups.set(key, { at: clock(), value })
    return value
  }

  function parkingPlaces({ west, south, east, north }, signal) {
    return parkingLookup('category', new URLSearchParams({ category_group_code: parkingCategory,
      rect: `${west},${south},${east},${north}`, size: '15' }), signal)
  }

  function parkingPlacesByName(query, signal) {
    return parkingLookup('keyword', new URLSearchParams({ category_group_code: parkingCategory, query, size: '15' }), signal)
  }

  async function observationViewpoints({ west, south, east, north }, signal) {
    const url = new URL('https://dapi.kakao.com/v2/local/search/keyword.json')
    url.search = new URLSearchParams({ query: '전망대', category_group_code: 'AT4',
      rect: `${west},${south},${east},${north}`, size: '15' }).toString()
    const result = await request(url, localKey, AbortSignal.any([signal, AbortSignal.timeout(3_500)]))
    if (!Array.isArray(result?.documents) || typeof result.meta?.is_end !== 'boolean') {
      throw failure('kakao-viewpoint-response')
    }
    const places = result.documents.flatMap(item => {
      const lat = decimal(item?.y), lng = decimal(item?.x)
      const name = typeof item?.place_name === 'string' && item.place_name.trim()
      const id = item?.id
      if (item?.category_group_code !== 'AT4' || typeof item.category_name !== 'string' || !item.category_name.endsWith('> 전망대') ||
          typeof id !== 'string' || typeof item.place_url !== 'string' || placeDetailUrl.exec(item.place_url)?.[1] !== id ||
          !name || name === '전망대' || !validPoint(lng, lat) || lng < west || lng > east || lat < south || lat > north) return []
      return [{ name, lat, lng }]
    })
    return { places, complete: result.meta.is_end }
  }

  async function drive(origin, destination, signal, fastest) {
    signal.throwIfAborted()
    const priority = fastest ? 'TIME' : 'RECOMMEND'
    const from = `${origin.lng},${origin.lat}`, to = `${destination.lng},${destination.lat}`
    const cacheKey = `${from}|${to}|${priority}`
    const cached = routes.get(cacheKey)
    const age = cached ? clock() - cached.at : Infinity
    if (age >= 0 && age < 120_000) return cached.value

    const url = new URL('https://apis-navi.kakaomobility.com/v1/directions')
    // Check the path's actual road endpoint before attempting the parking-to-observation walk.
    url.search = new URLSearchParams({ origin: from, destination: to, priority,
      avoid: 'ferries', summary: fastest ? 'false' : 'true' }).toString()
    const result = await request(url, routeKey, signal)
    const route = result?.routes?.[0]
    const { distance, duration } = route?.summary ?? {}
    if (route?.result_code !== 0) throw Object.assign(failure(routeFailures.get(route?.result_code) ?? 'directions-response'),
      { routeResultCode: route?.result_code })
    if (!nonnegative(distance) || !nonnegative(duration)) throw failure('directions-response')

    const lastRoad = route.sections?.at?.(-1)?.roads?.at?.(-1)
    const path = lastRoad?.vertexes
    const [lng, lat] = Array.isArray(path) && path.length >= 4 && path.length % 2 === 0 ? path.slice(-2) : []
    const at = clock()
    const value = { distance, duration, priority,
      endpoint: validPoint(lng, lat) ? { lng, lat } : null,
      retrievedAt: new Date(at).toISOString(), requestId: typeof result.trans_id === 'string' ? result.trans_id : null }
    if (routes.size >= 64) routes.delete(routes.keys().next().value)
    routes.set(cacheKey, { at, value })
    return value
  }

  return { places, parkingPlaces, parkingPlacesByName, ...(localKey && { observationViewpoints }), drive }
}
