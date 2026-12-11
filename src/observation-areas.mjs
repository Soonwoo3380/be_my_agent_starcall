import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { inRing } from '../core/observation-space.ts'

let polygonsByName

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
  const normalized = value.trim().replace(/\s/g, '')
  const area = areas.find(([, ...labels]) => labels.includes(normalized))
  return area ? { id: area[0], name: area[1] } : null
}

export function observationAreaBoundary(area, nationalBoundary) {
  if (area.id === 'national') return nationalBoundary
  polygonsByName ??= JSON.parse(gunzipSync(readFileSync(new URL('../data/south-korea-adm1.json.gz', import.meta.url))))
  return { geometry: { type: 'MultiPolygon', coordinates: polygonsByName[area.id] } }
}

export function areaContains(boundary, point) {
  return boundary.geometry.coordinates.some(([outer, ...holes]) =>
    inRing(point, outer) && !holes.some(ring => inRing(point, ring)))
}
