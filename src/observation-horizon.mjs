export const baseForecastDays = 4
export const extendedForecastDays = 7
export const recheckForecastDays = 14
export const weatherFields = {
  cloud_cover: '%', weather_code: 'wmo code', precipitation_probability: '%',
  precipitation: 'mm', visibility: 'm',
}
export const attireWeatherFields = {
  temperature_2m: '°C', apparent_temperature: '°C', wind_speed_10m: 'km/h',
}

const hourMs = 3_600_000
const dayMs = 24 * hourMs
const koreaOffset = 9 * hourMs
const requiredWeather = Object.keys(weatherFields)

export function forecastLimitKst(now, forecastDays) {
  const midnightKst = Math.floor((now + koreaOffset) / dayMs) * dayMs - koreaOffset
  // Open-Meteo ends the final day's hourly series at 23:00 KST.
  return midnightKst + forecastDays * dayMs - hourMs
}

export function observationForecastWindow(now, start, exact, observeUntil) {
  const baseLimit = forecastLimitKst(now, baseForecastDays)
  const extensionLimit = forecastLimitKst(now, extendedForecastDays)
  const explicitEnd = exact ?? observeUntil
  const initialDays = Math.max(start, explicitEnd ?? start) > baseLimit ? extendedForecastDays : baseForecastDays
  return {
    requestedEnd: explicitEnd ?? extensionLimit,
    initialDays,
    extensionLimit,
  }
}

export function usableWeatherCoverage(row) {
  const ranges = completeWeatherRanges(row)
  return ranges.length ? { start: ranges[0].start, end: ranges.at(-1).end } : null
}

export function completeWeatherRanges(row) {
  const weather = row?.weather?.value
  if (!Array.isArray(weather?.time)) return []
  const complete = new Set()
  weather.time.forEach((time, i) => {
    if (!requiredWeather.every(key => Number.isFinite(weather[key]?.[i]))) return
    const at = Date.parse(time + '+09:00')
    if (!Number.isFinite(at)) return
    complete.add(at)
  })
  const ranges = []
  for (const at of [...complete].sort((a, b) => a - b)) {
    const previous = ranges.at(-1)
    if (previous && previous.end + hourMs === at) previous.end = at
    else ranges.push({ start: at, end: at })
  }
  return ranges
}

// Reuse only missing samples from the same request's 4-day lookup. A finite
// value in the 7-day refresh always wins, including explicit adverse weather.
export function restoreBaseWeather(refreshed, earlier) {
  const base = earlier?.weather?.value
  if (!base?.time?.length) return refreshed
  const extended = refreshed?.weather?.value
  const time = [...new Set([...base.time, ...(extended?.time ?? [])])].sort()
  const indices = rows => new Map(rows?.time?.map((at, i) => [at, i]))
  const baseIndex = indices(base)
  const extendedIndex = indices(extended)
  let restored = false
  const value = { ...extended, time }
  for (const field of requiredWeather) {
    value[field] = time.map(at => {
      const latest = extended?.[field]?.[extendedIndex.get(at)]
      if (Number.isFinite(latest)) return latest
      const cached = base[field]?.[baseIndex.get(at)]
      if (Number.isFinite(cached)) { restored = true; return cached }
      return null
    })
  }
  let restoredAttire = false
  for (const field of Object.keys(attireWeatherFields)) {
    if (!base[field] && !extended?.[field]) continue
    value[field] = time.map(at => {
      const latest = extended?.[field]?.[extendedIndex.get(at)]
      if (Number.isFinite(latest)) return latest
      const cached = base[field]?.[baseIndex.get(at)]
      if (Number.isFinite(cached)) { restoredAttire = true; return cached }
      return null
    })
  }
  if (!restored && !restoredAttire) return refreshed
  return { ...refreshed, weather: { ...(refreshed?.weather ?? earlier.weather), status: 'available', value,
    ...(restored && { reused_base_weather: true, base_retrieved_at: earlier.weather.retrievedAt ?? null }) } }
}
