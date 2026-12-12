import parkingSites from '../data/parking-observation-sites.json' with { type: 'json' }

const accessContacts = new Map(parkingSites.flatMap(({ access_contact: contact }) =>
  contact ? [[contact.kakao_place_id, contact]] : []))
const timeOptions = { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }
const kst = new Intl.DateTimeFormat('ko-KR', timeOptions)
const kstWithWeekday = new Intl.DateTimeFormat('ko-KR', { ...timeOptions, weekday: 'short' })
const kstNight = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short' })
const kstTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit', hour12: true })
const when = value => kst.format(new Date(value))
function whenWindow({ start_at: start, end_at: end }) {
  if (start === end) return when(start)
  return `${when(start)}~${start.slice(0, 10) === end.slice(0, 10) ? kstTime.format(new Date(end)) : when(end)}`
}
const text = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&')
function duration(seconds) {
  const rounded = Math.round(seconds)
  const extra = rounded % 60
  return `${Math.floor(rounded / 60)}분${extra ? ` ${extra}초` : ''}`
}
function approximateDrivingDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '시간 확인 불가'
  const step = seconds >= 600 ? 5 : 1
  const minutes = Math.max(1, Math.round(seconds / 60 / step) * step)
  const hours = Math.floor(minutes / 60)
  return `약 ${[hours && `${hours}시간`, minutes % 60 && `${minutes % 60}분`].filter(Boolean).join(' ')}`
}
const gapLabels = {
  requested_beyond_forecast: '일부 요청 시각이 예보 범위 밖', origin_data_missing: '출발지 예보 또는 야간광 자료 부족',
  discovery_data_missing: '지도 자료 일부 부족', discovery_shortlist: '지도 후보 선별 범위 제한',
  candidate_forecast_missing: '일부 장소의 예보 부족', destination_limit: '장소 조회 한도', parking_data_missing: '주차 자료 부족',
  parking_shortlist: '주차 지점 조회 한도', driving_route_limit: '차량 경로 조회 한도', route_data_missing: '일부 차량 경로 조회 불가',
  candidate_data_missing: '일부 장소의 관측 자료 부족', night_access_unverified: '일부 후보의 야간 출입·보행 미확인',
  route_mode_unavailable: '요청한 이동 수단의 경로 확인 불가', search_deadline: '조회 시간 한도',
  walk_coverage_missing: '일부 지역의 보행망 범위·자료 부족',
  naked_eye_evidence_missing: '일부 후보의 하늘 밝기·현장 시야 근거 부족',
  kakao_parking_unavailable: '일부 후보의 카카오맵 주차장 등록 조회 불가',
  kakao_parking_limit: '카카오맵 주차장 등록 조회 한도',
  parking_geometry_missing: '일부 주차장 위치·경계 미확인',
  parking_route_unverified: '일부 차량 경로의 주차장 도착 미확인',
  public_approach_unverified: '일부 공개 장소의 차량 접근 지점 미확인',
  region_forecast_missing: '일부 지역의 하늘·예보 자료 미확인',
  region_forecast_limit: '지역 예보 검토 한도',
  parking_region_limit: '유망 지역의 주차장 조회 한도',
  live_viewpoint_lookup_unavailable: '일부 지역의 카카오맵 전망대 검색 불가',
  live_viewpoint_lookup_incomplete: '일부 지역의 카카오맵 전망대 검색 첫 페이지만 확인',
}

const isParkingSearch = search => search?.parking_only || search?.viewing_goal === 'naked_eye_sky'

function describeSearch(search, selectedCoverage) {
  const range = search.end_at ? `${when(search.start_at)}부터 ${when(search.end_at)}까지` : '현재와 요청 시간대를 비교했지만 확인할 예보 구간이 없습니다'
  const drivingSearch = Number.isFinite(search.radius_meters)
  const area = drivingSearch ? `지도 탐색 직선 반경 ${search.radius_meters / 1000}km` : null
  const limits = [search.max_travel_minutes !== undefined ? `차량 주행 한도 ${search.max_travel_minutes}분` : null,
    area, search.exclude_origin ? '출발지 제외' : null].filter(Boolean).join(' · ')
  const routes = drivingSearch ? ` · 차량 경로 조회 시도 ${search.driving_routes_checked}건` : ''
  const weatherQualified = search.travel_search !== 'nearby' && Number.isFinite(search.weather_qualified_places) ?
    ` · 기상 조건에 맞는 후보 ${search.weather_qualified_places}곳` : ''
  const driveQualified = Number.isFinite(search.driving_limit_qualified_places) ?
    ` · 주행 한도 통과 ${search.driving_limit_qualified_places}곳` : ''
  const viable = Number.isFinite(search.round_trip_qualified_places)
    ? ` · ${search.parking_only ? '야간 주차·관측 조건' : '왕복 접근 조건'} 통과 ${search.round_trip_qualified_places}곳` : ''
  const dark = search.sky_evidence ? ` · 하늘과 시야 근거 ${(search.sky_evidence.documented_dark_open_sky ?? 0) +
    (search.sky_evidence.promising_parking_sky ?? 0)}곳` : ''
  let forecastCoverage = ''
  if (search.forecast_checked_to && (search.sky_evidence || search.forecast_checked_to !== search.end_at)) {
    forecastCoverage = ` 확보한 예보 중 가장 늦은 시각은 ${when(search.forecast_checked_to)}이에요.`
  } else if (search.sky_evidence && !search.forecast_checked_to) {
    forecastCoverage = search.examined_places === 0 && !search.parking_only && !search.sky_evidence.documented_dark_open_sky
      ? ' 어두움과 열린 시야의 근거를 갖춘 후보가 없어 예보를 조회하지 않았어요.'
      : ' 이 범위에서 비교에 사용할 예보는 확보하지 못했어요.'
  }
  const gaps = search.gaps.map(reason => search.parking_only && reason === 'night_access_unverified'
    ? '일부 후보의 야간 주차·현장 이용 미확인' : gapLabels[reason]).filter(Boolean)
  const coverage = search.incomplete ? `탐색 미완료${gaps.length ? ` (${gaps.join(', ')})` : ''}.` : '설정한 조건에 따른 탐색을 마쳤습니다.'
  const restored = search.reused_base_weather ? ' 확장 조회에서 빠진 일부 값은 같은 요청의 4일 예보로 확인했어요.' : ''
  const followup = search.followup_forecast_checked_to
    ? ` 이후 참고 예보는 ${when(search.followup_forecast_checked_to)}까지 확보했어요.` : ''
  const selected = selectedCoverage?.length
    ? `**선택한 장소에서 확보한 예보** ${selectedCoverage.map(range => `${when(range.start_at)}~${when(range.end_at)}`).join(' · ')}`
    : null
  return [`**탐색 시간 범위** ${range}`, limits ? `**탐색 조건** ${limits}` : null,
    `**확인 내역** 예보 검토 지점 ${search.examined_places}곳${dark}${weatherQualified}${routes}${driveQualified}${viable}. ${coverage}${forecastCoverage}${restored}${followup}`, selected].filter(Boolean).join('\n\n')
}

function describeNakedEyeSky(sky, conditions, window, viewLabel = '주차장 일대의 열린 시야 근거') {
  const { measurement, site } = sky
  if (!measurement) {
    const light = sky.regional_nightlight
    const source = light?.source ? ` [주변 위성 야간광](${light.source})은 ${text(light.period)} 자료예요.` : ''
    const lighting = sky.limitations?.includes('local_lighting_unverified') ? '현장 조명과 ' : ''
    return `**맨눈 관측 유망** [${viewLabel}](${site.source})가 있어요.${source} 관측 시간대에 달은 지평선 아래이고 구름은 최대 약 ${conditions.max_cloud_cover_pct.toFixed(0)}% 예보예요. ${lighting}실제 맨눈 가시성은 현장에서 확인하지 못했어요.`
  }
  const metric = { ground_sqm: `지상 SQM ${measurement.value} mag/arcsec²`, naked_eye_limit: `맨눈 한계등급 ${measurement.value}`,
    modelled_zenith_mpsas: `모델 추정 하늘 밝기 ${measurement.value} mag/arcsec²` }[measurement.kind]
  return `**별이 많이 보일 만한 이유** [${metric}](${measurement.source}) (${text(measurement.observed_on)})와 [현장 시야·조명 자료](${site.source})가 있어요. ` +
    `구름은 관측 시간대에 최대 약 ${conditions.max_cloud_cover_pct.toFixed(0)}% 예보예요. ${when(window.start_at)}~${when(window.end_at)}에는 달이 지평선 아래예요.`
}

export function parkingSearchDisplay(search) {
  const ranges = search.compared_ranges
  let compared
  if (!Array.isArray(ranges)) compared = '확인 기록 없음'
  else if (!ranges.length) compared = '비교할 수 있었던 관측 구간 없음'
  else if (ranges.length === 1) compared = whenWindow(ranges[0])
  else compared = `${ranges.length}개 · 첫 시작 ${when(ranges[0].start_at)}, 마지막 종료 ${when(ranges.at(-1).end_at)}`

  const hasFullForecastTiming = Object.hasOwn(search, 'forecast_available_to')
  const latest = hasFullForecastTiming ? search.forecast_available_to : search.forecast_checked_to
  const forecastLabel = hasFullForecastTiming ? '확보한 예보 중 가장 늦은 시각' : '검토 범위에서 확인한 마지막 예보'
  const timing = [['실제로 비교한 관측 구간', compared], [forecastLabel, latest ? when(latest) : '확인 기록 없음']]
  if (search.followup_forecast_checked_to) timing.push(['이후 참고 예보 검토', when(search.followup_forecast_checked_to)])

  const count = (value, unit) => Number.isFinite(value) ? `${value}${unit}` : null
  const checks = [
    ['카카오맵 등록 조회', count(search.kakao_parking_checked, '건 시도')],
    ['등록 일치', count(search.kakao_parking_matched, '곳')],
    ['등록 미확인', count(search.kakao_parking_unmatched, '건')],
    ['등록 조회 실패', count(search.kakao_parking_failed, '건')],
    ['차량 경로 조회', count(search.driving_routes_checked, '건 시도')],
  ].filter(([, value]) => value !== null)
  const scope = search.discovery_scope
  const highlights = []
  if (Number.isFinite(scope?.regions_checked)) highlights.push(`지역 예보 검토 ${scope.regions_checked}곳`)
  if (Number.isFinite(search.point_forecast_places_checked)) {
    highlights.push(`주차장 좌표 예보 검토 ${search.point_forecast_places_checked}곳`)
  }
  if (search.public_point_forecasts_checked) highlights.push(`공개 관측 장소 예보 검토 ${search.public_point_forecasts_checked}곳`)
  if (search.kakao_parking_checked || search.driving_routes_checked) {
    for (const [label, value] of checks) {
      if (value !== '0건') highlights.push(`${label} ${value}`)
    }
  }
  const summary = [...timing.map(([label, value]) => `${label} ${value}`), highlights.join(' · ')].filter(Boolean).join('. ')
  return { timing, checks, summary }
}

function parkingSearchSummary(search) {
  return `**확인 범위** ${parkingSearchDisplay(search).summary}.`
}

export function parkingHoldConclusion(search, origin) {
  if (search.forecast_days === 14) return '요청한 날짜는 참고 예보로만 안내해요.'
  if (search.distant_qualified_places) {
    return `${origin?.name || '출발지'} 주변에서 방문할 곳을 확정하지 못했어요.`
  }
  if (search.public_discovered_places && !search.incomplete) return '확인한 조건에서 관측할 곳을 찾지 못했어요.'
  return search.incomplete ? '이번 탐색에서 방문 계획을 확정하지 못했어요.' : '확인한 조건에서 방문할 주차장을 찾지 못했어요.'
}

export function parkingHoldAction(search) {
  if (search.forecast_days === 14) return null
  const lot = search.matched_parking_outcomes?.find(item => item.reasons.includes('night_access_unverified') &&
    accessContacts.has(item.kakao_place_id))
  if (!lot) return null
  const { label, url } = accessContacts.get(lot.kakao_place_id)
  return { text: `${lot.name}의 야간 진입·출차 가능 여부를 확인해 보세요.`, label, url }
}

export function parkingHoldDetail(search) {
  const matched = search.matched_parking_outcomes
  if (!matched?.length || search.forecast_days === 14) return null
  const reasons = {
    night_access_unverified: '해당 시간의 야간 진입·출차 또는 주차장 이용 근거를 확인하지 못했어요.',
    night_access_closed: '확인한 관측 시간과 주차장 이용 시간이 맞지 않았어요.',
    parking_view_unverified: '주차장 부지에서 하늘이 트여 있는지 확인하지 못했어요.',
    parking_light_unverified: '주차장 주변의 어두움을 확인할 자료가 부족했어요.',
    parking_light_bright: '주차장 주변 야간광이 관측 조건에 맞지 않았어요.',
    sky_below_benchmark: '하늘 밝기 관측 자료가 추천 기준에 맞지 않았어요.',
    sky_view_obstructed: '현장 자료에서 열린 시야를 확인하지 못했어요.',
    parking_weather_unfavorable: '주차장 좌표의 구름·강수·시정 예보가 관측 조건에 맞지 않았어요.',
    forecast_missing: '주차장 좌표의 관측 시간대 예보가 부족했어요.',
    moonlit_window: '주차장을 이용할 수 있는 시간에 달빛 조건이 맞지 않았어요.',
    observation_window_unconfirmed: '관측에 쓸 어두운 시간대를 확인하지 못했어요.',
    driving_route_limit: '차량 경로 조회 한도에 도달했어요.',
    route_data_missing: '이 주차장까지의 차량 경로를 확인하지 못했어요.',
    parking_route_unverified: '차량 경로가 주차장 안까지 이어지는지 확인하지 못했어요.',
    driving_limit: `차량 경로가 주행 한도 ${search.max_travel_minutes}분을 초과했어요.`,
    arrival_too_late: '관측 시간에 맞춰 도착할 수 없었어요.',
  }
  const findings = matched.flatMap(lot => {
    const reason = lot.reasons.map(code => reasons[code]).find(Boolean)
    if (!reason) return []
    const name = text(lot.name)
    const review = lot.forecast_status === 'checked' ? `의 ${lot.forecast_days}일 예보 검토 결과예요.` : '의 검토 결과예요.'
    return [`카카오맵 등록이 일치한 ${name}${review} ${reason}`]
  })
  if (findings.length) return findings.slice(0, 2).join('\n')
  const lot = matched.find(lot => !lot.route_lookup_attempted)
  return lot ? `카카오맵 등록이 일치한 ${text(lot.name)}의 차량 경로 조회로 넘어가지 못한 이유는 확인하지 못했어요.` : null
}

export function parkingPlanCoverage(search, status, plan) {
  if (plan?.remote_alternative) {
    const origin = search?.discovery_scope?.origin_area
    const incomplete = origin?.gaps?.length ? ' 출발 권역의 일부 후보는 자료 부족 또는 조회 한도로 검증하지 못했어요.' : ''
    return `확인한 후보 중 더 가까운 방문 계획을 확정하지 못했어요.${incomplete}`
  }
  const incomplete = search?.incomplete ? ' 탐색을 마치지 못해 더 가까운 곳이 있는지는 확인하지 못했어요.' : ''
  if (plan?.journey?.public_access) return incomplete.trim()
  const count = search?.round_trip_qualified_places
  if (count === 1) return `관측과 방문 조건을 확인한 주차장은 이 한 곳이에요.${incomplete}`
  if (count > 1) return `확인한 후보 중${status === 'observe_today' ? ' 오늘' : ''} 차량 이동이 가장 짧아요.${incomplete}`
  return incomplete.trim()
}

export function parkingTripComparison(plan) {
  const trip = plan?.today_trip_comparison
  if (!trip) return ''
  return `오늘 ${trip.place.name}${trip.parking_unverified ? ' 접근 지점' : ''}까지는 편도 ${trip.driving_display}예요.${trip.parking_unverified ? ' 주차는 미확인이에요.' : ''} 안내한 날짜로 미루면 편도 ${trip.saved_driving_display} 줄어요.`
}

function formatParkingPlan({ plan, tonight_reason: tonightReason, status, search }, originLine) {
  const { place, window, journey, conditions, sky_quality: sky, wait_alternative: later } = plan
  const publicAccess = journey.public_access
  const skyBasis = sky.measurement ? '하늘 밝기 기록과' : '주변 야간광 자료와'
  const fieldLimit = sky.limitations?.includes('local_lighting_unverified')
    ? ' 현장 조명과 실제 맨눈 가시성은 현장에서 확인하지 못했어요.'
    : ' 실제 맨눈 가시성은 현장에서 확인하지 못했어요.'
  const traffic = journey.traffic_basis === 'current_at_lookup' ? ' (조회 시점 교통 기준)' : ''
  const access = journey.night_access_sources
  const accessLinks = [
    access?.parking && `[야간 주차 이용 근거](${access.parking})`,
    access?.exit && access.exit !== access.parking && `[출차 시간 근거](${access.exit})`,
  ].filter(Boolean).join(' · ')
  const highlights = plan.sky_highlights?.map(item =>
    `- **${text(item.name)}** ${item.direction} 하늘, 고도 약 ${item.altitude_deg}°${item.reference_name ? ` (${text(item.reference_name)} 기준)` : ''}. ${item.hint}`)
  const departure = `${when(journey.departure_at)}${journey.departure_is_latest_safe_minute ? '까지' :
    journey.departure_user_specified === false ? ' 무렵' : ''}`
  const driving = journey.driving_display ?? approximateDrivingDuration(journey.driving_seconds)
  const parkingLink = journey.maps.parking?.startsWith('https://place.map.kakao.com/')
    ? ` · [카카오맵 주차장](${journey.maps.parking})` : ''
  const waitReason = later?.reason || (later?.saved_driving_seconds > 0 &&
    `편도 차량 이동이 ${later.saved_driving_display ?? approximateDrivingDuration(later.saved_driving_seconds)} 줄어요${later.traffic_basis === 'current_at_lookup' || traffic ? ' (조회 시점 교통 기준)' : ''}.`)
  return [
    `**${plan.remote_alternative ? '원거리 대안 · ' : ''}${text(place.name)} · ${whenWindow(window)}${plan.remote_alternative ? ` · 편도 ${driving}` : ''}${publicAccess ? ' · 차량 접근 가능 · 주차 미확인' : ''}**`,
    tonightReason,
    parkingPlanCoverage(search, status, plan),
    text(parkingTripComparison(plan)),
    `**맨눈 관측 유망** ${skyBasis} [열린 시야 근거](${sky.site.source})가 있어요. 그 시간엔 달이 지평선 아래고 구름은 최대 약 ${conditions.max_cloud_cover_pct.toFixed(0)}%로 예보됐어요.${fieldLimit}`,
    publicAccess ? [
      `**차량 접근** 편도 ${driving}${traffic} · [접근 지점 길찾기](${journey.maps.driving})`,
      journey.night_access_sources?.site && `[공개 장소 이용 근거](${journey.night_access_sources.site})`,
      '이 경로는 접근 지점까지예요. 주차할 수 있는 장소를 확인한 뒤 방문 여부를 결정하세요.',
    ].filter(Boolean).join(' ') :
      `**가는 길** ${departure} 출발 · 차량 편도 ${driving}${traffic} · [차량 길찾기](${journey.maps.driving})${parkingLink}`,
    journey.parking_exit_at && [`**관측 종료·출차** ${when(journey.parking_exit_at)} 관측을 마치고 출차할 계획이에요.`,
      accessLinks, plan.exit_timing_note].filter(Boolean).join(' '),
    originLine,
    journey.viewing_area && `**별 볼 자리** ${text(journey.viewing_area)}`,
    plan.short_window_note,
    plan.attire?.summary && `**옷차림** ${plan.attire.summary}`,
    highlights?.length && `**볼거리 · ${when(plan.observe_at)} 기준**\n${highlights.join('\n')}`,
    later && [`**기다리면** ${whenWindow(later.window)}에 ${text(later.place.name)}에서 볼 만해요.`,
      later.parking_unverified && '차량 접근 가능 · 주차 미확인.', waitReason].filter(Boolean).join(' '),
    plan.forecast_recheck_recommended && '출발 전에 구름과 강수 예보를 다시 확인해 주세요.',
  ].filter(Boolean).join('\n\n')
}

export function formatObservationExtras(result) {
  const { plan, search, search_scope: scope, candidates, reference_candidates: referenceCandidates } = result
  const type = search?.coastal_distance_meters
  const requested = search?.requested_candidate_count
  const comparison = candidates?.slice(1).map(({ place, window, conditions, journey }) => {
    const cloud = conditions?.max_cloud_cover_pct ?? conditions?.cloud_cover_pct
    const rain = conditions?.max_precipitation_probability_pct ?? conditions?.precipitation_probability_pct
    return `- **${text(place.name)}** · ${[whenWindow(window), Number.isFinite(cloud) && `구름 최대 약 ${Math.round(cloud)}%`,
      Number.isFinite(rain) && `강수확률 약 ${Math.round(rain)}%`, journey?.driving_display && `편도 ${journey.driving_display}`,
      journey?.public_access && '주차 미확인'].filter(Boolean).join(' · ')}`
  })
  const found = candidates?.length ?? (plan ? 1 : 0)
  const shortage = requested && found < requested
  const references = referenceCandidates?.map(({ place, window, conditions }) => {
    const cloud = conditions?.max_cloud_cover_pct ?? conditions?.cloud_cover_pct
    return `- [${text(place.name)}](${place.url}) · ${whenWindow(window)}${Number.isFinite(cloud) ? ` · 구름 최대 약 ${Math.round(cloud)}%` : ''}`
  })
  return [
    scope && `탐색 지역은 ${text(scope.name)}입니다.`,
    type && `해안 범위는 [지도 해안선](${plan?.place_type_evidence?.source ?? 'https://www.naturalearthdata.com/downloads/10m-physical-vectors/10m-coastline/'})에서 ${type}m 이내입니다.`,
    comparison?.length && `**함께 확인한 후보**\n${comparison.join('\n')}`,
    shortage && `요청한 ${requested}곳 중 추천 조건을 충족한 곳은 ${found}곳입니다.${plan && search.incomplete
      ? ' 탐색을 완료하지 못했거나 일부 후보의 자료가 부족했어요.' : ''}`,
    references?.length && `**하늘 조건을 확인한 지도 후보 · 야간 이용 및 현장 시야 미확인**\n${references.join('\n')}`,
    search?.live_viewpoint_regions_checked > 0 && `카카오맵 실시간 검색 ${search.live_viewpoint_regions_checked}개 지역 · 두 지도에서 일치한 전망대 ${search.live_viewpoint_map_matches}곳`,
    search?.gaps?.includes('live_viewpoint_lookup_unavailable') && '일부 지역의 카카오맵 전망대 검색 결과를 받지 못했어요.',
    search?.gaps?.includes('live_viewpoint_lookup_incomplete') && '일부 지역의 카카오맵 전망대 검색은 첫 페이지만 확인했어요.',
  ].filter(Boolean).join('\n\n')
}

export function formatObservationPlan(result) {
  return [formatPrimaryPlan(result), formatObservationExtras(result)].filter(Boolean).join('\n\n')
}

function formatPrimaryPlan(result) {
  const { plan, search, recheck } = result
  if (result.search_area) {
    const area = text(result.search_area.name)
    if (recheck) return [
      `**${area} · ${text(recheck.place.name)}는 예보를 다시 확인할 후보예요.**`,
      `${recheck.observing_night} 밤 · ${result.reason}`,
    ].join('\n\n')
    if (!plan) return [
      `**${area}에서 추천할 관측 장소를 확정하지 못했어요.**`, result.reason,
      search?.start_at && search?.end_at && `**탐색에 적용한 시간** ${whenWindow({ start_at: search.start_at, end_at: search.end_at })}`,
    ].filter(Boolean).join('\n\n')

    const place = text(plan.place.name)
    const point = [plan.place.lat, plan.place.lng].every(Number.isFinite)
      ? `https://map.kakao.com/link/map/${encodeURIComponent(plan.place.name)},${plan.place.lat},${plan.place.lng}` : null
    const highlights = plan.sky_highlights?.map(item => `- ${text(item.name)} · ${item.direction} 하늘, 고도 약 ${item.altitude_deg}°`)
    return [
      `**${area} 관측 추천 · ${place} · ${whenWindow(plan.window)}**`,
      result.tonight_reason,
      describeNakedEyeSky(plan.sky_quality, plan.conditions, plan.window, '관측 지점의 열린 시야 근거'),
      point && `[관측 장소 위치](${point})`,
      plan.site_access_source && `[현장 야간 이용 근거](${plan.site_access_source})`,
      plan.attire?.summary && `**옷차림** ${plan.attire.summary}`,
      highlights?.length && `**볼거리 · ${when(plan.observe_at)} 기준**\n${highlights.join('\n')}`,
      search?.incomplete && '일부 장소는 예보나 현장 정보를 확인하지 못했어요.',
      plan.forecast_recheck_recommended && '관측일이 가까워지면 구름과 강수 예보를 다시 확인해 주세요.',
    ].filter(Boolean).join('\n\n')
  }
  const originLine = result.origin && (result.origin.representative || search?.exclude_origin)
    ? `출발 기준은 ${text(result.origin.name)}입니다.` : null
  if (recheck) {
    const day = kstNight.format(new Date(recheck.observing_night + 'T00:00:00+09:00'))
    return [`**${day} 밤 · ${text(recheck.place.name)}는 예보를 다시 확인할 후보예요.${recheck.place.kind === 'public_view' ? ' 주차 미확인.' : ''}**`,
      result.reason, originLine, isParkingSearch(search) ? parkingSearchSummary(search) :
        search ? describeSearch(search, recheck.forecast_coverage) : null].filter(Boolean).join('\n\n')
  }
  if (!plan) {
    if (isParkingSearch(search)) {
      const action = parkingHoldAction(search)
      return [
        `**${text(parkingHoldConclusion(search, result.origin))}**\n**보류 이유** ${result.reason}`,
        parkingHoldDetail(search), action && `${text(action.text)} [${text(action.label)}](${action.url})`,
        parkingSearchSummary(search), originLine,
      ].filter(Boolean).join('\n\n')
    }
    if (result.status === 'location_unresolved' && result.alternatives?.length > 1) {
      const options = result.alternatives.map(({ name, address }) => `- ${text(name)}${address ? ` (${text(address)})` : ''}`)
      return ['어느 지점에서 출발하시나요?', ...options].join('\n')
    }
    return [result.reason, search ? describeSearch(search) : null,
      originLine].filter(Boolean).join('\n\n')
  }
  if (plan.journey?.parking_only || plan.journey?.public_access) return formatParkingPlan(result, originLine)
  const { place, journey, conditions, sky_targets: targets, sky_quality: sky } = plan
  const observationTime = kstWithWeekday.format(new Date(plan.observe_at))
  const lines = [`**${sky ? `${when(plan.window.start_at)}~${when(plan.window.end_at)}` : observationTime}, ${text(place.name)}에서 별을 보는 걸 추천해요.**`]
  if (journey && !sky && search.travel_search === 'nearby') {
    lines.push(`확인한 관측 후보 중 가장 가깝고, 차로 약 ${duration(journey.driving_seconds)} 걸려요.${plan.nearby_reason ? ` ${plan.nearby_reason}` : ''}`)
  }
  if (journey && sky) {
    lines.push(`확인한 후보 중 차량과 주차 후 도보를 합친 편도 시간이 가장 짧아요.${plan.nearby_reason ? ` ${plan.nearby_reason}` : ''}`)
  }
  if (result.tonight_reason) lines.push(result.tonight_reason)
  if (sky) lines.push(describeNakedEyeSky(sky, conditions, plan.window))
  if (originLine) lines.push(originLine)
  const cloud = conditions.cloud_cover_pct.toFixed(0)
  const sightline = targets?.primary?.sightline === 'above_documented_obstruction'
    ? `추천 별은 [시야 자료](${targets.primary.sightline_source})에 기록된 장애물보다 높아요. 현장 관측은 미확인이에요.`
    : '현장 시야는 확인되지 않았어요.'
  if (!sky) lines.push(`**관측 조건** 해당 시간 구름 약 ${cloud}%, 강수확률 ${conditions.precipitation_probability_pct.toFixed(0)}% 예보예요. ${sightline}`)
  if (sky?.onsite_access_source) lines.push(`[현장 야간 이용 근거](${sky.onsite_access_source})`)
  if (plan.forecast_recheck_recommended) lines.push('먼 날짜의 예보이므로 출발 전에 구름과 강수 조건을 다시 확인해 주세요.')
  if (journey) {
    lines.push(`**가는 길${journey.reference_only ? ' · 차량 기준 참고' : ''}** ${when(journey.departure_at)} 출발 · 차량 약 ${duration(journey.driving_seconds)} · ${text(journey.parking.name)}에 주차 · 도보 약 ${duration(journey.walking_seconds)} · ${when(journey.arrival_at)} 도착 예상.`)
    lines.push(`[차량 길찾기](${journey.maps.driving}) · [주차 위치](${journey.maps.parking}) · [카카오 도보 길찾기](${journey.maps.walking}) · [관측 지점](${journey.maps.observation})`)
    if (journey.parking_return_at) lines.push(`**돌아오는 길** ${when(journey.observation_end_at)} 관측 종료 · 도보 약 ${duration(journey.return_walking_seconds)} · ${when(journey.parking_return_at)} 주차장 복귀 및 출차 가능 시간 추정. 대기 시간은 포함하지 않았어요. [귀가 차량 길찾기](${journey.maps.return_driving})`)
    lines.push('도보 시간은 연결을 확인한 지도 경로 기준이며, 카카오맵 길찾기는 경로를 다시 계산해요.')
    if (journey.night_access_basis === 'published_site_and_parking_with_mapped_walk') {
      lines.push(`공개 안내에서 [야외 야간 이용](${journey.night_access_sources.site})과 [주차장 개방](${journey.night_access_sources.parking})을, 지도에서 보행 연결을 확인했어요.`)
    } else {
      lines.push('지도 기록에서 주차장과 관측 지점까지의 보행로에 24시간 개방 근거를 확인했어요.')
    }
    if (journey.traffic_basis === 'current_at_lookup') lines.push('차량 예상 시간은 조회 시점의 교통 기준이에요.')
  }
  if (plan.travel_value) {
    const { compared_place: near, extra_outbound_seconds: extra, improvements: gains } = plan.travel_value
    const details = [gains.cloud_pct_points && `구름량 약 ${gains.cloud_pct_points}%p 감소`,
      gains.rain_probability_points && `강수확률 약 ${gains.rain_probability_points}%p 감소`,
      gains.less_moonlight && '달빛 영향 감소', gains.lower_regional_nightlight && '지역 위성 야간광이 낮음',
      gains.documented_sightline && '추천 별 방향의 시야 자료 확보'].filter(Boolean).join(' · ')
    lines.push(`**이동 비교** ${text(near)}보다 편도 약 ${duration(extra)} 더 걸려요. ${details}.`)
  }
  const { primary, additional } = targets ?? {}
  if (primary) lines.push(`**먼저 볼 별** ${primary.name} · ${primary.direction} 하늘의 고도 약 ${primary.altitude_deg}°를 보세요.`)
  if (additional?.length) lines.push(`**함께 볼 수 있는 대상** ${additional.map(item => `${item.name} (${item.direction} ${item.altitude_deg}°)`).join(', ')}.`)
  if (isParkingSearch(search)) lines.push(parkingSearchSummary(search))
  else if (search.incomplete || Number.isFinite(search.radius_meters)) lines.push(describeSearch(search, plan.forecast_coverage))
  return lines.join('\n\n')
}
