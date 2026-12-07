import { scorePolicy } from './observation-score.ts'
import type { ScoreLight } from './observation-score.ts'

// Public-provider calls have a deadline that includes reading the response body.
export const providers = {
  weather: 'https://api.open-meteo.com/v1/forecast',
  air: 'https://air-quality-api.open-meteo.com/v1/air-quality',
  nightlight: 'https://di-lawimagery1.img.arcgis.com/arcgis/rest/services/NighttimeLightsMDNB/ImageServer',
}

export function providerUrl(endpoint: string): URL {
  return new URL(endpoint)
}

export class DataRequestError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message); this.name = 'DataRequestError'; this.status = status; this.code = code
  }
}

export async function requestJson<T>(url: string | URL, init: RequestInit = {}, timeoutMs = 10_000): Promise<T> {
  const controller = new AbortController()
  const parent = init.signal
  parent?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: () => void = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => { controller.abort(parent?.reason); reject(parent?.reason ?? new DOMException('Aborted', 'AbortError')) }
    parent?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('자료 서버 응답 시간이 초과되었습니다'))
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(url, { ...init, signal: controller.signal })
        if (!response.ok) {
          throw new DataRequestError(response.status, 'request-failed', `자료 요청 실패 (${response.status})`)
        }
        return await response.json() as T
      })(),
      interrupted,
    ])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', abort)
  }
}

export async function mapLimited<T, R>(items: T[], work: (item: T, index: number) => Promise<R>, concurrency = 3): Promise<R[]> {
  const results: R[] = Array(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await work(items[index], index)
    }
  }))
  return results
}

export function locationResponses(value: unknown, count: number): unknown[] {
  const values = Array.isArray(value) ? value : count === 1 ? [value] : []
  if (values.length !== count) throw new Error('자료 응답의 위치 개수가 요청과 다릅니다')
  return values
}

type MonthlyRaster = { end_date: number; year: number; month: number }
export type LightSample = ScoreLight
type SampleResponse = { error?: { message?: string }; samples?: { value?: string | number | null; location?: { x?: number; y?: number } }[] }
const rawRadiance = JSON.stringify({ rasterFunction: 'Average Monthly Radiance (Raw Values)' })
let monthlyCache: { at: number; rasters: MonthlyRaster[] } | null = null
const lightCache = new Map<string, { at: number; value: LightSample }>()
const lightCacheLifetimeMs = 10 * 60 * 1000

async function monthlyRasters(signal: AbortSignal): Promise<MonthlyRaster[]> {
  if (monthlyCache && Date.now() - monthlyCache.at < 3600_000) return monthlyCache.rasters
  const url = providerUrl(`${providers.nightlight}/query`)
  url.search = new URLSearchParams({ f: 'json', where: 'Category = 1', outFields: 'year,month,end_date', returnGeometry: 'false', orderByFields: 'end_date DESC', resultRecordCount: '3' }).toString()
  const data = await requestJson<{ features?: { attributes?: MonthlyRaster }[] }>(url, { signal })
  const rasters = (data.features ?? []).flatMap(item => {
    const raster = item.attributes
    return raster && Number.isFinite(raster.end_date) && raster.year >= 2012 && raster.month >= 1 && raster.month <= 12 ? [raster] : []
  }).sort((a, b) => b.end_date - a.end_date).slice(0, 3)
  if (!rasters.length) throw new Error('월간 위성 자료 목록을 가져오지 못했습니다')
  monthlyCache = { at: Date.now(), rasters }
  return rasters
}

type Point = { lat: number; lng: number }
type Pixel = { radiance: number; observations: number }
type PixelRequest = { point: Point; index: number; slot: number }
const keyOf = (point: Point) => `${point.lat},${point.lng}`
// The proxy combines a local average with distance-weighted directional peaks.
const directions = ['북', '북동', '동', '남동', '남', '남서', '서', '북서']
const offsets = [0, 2, 4, 6].map(i => ({ angle: i * Math.PI / 4, direction: directions[i], distanceKm: 2 }))
    .concat(directions.map((direction, i) => ({ angle: i * Math.PI / 4, direction, distanceKm: 10 })))
const around = (point: Point) => [point, ...offsets.map(o => ({
    lat: point.lat + Math.cos(o.angle) * o.distanceKm / 111.32,
    lng: point.lng + Math.sin(o.angle) * o.distanceKm / (111.32 * Math.cos(point.lat * Math.PI / 180)),
  }))]

async function fetchPixels(missing: PixelRequest[], raster: MonthlyRaster, signal: AbortSignal) {
  const values = new Map<string, Pixel>()
  const failed = new Set<number>()
  const batches = Array.from({ length: Math.ceil(missing.length / 40) }, (_, index) => missing.slice(index * 40, index * 40 + 40))
  await mapLimited(batches, async batch => {
    try {
      const url = providerUrl(`${providers.nightlight}/getSamples`)
      url.search = new URLSearchParams({
        f: 'json', geometryType: 'esriGeometryMultipoint',
        geometry: JSON.stringify({ points: batch.map(({ point }) => [point.lng, point.lat]), spatialReference: { wkid: 4326 } }),
        time: String(raster.end_date), outSR: '4326', returnFirstValueOnly: 'true', renderingRule: rawRadiance,
      }).toString()
      const data = await requestJson<SampleResponse>(url, { signal }, 7000)
      if (data.error || !data.samples) throw new Error(data.error?.message || '위성 표본 자료 없음')
      for (const sample of data.samples) {
        const x = sample.location?.x, y = sample.location?.y
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue
        const matches = batch.filter(({ point }) => Math.abs(point.lng - x!) < 0.00001 && Math.abs(point.lat - y!) < 0.00001)
        const bands = String(sample.value ?? '').trim().split(/[\s,]+/)
        const radiance = bands[0] ? Number(bands[0]) : NaN
        const observations = bands[1] ? Number(bands[1]) : NaN
        if (Number.isFinite(radiance) && Number.isInteger(observations) && observations >= 0) {
          for (const match of matches) values.set(`${match.index}:${match.slot}`, { radiance, observations })
        }
      }
    } catch (error) {
      if (signal.aborted) throw error
      for (const { index } of batch) failed.add(index)
    }
  })
  return { values, failed }
}

function summarize(centre: Pixel, values: Map<string, Pixel>, index: number, raster: MonthlyRaster, fallback: boolean): LightSample {
  const neighbors = offsets.flatMap((offset, i) => {
    const value = values.get(`${index}:${i + 1}`)
    return value && value.radiance >= 0 && value.observations >= scorePolicy.minimumObservations ? [{ ...value, ...offset }] : []
  })
  const near = neighbors.filter(n => n.distanceKm === 2)
  const baseline = Math.max(centre.radiance, near.length === 4 ? near.reduce((sum, n) => sum + n.radiance, 0) / 4 : centre.radiance)
  const peak = neighbors.reduce((best, n) => Math.max(best, n.radiance *
    (n.distanceKm === 2 ? scorePolicy.nearPeakWeight : scorePolicy.outerPeakWeight)), baseline)
  const strongest = [...neighbors].sort((a, b) => b.radiance - a.radiance)[0]
  const localSamples = [centre.radiance, ...near.map(n => n.radiance)]
  return { radiance: peak, localSpatialRange: near.length === 4 ?
    { low: Math.min(...localSamples), high: Math.max(...localSamples) } : undefined, baselineRadiance: baseline, localRadiance: centre.radiance,
    strongestSurrounding: strongest ? { direction: strongest.direction, distanceKm: strongest.distanceKm, radiance: strongest.radiance } : undefined,
    observations: centre.observations, neighborhoodSamples: neighbors.length, measuredAt: raster.end_date,
    period: `${raster.year}년 ${raster.month}월`, retrievedAt: new Date(Date.now()).toISOString(), fallback }
}

type Screen = { status: 'available' | 'no_valid_data' | 'provider_unavailable'; value: LightSample | null;
  reason?: string; centreObservations?: number }
const screenCache = new Map<string, { at: number; result: Screen }>()
export async function readLatestNightlights(points: Point[], signal: AbortSignal, now = Date.now()) {
  signal.throwIfAborted()
  if (!points.length) return []
  const [raster] = await monthlyRasters(signal)
  const source = { year: raster.year, month: raster.month, periodEnd: new Date(raster.end_date).toISOString() }
  const missing: PixelRequest[] = []
  const result = points.map((point, index) => {
    const entry = screenCache.get(`${raster.end_date}:${keyOf(point)}`)
    if (entry && now - entry.at < lightCacheLifetimeMs) return entry.result
    missing.push({ point, slot: 0, index })
    return null
  })
  const age = now - raster.end_date
  if (age < 0 || age > scorePolicy.maximumLightAgeDays * 86400_000) {
    return points.map(() => ({ status: 'no_valid_data' as const, value: null, reason: 'measurement_outside_valid_age', source }))
  }
  const { values: centres, failed } = await fetchPixels(missing, raster, signal)
  const neighbors: PixelRequest[] = []
  for (const { point, index } of missing) {
    const centre = centres.get(`${index}:0`)
    if (!centre || centre.radiance < 0 || centre.observations < scorePolicy.minimumObservations) {
      const unavailable = failed.has(index)
      result[index] = { status: unavailable ? 'provider_unavailable' : 'no_valid_data', value: null,
        reason: unavailable ? 'centre_request_failed' : centre && centre.observations < scorePolicy.minimumObservations ?
          'centre_observations_low' : 'centre_pixel_invalid', centreObservations: centre?.observations }
    } else {
      around(point).slice(1).forEach((samplePoint, i) => neighbors.push({ point: samplePoint, index, slot: i + 1 }))
    }
  }
  const rings = await fetchPixels(neighbors, raster, signal)
  for (const { point, index } of missing) {
    if (!result[index]) {
      const value = summarize(centres.get(`${index}:0`)!, rings.values, index, raster, false)
      result[index] = value.neighborhoodSamples === scorePolicy.surroundingSamples ? { status: 'available', value } :
        { status: rings.failed.has(index) ? 'provider_unavailable' : 'no_valid_data', value,
          reason: rings.failed.has(index) ? 'neighborhood_request_failed' : 'neighborhood_coverage_low' }
    }
    const row = result[index]!
    if (row.status !== 'provider_unavailable') {
      screenCache.set(`${raster.end_date}:${keyOf(point)}`, { at: now, result: row })
    }
  }
  while (screenCache.size > 1500) screenCache.delete(screenCache.keys().next().value!)
  return result.map(row => ({ ...row!, source }))
}

// Retrying an older *measured month* is explicit provenance, never a fabricated
// neighbouring pixel. Missing data stays null; zero radiance remains valid.
export async function loadNightlights(points: { lat: number; lng: number }[], signal: AbortSignal): Promise<(LightSample | null)[]> {
  signal.throwIfAborted()
  const now = Date.now()
  const result = points.map(point => {
    const entry = lightCache.get(keyOf(point))
    return entry && now - entry.at < lightCacheLifetimeMs ? entry.value : null
  })
  if (!points.length) return result
  if (result.every(Boolean)) return result
  const rasters = await monthlyRasters(signal)
  for (const [monthIndex, raster] of rasters.entries()) {
    signal.throwIfAborted()
    const missing = points.flatMap((point, index) => result[index] === null
      ? around(point).map((samplePoint, slot) => ({ point: samplePoint, index, slot })) : [])
    if (!missing.length) break
    const { values } = await fetchPixels(missing, raster, signal)
    for (let index = 0; index < points.length; index++) {
      if (result[index]) continue
      const centre = values.get(`${index}:0`)
      if (!centre || centre.observations === 0 || centre.radiance < 0) continue
      result[index] = summarize(centre, values, index, raster, monthIndex > 0)

    }
  }
  for (const [index, value] of result.entries()) {
    if (value) lightCache.set(keyOf(points[index]), { at: now, value })
  }
  // Bound the session cache; source inputs are never written to local storage.
  while (lightCache.size > 1500) lightCache.delete(lightCache.keys().next().value!)
  return result
}
