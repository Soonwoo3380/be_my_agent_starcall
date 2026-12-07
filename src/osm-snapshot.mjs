import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'

let loading
const filename = new URL('../data/south-korea-osm.json.gz', import.meta.url)

export async function readSnapshot() {
  loading ??= readFile(filename).then(raw => {
    const snapshot = JSON.parse(gunzipSync(raw))
    if (!Array.isArray(snapshot.elements) || !snapshot.elements.length || !Number.isFinite(Date.parse(snapshot.osm_base))) {
      throw new Error('Invalid OSM snapshot')
    }
    return snapshot
  }).catch(error => { loading = undefined; throw error })
  return loading
}

function makeLoader(file, decode) {
  let pending
  return () => {
    pending ??= readFile(new URL(file, import.meta.url)).then(decode).catch(error => { pending = undefined; throw error })
    return pending
  }
}

export const readLandBoundary = makeLoader('../data/south-korea-land.json', raw => {
  const value = JSON.parse(raw)
  if (value.geometry?.type !== 'MultiPolygon' || !value.geometry.coordinates?.length) throw new Error('Invalid land boundary')
  return value
})

export const readLodging = makeLoader('../data/south-korea-lodging.json.gz', raw => {
  const value = JSON.parse(gunzipSync(raw))
  if (!Array.isArray(value.elements) || !Number.isFinite(Date.parse(value.osm_base))) throw new Error('Invalid lodging snapshot')
  return value
})
