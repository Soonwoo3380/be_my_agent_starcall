// Naked-eye faint-star planning. These are separate physical quantities, not a visibility probability.
import {scorePolicy} from './observation-score.ts'
const codeSet=new Set([0,1,2,3,45,48,51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99])
const bounded=(v,low,high)=>Number.isFinite(v)&&v>=low&&v<=high
export function observingEnvironment({weather:w={},air={},moon,screen,regional,now}){
  w=w??{}
  const m=screen?.value
  const age=m?(now-m.measuredAt)/86400000:NaN
  const complete=screen?.status==='available' && m && bounded(age,0,scorePolicy.maximumLightAgeDays)
    && m.observations>=scorePolicy.minimumObservations && m.neighborhoodSamples===scorePolicy.surroundingSamples && !m.fallback
    && Number.isFinite(m.radiance) && m.radiance>=0
  const local=m && bounded(age,0,scorePolicy.maximumLightAgeDays) && m.observations>=scorePolicy.minimumObservations
    && Number.isFinite(m.localRadiance) && m.localRadiance>=0
  const annual=regional?.annual??{status:'not_available'}
  const annualCurrent=annual.status==='available' && bounded((now-Date.parse(annual.period_end+'T23:59:59Z'))/86400000,0,scorePolicy.maximumLightAgeDays)
  const basis=complete?'monthly_regional':annualCurrent?'annual_persistent':local?'monthly_centre_only':'regional_unknown'
  const cloudKnown=bounded(w.cloudCover,0,100),rainKnown=Number.isFinite(w.precipitation)&&w.precipitation>=0
  const codeKnown=codeSet.has(w.weatherCode)
  const blocks=[]
  if(cloudKnown&&w.cloudCover===100)blocks.push('overcast')
  if(w.visibility===0)blocks.push('zero_visibility')
  if([45,48].includes(w.weatherCode))blocks.push('fog_code')
  if(codeKnown&&w.weatherCode>=51 || rainKnown&&w.precipitation>=0.1)blocks.push('precipitation')
  const hasWeather=cloudKnown&&rainKnown&&codeKnown
  const dark=bounded(moon?.sunAltitude,-90,-18)
  const status=!bounded(moon?.sunAltitude,-90,90)?'astronomy_unknown':!dark?'twilight_or_day':
    blocks.length?'weather_obstructed':!hasWeather?'weather_incomplete':
    basis==='monthly_regional'||basis==='annual_persistent'?'characterized':'regional_incomplete'
  return {status,regional_basis:basis,monthly_valid:!!complete,monthly_period:m?.period??null,monthly_screen_status:screen?.reason??screen?.status??'unavailable',
    monthly_centre_radiance:local?m.localRadiance:null,monthly_age_days:Number.isFinite(age)?Math.floor(age):null,
    annual,annual_eligible:annualCurrent,regional_uncertainty:basis==='annual_persistent'?'annual_composite_not_current_local_sky':
      basis==='monthly_regional'?'satellite_upwelling_radiance_not_ground_brightness':'regional_coverage_incomplete',
    weather_blocks:blocks,cloud_cover_pct:cloudKnown?w.cloudCover:null,visibility_m:Number.isFinite(w.visibility)?w.visibility:null,
    pm25_ug_m3:air.pm25??null,pm10_ug_m3:air.pm10??null,atmospheric_extinction:'unmeasured',
    moon_altitude_deg:moon?.altitude??null,moon_illumination_pct:moon?.illumination??null,sun_altitude_deg:moon?.sunAltitude??null,
    lunar_sky_brightness:'target_direction_and_extinction_unknown',site:regional?.site??{status:'local_context_unknown'},
    ground_sqm:null,naked_eye_limiting_magnitude:null}
}
export function regionalComparison(origin,destination) {
  const a=origin?.environment, b=destination?.environment
  if (a?.monthly_valid && b?.monthly_valid && a.monthly_period && a.monthly_period===b.monthly_period) {
    const x=origin.nightlight, y=destination.nightlight
    if (x?.local_spatial_range && y?.local_spatial_range)
      return {basis:'monthly_regional',darker:y.local_spatial_range.high<x.local_spatial_range.low && y.adjusted_radiance<x.adjusted_radiance,
        brighter:x.local_spatial_range.high<y.local_spatial_range.low && x.adjusted_radiance<y.adjusted_radiance}
  }
  if (!a?.annual_eligible || !b?.annual_eligible || a.annual.year!==b.annual.year) return null
  const x=a.annual.spatial_range,y=b.annual.spatial_range
  if (!x || !y) return null
  const sameCentres=a.monthly_period && a.monthly_period===b.monthly_period &&
    a.monthly_centre_radiance!==null && b.monthly_centre_radiance!==null
  return {basis:'annual_persistent',darker:y.high<x.low && !(sameCentres && b.monthly_centre_radiance>=a.monthly_centre_radiance),
    brighter:x.high<y.low && !(sameCentres && b.monthly_centre_radiance<=a.monthly_centre_radiance)}
}
export function spatialContrast(origin,destination) {
  const comparison=regionalComparison(origin,destination)
  return comparison?.darker ? comparison.basis : null
}
