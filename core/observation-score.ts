import { observationNow } from './live-clock.ts'
// Product policy for faint-star observing, not an empirically calibrated
// probability, Bortle class, or a measurement of ground-level sky brightness.
export const scorePolicy = {
  version: '2026-10-v3', minimumInputCoverage: 60,
  darkRadiance: 0.2, brightRadiance: 5, fullVisibilityMeters: 20_000,
  surroundingSamples: 12, nearPeakWeight: 0.5, outerPeakWeight: 0.2,
  minimumObservations: 3, maximumLightAgeDays: 365, lightAgeWarningDays: 120,
} as const
export const scoreWeights = {
  nightlight: 0.46, cloud: 0.22, moon: 0.10,
  precipitationProbability: 0.06, visibility: 0.06, pm25: 0.05, pm10: 0.05,
} as const
export type ScoreLight = {
  radiance: number; observations: number; period: string; measuredAt: number; fallback: boolean
  localRadiance: number; neighborhoodSamples: number
  localSpatialRange?: {low: number; high: number}; retrievedAt?: string; baselineRadiance?: number; strongestSurrounding?: { direction: string; distanceKm: number; radiance: number }
}
type Weather = { status: string; time: string; weather?: {
  cloudCover: number | null; precipitationProbability: number | null; visibility: number | null
  precipitation: number | null; weatherCode: number | null
} }
type Air = { status: string; time: string; pm25?: number | null; pm10?: number | null }
type Moon = { status: string; time: string; illumination?: number; altitude?: number; sunAltitude?: number }
type Light = Partial<ScoreLight> & { status: string }
export type ObservationScore = {
  total: number; coverage: number; dataUsable: boolean
  components: { label: string; input: string; points: number; maximum: number }[]
  base: number; limits: { reason: string; maximum: number }[]; limitations: string[]; notes: string[]
}
const clamp = (n: number, min = 0, max = 100) => Math.max(min, Math.min(max, n))
const inRange = (n: unknown, min = 0, max = Infinity): n is number => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
export function nightlightQuality(radiance: number): number {
  return 100 * clamp(1 - Math.log(Math.max(radiance, scorePolicy.darkRadiance) / scorePolicy.darkRadiance) /
    Math.log(scorePolicy.brightRadiance / scorePolicy.darkRadiance), 0, 1)
}

// Reuse the existing dark and bright reference levels, but preserve differences
// above the bright reference instead of clipping them to zero.
export function relativeObservationQuality(score: ObservationScore | null, light: ScoreLight | null): number | null {
  if (!score?.dataUsable || !light) return null
  const otherPoints = score.components.slice(1).reduce((sum, component) => sum + component.points, 0)
  const ratio = Math.max(1, light.radiance / scorePolicy.darkRadiance)
  const scale = Math.log(scorePolicy.brightRadiance / scorePolicy.darkRadiance)
  const darkness = 100 / (1 + Math.log(ratio) / scale)
  return clamp(otherPoints + scoreWeights.nightlight * darkness)
}
export function lightLimitations(light: Partial<ScoreLight>, now = observationNow()): string[] {
  const reasons: string[] = []
  if (!inRange(light.observations, scorePolicy.minimumObservations)) reasons.push('구름 없는 위성 관측 횟수 부족')
  const ageDays = typeof light.measuredAt === 'number' ? (now - light.measuredAt) / 86400_000 : NaN
  if (!Number.isFinite(ageDays) || ageDays < 0) reasons.push('야간광 자료 시점 확인 불가')
  else if (ageDays > scorePolicy.maximumLightAgeDays) reasons.push(`야간광 자료 ${Math.floor(ageDays)}일 경과 · 최신성 기준 초과`)
  if (light.fallback) reasons.push('이전 제공 월 보완 자료')
  if (light.neighborhoodSamples !== scorePolicy.surroundingSamples) reasons.push('주변 2·10 km 야간광 표본 부족')
  return reasons
}
export function calculateObservationScore(
  weather: Weather | null, air: Air | null, moon: Moon | null, light: Light | null, now = observationNow(),
): ObservationScore | null {
  if (light?.status !== 'ready' || !inRange(light.radiance)) return null
  const time = moon?.status === 'ready' ? moon.time : weather?.status === 'ready' ? weather.time : air?.status === 'ready' ? air.time : null
  const factors: { key: keyof typeof scoreWeights; label: string; input: string; quality: number }[] = []
  const limits: ObservationScore['limits'] = [], limitations = lightLimitations(light, now)
  const add = (key: keyof typeof scoreWeights, label: string, input: string, quality: number) => factors.push({ key, label, input, quality: clamp(quality) })
  const cap = (reason: string, maximum: number) => limits.push({ reason, maximum: clamp(maximum) })
  const darkness = nightlightQuality(light.radiance)
  add('nightlight', '위성 야간광·주변 광량', `${light.period ?? '월 확인 불가'} · 보수적 광량 ${light.radiance.toFixed(2)} nW/cm²/sr`, darkness)
  cap('인공조명 밝기', darkness)
  let extraWeatherUsable = false
  if (weather?.status === 'ready' && weather.time === time && weather.weather) {
    const w = weather.weather
    if (inRange(w.cloudCover, 0, 100)) { add('cloud', '구름량', `${w.cloudCover}%`, 100 - w.cloudCover); cap('구름량', 100 - w.cloudCover) }
    if (inRange(w.precipitationProbability, 0, 100)) {
      add('precipitationProbability', '강수 확률', `${w.precipitationProbability}%`, 100 - w.precipitationProbability)
      cap('강수 가능성', 100 - w.precipitationProbability)
    }
    if (inRange(w.visibility)) {
      const quality = clamp(w.visibility / scorePolicy.fullVisibilityMeters * 100)
      add('visibility', '시정', `${(w.visibility / 1000).toFixed(1)} km`, quality); cap('시정', quality)
    }
    const codes = [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99]
    extraWeatherUsable = inRange(w.precipitation) && w.weatherCode !== null && codes.includes(w.weatherCode)
    if (inRange(w.precipitation) && w.precipitation >= 0.1) cap('강수량 예보', 20)
    if (w.weatherCode === 45 || w.weatherCode === 48) cap('안개 예보', 30)
    else if (w.weatherCode !== null && codes.includes(w.weatherCode) && w.weatherCode >= 51) cap('비·눈·뇌우 예보', 20)
  }
  if (air?.status === 'ready' && air.time === time) {
    if (inRange(air.pm25)) add('pm25', 'PM2.5', `${air.pm25.toFixed(1)} μg/m³`, 100 * (1 - clamp(air.pm25 / 75, 0, 1)))
    if (inRange(air.pm10)) add('pm10', 'PM10', `${air.pm10.toFixed(1)} μg/m³`, 100 * (1 - clamp(air.pm10 / 150, 0, 1)))
  }
  let sunUsable = false
  if (moon?.status === 'ready' && moon.time === time) {
    if (inRange(moon.illumination, 0, 100) && inRange(moon.altitude, -90, 90)) {
      const altitudeFactor = moon.altitude > 0 ? Math.max(0.25, Math.sin(moon.altitude * Math.PI / 180)) : 0
      const quality = 100 - moon.illumination * altitudeFactor * 0.8
      add('moon', '달빛', `조명 ${moon.illumination.toFixed(0)}% · 고도 ${moon.altitude.toFixed(0)}°`, quality); cap('달빛', quality)
    }
    sunUsable = inRange(moon.sunAltitude, -90, 90)
    if (sunUsable) cap('해가 진 뒤 남은 밝기', clamp((-moon.sunAltitude! - 6) / 12, 0, 1) * 100)
  }
  const availableWeight = factors.reduce((sum, factor) => sum + scoreWeights[factor.key], 0)
  const coverage = Math.round(availableWeight * 100)
  if (coverage < scorePolicy.minimumInputCoverage) return null
  if (factors.length !== Object.keys(scoreWeights).length) limitations.push('선택 시각 입력 일부 누락·범위 오류')
  if (!extraWeatherUsable) limitations.push('강수량·현재 날씨 코드 예보 부족')
  if (!sunUsable) limitations.push('태양 고도 계산 부족')
  const dataUsable = limitations.length === 0
  // Data eligibility is distinct from physical-condition scoring. A high
  // reference score with inadequate inputs is never an eligible recommendation.
  const ageDays = typeof light.measuredAt === 'number' ? (now - light.measuredAt) / 86400_000 : NaN
  const notes = Number.isFinite(ageDays) && ageDays > scorePolicy.lightAgeWarningDays
    ? [`야간광 자료 ${Math.floor(ageDays)}일 경과 · 최근 조명 변화는 반영되지 않을 수 있습니다`] : []
  const components = factors.map(f => ({ label: f.label, input: f.input,
    maximum: scoreWeights[f.key] / availableWeight * 100,
    points: f.quality * scoreWeights[f.key] / availableWeight }))
  const base = components.reduce((sum, c) => sum + c.points, 0)
  return { total: Math.floor(clamp(Math.min(base, ...limits.map(l => l.maximum)) + 1e-8)), coverage, dataUsable,
    base, components, limits: limits.filter(l => l.maximum < base), limitations, notes }
}
