export const baseForecastDays = 4
export const extendedForecastDays = 7
export const weatherFields = {
  cloud_cover: '%', weather_code: 'wmo code', precipitation_probability: '%',
  precipitation: 'mm', visibility: 'm',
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
  const weather = row?.weather?.value
  if (!Array.isArray(weather?.time)) return null
  let start = Infinity, end = -Infinity
  weather.time.forEach((time, i) => {
    if (!requiredWeather.every(key => Number.isFinite(weather[key]?.[i]))) return
    const at = Date.parse(time + '+09:00')
    if (!Number.isFinite(at)) return
    start = Math.min(start, at)
    end = Math.max(end, at)
  })
  return start <= end ? { start, end } : null
}
