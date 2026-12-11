const form = document.querySelector('#observation-form')
const prompt = document.querySelector('#prompt')
const run = document.querySelector('#run')
const runLabel = document.querySelector('#run-label')
const progress = document.querySelector('#progress')
const result = document.querySelector('#result')
const locationChoice = document.querySelector('#use-location')
const newConversation = document.querySelector('#new-conversation')
let previous = []
let context
let consentedLocation

const date = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short' })
const time = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit', hour12: true })
const number = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 1 })
const gapNames = {
  requested_beyond_forecast: '일부 요청 시각이 예보 범위 밖', origin_data_missing: '출발지 예보 또는 야간광 자료 부족',
  discovery_data_missing: '일부 지도 자료 부족', discovery_shortlist: '지도 후보 선별 범위 제한',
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
  region_forecast_missing: '일부 지역의 하늘·예보 자료 미확인',
  region_forecast_limit: '지역 예보 검토 한도',
  parking_region_limit: '유망 지역의 주차장 조회 한도',
}

const isParkingSearch = search => search?.parking_only || search?.viewing_goal === 'naked_eye_sky'

function element(tag, className, value) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (value !== undefined) el.textContent = value
  return el
}

function dateTime(value) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? `${date.format(parsed)} ${time.format(parsed)}` : ''
}

function windowLabel(from, until) {
  const start = Date.parse(from)
  const end = Date.parse(until)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return dateTime(from)
  return date.format(start) === date.format(end) ? `${dateTime(from)} ~ ${time.format(end)}` : `${dateTime(from)} ~ ${dateTime(until)}`
}

function duration(value) {
  if (!Number.isFinite(value) || value < 0) return '자료 없음'
  const seconds = Math.round(value)
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder ? `${minutes}분 ${remainder}초` : `${minutes}분`
}

function approximateDrivingDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '자료 없음'
  const step = seconds >= 600 ? 5 : 1
  const minutes = Math.max(1, Math.round(seconds / 60 / step) * step)
  const hours = Math.floor(minutes / 60)
  return `약 ${[hours && `${hours}시간`, minutes % 60 && `${minutes % 60}분`].filter(Boolean).join(' ')}`
}

function mapLink(label, href) {
  if (typeof href !== 'string' || !href.startsWith('https://')) return null
  const link = element('a', 'map-link', `${label} ↗`)
  link.href = href
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  return link
}

const answerLinkUrl = String.raw`https://(?:[^\s()[\]<>]|\([^\s()<>]*\))+`
const answerInline = new RegExp(
  String.raw`\[([^\[\]\r\n]+)\]\((?:\[${answerLinkUrl}\]\((${answerLinkUrl})\)|(${answerLinkUrl}))\)|\*\*([^*\r\n]+)\*\*`, 'g')

function renderAnswerText(value) {
  const paragraph = element('p', 'answer-text')
  const text = String(value).replace(/\\([*\[\]()&])/g, '$1')
  let offset = 0
  for (const match of text.matchAll(answerInline)) {
    const [markup, label, wrappedUrl, url, bold] = match
    const next = bold ? element('strong', '', bold) : mapLink(label, wrappedUrl ?? url)
    paragraph.append(text.slice(offset, match.index), next ?? markup)
    offset = match.index + markup.length
  }
  paragraph.append(text.slice(offset))
  return paragraph
}

function infoCard(title) {
  const section = element('section', 'info-card panel')
  section.append(element('h3', '', title))
  return section
}

function renderWeather(conditions, window) {
  const card = infoCard('관측 조건')
  const metrics = element('dl', 'metrics')
  const entries = [
    ['구름량', conditions.cloud_cover_pct, '%'],
    ['강수 확률', conditions.precipitation_probability_pct, '%'],
    ['시정', Number.isFinite(conditions.visibility_meters) ? conditions.visibility_meters / 1000 : null, 'km'],
  ]
  for (const [label, value, unit] of entries) {
    if (!Number.isFinite(value) || value < 0) continue
    const group = element('div')
    group.append(element('dt', '', label), element('dd', '', `${number.format(value)}${unit}`))
    metrics.append(group)
  }
  if (metrics.children.length) card.append(metrics)
  const start = Date.parse(window?.start_at)
  const end = Date.parse(window?.end_at)
  if (Number.isFinite(start) && end > start) {
    const windowText = date.format(start) === date.format(end)
      ? `${time.format(start)} ~ ${time.format(end)}` : `${dateTime(window.start_at)} ~ ${dateTime(window.end_at)}`
    card.append(element('p', 'fine-print', `관측 시간대 ${windowText}`))
  }
  if (conditions.ground_visibility === 'unverified') card.append(element('p', 'fine-print', '예보 기준이며 현장 시야는 미확인이에요.'))
  return card
}

function targetPosition(target) {
  return [target.direction, Number.isFinite(target.altitude_deg) ? `고도 ${target.altitude_deg}°` : null].filter(Boolean).join(' · ')
}

function renderSky(targets) {
  const card = infoCard('먼저 찾을 별')
  card.append(element('p', 'target-name', targets.primary.name), element('p', 'target-position', targetPosition(targets.primary)))
  if (targets.primary.sightline === 'above_documented_obstruction') {
    const note = element('p', 'fine-print', '추천 별은 기록된 장애물보다 높아요.')
    const source = mapLink('시야 자료', targets.primary.sightline_source)
    if (source) note.append(' ', source)
    card.append(note)
  }
  if (targets.additional?.length) {
    const extras = element('ul', 'extra-targets')
    for (const target of targets.additional) {
      const item = element('li')
      item.append(element('strong', '', target.name), element('span', '', targetPosition(target)))
      extras.append(item)
    }
    card.append(extras)
  }
  return card
}

function renderHighlights(highlights, observeAt) {
  const card = infoCard('볼거리')
  card.append(element('p', 'fine-print', `${dateTime(observeAt)} 기준`))
  const list = element('ul', 'extra-targets')
  for (const item of highlights) {
    const target = element('li')
    const position = targetPosition(item) + (item.reference_name ? ` (${item.reference_name} 기준)` : '')
    target.append(element('strong', '', item.name), element('span', '', `${position}. ${item.hint}`))
    const source = mapLink('천문 자료', item.source)
    if (source) target.append(source)
    list.append(target)
  }
  card.append(list)
  return card
}

function renderDarkSky(sky) {
  const { measurement, site } = sky
  const card = infoCard(measurement ? '별이 많이 보일 만한 이유' : '맨눈 관측 유망')
  if (!measurement) {
    const light = sky.regional_nightlight
    const lighting = sky.limitations?.includes('local_lighting_unverified') ? '현장 조명과 ' : ''
    card.append(element('p', 'fine-print', `관측 시간대에 달은 지평선 아래예요. ${lighting}실제 맨눈 가시성은 현장에서 확인하지 못했어요.`))
    for (const link of [mapLink('열린 시야 근거', site?.source), mapLink('위성 야간광 자료', light?.source)].filter(Boolean)) card.append(' ', link)
    return card
  }
  const labels = { ground_sqm: '지상 SQM', naked_eye_limit: '맨눈 한계등급', modelled_zenith_mpsas: '모델 하늘 밝기' }
  card.append(element('p', 'target-position', `${labels[measurement.kind]} ${measurement.value} ${measurement.unit ?? ''}`.trim()),
    element('p', 'fine-print', `${measurement.observed_on} 기록 · 관측 시간대에는 달이 지평선 아래예요.`))
  for (const link of [mapLink('하늘 밝기 자료', measurement.source), mapLink('시야·조명 자료', site.source)].filter(Boolean)) {
    card.append(' ', link)
  }
  return card
}

function renderDeparture(journey, exitNote) {
  const summary = element('div', 'departure-summary')
  const departure = dateTime(journey.departure_at)
  const departureLabel = !journey.public_access && departure && (journey.departure_is_latest_safe_minute
    ? `${departure}까지` : journey.departure_user_specified === false ? `${departure} 무렵` : departure)
  const driving = journey.driving_display ?? approximateDrivingDuration(journey.driving_seconds)
  const trip = element('p', 'departure-line')
  if (departureLabel) trip.append(element('strong', '', `${departureLabel} 출발`))
  if (driving !== '자료 없음') trip.append(element('span', '', `편도 ${driving}`))
  const directions = mapLink(journey.public_access ? '접근 지점 길찾기' : '카카오 차량 길찾기', journey.maps?.driving)
  if (directions) directions.className += ' departure-link'
  if (trip.children.length) summary.append(trip)
  if (directions) summary.append(directions)
  if (journey.traffic_basis === 'current_at_lookup' && driving !== '자료 없음') {
    summary.append(element('p', 'fine-print', '차량 시간은 조회 시점 교통 기준 추정치예요.'))
  }
  if (exitNote) summary.append(element('p', 'fine-print', exitNote))
  return summary
}

function renderWeatherRecheck(plan) {
  const { forecast_coordinates: location, window, observe_at, conditions } = plan
  const section = element('div', 'weather-recheck')
  const button = element('button', 'weather-recheck-button', '이 장소·시간 예보 다시 확인')
  button.type = 'button'
  const status = element('p', 'fine-print')
  status.setAttribute('role', 'status')
  section.append(button, status)
  button.addEventListener('click', async () => {
    if (button.disabled) return
    button.disabled = true
    status.textContent = '같은 장소와 관측 시간대의 예보를 확인하고 있어요.'
    try {
      const response = await fetch('/api/recheck-weather', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location, window, observe_at }) })
      const data = await response.json()
      if (!response.ok) {
        status.textContent = data.error || '예보를 확인하지 못했어요.'
        return
      }
      if (data.status === 'expired') {
        status.textContent = '안내한 관측 시간대가 지났어요. 새 관측 계획을 검색해 주세요.'
        return
      }
      if (data.status !== 'checked') {
        status.textContent = '해당 관측 시간대 전체의 예보를 확보하지 못했어요.'
        return
      }
      const { weather } = data
      const percent = value => `${Math.round(value)}%`
      const measures = [
        ['최대 구름량', 'max_cloud_cover_pct', percent],
        ['최대 강수 확률', 'max_precipitation_probability_pct', percent],
        ['최소 시정', 'min_visibility_meters', value => `${number.format(value / 1000)}km`],
      ].map(([label, key, format]) => {
        if (!Number.isFinite(weather[key])) return `${label} 미확인`
        const current = format(weather[key])
        const previous = Number.isFinite(conditions?.[key]) ? format(conditions[key]) : current
        return `${label} ${previous === current ? `약 ${current}` : `약 ${previous} → 약 ${current}`}`
      })
      const decision = weather.weather_unfavorable === null ? '시간대 전체의 예보를 확보하지 못했어요.'
        : weather.weather_unfavorable ? '갱신한 예보에서 관측에 불리한 시간이 확인됐어요.'
          : '해당 구간의 구름·강수·시정이 관측 기상 기준을 충족해요.'
      status.textContent = `${decision} ${measures.join(' · ')}. 이번 확인 범위는 예보예요.`
    } catch {
      status.textContent = '예보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.'
    } finally {
      button.disabled = false
    }
  })
  return section
}

function renderJourney(journey, place) {
  const card = infoCard(journey.parking_only ? '주차와 출차' : journey.reference_only ? '가는 길 · 차량 기준 참고' : '가는 길')
  const steps = element('ol', 'steps')
  const route = []
  if (!journey.parking_only) route.push(
    ['출발', dateTime(journey.departure_at), null, null],
    ['차량 이동', duration(journey.driving_seconds), '차량 길찾기', journey.maps?.driving])
  route.push(['주차', journey.parking?.name, '주차 위치', journey.maps?.parking])
  if (journey.parking_only && journey.viewing_area) route.push(['별 볼 자리', journey.viewing_area, null, null])
  if (journey.parking_only) route.push(
    ['관측 종료·출차 예상', dateTime(journey.parking_exit_at), '귀가 차량 길찾기', journey.maps?.return_driving])
  else route.push(
    ['도보', duration(journey.walking_seconds), '도보 길찾기', journey.maps?.walking],
    ['관측 지점', place.name, '지점 보기', journey.maps?.observation])
  if (journey.parking_return_at) route.push(
    ['관측 종료', dateTime(journey.observation_end_at), null, null],
    ['돌아오는 도보', duration(journey.return_walking_seconds), '복귀 도보 길찾기', journey.maps?.return_walking],
    ['복귀·출차 예상', dateTime(journey.parking_return_at), '귀가 차량 길찾기', journey.maps?.return_driving],
  )
  for (const [label, value, linkText, href] of route) {
    const step = element('li')
    const info = element('div', 'step-info')
    info.append(element('span', '', label), element('strong', '', value || '자료 없음'))
    step.append(info)
    const link = mapLink(linkText, href)
    if (link) step.append(link)
    steps.append(step)
  }
  card.append(steps)
  if (journey.parking_return_at) card.append(element('p', 'fine-print', '복귀 예상에는 출차 대기 시간이 포함되지 않아요.'))
  if (!journey.parking_only && journey.traffic_basis === 'current_at_lookup') {
    card.append(element('p', 'fine-print', '차량 시간은 조회 시점 교통 기준 추정치예요.'))
  }
  if (journey.night_access_basis === 'map_24_7_parking_and_walk') {
    card.append(element('p', 'fine-print', '지도에서 주차장과 보행로의 24시간 개방 근거를 확인했어요.'))
  }
  if (journey.parking_only) {
    const { parking, site, entry, exit } = journey.night_access_sources ?? {}
    for (const link of [mapLink('야간 주차 근거', parking), mapLink('현장 이용 근거', site),
      mapLink('진입 시간 근거', entry), mapLink('출차 시간 근거', exit)].filter(Boolean)) card.append(' ', link)
  }
  if (journey.night_access_basis === 'published_site_and_parking_with_mapped_walk') {
    const line = element('p', 'fine-print', '공개 안내의 야간 이용·주차장 개방과 지도 보행 연결을 확인했어요.')
    const source = mapLink('야간 이용 근거', journey.night_access_sources?.site)
    if (source) line.append(' ', source)
    card.append(line)
  }
  return card
}

function renderSearch(search, expanded = false, selectedCoverage, parkingDisplay) {
  const parkingSearch = isParkingSearch(search)
  const details = element('details', 'search panel')
  details.open = expanded
  const summary = element('summary', '', '탐색 내역')
  if (search.incomplete) summary.append(element('span', 'incomplete', '탐색 미완료'))
  details.append(summary)
  const lines = element('dl', 'search-rows')
  const start = dateTime(search.start_at)
  const end = dateTime(search.end_at)
  const scope = search.discovery_scope
  const count = (value, unit = '곳') => Number.isFinite(value) ? `${value}${unit}` : null
  const regions = labels => labels?.length ? [...new Set(labels)].join(' · ') : null
  const rows = [
    [parkingSearch ? '계획 검토 범위' : '탐색 시간 범위', start && end ? `${start} ~ ${end}` : '확인할 수 있는 예보 구간 없음'],
    ...(parkingDisplay?.timing ?? []),
    ['차량 주행 한도', Number.isFinite(search.max_travel_minutes) ? `${search.max_travel_minutes}분` : null],
    ['지도 탐색 직선 반경', !parkingSearch && Number.isFinite(search.radius_meters) ? `${number.format(search.radius_meters / 1000)}km` : null],
    ['지역 예보', count(scope?.regions_checked)],
    ['예보를 확인한 지역', regions(scope?.forecast_regions)],
    ['하늘 조건이 유망한 지역', count(scope?.promising_regions)],
    ['관측 후보를 검토한 지역', [count(scope?.parking_regions_checked), regions(scope?.parking_regions)].filter(Boolean).join(' · ') || null],
    ['주차장 후보', parkingSearch ? count(search.discovered_places) : null],
    ['공개 관측 장소 후보', count(search.public_discovered_places)],
    ...(parkingDisplay?.checks ?? []),
    [parkingSearch ? '주차장 좌표 예보 검토' : '예보 검토 지점',
      count(parkingSearch ? search.point_forecast_places_checked ?? search.examined_places : search.examined_places)],
    ['공개 관측 장소 좌표 예보 검토', count(search.public_point_forecasts_checked)],
    ['기상 조건에 맞는 후보', count(search.weather_qualified_places)],
    ['하늘과 시야의 근거', search.sky_evidence ? `${(search.sky_evidence.documented_dark_open_sky ?? 0) +
      (search.sky_evidence.promising_parking_sky ?? 0)}곳` : null],
    ['차량 경로 조회 시도', !parkingSearch && Number.isFinite(search.radius_meters) ? count(search.driving_routes_checked, '건') : null],
    [parkingSearch ? '야간 주차·관측 조건 통과' : '왕복 접근 조건 통과', count(search.round_trip_qualified_places)],
    ['공개 장소 차량 접근·관측 조건 통과', count(search.public_access_qualified_places)],
    ['확보한 예보의 마지막 시각', !parkingSearch && search.forecast_checked_to ? dateTime(search.forecast_checked_to) : null],
    ['이후 확보한 참고 예보', !parkingSearch && search.followup_forecast_checked_to ? dateTime(search.followup_forecast_checked_to) : null],
    ['선택한 장소에서 확보한 예보', selectedCoverage?.length
      ? selectedCoverage.map(range => `${dateTime(range.start_at)} ~ ${dateTime(range.end_at)}`).join(' · ') : null],
  ]
  for (const [label, value] of rows) {
    if (value === null) continue
    const row = element('div')
    row.append(element('dt', '', label), element('dd', '', value))
    lines.append(row)
  }
  details.append(lines)
  const gaps = search.gaps?.map(gap => parkingSearch && gap === 'night_access_unverified'
    ? '일부 후보의 야간 주차·현장 이용 미확인' : gapNames[gap]).filter(Boolean).join(' · ')
  if (search.incomplete && gaps) details.append(element('p', 'fine-print', gaps))
  if (search.reused_base_weather) details.append(element('p', 'fine-print', '확장 조회에서 빠진 예보 일부는 앞서 확인한 4일 자료를 사용했어요.'))
  return details
}

function showMessage(title, message, tone = '') {
  const note = element('article', `notice panel ${tone}`)
  note.append(element('h2', '', title), renderAnswerText(message))
  result.replaceChildren(note)
  return note
}

function showObservation({ observation, answer }) {
  if (!observation) return showMessage('별부름 답변', answer)
  if (observation.constraint_hold) {
    return showMessage(observation.search_area ? `${observation.search_area.name} 관측 장소` : '관측 추천 보류', answer, 'hold')
  }
  function appendDetails(label, text, expanded) {
    if (!text?.trim()) return
    const details = element('details', 'search panel')
    details.open = expanded
    details.append(element('summary', '', label), renderAnswerText(text))
    result.append(details)
  }
  function appendAnswer(alreadyShown) {
    if (answer?.trim() !== alreadyShown?.trim()) appendDetails('별부름 답변', answer, true)
  }
  if (observation.search_area) {
    const regionalAnswer = observation.region_answer || answer
    showMessage(`${observation.search_area.name} 관측 장소`, regionalAnswer, observation.plan ? '' : 'hold')
    appendAnswer(regionalAnswer)
    return
  }
  const { status, reason, tonight_reason: tonightReason, plan, search, recheck, parking_display: parkingDisplay } = observation
  if (recheck?.place?.name && recheck.observing_night) {
    const day = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short' })
      .format(new Date(recheck.observing_night + 'T00:00:00+09:00'))
    const parking = recheck.place.kind === 'public_view' ? ' · 주차 미확인' : ''
    showMessage('예보를 다시 확인할 밤', `${day} 밤 · ${recheck.place.name}${parking}\n${reason || ''}`, 'hold')
    appendAnswer(reason)
    if (search) result.append(renderSearch(search, false, recheck.forecast_coverage, parkingDisplay))
    return
  }
  if (!plan?.place?.name || !dateTime(plan.observe_at)) {
    const heading = observation.hold_conclusion || (status === 'no_plan' ? '관측 추천 보류' : '별부름 답변')
    const parkingSearch = isParkingSearch(search)
    const message = observation.hold_conclusion && reason ? `보류 이유 · ${reason}` : reason
    const notice = showMessage(heading, message || (!parkingSearch && answer) || '관측 계획을 확인하지 못했어요.', status === 'no_plan' ? 'hold' : '')
    if (observation.hold_detail) notice.append(renderAnswerText(observation.hold_detail))
    const action = observation.hold_action
    const contact = action && mapLink(action.label, action.url)
    if (contact) notice.append(element('p', 'fine-print', action.text), contact)
    if (parkingDisplay) {
      notice.append(element('h3', '', '확인 범위'), element('p', 'fine-print', parkingDisplay.summary))
    }
    if (search) result.append(renderSearch(search, !parkingSearch, undefined, parkingDisplay))
    appendDetails('적용한 조건', observation.constraints_answer, true)
    if (status !== 'constraint_unverified') appendAnswer(message || (!parkingSearch && answer))
    return
  }

  const hero = element('article', 'recommendation panel')
  const parkingOnly = plan.journey?.parking_only
  const publicAccess = plan.journey?.public_access
  const carObservation = parkingOnly || publicAccess
  hero.append(element('p', 'plan-status', publicAccess
    ? `${plan.remote_alternative ? '원거리 대안 · ' : ''}차량 접근 가능 · 주차 미확인`
    : plan.remote_alternative ? '원거리 대안' : status === 'observe_today'
    ? plan.journey?.parking_only ? '오늘 밤 관측 유망' : '오늘 밤 관측 가능'
    : '다음 관측 기회'))
  const time = carObservation && plan.window
    ? windowLabel(plan.window.start_at, plan.window.end_at) : dateTime(plan.observe_at)
  if (carObservation) hero.append(element('h2', 'place', plan.place.name), element('p', 'observe-at', time),
    renderDeparture(plan.journey, plan.exit_timing_note))
  else hero.append(element('h2', 'observe-at', time), element('p', 'place', plan.place.name))
  if (tonightReason) hero.append(element('p', 'reason', tonightReason))
  if (!plan.journey) hero.append(element('p', 'stay', '이 위치에서 관측 · 차량 이동 없음'))
  if (publicAccess) {
    hero.append(element('p', 'reason', '이 경로는 접근 지점까지예요. 주차할 수 있는 장소를 확인한 뒤 방문 여부를 결정하세요.'))
    if (plan.short_window_note) hero.append(element('p', 'reason', plan.short_window_note))
    const source = mapLink('공개 장소 이용 근거', plan.journey.night_access_sources?.site)
    if (source) hero.append(source)
  }
  if (carObservation && observation.parking_plan_coverage) {
    hero.append(element('p', 'reason', observation.parking_plan_coverage))
  }
  if (carObservation && observation.parking_trip_comparison) {
    hero.append(element('p', 'reason', observation.parking_trip_comparison))
  }
  if (carObservation && plan.sky_quality) {
    const maxCloud = plan.conditions?.max_cloud_cover_pct
    const basis = plan.sky_quality.measurement ? '하늘 밝기 기록과 열린 시야 자료' : '주변 야간광과 열린 시야 자료'
    const sky = Number.isFinite(maxCloud) ? ` · 달은 지평선 아래 · 구름 최대 약 ${Math.round(maxCloud)}%로 예보` : ''
    hero.append(element('p', 'reason', `${basis}${sky}`))
  }
  if (!carObservation && plan.sky_quality && plan.journey) {
    hero.append(element('p', 'reason', '확인한 후보 중 차량과 주차 후 도보를 합친 편도 시간이 가장 짧아요.'))
    if (plan.nearby_reason) hero.append(element('p', 'reason', plan.nearby_reason))
  }
  if (plan.forecast_recheck_recommended) {
    hero.append(element('p', 'reason', '먼 날짜의 예보예요. 출발 전에 구름과 강수 조건을 다시 확인해 주세요.'))
    if (carObservation && plan.forecast_coordinates && plan.window) hero.append(renderWeatherRecheck(plan))
  }
  const cards = element('div', 'conditions-grid')
  if (plan.sky_quality) cards.append(renderDarkSky(plan.sky_quality))
  if (plan.conditions) cards.append(renderWeather(plan.conditions, plan.window))
  if (plan.sky_targets?.primary?.name && !plan.sky_quality) cards.append(renderSky(plan.sky_targets))

  result.replaceChildren(hero)
  appendAnswer()
  appendDetails('확인한 조건과 후보', observation.constraints_answer, true)
  if (carObservation) {
    if (parkingOnly) {
      const route = renderJourney(plan.journey, plan.place)
      if (plan.short_window_note) route.append(element('p', 'reason', plan.short_window_note))
      result.append(route)
    }
    if (plan.attire?.summary) {
      const attire = infoCard('옷차림')
      attire.append(element('p', '', plan.attire.summary))
      result.append(attire)
    }
    if (plan.sky_highlights?.length) result.append(renderHighlights(plan.sky_highlights, plan.observe_at))
    const later = plan.wait_alternative
    if (later) {
      const alternative = infoCard('다른 밤까지 기다리면')
      const traffic = later.traffic_basis === 'current_at_lookup' || plan.journey.traffic_basis === 'current_at_lookup'
        ? ' (조회 시점 교통 기준)' : ''
      const comparison = later.reason || (later.saved_driving_seconds > 0 &&
        `편도 ${later.saved_driving_display ?? approximateDrivingDuration(later.saved_driving_seconds)} 절약${traffic}`)
      alternative.append(element('p', '', [windowLabel(later.window.start_at, later.window.end_at), later.place.name,
        later.parking_unverified && '주차 미확인', comparison].filter(Boolean).join(' · ')))
      result.append(alternative)
    }
  }
  if (cards.children.length) {
    if (carObservation) {
      const details = element('details', 'search panel')
      details.append(element('summary', '', '하늘과 시야 근거'), cards)
      result.append(details)
    } else result.append(cards)
  }
  if (plan.journey && !carObservation) result.append(renderJourney(plan.journey, plan.place))
  if (plan.sky_quality && plan.sky_targets?.primary?.name && !plan.sky_highlights?.length) {
    const details = element('details', 'search panel')
    details.append(element('summary', '', '찾아볼 별과 행성'), renderSky(plan.sky_targets))
    result.append(details)
  }
  if (search) result.append(renderSearch(search, false, plan.forecast_coverage, parkingDisplay))
}

locationChoice.addEventListener('change', () => {
  if (locationChoice.checked) return
  consentedLocation = undefined
  if (context?.origin?.label === '현재 위치') {
    const { origin, ...remaining } = context
    context = remaining
  }
})
newConversation.addEventListener('click', () => {
  previous = []
  context = undefined
  consentedLocation = undefined
  locationChoice.checked = false
  newConversation.hidden = true
  prompt.value = ''
  showMessage('새 대화', '관측 지역이나 출발할 곳을 적어 주세요.')
})

function getCurrentLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('이 환경에서 위치를 가져올 수 없어요.'))
      return
    }
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      resolve({ lat: coords.latitude, lng: coords.longitude })
    }, error => {
      let message = '위치를 가져오지 못했어요.'
      if (error.code === 1) message = '위치 권한이 거부됐어요.'
      if (error.code === 3) message = '위치 확인 시간이 지났어요.'
      reject(new Error(message))
    }, { timeout: 10_000, maximumAge: 0 })
  })
}

form.addEventListener('submit', async event => {
  event.preventDefault()
  const question = prompt.value.trim()
  if (run.disabled) return
  if (!question) {
    progress.textContent = '질문을 입력해주세요.'
    return
  }
  run.disabled = true
  locationChoice.disabled = true
  newConversation.disabled = true
  prompt.readOnly = true
  result.setAttribute('aria-busy', 'true')
  try {
    let location
    if (locationChoice.checked && !consentedLocation) {
      runLabel.textContent = '현재 위치 확인 중'
      progress.textContent = '브라우저가 위치 권한을 요청하면 허용 여부를 선택해 주세요.'
      showMessage('현재 위치 확인 중', '위치를 확인하면 관측 계획을 찾아요.', 'waiting')
      try {
        consentedLocation = await getCurrentLocation()
      } catch (error) {
        showMessage('현재 위치를 확인하지 못했어요', `${error.message} 동네나 가까운 역을 직접 적어주세요.`, 'hold')
        return
      }
    }
    if (locationChoice.checked) location = consentedLocation
    runLabel.textContent = '관측 계획 찾는 중'
    progress.textContent = '예보와 관측 조건을 확인하고 있어요.'
    showMessage('관측 조건 확인 중', '별부름이 보낸 답변을 기다리고 있어요.', 'waiting')
    const response = await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: question, location, previous: previous.length ? previous : undefined, context }) })
    const data = await response.json()
    if (response.ok) {
      showObservation(data)
      previous = [...previous, question].slice(-3)
      context = data.context ?? context
      newConversation.hidden = false
    }
    else showMessage('실행하지 못했어요', data.error || '잠시 후 다시 실행해주세요.', 'hold')
  } catch {
    showMessage('연결하지 못했어요', '로컬 서버가 실행 중인지 확인하고 다시 시도해주세요.', 'hold')
  } finally {
    run.disabled = false
    locationChoice.disabled = false
    newConversation.disabled = false
    prompt.readOnly = false
    runLabel.textContent = '관측 계획 찾기'
    progress.textContent = ''
    result.setAttribute('aria-busy', 'false')
  }
})
