import * as Astronomy from 'astronomy-engine'

// Bright, easily named stars from the Hipparcos-based catalog at
// https://www.skylook.org/stars (J2000 RA hours, declination degrees, visual magnitude).
const stars = [
  ['시리우스', 6.7526, -16.7131, -1.44],
  ['아르크투루스', 14.2612, 19.1873, -0.05],
  ['베가', 18.6156, 38.7830, 0.03],
  ['카펠라', 5.2781, 45.9990, 0.08],
  ['리겔', 5.2423, -8.2016, 0.18],
  ['프로키온', 7.6551, 5.2275, 0.40],
  ['베텔게우스', 5.9195, 7.4070, 0.45],
  ['알타이르', 19.8463, 8.8674, 0.76],
  ['알데바란', 4.5987, 16.5098, 0.87],
  ['스피카', 13.4199, -11.1612, 0.98],
  ['안타레스', 16.4901, -26.4319, 1.06],
  ['폴룩스', 7.7554, 28.0263, 1.16],
  ['데네브', 20.6905, 45.2803, 1.25],
  ['레굴루스', 10.1396, 11.9672, 1.36],
]
const planets = [['금성', Astronomy.Body.Venus], ['화성', Astronomy.Body.Mars],
  ['목성', Astronomy.Body.Jupiter], ['토성', Astronomy.Body.Saturn]]
const directions = ['북쪽', '북동쪽', '동쪽', '남동쪽', '남쪽', '남서쪽', '서쪽', '북서쪽']
const radians = degrees => degrees * Math.PI / 180

function separation(a, b) {
  const x = radians(a.altitude), y = radians(b.altitude)
  const cosine = Math.sin(x) * Math.sin(y) + Math.cos(x) * Math.cos(y) * Math.cos(radians(a.azimuth - b.azimuth))
  return Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI
}

function skylineSectors(skyline, instant) {
  if (!skyline || typeof skyline.source_url !== 'string' || !skyline.source_url.startsWith('https://') ||
    !/^\d{4}-\d{2}-\d{2}$/.test(skyline.checked_date_kst) ||
    !(Date.parse(`${skyline.checked_date_kst}T00:00+09:00`) <= instant)) return []
  if (!Array.isArray(skyline.sectors)) return []
  return skyline.sectors.filter(sector => {
    if (!sector) return false
    const { from_deg: from, to_deg: to, obstruction_deg: height } = sector
    return Number.isFinite(from) && from >= 0 && from < 360 && Number.isFinite(to) && to >= 0 && to <= 360 &&
      from !== to && Number.isFinite(height) && height >= 0 && height <= 90
  })
}

export function skyTargets(point, instant, skyline) {
  const date = new Date(instant)
  const sectors = skylineSectors(skyline, date.getTime())
  const observer = new Astronomy.Observer(point.lat, point.lng, 0)
  const horizon = eq => Astronomy.Horizon(date, observer, eq.ra, eq.dec, 'normal')
  const moon = horizon(Astronomy.Equator(Astronomy.Body.Moon, date, observer, true, true))
  const moonBright = moon.altitude > 0 && Astronomy.Illumination(Astronomy.Body.Moon, date).phase_fraction >= 0.5
  const rotation = Astronomy.Rotation_EQJ_EQD(date)
  function add(name, magnitude, kind, horizontal) {
    const { altitude, azimuth } = horizontal
    if (altitude < 20 || magnitude > 1.5 || (moonBright && separation(horizontal, moon) < 20)) return null
    const matching = sectors.filter(({ from_deg: from, to_deg: to }) =>
      from < to ? from <= azimuth && azimuth < to : azimuth >= from || azimuth < to)
    if (matching.some(sector => altitude <= sector.obstruction_deg)) return null
    const direction = altitude >= 85 ? '머리 위' : directions[Math.round(azimuth / 45) % 8]
    // A low star is usually harder to find even when its catalogue magnitude is brighter.
    const rank = magnitude + 0.8 * (1 / Math.sin(radians(altitude)) - 1)
    const target = { name, kind, direction, azimuth_deg: Math.round(azimuth) % 360,
      altitude_deg: Math.round(altitude), magnitude: Math.round(magnitude * 100) / 100,
      ...(matching.length ? { sightline: 'above_documented_obstruction', sightline_source: skyline.source_url,
        sightline_checked_date_kst: skyline.checked_date_kst } : {}) }
    return { rank, target }
  }
  const visibleStars = stars.map(([name, ra, dec, magnitude]) => {
    const eqj = Astronomy.VectorFromSphere(new Astronomy.Spherical(dec, ra * 15, 1), date)
    const eq = Astronomy.EquatorFromVector(Astronomy.RotateVector(rotation, eqj))
    return add(name, magnitude, 'star', horizon(eq))
  }).filter(Boolean).sort((a, b) => Number(Boolean(b.target.sightline)) - Number(Boolean(a.target.sightline)) || a.rank - b.rank)
  if (!visibleStars.length) return null
  const extras = planets.map(([name, body]) => add(name, Astronomy.Illumination(body, date).mag, 'planet',
    horizon(Astronomy.Equator(body, date, observer, true, true)))).filter(Boolean)
  return { primary: visibleStars[0].target,
    additional: [...visibleStars.slice(1), ...extras].sort((a, b) => a.rank - b.rank).slice(0, 2).map(row => row.target) }
}
