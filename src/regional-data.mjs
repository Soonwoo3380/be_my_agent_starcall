// Separate measurements by product, vintage and unit. Neither raster estimates NELM or SQM.
import {readFile} from 'node:fs/promises'
import {gunzip} from 'node:zlib'
import {promisify} from 'node:util'
import managedAreas from '../data/managed-day-access.json' with {type:'json'}
const unzip=promisify(gunzip)
const root=new URL('../data/',import.meta.url)
function layer(metaName,bytesName,stride){
  let pending
  return () => pending ??= Promise.all([readFile(new URL(metaName,root),'utf8'),readFile(new URL(bytesName,root)).then(unzip)])
    .then(([text,bytes])=>{
      const meta=JSON.parse(text)
      if(bytes.length!==meta.width*meta.height*stride)throw Error('Incomplete regional dataset')
      return {meta,bytes}
    }).catch(()=>{pending=undefined;return null})
}
const annual=layer('kr-vnl-2025.json','kr-vnl-2025.f32.gz',4)
const context=layer('kr-map-context.json','kr-map-context.u8.gz',1)
function pixel(point,meta){
  const step=meta.pixel_degrees??meta.step
  const x=Math.floor((point.lng-meta.west)/step),y=Math.floor((meta.north-point.lat)/step)
  return x>=0 && y>=0 && x<meta.width && y<meta.height ? {x,y}:null
}
function annualValue(point,layer,instant){
  if(!layer)return {status:'dataset_unavailable'}
  const {meta,bytes}=layer
  if(instant<Date.parse(meta.earliest_product_time))return {status:'product_postdates_observation',year:meta.year}
  const cell=pixel(point,meta)
  if(!cell)return {status:'outside_extent'}
  const value=(x,y)=>bytes.readFloatLE(4*(y*meta.width+x))
  const centre=value(cell.x,cell.y)
  const base={product:meta.product,year:meta.year,unit:meta.unit,resolution_arcsec:15,
    period_end:meta.period_end,production_tag:meta.production_tag,source:meta.producer,
    temporal_scope:'annual_persistent_lights',cloud_free_count:null,release_time_verified:false}
  if(centre<=0)return {...base,status:'masked_or_missing'}
  const neighbors=[]
  for(let y=Math.max(0,cell.y-1);y<=Math.min(meta.height-1,cell.y+1);y++)
    for(let x=Math.max(0,cell.x-1);x<=Math.min(meta.width-1,cell.x+1);x++)
      if(value(x,y)>0)neighbors.push(value(x,y))
  return {...base,status:'available',radiance:centre,persistent_lit_mask:1,valid_adjacent_cells:neighbors.length,
    spatial_range:neighbors.length===9?{low:Math.min(...neighbors),high:Math.max(...neighbors)}:null}
}
function inRing(point,ring){
  let inside=false
  for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const [a,b]=ring[i],[c,d]=ring[j]
    if((b>point.lat)!==(d>point.lat) && point.lng<(c-a)*(point.lat-b)/(d-b)+a)inside=!inside
  }
  return inside
}
function publishedAccess(area){
  if (!area) return null
  const {ring,...published}=area
  return published
}
export function nearbyFacilityAccess(url){
  return publishedAccess(managedAreas.find(area=>area.osm_url===url))
}
function mapValue(point,layer,instant){
  if(!layer)return {status:'dataset_unavailable'}
  const {meta,bytes}=layer
  if(instant<Date.parse(meta.osm_base))return {status:'snapshot_postdates_observation'}
  const cell=pixel(point,meta)
  if(!cell)return {status:'outside_extent'}
  const flags=bytes[cell.y*meta.width+cell.x]
  const park=meta.public_24h_parks.find(p=>{
    const [w,s,e,n]=p.bounds
    return point.lng>=w&&point.lng<=e&&point.lat>=s&&point.lat<=n&&inRing(point,p.ring)
  })
  return {status:'mapped_context',mapped_features:meta.flags.filter((_,i)=>flags&(1<<i)),
    cell_degrees:meta.step,osm_base_at:meta.osm_base,actual_sky_view:'unmeasured',
    published_day_access_area:publishedAccess(managedAreas.find(area=>instant>=Date.parse(area.verified_date_kst+'T00:00+09:00') && inRing(point,area.ring))),
    mapped_public_24h_area:park?'https://www.openstreetmap.org/way/'+park.id:null}
}
export async function regionalData(points,at,{includeMap=true}={}){
  const [vnl,map]=await Promise.all([annual(),includeMap?context():null])
  return points.map(p=>({annual:annualValue(p,vnl,at),site:includeMap?mapValue(p,map,at):{status:'not_requested'}}))
}
