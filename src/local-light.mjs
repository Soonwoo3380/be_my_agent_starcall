import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { haversineMeters } from '../core/discovery.ts'

const file = new URL('../data/light-inventory.json.gz', import.meta.url)
const radii = [25, 50, 100, 250]
const sources = ['daegu_street', 'daegu_security', 'osm_lamp']
export const lightingSources = {
  daegu_street: { provider: '대구공공시설관리공단', file_date: '2026-08-12', url: 'https://www.data.go.kr/data/15120529/fileData.do' },
  daegu_security: { provider: '대구광역시', file_year: 2019, hub_date: '2020-04-13', url: 'https://www.data.go.kr/data/15094995/fileData.do' },
  osm_lamp: { provider: '© OpenStreetMap contributors / Geofabrik', snapshot: '2026-12-01T20:58:13Z', url: 'https://www.openstreetmap.org/copyright' },
}
const cell = degrees => Math.floor(degrees * 100)
let loading

function indexInventory(raw) {
  const rows = JSON.parse(gunzipSync(raw))
  const index = new Map()
  for (const source of sources) {
    if (!rows[source]?.length) throw Error('Missing light inventory')
    for (const [lat, lng] of rows[source]) {
      const key = cell(lat) + ',' + cell(lng)
      if (!index.has(key)) index.set(key, [])
      index.get(key).push({ lat, lng, source })
    }
  }
  return index
}

export async function localLighting(points) {
  loading ??= readFile(file).then(indexInventory).catch(() => { loading = undefined; return null })
  const index = await loading
  return points.map(point => {
    if (!index) return { status: 'inventory_unavailable' }
    const bySource = Object.fromEntries(sources.map(name => [name, { nearest_m: null, counts: [0, 0, 0, 0] }]))
    // At Korean latitudes a 250 m disk fits inside the surrounding 3x3 cells.
    for (let y = cell(point.lat) - 1; y <= cell(point.lat) + 1; y++) {
      for (let x = cell(point.lng) - 1; x <= cell(point.lng) + 1; x++) {
        for (const lamp of index.get(y + ',' + x) ?? []) {
          const distance = haversineMeters(point, lamp)
          if (distance > radii.at(-1)) continue
          const row = bySource[lamp.source]
          row.nearest_m = Math.min(row.nearest_m ?? Infinity, Math.round(distance * 10) / 10)
          radii.forEach((r, i) => { if (distance <= r) row.counts[i]++ })
        }
      }
    }
    const mapped = Object.values(bySource).some(row => row.nearest_m !== null)
    return { status: mapped ? 'registered_sources_nearby' : 'local_exposure_unknown',
      search_radii_m: radii, by_source: bySource, actual_illumination: 'unmeasured' }
  })
}
