import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { inRing } from '../core/observation-space.ts'

let polygonsByName
let districts
let coastline

const compact = value => value.trim().replace(/\s/g, '')
const eastJejuWest = 126.70
export const coastalDistanceMeters = 500
const readData = file => JSON.parse(gunzipSync(readFileSync(new URL(`../data/${file}`, import.meta.url))))

const areas = [
  ['Seoul', '서울', '서울특별시'], ['Busan', '부산', '부산광역시'], ['Daegu', '대구', '대구광역시'],
  ['Incheon', '인천', '인천광역시'], ['Gwangju', '광주', '광주광역시'], ['Daejeon', '대전', '대전광역시'],
  ['Ulsan', '울산', '울산광역시'], ['Sejong', '세종', '세종특별자치시'], ['Gyeonggi', '경기도', '경기'],
  ['Gangwon', '강원도', '강원', '강원특별자치도'], ['North Chungcheong', '충북', '충청북도'],
  ['South Chungcheong', '충남', '충청남도'], ['North Jeolla', '전북', '전라북도', '전북특별자치도'],
  ['South Jeolla', '전남', '전라남도'], ['North Gyeongsang', '경북', '경상북도'],
  ['South Gyeongsang', '경남', '경상남도'], ['Jeju', '제주', '제주도', '제주특별자치도'],
  ['national', '전국', '대한민국', '국내'],
]

export function observationArea(value) {
  if (typeof value !== 'string') return null
  const normalized = compact(value)
  const area = areas.find(([, ...labels]) => labels.includes(normalized))
  if (area) return { id: area[0], name: area[1] }
  if (/^(?:제주|제주도|제주특별자치도)(?:동쪽|동부)$/.test(normalized)) {
    return { id: 'jeju-east', name: '제주 동쪽(동경 126.70° 이상)', province: 'Jeju', minimumLng: eastJejuWest }
  }
  districts ??= loadDistricts()
  const matches = districts.filter(({ aliases }) => aliases.includes(normalized))
  return matches.length === 1 ? { id: matches[0].id, name: matches[0].name, district: true } : null
}

function loadDistricts() {
  const entries = new Map()
  for (const { properties, geometry } of readData('south-korea-adm2.json.gz').features) {
    const { SIG_CD: code, SIG_KOR_NM: name, SIDO_NM: province } = properties
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
    const labels = areas.find(([, ...labels]) => labels.includes(province))?.slice(1) ?? [province]
    const add = (id, localName) => {
      if (!entries.has(id)) {
        const names = [localName, localName.replace(/[시군]$/, '')]
        const aliases = [...names, ...labels.flatMap(label => names.map(name => label + name))].map(compact)
        entries.set(id, { id, name: `${province} ${localName}`, aliases, polygons: [] })
      }
      entries.get(id).polygons.push(...polygons)
    }
    add(`district-${code}`, name)
    const parentCity = /^(\S+시) \S+구$/.exec(name)?.[1]
    if (parentCity) add(`city-${code.slice(0, 4)}`, parentCity)
  }
  return [...entries.values()]
}

export function observationAreaBoundary(area, nationalBoundary) {
  if (area.id === 'national') return nationalBoundary
  if (area.district) {
    districts ??= loadDistricts()
    return { geometry: { type: 'MultiPolygon', coordinates: districts.find(entry => entry.id === area.id).polygons } }
  }
  polygonsByName ??= readData('south-korea-adm1.json.gz')
  return { geometry: { type: 'MultiPolygon', coordinates: polygonsByName[area.province ?? area.id] },
    minimumLng: area.minimumLng }
}

export function areaContains(boundary, point) {
  if (point.lng < (boundary.minimumLng ?? -Infinity)) return false
  return boundary.geometry.coordinates.some(([outer, ...holes]) =>
    inRing(point, outer) && !holes.some(ring => inRing(point, ring)))
}

export function coastalEvidence(point) {
  coastline ??= readData('south-korea-coastline.json.gz')
  const metersPerLat = 111_195
  const metersPerLng = metersPerLat * Math.cos(point.lat * Math.PI / 180)
  const latMargin = coastalDistanceMeters / metersPerLat
  const lngMargin = coastalDistanceMeters / metersPerLng
  let shortest = Infinity
  for (const line of coastline) {
    for (let i = 1; i < line.length; i++) {
      const [lngA, latA] = line[i - 1], [lngB, latB] = line[i]
      if (point.lat < Math.min(latA, latB) - latMargin || point.lat > Math.max(latA, latB) + latMargin ||
          point.lng < Math.min(lngA, lngB) - lngMargin || point.lng > Math.max(lngA, lngB) + lngMargin) continue
      const ax = (lngA - point.lng) * metersPerLng, ay = (latA - point.lat) * metersPerLat
      const dx = (lngB - lngA) * metersPerLng, dy = (latB - latA) * metersPerLat
      const fraction = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
      shortest = Math.min(shortest, Math.hypot(ax + fraction * dx, ay + fraction * dy))
    }
  }
  return shortest <= coastalDistanceMeters ? { type: 'coastal', distance_meters: Math.round(shortest),
    source: 'https://www.naturalearthdata.com/downloads/10m-physical-vectors/10m-coastline/' } : null
}
