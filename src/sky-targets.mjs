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
const astronomySource = 'https://github.com/cosinekitty/astronomy/blob/master/source/js/README.md'
const asterismSource = 'https://science.nasa.gov/solar-system/skywatching/what-are-asterisms/'
const patterns = [
  { name: '오리온자리', kind: 'constellation', stars: ['리겔', '베텔게우스'],
    hint: '밝은 리겔과 붉은빛 베텔게우스를 찾아 별자리의 서로 반대쪽을 짚어 보세요.',
    source: 'https://nightsky.jpl.nasa.gov/media/documents/resources/2024January.pdf#page=1' },
  { name: '겨울철 대삼각형', kind: 'asterism', stars: ['시리우스', '베텔게우스', '프로키온'],
    hint: '시리우스에서 시작해 베텔게우스와 프로키온을 찾아 큰 삼각형을 그려 보세요.', source: asterismSource },
  { name: '여름철 대삼각형', kind: 'asterism', stars: ['베가', '알타이르', '데네브'],
    hint: '베가에서 시작해 알타이르와 데네브를 이어 큰 삼각형을 찾아보세요.', source: asterismSource },
]
const targetAliases = new Map(Object.entries({
  orion: '오리온자리', 오리온: '오리온자리', jupiter: '목성', venus: '금성', mars: '화성', saturn: '토성',
  sirius: '시리우스', vega: '베가', capella: '카펠라', rigel: '리겔', betelgeuse: '베텔게우스',
  arcturus: '아르크투루스', procyon: '프로키온', altair: '알타이르', aldebaran: '알데바란',
  spica: '스피카', antares: '안타레스', pollux: '폴룩스', deneb: '데네브', regulus: '레굴루스',
  wintertriangle: '겨울철대삼각형', summertriangle: '여름철대삼각형',
}))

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

function horizontalSky(point, date) {
  const observer = new Astronomy.Observer(point.lat, point.lng, 0)
  const horizon = eq => Astronomy.Horizon(date, observer, eq.ra, eq.dec, 'normal')
  const rotation = Astronomy.Rotation_EQJ_EQD(date)
  return {
    body: body => horizon(Astronomy.Equator(body, date, observer, true, true)),
    star([, ra, dec]) {
      const vector = Astronomy.VectorFromSphere(new Astronomy.Spherical(dec, ra * 15, 1), date)
      return horizon(Astronomy.EquatorFromVector(Astronomy.RotateVector(rotation, vector)))
    },
  }
}

function coordinates({ azimuth, altitude }) {
  return { direction: altitude >= 85 ? '머리 위' : directions[Math.round(azimuth / 45) % 8],
    azimuth_deg: Math.round(azimuth) % 360, altitude_deg: Math.round(altitude) }
}

// A direction request needs the position even below the horizon or in poor weather.
export function namedSkyDirection(point, instant, name) {
  const compact = name.normalize('NFC').replace(/\s/g, '').toLowerCase().replace(/별$/, '')
  const normalized = targetAliases.get(compact) ?? compact
  const pattern = patterns.find(candidate => candidate.name.replace(/\s/g, '') === normalized)
  const sky = horizontalSky(point, new Date(instant))
  if (pattern) {
    const members = pattern.stars.map(member => {
      const position = sky.star(stars.find(([name]) => name === member))
      return { name: member, ...coordinates(position), above_horizon: position.altitude > 0 }
    })
    const reference = members.find(member => member.above_horizon) ?? members[0]
    return { ...reference, reference_name: reference.name, name: pattern.name, kind: pattern.kind, members,
      ...(members.every(member => member.above_horizon) && { hint: pattern.hint }), source: pattern.source }
  }
  const star = stars.find(([name]) => name === normalized)
  const planet = planets.find(([name]) => name === normalized)
  if (!star && !planet) return null
  const position = star ? sky.star(star) : sky.body(planet[1])
  return { name: (star ?? planet)[0], kind: star ? 'star' : 'planet', ...coordinates(position),
    above_horizon: position.altitude > 0, source: astronomySource }
}

function visibleTargets(point, instant, skyline) {
  const date = new Date(instant)
  const sectors = skylineSectors(skyline, date.getTime())
  const sky = horizontalSky(point, date)
  const moon = sky.body(Astronomy.Body.Moon)
  const moonBright = moon.altitude > 0 && Astronomy.Illumination(Astronomy.Body.Moon, date).phase_fraction >= 0.5
  function add(name, magnitude, kind, horizontal) {
    const { altitude, azimuth } = horizontal
    if (altitude < 20 || magnitude > 1.5 || (moonBright && separation(horizontal, moon) < 20)) return null
    const matching = sectors.filter(({ from_deg: from, to_deg: to }) =>
      from < to ? from <= azimuth && azimuth < to : azimuth >= from || azimuth < to)
    if (matching.some(sector => altitude <= sector.obstruction_deg)) return null
    // A low star is usually harder to find even when its catalogue magnitude is brighter.
    const rank = magnitude + 0.8 * (1 / Math.sin(radians(altitude)) - 1)
    const target = { name, kind, ...coordinates(horizontal), magnitude: Math.round(magnitude * 100) / 100,
      ...(matching.length ? { sightline: 'above_documented_obstruction', sightline_source: skyline.source_url,
        sightline_checked_date_kst: skyline.checked_date_kst } : {}) }
    return { rank, target, horizontal }
  }
  const visibleStars = stars.map(star => add(star[0], star[3], 'star', sky.star(star)))
    .filter(Boolean).sort((a, b) => Number(Boolean(b.target.sightline)) - Number(Boolean(a.target.sightline)) || a.rank - b.rank)
  const visiblePlanets = planets.map(([name, body]) => add(name, Astronomy.Illumination(body, date).mag, 'planet',
    sky.body(body))).filter(Boolean)
  return { visibleStars, visiblePlanets }
}

function summarizeTargets(visibleStars, visiblePlanets) {
  if (!visibleStars.length) return null
  return { primary: visibleStars[0].target,
    additional: [...visibleStars.slice(1), ...visiblePlanets].sort((a, b) => a.rank - b.rank).slice(0, 2).map(row => row.target) }
}

export function skyTargets(point, instant, skyline) {
  const { visibleStars, visiblePlanets } = visibleTargets(point, instant, skyline)
  return summarizeTargets(visibleStars, visiblePlanets)
}

function nearbyPlanets(visiblePlanets) {
  let nearest = null
  for (const [i, first] of visiblePlanets.entries()) {
    for (const second of visiblePlanets.slice(i + 1)) {
      const angle = separation(first.horizontal, second.horizontal)
      // Only describe a visually close pair at this observation instant.
      if (angle <= 3 && (!nearest || angle < nearest.angle)) nearest = { first, second, angle }
    }
  }
  if (!nearest) return undefined
  const { first, second, angle } = nearest
  const [bright, dim] = [first.target, second.target].sort((a, b) => a.magnitude - b.magnitude)
  const degrees = Math.round(angle * 10) / 10
  return {
    kind: 'planet_pair', name: `${bright.name}과 ${dim.name}의 가까운 배치`, reference_name: bright.name,
    direction: bright.direction, altitude_deg: bright.altitude_deg, separation_deg: degrees, source: astronomySource,
    hint: `밝은 ${bright.name}을 기준으로 약 ${degrees}° 가까이에 있는 ${dim.name}을 찾아보세요.`,
  }
}

export function observationSky(point, instant, skyline) {
  const { visibleStars, visiblePlanets } = visibleTargets(point, instant, skyline)
  const byName = new Map(visibleStars.map(({ target }) => [target.name, target]))
  const pattern = patterns.find(candidate => candidate.stars.every(name => byName.has(name)))
  const event = nearbyPlanets(visiblePlanets)
  const brightest = visibleStars[0]?.target ?? visiblePlanets[0]?.target
  let main
  if (pattern) {
    const { name, kind, stars: [reference], hint, source } = pattern
    const { direction, altitude_deg } = byName.get(reference)
    main = { name, kind, reference_name: reference, direction, altitude_deg, hint, source }
  } else if (!event && brightest) {
    main = { name: brightest.name, kind: brightest.kind, direction: brightest.direction, altitude_deg: brightest.altitude_deg,
      source: astronomySource, hint: '이 방향에서 지평선보다 높은 밝은 점을 찾아보세요.' }
  }
  const highlights = [event, main].filter(Boolean)
  return { sky_targets: summarizeTargets(visibleStars, visiblePlanets), ...(highlights.length && { sky_highlights: highlights }) }
}
