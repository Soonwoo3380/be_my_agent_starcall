import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createDemoServer, readRun } from '../demo/server.mjs'

const location = { lat: 35.889, lng: 128.616 }
const question = '오늘 별 볼 수 있는 곳 찾아줘'

async function submitToServer(server, body, url = '/api/run') {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  Object.assign(request, { url, method: 'POST', headers: { host: 'localhost:4173', 'content-type': 'application/json' } })
  const response = new EventEmitter()
  response.setHeader = () => {}
  response.writeHead = status => { response.status = status; return response }
  response.end = data => response.emit('result', response.status, JSON.parse(data))
  const result = once(response, 'result')
  server.emit('request', request, response)
  return result
}

test('demo forwards only validated opt-in coordinates in the existing Agent payload', async () => {
  const inputs = []
  const server = createDemoServer({ apiKey: 'local-test-only', clock: () => Date.parse('2026-12-11T22:00:00+09:00'), async fetchAgent(url, options) {
    assert.match(url, /^https:\/\/byeolbureum-[\w-]+\.agent\.be-myagent\.ai\/agent\/v1\/run$/)
    inputs.push(JSON.parse(options.body))
    return Response.json({ outputs: [{ outputs: [{ results: { message: { text: '로컬 고정 응답' } } }] }] })
  } })
  assert.equal((await submitToServer(server, { prompt: '경북대 근처에서 별을 볼래.' }))[0], 200)
  const dateBlock = '[시연 페이지의 오늘 날짜 · 한국 시각]\n2026-12-11'
  assert.deepEqual(inputs[0], { input_value: `${dateBlock}\n\n[사용자 질문]\n경북대 근처에서 별을 볼래.` })
  assert.equal((await submitToServer(server, { prompt: question, location }))[0], 200)
  const coordinateBlock = '[시연 페이지 위치 정보]\n{"lat":35.889,"lng":128.616,"label":"현재 위치"}'
  assert.deepEqual(inputs[1], { input_value: `${coordinateBlock}\n\n${dateBlock}\n\n[사용자 질문]\n${question}` })
  const [status, reply] = await submitToServer(server, { prompt: question, location: { lat: 100, lng: 0 } })
  assert.equal(status, 400)
  assert.match(reply.error, /위치를 확인하지 못했어요/)
  assert.equal(inputs.length, 2)
})

class Element {
  children = []
  listeners = new Map()
  content = ''
  get textContent() { return this.content + this.children.map(child => child.textContent ?? child).join(' ') }
  set textContent(value) { this.content = value; this.children = [] }
  setAttribute() {}
  append(...elements) { this.children.push(...elements) }
  replaceChildren(...elements) { this.children = elements }
  addEventListener(name, handler) { this.listeners.set(name, handler) }
  fire(event) { return this.listeners.get(event)({ preventDefault() {} }) }
}

async function renderDemoReply(agent) {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  get('#prompt').value = question
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    fetch: async () => Response.json(readRun(agent)) })
  await get('#observation-form').fire('submit')
  return get('#result')
}

const agentReply = message => ({ outputs: [{ outputs: [{ results: { message } }] }] })

function renderToolReply(name, structured) {
  return renderDemoReply(agentReply({ text: '모델이 재서술한 답변', data: {
    content_blocks: [{ contents: [{ name, output: { structured_content: structured } }] }],
  } }))
}

test('a text-only Agent response displays short links with the original destinations', async () => {
  const driving = 'https://map.kakao.com/link/by/car/출발지,35.1,128.1/황매산,35.48,127.98'
  const parking = 'https://place.map.kakao.com/690862961'
  const source = 'https://www.gne.go.kr/magazine/user/bbs/BD_selectBbs.do?q_bbsDocNo=2559308&q_bbsSn=1392'
  const markup = [
    '**황매산 정상주차장**',
    `- [차량 길찾기](${driving})`,
    `- [카카오맵 주차장]([${parking}](${parking}))`,
    String.raw`- \[야간 이용 근거\]\(${source.replace('&', '\\&')}\)`,
    '- [위험한 링크](javascript:alert(1))',
    '<script>alert(1)</script>',
  ].join('\n')
  const demo = await renderDemoReply(agentReply({ text: markup }))
  const body = demo.children[0].children[1]
  const links = body.children.filter(child => child.href)
  assert.deepEqual(links.map(link => [link.textContent, link.href, link.target, link.rel]), [
    ['차량 길찾기 ↗', driving, '_blank', 'noopener noreferrer'],
    ['카카오맵 주차장 ↗', parking, '_blank', 'noopener noreferrer'],
    ['야간 이용 근거 ↗', source, '_blank', 'noopener noreferrer'],
  ])
  assert.match(body.textContent, /황매산 정상주차장\s*\n.*<script>alert\(1\)<\/script>/s)
  assert.doesNotMatch(body.textContent, /https:|\*\*황매산/)
})

test('a recommendation in the outer response blocks still renders as a card', async () => {
  const plan = { status: 'observe_today', plan: { place: { name: '황매산 정상주차장' },
    observe_at: '2026-12-12T23:30:00+09:00',
    journey: { parking_only: true, maps: { driving: 'https://map.kakao.com/directions' } },
  }, search: { parking_only: true, incomplete: true, round_trip_qualified_places: 1 } }
  const agent = agentReply({ data: { text: '텍스트 응답', content_blocks: [{ contents: [{ type: 'text' }] }] },
    content_blocks: [{ contents: [{ name: 'plan_stargazing', output: { structured_content: plan } }] }],
  })
  assert.equal(readRun(agent).observation.plan, plan.plan)
  const demo = await renderDemoReply(agent)
  assert.match(demo.children[0].textContent, /황매산 정상주차장.*카카오 차량 길찾기/s)
  assert.match(demo.children[0].textContent, /확인한 주차장은 이 한 곳.*더 가까운 곳이 있는지는 확인하지 못했어요/)
  assert.doesNotMatch(demo.children[0].textContent, /텍스트 응답|별부름 답변|차량 이동이 가장 짧아요/)
})

test('a remote parking alternative shows its driving time and the origin-area coverage', async () => {
  const result = { status: 'observe_today', plan: { place: { name: '합성 원거리 주차장' },
    observe_at: '2026-12-12T23:30:00+09:00', remote_alternative: true,
    journey: { parking_only: true, driving_seconds: 14_100, driving_display: '약 3시간 55분',
      maps: { driving: 'https://map.kakao.com/directions' } },
  }, search: { parking_only: true, round_trip_qualified_places: 1,
    discovery_scope: { origin_area: { gaps: ['naked_eye_evidence_missing'] } } } }
  const demo = await renderToolReply('plan_stargazing', result)
  assert.match(demo.children[0].textContent, /원거리 대안.*합성 원거리 주차장.*약 3시간 55분/s)
  assert.match(demo.children[0].textContent, /더 가까운 방문 계획을 확정하지 못했어요.*일부 후보는.*검증하지 못했어요/)
  assert.doesNotMatch(demo.children[0].textContent, /차량 이동이 가장 짧아요/)

  result.status = 'observe_later'
  result.plan.remote_alternative = false
  result.plan.place.name = '합성 가까운 주차장'
  result.plan.journey.driving_display = '약 25분'
  result.plan.today_trip_comparison = { place: { name: '합성 원거리 주차장' }, driving_display: '약 3시간 55분',
    saved_driving_display: '약 3시간 30분' }
  const later = await renderToolReply('plan_stargazing', result)
  assert.match(later.children[0].textContent, /합성 가까운 주차장.*약 25분.*오늘 합성 원거리 주차장.*편도 약 3시간 30분 줄어요/s)
})

test('a public viewpoint card links to a vehicle access point and preserves the unknown parking status', async () => {
  const driving = 'https://map.kakao.com/link/by/car/출발지,37.5,127.0/접근%20지점,37.8,127.3'
  const demo = await renderToolReply('plan_stargazing', { status: 'observe_today',
    plan: { place: { name: '합성 공개 전망대', kind: 'public_view' }, observe_at: '2026-12-12T22:30:00+09:00',
      window: { start_at: '2026-12-12T22:00:00+09:00', end_at: '2026-12-12T23:00:00+09:00' },
      journey: { public_access: true, parking_status: 'unverified', departure_at: '2026-12-12T21:15:00+09:00',
        driving_display: '약 35분', maps: { driving }, night_access_sources: { site: 'https://example.org/hours' } } },
    search: { viewing_goal: 'naked_eye_sky', public_access: true, public_point_forecasts_checked: 1 },
  })
  const hero = demo.children[0]
  assert.match(hero.textContent, /^차량 접근 가능 · 주차 미확인.*합성 공개 전망대.*편도 약 35분.*접근 지점 길찾기/s)
  assert.doesNotMatch(demo.textContent, /오후 9:15|주차와 출차|귀가 차량|도보/)
  assert.ok(hero.children.some(item => item.children?.some(link => link.href === driving)))
})

test('a regional result links to the observation site without implying a route or the user location', async () => {
  const demo = await renderToolReply('plan_stargazing', {
    status: 'observe_today', search_area: { name: '제주' },
    plan: { place: { name: '합성 제주 전망대', lat: 33.3, lng: 126.45 },
      observe_at: '2026-12-12T22:30:00+09:00',
      window: { start_at: '2026-12-12T22:00:00+09:00', end_at: '2026-12-12T23:00:00+09:00' },
      conditions: { max_cloud_cover_pct: 5 },
      sky_quality: { moonless_window: true, site: { source: 'https://example.org/view' } },
    },
  })
  assert.match(demo.textContent, /제주 관측 추천.*합성 제주 전망대.*관측 장소 위치/s)
  assert.doesNotMatch(demo.textContent, /차량 이동 없음|차량 길찾기|출발하시나요/)
  const locationLink = demo.children[0].children[1].children.find(child => child.textContent === '관측 장소 위치 ↗')
  assert.match(locationLink.href, /,33\.3,126\.45$/)
})

test('the first nationwide recommendation remains visible when the Agent truncates tool details', async () => {
  const { formatObservationPlan } = await import('../src/observation-plan-answer.mjs')
  const result = { status: 'observe_today', search_area: { name: '전국' },
    request_context: { search_area: '전국', viewing_goal: 'naked_eye_sky', tonight_only: true },
    plan: { place: { name: '합성 전국 관측지', lat: 33.3, lng: 126.45 }, observe_at: '2026-12-11T22:30:00+09:00',
      window: { start_at: '2026-12-11T22:00:00+09:00', end_at: '2026-12-11T23:00:00+09:00' },
      conditions: { max_cloud_cover_pct: 5 }, sky_quality: { moonless_window: true, site: { source: 'https://example.org/view' } },
      site_access_source: 'https://example.org/night-access' },
    search: { incomplete: true, gaps: ['parking_region_limit'], forecast_coverage: { sample: 'x'.repeat(6000) } } }
  const answer = formatObservationPlan(result)
  const content = [{ type: 'text', text: answer }]
  const output = { content, structured_content: result, is_error: false, result_type: 'tool' }
  const serialized = JSON.stringify(output)
  const truncated = serialized.slice(0, 6000) + `\n...[truncated tool=plan_stargazing original_chars=${serialized.length} keep_chars=6000; request a smaller window/limit next time]`
  for (const toolOutput of [output, truncated]) {
    const agent = agentReply({ text: answer, content_blocks: [{ contents: [{ name: 'plan_stargazing',
      tool_input: result.request_context, output: toolOutput }] }] })
    const demo = await renderDemoReply(agent)
    assert.match(demo.textContent, /전국 관측 추천.*합성 전국 관측지.*12월 11일.*오후 10:00.*관측 장소 위치.*현장 야간 이용 근거.*일부 장소/s)
    assert.doesNotMatch(demo.textContent, /차량 길찾기|가까운 역을 알려주세요/)
    const links = demo.children[0].children[1].children.filter(child => child.href)
    assert.match(links.find(link => link.textContent === '관측 장소 위치 ↗').href, /,33\.3,126\.45$/)
    assert.equal(links.find(link => link.textContent === '현장 야간 이용 근거 ↗').href, result.plan.site_access_source)
  }
})

test('an ambiguous origin shows the station choices and asks a single question', async () => {
  const result = { status: 'location_unresolved', reason: '출발지를 하나로 확인하지 못했습니다.',
    alternatives: [{ name: '가상역 1호선', address: '가상시 첫길 1' }, { name: '가상역 2호선', address: '가상시 다른길 2' }] }
  const demo = await renderToolReply('plan_stargazing', result)
  assert.match(demo.children[0].textContent, /어느 지점에서 출발하시나요\?.*가상역 1호선.*가상역 2호선/s)
  assert.equal(demo.children[0].textContent.split('?').length - 1, 1)
})

test('parking registration attempts, matches and gaps carry the same meaning to the tool and demo', async () => {
  const { formatObservationPlan } = await import('../src/observation-plan-answer.mjs')
  const start = '2026-12-12T21:00:00+09:00'
  const end = '2026-12-12T22:00:00+09:00'
  const next = '2026-12-13T22:00:00+09:00'
  const result = { status: 'no_plan', reason: '같은 주차장으로 등록을 확인하지 못했어요. 남은 지역은 조회 한도로 미확인이에요.',
    search: { parking_only: true, start_at: start, end_at: next, compared_ranges: [
      { start_at: start, end_at: end }, { start_at: next, end_at: next },
    ], forecast_available_to: '2026-12-16T23:00:00+09:00', forecast_checked_to: next,
    kakao_parking_checked: 1, kakao_parking_matched: 0, kakao_parking_unmatched: 1, kakao_parking_failed: 0,
    driving_routes_checked: 0, incomplete: true, gaps: ['parking_region_limit'] } }
  const demo = await renderToolReply('plan_stargazing', result)
  for (const answer of [formatObservationPlan(result), demo.children[0].textContent]) {
    assert.match(answer, /이번 탐색에서 방문 계획을 확정하지 못했어요.*등록을 확인하지 못했어요.*확인 범위/s)
    assert.match(answer, /실제로 비교한 관측 구간 2개.*가장 늦은 시각 12월 16일/s)
    assert.match(answer, /등록 조회 1건 시도 · 등록 일치 0곳 · 등록 미확인 1건 · 차량 경로 조회 0건 시도/)
    assert.doesNotMatch(answer, /등록 확인 1곳|확인된 주차장 1곳|반경|직선거리/)
  }
  assert.match(demo.textContent, /등록 조회 실패 0건/)
  result.search.kakao_parking_checked = 2
  result.search.kakao_parking_matched = 1
  result.search.point_forecast_places_checked = 1
  result.search.matched_parking_outcomes = [{
    kakao_place_id: '501', name: '합성 등록 주차장', forecast_days: 4, forecast_status: 'checked',
    route_lookup_attempted: false, reasons: ['night_access_unverified'],
  }]
  const matched = await renderToolReply('plan_stargazing', result)
  assert.match(matched.textContent, /합성 등록 주차장.*야간 진입·출차.*주차장 좌표 예보 검토 1곳/s)
  assert.doesNotMatch(matched.textContent, /확인해 보세요|차량 길찾기/)
  Object.assign(result.search.matched_parking_outcomes[0], {
    kakao_place_id: '20512978', name: '거린사슴전망대주차장',
  })
  const withAction = await renderToolReply('plan_stargazing', result)
  const contactUrl = 'https://www.visitjeju.net/kr/tourInfo/inquiry?menuId=DOM_000001703002001001&tap=one'
  assert.match(withAction.textContent, /거린사슴전망대주차장의 야간 진입·출차 가능 여부를 확인해 보세요/)
  assert.ok(withAction.children[0].children.some(el => el.href === contactUrl))
  assert.ok(formatObservationPlan(result).includes(contactUrl))
  assert.doesNotMatch(withAction.textContent, /차량 길찾기/)
  result.search.matched_parking_outcomes[0].reasons = ['parking_weather_unfavorable']
  const weatherHold = await renderToolReply('plan_stargazing', result)
  assert.doesNotMatch(weatherHold.textContent, /제주관광정보센터|차량 길찾기/)
})

test('focused evaluation falls back to the tool answer when the Agent has no summary', async () => {
  const focus = { focus: 'clouds_and_moon', answer: '구름 8% 예보예요. 달은 지평선 아래에 있어요.' }
  const tool = { name: 'evaluate_location', output: { structured_content: focus } }
  const clouds = await renderDemoReply(agentReply({ content_blocks: [{ contents: [tool] }] }))
  assert.ok(clouds.textContent.includes(focus.answer))
  assert.doesNotMatch(clouds.textContent, /점수|대기질|탐색 내역|재서술/)

})

test('the Agent summary survives two direction tools and both answers are available as a fallback', async () => {
  const contents = ['오리온자리', '목성'].map(name => ({ name: 'evaluate_location',
    output: { structured_content: { focus: 'target_direction', answer: `${name} 방향 확인`, target_direction: { name } } } }))
  const summary = '오리온자리는 남동쪽이고 목성은 동쪽이에요.'
  const summarized = await renderDemoReply(agentReply({ text: summary, content_blocks: [{ contents }] }))
  assert.match(summarized.textContent, new RegExp(summary))
  const fallback = await renderDemoReply(agentReply({ content_blocks: [{ contents }] }))
  assert.match(fallback.textContent, /오리온자리 방향 확인.*목성 방향 확인/s)
  const partial = await renderDemoReply(agentReply({ text: '목성은 동쪽이에요.', content_blocks: [{ contents }] }))
  assert.match(partial.textContent, /목성은 동쪽이에요.*오리온자리 방향 확인/s)
})

test('the demo forwards previous plan conditions and does not forward previously used coordinates', async () => {
  const inputs = []
  const server = createDemoServer({ apiKey: 'local-test-only', clock: () => Date.parse('2026-12-11T22:00:00+09:00'),
    async fetchAgent(_, options) {
      inputs.push(JSON.parse(options.body).input_value)
      return Response.json(agentReply({ text: '내일 밤의 관측 조건을 확인했어요.' }))
    } })
  const [status] = await submitToServer(server, { prompt: '그럼 내일은?',
    previous: ['오늘 밤 동대구역에서 반 시간 안에 차로 갈 만한 곳 있어?'],
    context: { origin: '동대구역', travel_mode: 'car', max_travel_minutes: 30, tonight_only: true } })
  assert.equal(status, 200)
  assert.match(inputs[0], /시연 대화의 이전 사용자 질문.*반 시간.*시연 대화의 이전 조회 조건.*"origin":"동대구역".*"max_travel_minutes":30.*2026-12-11.*그럼 내일은\?/s)
  await submitToServer(server, { prompt: '그럼 내일은?', context: { origin: { ...location, label: '현재 위치' }, max_travel_minutes: 30 } })
  await submitToServer(server, { prompt: '그럼 내일은?', context: { origin: { ...location, label: '테스트 입력 지점' }, max_travel_minutes: 30 } })
  assert.ok(inputs[2].includes(JSON.stringify({ max_travel_minutes: 30, origin: { ...location, label: '테스트 입력 지점' } })))
  assert.doesNotMatch(inputs[1], /"lat"|"lng"|시연 페이지 위치 정보/)
})

test('a recommendation card keeps the Agent answer and a failed required constraint suppresses the suggestion', async () => {
  const plan = { status: 'observe_today', plan: { place: { name: '전망대' }, observe_at: '2026-12-12T22:30:00+09:00' } }
  const reply = structured => agentReply({ text: '전망대를 추천해요. 추가 질문의 답은 목성 동쪽이에요.',
    content_blocks: [{ contents: [{ name: 'plan_stargazing', output: { structured_content: structured } }] }] })
  assert.match((await renderDemoReply(reply(plan))).textContent, /전망대.*목성 동쪽/s)
  const held = await renderDemoReply(reply({ status: 'constraint_unverified', reason: '해안 여부를 확인하지 못했어요.' }))
  assert.match(held.textContent, /해안 여부를 확인하지 못했어요/)
  assert.doesNotMatch(held.textContent, /전망대를 추천/)
})

test('a constrained hold keeps separate verified conditions and fills omitted requested measurements', async () => {
  const plan = { name: 'plan_stargazing', output: { structured_content: { status: 'no_plan',
    search_area: { name: '제주 동쪽' }, reason: '확인한 범위에서 밤에 이용할 곳을 확정하지 못했어요.' } } }
  const weather = { name: 'evaluate_location', output: { structured_content: { focus: 'clouds_and_precipitation',
    cloud_cover_pct: 51, precipitation_probability_pct: 2, answer: '제주공항 구름 51%, 강수확률 2%예요.' } } }
  const misleading = '서쪽 전망대로 가세요. 구름과 강수확률은 확인했습니다.'
  const hold = await renderDemoReply(agentReply({ text: misleading, content_blocks: [{ contents: [plan, weather] }] }))
  assert.match(hold.textContent, /제주 동쪽.*확정하지 못했어요.*구름 51%.*강수확률 2%/s)
  assert.doesNotMatch(hold.textContent, /서쪽 전망대로 가세요/)
  const measured = await renderDemoReply(agentReply({ text: '구름과 강수확률은 확인했습니다.', content_blocks: [{ contents: [weather] }] }))
  assert.match(measured.textContent, /구름은 51%.*강수확률은 2%/s)
})

test('rechecking requests the original forecast coordinates and window, then reports changes, gaps and expiration', async () => {
  const window = { start_at: '2026-12-12T23:30:00+09:00', end_at: '2026-12-13T00:30:00+09:00' }
  const observeAt = '2026-12-13T00:00:00+09:00'
  const forecastQueries = []
  let now = Date.parse('2026-12-10T18:00:00+09:00')
  const cloud = [15, 80, 20]
  const demo = createDemoServer({ apiKey: '', clock: () => now, async forecastWeather(points, days) {
    forecastQueries.push({ points, days })
    return [{ weather: { value: { time: ['2026-12-12T23:00', '2026-12-13T00:00', '2026-12-13T01:00'],
      cloud_cover: cloud, weather_code: [0, 3, 0], precipitation_probability: [5, 12, 8],
      precipitation: [0, 0, 0], visibility: [25_000, 18_000, 22_000] } } }]
  } })
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const plan = { place: { name: '합성 주차장', lat: 35.9, lng: 128.7 }, forecast_coordinates: location,
    observe_at: observeAt, window, conditions: { max_cloud_cover_pct: 12, max_precipitation_probability_pct: 5 },
    forecast_recheck_recommended: true,
    journey: { parking_only: true, departure_at: '2026-12-12T22:00:00+09:00', driving_seconds: 3600,
      maps: { driving: 'https://map.kakao.com/directions' } } }
  get('#prompt').value = question
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    fetch: async (url, options) => {
      if (url === '/api/run') return Response.json({ observation: { status: 'observe_later', plan } })
      const payload = JSON.parse(options.body)
      assert.deepEqual(payload, { location, window, observe_at: observeAt })
      const [status, reply] = await submitToServer(demo, payload, url)
      return Response.json(reply, { status })
    } })
  await get('#observation-form').fire('submit')
  const hero = get('#result').children[0]
  assert.match(hero.textContent, /12월 12일.*오후 11:30.*12월 13일.*오전 12:30/s)
  const button = hero.children.find(child => child.className === 'weather-recheck').children[0]
  await button.fire('click')
  assert.deepEqual(forecastQueries, [{ points: [location], days: 7 }])
  assert.match(hero.textContent, /관측에 불리한 시간.*최대 구름량 약 12% → 약 80%.*최대 강수 확률 약 5% → 약 12%.*최소 시정 약 18km/)
  assert.match(hero.textContent, /합성 주차장.*오후 10:00.*카카오 차량 길찾기/s)
  cloud[2] = null
  await button.fire('click')
  assert.match(hero.textContent, /시간대 전체의 예보를 확보하지 못했어요.*최대 구름량 미확인.*최소 시정 약 18km/)
  now = Date.parse(window.end_at)
  await button.fire('click')
  assert.match(hero.textContent, /안내한 관측 시간대가 지났어요/)
  assert.equal(forecastQueries.length, 2)
})

test('demo requests location only through opt-in, remembers conversation conditions and resets them', async () => {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const requests = []
  const lookups = []
  runInNewContext(script, {
    document: { querySelector: get, createElement: () => new Element() },
    navigator: { geolocation: { getCurrentPosition(allow, deny) { lookups.push({ allow, deny }) } } },
    fetch: async (_, options) => {
      requests.push(JSON.parse(options.body))
      return Response.json({ answer: '로컬 고정 응답',
        context: { origin: '동대구역', travel_mode: 'car', max_travel_minutes: 30, tonight_only: true } })
    },
  })
  const submit = () => get('#observation-form').fire('submit')
  get('#prompt').value = '동대구역에서 차로 30분 안에 별 볼 곳 있어?'
  await submit()
  get('#prompt').value = '그럼 내일은?'
  await submit()
  assert.deepEqual(requests.at(-1), { prompt: '그럼 내일은?', previous: ['동대구역에서 차로 30분 안에 별 볼 곳 있어?'],
    context: { origin: '동대구역', travel_mode: 'car', max_travel_minutes: 30, tonight_only: true } })
  await get('#new-conversation').fire('click')
  get('#prompt').value = '현재 위치 확인 없이 제주에서 별 볼 곳 알려줘'
  await submit()
  assert.deepEqual(requests.at(-1), { prompt: get('#prompt').value })
  assert.equal(lookups.length, 0)

  await get('#new-conversation').fire('click')
  get('#use-location').checked = true
  get('#prompt').value = '오늘 밤 주변에 별 볼 곳 찾아줘'
  const pending = submit()
  assert.equal(lookups.length, 1)
  const pendingCount = requests.length
  await submit()
  assert.equal(requests.length, pendingCount)
  lookups.pop().allow({ coords: { latitude: location.lat, longitude: location.lng } })
  await pending
  assert.deepEqual(requests.at(-1), { prompt: get('#prompt').value, location })
  get('#prompt').value = '그럼 내일은?'
  await submit()
  assert.deepEqual(requests.at(-1).location, location)
  assert.equal(lookups.length, 0)

  await get('#new-conversation').fire('click')
  get('#use-location').checked = true
  get('#prompt').value = '오늘 밤 별 보고 싶어'
  const requestCount = requests.length
  const denied = submit()
  lookups.pop().deny({ code: 1 })
  await denied
  assert.match(get('#result').textContent, /위치 권한이 거부됐어요.*동네나 가까운 역을 직접 적어주세요/)
  assert.equal(requests.length, requestCount)
  assert.equal(get('#run').disabled, false)
  assert.equal(get('#prompt').readOnly, false)

})

test('a tool response renders the reason for the dark observing site before optional star targets', async () => {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const structured = { status: 'observe_today', plan: { place: { name: '합성 야외 관측지' },
    observe_at: '2026-12-08T19:30:00+09:00', window: { start_at: '2026-12-08T19:00:00+09:00', end_at: '2026-12-08T20:00:00+09:00' },
    conditions: { cloud_cover_pct: 8 }, sky_quality: { measurement: { kind: 'ground_sqm', value: 21.45, unit: 'mag/arcsec²',
      observed_on: '2026-10-15', source: 'https://example.org/sqm' }, site: { source: 'https://example.org/site' } },
    sky_targets: { primary: { name: '카펠라', direction: '북동쪽', altitude_deg: 34 } } } }
  const data = { outputs: [{ outputs: [{ results: { message: { text: '로컬 고정 응답', data: {
    content_blocks: [{ contents: [{ name: 'plan_stargazing', output: { structured_content: structured } }] }],
  } } } }] }] }
  get('#prompt').value = question
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    navigator: {}, fetch: async () => Response.json(readRun(data)) })
  await get('#observation-form').fire('submit')
  const rendered = get('#result').textContent
  assert.match(rendered, /합성 야외 관측지.*별이 많이 보일 만한 이유.*지상 SQM 21.45.*찾아볼 별과 행성.*카펠라/s)
})


test('the demo shows an extended forecast as a night to recheck and omits directions', async () => {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const structured = {
    status: 'no_plan', reason: '7일 안에 관측할 만한 계획을 찾지 못했어요.',
    recheck: { place: { name: '합성 야외 관측지' }, observing_night: '2026-12-17', forecast_coverage: [
      { start_at: '2026-12-15T06:00:00+09:00', end_at: '2026-12-17T20:00:00+09:00' },
      { start_at: '2026-12-17T22:00:00+09:00', end_at: '2026-12-21T23:00:00+09:00' },
    ] },
    search: { start_at: '2026-12-15T06:00:00+09:00', end_at: '2026-12-21T23:00:00+09:00',
      forecast_checked_to: '2026-12-21T23:00:00+09:00', forecast_days: 14 },
  }
  const data = { outputs: [{ outputs: [{ results: { message: { text: '로컬 고정 응답', data: {
    content_blocks: [{ contents: [{ name: 'plan_stargazing', output: { structured_content: structured } }] }],
  } } } }] }] }
  get('#prompt').value = question
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    navigator: {}, fetch: async () => Response.json(readRun(data)) })
  await get('#observation-form').fire('submit')
  const rendered = get('#result').textContent
  assert.match(rendered, /예보를 다시 확인할 밤.*12월 17일.*합성 야외 관측지/s)
  assert.match(rendered, /확보한 예보의 마지막 시각/)
  assert.match(rendered, /선택한 장소에서 확보한 예보.*12월 17일.*12월 17일/s)
  assert.doesNotMatch(rendered, /차량 이동 없음|길찾기|출발 시각|옷차림|볼거리/)
})

test('the public parking record and forecast hold reach the demo with the date and no walking instructions', async t => {
  const { createProviders } = await import('../src/providers.mjs')
  const { createServer } = await import('../src/server.mjs')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const clock = () => Date.parse('2026-12-09T18:00:00+09:00')
  const backing = createProviders({ clock, env: {} })
  const origin = { lat: 35.435, lng: 127.95, label: '시연용 출발 좌표' }
  const mockKakaoUrl = 'https://place.map.kakao.com/12345'
  const calls = []
  let cloud = 8
  let drivingSeconds = 16 * 60
  function weather(points, forecastDays) {
    const time = Array.from({ length: forecastDays * 24 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 9, i)).toISOString().slice(0, 16))
    const cloudCover = time.map(at => typeof cloud === 'function' ? cloud(at) : cloud)
    return points.map(() => ({ weather: { status: 'available', value: { time, cloud_cover: cloudCover,
      weather_code: cloudCover.map(value => value > 50 ? 3 : 0), precipitation: time.map(() => 0),
      precipitation_probability: time.map(() => 5), visibility: time.map(() => 25_000),
      temperature_2m: time.map(() => 4), apparent_temperature: time.map(at => at.endsWith('20:00') ? -1 : 1),
      wind_speed_10m: time.map(() => 24) } } }))
  }
  const mcp = createServer({ clock, providers: { ...backing,
    async parkingRegions(start, signal) {
      const regions = await backing.parkingRegions(start, signal)
      return regions.filter(({ bounds }) => 127.9824555 >= bounds.west && 127.9824555 < bounds.east &&
        35.4816774 >= bounds.south && 35.4816774 < bounds.north)
    },
    async parkingCandidatesInRegion(region, signal) {
      const discovery = await backing.parkingCandidatesInRegion(region, signal)
      return { ...discovery, candidates: discovery.candidates.filter(({ parking }) =>
        parking.url === 'https://www.openstreetmap.org/way/1216965800') }
    },
    async parkingRegionForecasts(points, forecastDays) { return weather(points, forecastDays) },
    async confirmKakaoParking(parking) {
      return { status: 'verified', place: { ...parking, id: '12345', url: mockKakaoUrl } }
    },
    async forecasts(points, _, { forecastDays }) {
      calls.push(forecastDays)
      return weather(points, forecastDays)
    },
    async route(_, parking) {
      assert.equal(parking.url, mockKakaoUrl)
      return { status: 'route_found', duration_seconds: drivingSeconds, road_endpoint: parking }
    },
  } })
  const client = new Client({ name: 'parking-demo-test', version: '1' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  t.after(async () => { await client.close(); await mcp.close() })
  await mcp.connect(remote)
  await client.connect(local)
  const argumentsForPlan = { origin, viewing_goal: 'naked_eye_sky', search_radius_km: 10 }
  const call = () => client.callTool({ name: 'plan_stargazing', arguments: argumentsForPlan })
  const response = await call()
  assert.notEqual(response.isError, true)
  const structured = response.structuredContent
  assert.equal(structured.status, 'observe_today')
  assert.equal(structured.plan.place.name, '황매산 정상주차장')
  assert.equal(structured.plan.sky_quality.status, 'promising_parking_sky')
  assert.equal(structured.plan.observing_night, '2026-12-09')
  assert.equal(structured.plan.attire.arrival_temperature_c, 4)
  assert.equal(structured.plan.attire.observation_min.celsius, -1)
  assert.ok(structured.plan.sky_highlights.length <= 2)
  assert.match(response.content[0].text, /관측 종료·출차.+12월 9일 오후 8:00.+야간 주차 이용 근거/)
  assert.ok(response.content[0].text.includes(structured.plan.journey.night_access_sources.parking))
  assert.ok(response.content[0].text.includes(mockKakaoUrl))
  assert.match(response.content[0].text, /무렵 출발.*약 16분/)
  assert.match(response.content[0].text, /관측 종료·출차[\s\S]+옷차림.*도착 기온 약 4°C[\s\S]+볼거리/)
  assert.ok(response.content[0].text.includes(structured.plan.sky_highlights[0].name))
  assert.deepEqual(calls, [4, 7])
  let currentReply = response
  const agentBody = () => ({ outputs: [{ outputs: [{ results: { message: { text: currentReply.content[0].text, data: {
    content_blocks: [{ contents: [{ name: 'plan_stargazing', output: { structured_content: currentReply.structuredContent } }] }],
  } } } }] }] })
  const demo = createDemoServer({ apiKey: 'local-test-only', fetchAgent: async () => Response.json(agentBody()) })
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  get('#prompt').value = question
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    fetch: async (_, options) => {
      const [status, reply] = await submitToServer(demo, JSON.parse(options.body))
      return Response.json(reply, { status })
    } })
  await get('#observation-form').fire('submit')
  const text = get('#result').textContent
  const firstPanel = get('#result').children[0]
  assert.match(firstPanel.textContent, /황매산 정상주차장.*12월 9일.*무렵 출발.*편도 약 16분.*카카오 차량 길찾기/s)
  assert.ok(firstPanel.children.some(el => el.children?.some(link => link.href === structured.plan.journey.maps.driving)))
  const links = get('#result').children.flatMap(function nodes(el) {
    return [el, ...(el.children ?? []).flatMap(nodes)]
  })
  t.diagnostic(`시연 화면 → ${get('#result').children[0].textContent}`)
  assert.match(text, /12월 9일/)
  assert.match(text, /황매산 정상주차장/)
  assert.match(text, /맨눈 관측 유망/)
  assert.match(text, /관측 종료·출차 예상/)
  assert.match(text, /무렵.*약 16분/)
  assert.doesNotMatch(text, /직선|지도 거리/)
  assert.doesNotMatch(JSON.stringify(structured), /radius_meters|radius_stages_meters|farthest_candidate_meters|straight_line_meters/)
  assert.match(text, /관측 종료·출차 예상.*옷차림.*최저 체감 약 -1°C.*볼거리/s)
  assert.ok(text.includes(structured.plan.sky_highlights[0].name))
  assert.doesNotMatch(text, /도보|보행/)
  assert.ok(links.some(el => el.href === structured.plan.journey.maps.driving))
  assert.ok(links.some(el => el.href === mockKakaoUrl))
  t.diagnostic(`공개 지도·안내와 고정 예보·차량 경로 → ${structured.plan.place.name}, ${structured.plan.window.start_at}~${structured.plan.window.end_at}`)

  cloud = 92
  currentReply = await call()
  assert.equal(currentReply.structuredContent.status, 'no_plan')
  await get('#observation-form').fire('submit')
  const hold = get('#result').children[0].textContent
  t.diagnostic(`시연 화면 보류 → ${hold}`)
  assert.match(hold, /확인한 조건에서 방문할 주차장을 찾지 못했어요.*예보에서 방문할 만한 관측 시간대를 찾지 못했어요/s)
  assert.match(hold, /가장 늦은 시각.*이후 참고 예보/s)
  assert.match(get('#result').textContent, /지역 예보/)
  assert.doesNotMatch(get('#result').textContent, /차량 길찾기|옷차림|볼거리/)

  cloud = at => {
    if (/2026-12-10T0[45]:00/.test(at)) return 2
    if (/2026-12-(09T23|10T00):00/.test(at)) return 24
    return 90
  }
  const choices = []
  for (const cutoff of ['2026-12-10T06:00:00+09:00', '2026-12-10T00:00:00+09:00']) {
    currentReply = await client.callTool({ name: 'plan_stargazing', arguments: { ...argumentsForPlan,
      observe_from: '2026-12-09T18:00:00+09:00', observe_until: cutoff } })
    assert.equal(currentReply.structuredContent.status, 'observe_today')
    choices.push(currentReply.structuredContent.plan)
    await get('#observation-form').fire('submit')
    assert.match(get('#result').children[0].textContent, /황매산 정상주차장.*출발.*편도 약 16분.*카카오 차량 길찾기/s)
  }
  assert.equal(choices[0].window.start_at, '2026-12-10T04:00:00+09:00')
  assert.equal(choices[1].window.start_at, '2026-12-09T23:00:00+09:00')
  assert.notEqual(choices[0].journey.departure_at, choices[1].journey.departure_at)
  assert.match(get('#result').children[0].textContent, /12월 9일.*오후 11:00.*12월 10일.*오전 12:00/s)
  t.diagnostic(`같은 고정 예보의 시간 제한 → ${choices.map(plan => `${plan.window.start_at} · 출발 ${plan.journey.departure_at}`).join(' → ')}`)

  cloud = 8
  drivingSeconds = 250 * 60
  currentReply = await call()
  const noNearby = currentReply.structuredContent
  assert.equal(noNearby.status, 'no_plan')
  assert.equal(noNearby.search.distant_qualified_places, 1)
  assert.doesNotMatch(JSON.stringify(noNearby), /황매산|길찾기/)
  await get('#observation-form').fire('submit')
  assert.match(get('#result').children[0].textContent, /^시연용 출발 좌표 주변에서 방문할 곳을 확정하지 못했어요/)
  assert.doesNotMatch(get('#result').textContent, /황매산|길찾기/)

  currentReply = await client.callTool({ name: 'plan_stargazing', arguments: { ...argumentsForPlan, allow_distant: true } })
  assert.equal(currentReply.structuredContent.plan.remote_alternative, true)
  await get('#observation-form').fire('submit')
  assert.match(get('#result').children[0].textContent, /^원거리 대안.*황매산 정상주차장.*편도 약 4시간 10분.*카카오 차량 길찾기/s)
})
