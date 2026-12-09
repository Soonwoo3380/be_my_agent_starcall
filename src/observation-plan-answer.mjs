const timeOptions = { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }
const kst = new Intl.DateTimeFormat('ko-KR', timeOptions)
const kstWithWeekday = new Intl.DateTimeFormat('ko-KR', { ...timeOptions, weekday: 'short' })
const when = value => kst.format(new Date(value))
const text = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&')
function duration(seconds) {
  const rounded = Math.round(seconds)
  const extra = rounded % 60
  return `${Math.floor(rounded / 60)}분${extra ? ` ${extra}초` : ''}`
}
const gapLabels = {
  requested_beyond_forecast: '일부 요청 시각이 예보 범위 밖', origin_data_missing: '출발지 예보 또는 야간광 자료 부족',
  discovery_data_missing: '지도 자료 일부 부족', discovery_shortlist: '지도 후보 선별 범위 제한',
  candidate_forecast_missing: '일부 장소의 예보 부족', destination_limit: '장소 조회 한도', parking_data_missing: '주차 자료 부족',
  parking_shortlist: '주차 지점 조회 한도', driving_route_limit: '차량 경로 조회 한도', route_data_missing: '일부 차량 경로 조회 불가',
  candidate_data_missing: '일부 장소의 관측 자료 부족', night_access_unverified: '일부 후보의 야간 출입·보행 미확인',
  route_mode_unavailable: '요청한 이동 수단의 경로 확인 불가', search_deadline: '조회 시간 한도',
}

function describeSearch(search) {
  const range = search.end_at ? `${when(search.start_at)}부터 ${when(search.end_at)}까지` : '현재와 요청 시간대를 비교했지만 확인할 예보 구간이 없습니다'
  const drivingSearch = search.max_travel_minutes !== undefined
  const area = drivingSearch ? `차량 주행 한도 ${search.max_travel_minutes}분 · 지도 탐색 직선 반경 ${search.radius_meters / 1000}km` : null
  const limits = [area, search.exclude_origin ? '출발지 제외' : null].filter(Boolean).join(' · ')
  const routes = drivingSearch ? ` · 차량 경로 조회 시도 ${search.driving_routes_checked}건` : ''
  const gaps = search.gaps.map(reason => gapLabels[reason]).filter(Boolean)
  const coverage = search.incomplete ? `탐색 미완료${gaps.length ? ` (${gaps.join(', ')})` : ''}.` : '설정한 조건에 따른 탐색을 마쳤습니다.'
  return [`**탐색 시간 범위** ${range}`, limits ? `**탐색 조건** ${limits}` : null,
    `**확인 내역** 예보 검토 지점 ${search.examined_places}곳${routes}. ${coverage}`].filter(Boolean).join('\n\n')
}

export function formatObservationPlan(result) {
  const { plan, search } = result
  const originLine = result.origin && (result.origin.representative || search?.exclude_origin)
    ? `출발 기준은 ${text(result.origin.name)}입니다.` : null
  if (!plan) {
    return [result.reason, originLine, search ? describeSearch(search) : null].filter(Boolean).join('\n\n')
  }
  const { place, journey, conditions, sky_targets: targets } = plan
  const observationTime = kstWithWeekday.format(new Date(plan.observe_at))
  const lines = [`**${observationTime}, ${text(place.name)}에서 별을 보는 걸 추천해요.**`]
  if (result.tonight_reason) lines.push(result.tonight_reason)
  if (originLine) lines.push(originLine)
  const cloud = conditions.cloud_cover_pct.toFixed(0)
  lines.push(`**관측 조건** 해당 시간 구름 약 ${cloud}%, 강수확률 ${conditions.precipitation_probability_pct.toFixed(0)}% 예보예요. 현장 시야는 확인되지 않았어요.`)
  if (journey) {
    lines.push(`**가는 길** ${when(journey.departure_at)} 출발 · 차량 약 ${duration(journey.driving_seconds)} · ${text(journey.parking.name)}에 주차 · 도보 약 ${duration(journey.walking_seconds)} · ${when(journey.arrival_at)} 도착 예상.`)
    lines.push(`[차량 길찾기](${journey.maps.driving}) · [주차 위치](${journey.maps.parking}) · [카카오 도보 길찾기](${journey.maps.walking}) · [관측 지점](${journey.maps.observation})`)
    lines.push('도보 시간은 연결을 확인한 지도 경로 기준이며, 카카오맵 길찾기는 경로를 다시 계산해요.')
    if (journey.night_access_basis === 'published_site_and_parking_with_mapped_walk') {
      lines.push(`공개 안내에서 [야외 야간 이용](${journey.night_access_sources.site})과 [주차장 개방](${journey.night_access_sources.parking})을, 지도에서 보행 연결을 확인했어요.`)
    } else {
      lines.push('지도 기록에서 주차장과 관측 지점까지의 보행로에 24시간 개방 근거를 확인했어요.')
    }
    if (journey.traffic_basis === 'current_at_lookup') lines.push('차량 예상 시간은 조회 시점의 교통 기준이에요.')
  }
  const { primary, additional } = targets
  lines.push(`**먼저 볼 별** ${primary.name} · ${primary.direction} 하늘의 고도 약 ${primary.altitude_deg}°를 보세요.`)
  if (additional.length) lines.push(`**함께 볼 수 있는 대상** ${additional.map(item => `${item.name} (${item.direction} ${item.altitude_deg}°)`).join(', ')}.`)
  if (search.incomplete || search.max_travel_minutes !== undefined) lines.push(describeSearch(search))
  return lines.join('\n\n')
}
