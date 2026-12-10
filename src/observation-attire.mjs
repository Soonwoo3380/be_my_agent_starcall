import { attireForecastAt, targetAt } from '../core/observation-window.ts'

const hourMs = 3_600_000
const forecastSource = 'https://open-meteo.com/en/docs'
const round = value => Math.round(value * 10) / 10 || 0
const timestamp = instant => targetAt(instant).apiTime + ':00+09:00'
const coldest = (rows, key) => rows.reduce((cold, row) => cold === null || row[key] < cold[key] ? row : cold, null)

// This is a clothing suggestion for standing outdoors during the visit.
// The bands and wind threshold are product defaults, not weather thresholds.
function clothing(feelsLike) {
  if (feelsLike <= 0) return '두꺼운 패딩이나 보온 외투에 장갑과 모자를 챙기세요.'
  if (feelsLike < 10) return '긴팔 위에 보온 외투나 경량 패딩을 입으세요.'
  if (feelsLike < 18) return '긴팔에 가벼운 겉옷을 챙기세요.'
  return '가벼운 옷을 입고 필요하면 얇은 겉옷을 챙기세요.'
}

export function observationAttire(weather, arrivalAt, from, until) {
  if (!weather) return undefined
  const arrival = attireForecastAt(Date.parse(arrivalAt), weather)
  const times = [from]
  for (let at = (Math.floor(from / hourMs) + 1) * hourMs; at < until; at += hourMs) times.push(at)
  if (until > from) times.push(until)
  const readings = times.map(at => ({ at, ...attireForecastAt(at, weather) }))
  const apparent = readings.filter(row => row.apparentTemperature !== null)
  const observed = apparent.length ? apparent : readings.filter(row => row.temperature !== null)
  const key = apparent.length ? 'apparentTemperature' : 'temperature'
  const lowest = coldest(observed, key)
  const arrivalBasis = arrival.apparentTemperature ?? arrival.temperature
  if (lowest === null && arrivalBasis === null) return undefined

  // A known lower air temperature can inform layers when the corresponding
  // feels-like sample is missing, but it is never reported as a feels-like value.
  const fallback = apparent.length ? coldest(readings.filter(row => row.apparentTemperature === null && row.temperature !== null),
    'temperature') : null
  const coolerAir = fallback && fallback.temperature < lowest[key] ? fallback : null
  const observationBasis = Math.min(lowest?.[key] ?? Infinity, coolerAir?.temperature ?? Infinity)
  const guidanceTemperature = Math.min(arrivalBasis ?? Infinity, observationBasis)
  const wind = Math.max(...[arrival, ...readings].map(row => row.windSpeed ?? 0))
  const windy = wind >= 20
  const arrivalFeelsColder = arrival.apparentTemperature !== null && arrival.temperature !== null &&
    arrival.apparentTemperature < arrival.temperature && arrival.apparentTemperature < observationBasis
  const arrivalLabel = arrival.temperature !== null ? `도착 기온 약 ${round(arrival.temperature)}°C${arrivalFeelsColder ?
    ` (체감 약 ${round(arrival.apparentTemperature)}°C)` : ''}` :
    arrival.apparentTemperature !== null ? `도착 체감 약 ${round(arrival.apparentTemperature)}°C` : '도착 기온 미확인'
  const full = observed.length === times.length
  const observationLabel = lowest
    ? `${full ? '관측 중' : observed.map(row => targetAt(row.at).displayTime).join('·') + ' 확인값 중'} 최저 ${apparent.length ? '체감' : '기온'} 약 ${round(lowest[key])}°C`
    : '관측 시간대 기온 미확인'
  const airLabel = coolerAir ? `체감이 미확인인 ${targetAt(coolerAir.at).displayTime}의 기온은 약 ${round(coolerAir.temperature)}°C` : ''
  const advice = clothing(guidanceTemperature) + (windy ? ' 바람을 막는 겉옷을 골라 주세요.' : '')

  return {
    source: forecastSource, arrival_at: arrivalAt,
    ...(arrival.temperature !== null && { arrival_temperature_c: round(arrival.temperature) }),
    ...(arrival.apparentTemperature !== null && { arrival_apparent_temperature_c: round(arrival.apparentTemperature) }),
    ...(lowest && { observation_min: { kind: apparent.length ? 'apparent_temperature' : 'temperature',
      celsius: round(lowest[key]), at: timestamp(lowest.at),
      coverage: full ? 'complete' : 'partial',
      ...(full ? {} : { sampled_at: observed.map(row => timestamp(row.at)) }) } }),
    ...(coolerAir && { observation_air_fallback: { celsius: round(coolerAir.temperature), at: timestamp(coolerAir.at) } }),
    ...(windy && { wind_speed_kmh: round(wind) }),
    advice,
    summary: `${[arrivalLabel, observationLabel, airLabel].filter(Boolean).join(' · ')}. ${advice}`,
  }
}
