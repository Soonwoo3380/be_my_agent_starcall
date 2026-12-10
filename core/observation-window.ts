import { observationNow } from './live-clock.ts'
import * as Astronomy from 'astronomy-engine'
import { calculateObservationScore } from './observation-score.ts'
import type { ScoreLight } from './observation-score.ts'

export type ObservationTarget = { apiTime: string; displayTime: string }
export type GoldenTimePlan = {
  start: ObservationTarget; end: ObservationTarget; target: ObservationTarget
  evaluatedAt: number; score: number; summary: string; departureAt: number | null; driveSeconds: number | null
}
export type NightWeather = { time: string[]; [key: string]: (number | null)[] | string[] | undefined }
export type NightAir = { time: string[]; pm2_5?: (number | null)[]; pm10?: (number | null)[] }
const hourMs = 3600_000, offsetMs = 9 * hourMs
const kstFormatter = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
export const preparationMinutes = 20
export const forecastPlanLifetimeMs = 10 * 60_000
export const targetInstant = (target: ObservationTarget) => Date.parse(`${target.apiTime}:00+09:00`)
export function planIsExpired(plan: GoldenTimePlan | undefined | null, now: number): boolean {
  return !!plan && (now - plan.evaluatedAt > forecastPlanLifetimeMs || (plan.departureAt !== null ? plan.departureAt < now : targetInstant(plan.start) < now))
}
export function targetAt(instant: number): ObservationTarget {
  const local = new Date(instant + offsetMs).toISOString().slice(0, 16)
  return { apiTime: local, displayTime: kstFormatter.format(instant) }
}
// At 00–06h keep the ongoing night; after 06h consider the coming night.
export function observingNightTargets(now = observationNow()): ObservationTarget[] {
  const local = new Date(now + offsetMs)
  const nightDay = local.getUTCHours() < 6 ? local.getUTCDate() - 1 : local.getUTCDate()
  const start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), nightDay, 18) - offsetMs
  return Array.from({ length: 13 }, (_, i) => targetAt(start + i * hourMs))
}
export function initialNightTarget(now = observationNow()): ObservationTarget {
  return observingNightTargets(now).find(t => targetInstant(t) >= now + preparationMinutes * 60_000)
    ?? targetAt(now)
}
export function moonConditionAt(lat: number, lng: number, target: ObservationTarget, instantMs = targetInstant(target)) {
  const instant = new Date(instantMs)
  if (!Number.isFinite(instant.getTime())) throw new Error('Invalid observing time')
  const observer = new Astronomy.Observer(lat, lng, 0)
  const illumination = Astronomy.Illumination(Astronomy.Body.Moon, instant).phase_fraction * 100
  const moon = Astronomy.Equator(Astronomy.Body.Moon, instant, observer, true, true)
  const altitude = Astronomy.Horizon(instant, observer, moon.ra, moon.dec, 'normal').altitude
  const sun = Astronomy.Equator(Astronomy.Body.Sun, instant, observer, true, true)
  const sunAltitude = Astronomy.Horizon(instant, observer, sun.ra, sun.dec, 'normal').altitude
  if (![illumination, altitude, sunAltitude].every(Number.isFinite)) throw new Error('Invalid sky calculation')
  return { status: 'ready' as const, time: target.displayTime, illumination, altitude, aboveHorizon: altitude > 0, sunAltitude }
}
const at = (values: (number | null)[] | string[] | undefined, index: number): number | null => {
  const v = values?.[index]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function hourlyBounds(time: number) {
  const lower = Math.floor(time / hourMs) * hourMs
  const fraction = (time - lower) / hourMs
  return { from: targetAt(lower).apiTime, to: targetAt(fraction ? lower + hourMs : lower).apiTime, fraction }
}

function hourlyFields(data: NightWeather | NightAir | null, { from, to, fraction }: ReturnType<typeof hourlyBounds>) {
  const first = data?.time.indexOf(from) ?? -1
  const last = data?.time.indexOf(to) ?? -1
  return (key: string, interval = false) => {
    const values = (data as NightWeather | null)?.[key]
    const a = at(values, first)
    const b = at(values, last)
    if (interval) return b
    return a === null || b === null ? null : a + (b - a) * fraction
  }
}

export function attireForecastAt(time: number, weather: NightWeather | null) {
  const field = hourlyFields(weather, hourlyBounds(time))
  return { temperature: field('temperature_2m'), apparentTemperature: field('apparent_temperature'),
    windSpeed: field('wind_speed_10m') }
}

// Instantaneous fields interpolate between delivered hourly samples. The rain
// fields describe the preceding hour, so an in-hour arrival uses the next row.
export function arrivalForecast(time: number, weather: NightWeather | null, air: NightAir | null) {
  const bounds = hourlyBounds(time)
  const { from, to } = bounds
  const target = targetAt(time)
  const field = hourlyFields(weather, bounds)
  const particle = hourlyFields(air, bounds)
  const timeLabel = target.displayTime
  const fromCode = at(weather?.weather_code, weather?.time.indexOf(from) ?? -1)
  const toCode = at(weather?.weather_code, weather?.time.indexOf(to) ?? -1)
  // Precipitation codes describe the containing hour. An endpoint fog code
  // is retained as a conservative signal between instantaneous samples.
  const weatherCode = toCode === null || fromCode === null ? null : toCode >= 51 ? toCode :
    [fromCode, toCode].find(code => code === 45 || code === 48) ?? toCode
  return {
    from, to, target,
    weather: { status: 'ready', time: timeLabel, weather: {
      cloudCover: field('cloud_cover'), visibility: field('visibility'),
      precipitationProbability: field('precipitation_probability', true),
      precipitation: field('precipitation', true), weatherCode,
    } },
    air: { status: 'ready', time: timeLabel, pm25: particle('pm2_5'), pm10: particle('pm10') },
  }
}
export function observationSnapshotAt(
  point: { lat: number; lng: number }, target: ObservationTarget,
  weather: NightWeather | null, air: NightAir | null, light: ScoreLight | null, instantMs?: number,
) {
  const wi = weather?.time.indexOf(target.apiTime) ?? -1, ai = air?.time.indexOf(target.apiTime) ?? -1
  const weatherData = weather && wi >= 0 ? { status: 'ready' as const, time: target.displayTime, weather: {
    cloudCover: at(weather.cloud_cover, wi), weatherCode: at(weather.weather_code, wi),
    precipitationProbability: at(weather.precipitation_probability, wi), precipitation: at(weather.precipitation, wi),
    visibility: at(weather.visibility, wi), temperature: at(weather.temperature_2m, wi),
    apparentTemperature: at(weather.apparent_temperature, wi), humidity: at(weather.relative_humidity_2m, wi),
    windSpeed: at(weather.wind_speed_10m, wi), windGusts: at(weather.wind_gusts_10m, wi),
  } } : { status: 'unavailable' as const, time: target.displayTime }
  const airData = air && ai >= 0 ? { status: 'ready' as const, time: target.displayTime,
    pm25: at(air.pm2_5, ai), pm10: at(air.pm10, ai) } : { status: 'unavailable' as const, time: target.displayTime }
  return { weather: weatherData, air: airData, moon: moonConditionAt(point.lat, point.lng, target, instantMs),
    nightlight: light ? { status: 'ready' as const, ...light } : { status: 'unavailable' as const } }
}
export type ObservingSnapshot = ReturnType<typeof observationSnapshotAt>
export function findGoldenTime(
  point: { lat: number; lng: number }, weather: NightWeather | null, air: NightAir | null, light: ScoreLight | null,
  now = observationNow(), driveSeconds: number | null = null, nightOffset = 0,
): { plan: GoldenTimePlan | null; snapshot: ObservingSnapshot | null; reason: 'data' | 'night-ended' | 'travel' | null } {
  const targets = observingNightTargets(now + nightOffset * 24 * hourMs)
  const earliest = now + preparationMinutes * 60_000 + Math.max(0, driveSeconds ?? 0) * 1000
  const possible = targets.slice(0, -1).filter(t => targetInstant(t) >= earliest)
  if (!possible.length) return { plan: null, snapshot: null, reason: driveSeconds === null ? 'night-ended' : 'travel' }
  const rows = targets.map(target => {
    const snapshot = observationSnapshotAt(point, target, weather, air, light)
    const score = calculateObservationScore(snapshot.weather, snapshot.air, snapshot.moon, snapshot.nightlight, now)
    return { target, snapshot, score }
  })
  let best: { plan: GoldenTimePlan; snapshot: ObservingSnapshot } | null = null
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1]
    if (targetInstant(a.target) < earliest || a.snapshot.moon.sunAltitude > -18 || b.snapshot.moon.sunAltitude > -18 ||
      !a.score?.dataUsable || !b.score?.dataUsable) continue
    const score = Math.min(a.score.total, b.score.total)
    if (best && best.plan.score >= score) continue
    // Show the lower endpoint's inputs in details/heatmap: same score everywhere.
    const reference = a.score.total <= b.score.total ? a : b
    const w = reference.snapshot.weather
    const summary = w.status === 'ready' ? `구름 ${w.weather.cloudCover}% · 강수 확률 ${w.weather.precipitationProbability}% · 달 ${reference.snapshot.moon.aboveHorizon ? '지평선 위' : '지평선 아래'}` : ''
    best = { plan: { start: a.target, end: b.target, target: reference.target, evaluatedAt: now, score, summary,
      departureAt: driveSeconds === null ? null : targetInstant(a.target) - driveSeconds * 1000 - preparationMinutes * 60_000,
      driveSeconds }, snapshot: reference.snapshot }
  }
  if (best) return { ...best, reason: null }
  const first = rows.find(r => targetInstant(r.target) >= earliest)
  const hasCompleteDarkPair = rows.some((r, i) => i < rows.length - 1 && r.score?.dataUsable && rows[i + 1].score?.dataUsable && r.snapshot.moon.sunAltitude <= -18 && rows[i + 1].snapshot.moon.sunAltitude <= -18)
  return { plan: null, snapshot: first?.snapshot ?? null, reason: hasCompleteDarkPair ? (driveSeconds === null ? 'night-ended' : 'travel') : 'data' }
}

export function formatWindow(plan: GoldenTimePlan): string {
  return `${plan.start.displayTime} – ${plan.start.apiTime.slice(0, 10) === plan.end.apiTime.slice(0, 10) ? plan.end.apiTime.slice(11, 16) : plan.end.displayTime}`
}


export type NightForecast = ReturnType<typeof findGoldenTime> & { label: string; dateKey: string; evaluatedAt: number }
export function threeNightForecast(
  point: { lat: number; lng: number }, weather: NightWeather | null, air: NightAir | null, light: ScoreLight | null,
  now = observationNow(), driveSeconds: number | null = null, fetchedAt = now,
): NightForecast[] {
  const today = targetAt(now).apiTime.slice(0, 10)
  const tomorrow = targetAt(now + 24 * hourMs).apiTime.slice(0, 10)
  return [0, 1, 2].map(offset => {
    const dateKey = observingNightTargets(now + offset * 24 * hourMs)[0].apiTime.slice(0, 10)
    const label = dateKey < today ? '지금 남은 밤' : dateKey === today ? '오늘 밤' : dateKey === tomorrow ? '내일 밤' : '모레 밤'
    const result = findGoldenTime(point, weather, air, light, now, driveSeconds, offset)
    const evaluatedAt = Math.min(now, fetchedAt)
    return { ...result, plan: result.plan ? { ...result.plan, evaluatedAt } : null, dateKey, label, evaluatedAt }
  })
}
