import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createDemoServer, readRun } from '../demo/server.mjs'

const location = { lat: 35.889, lng: 128.616 }
const question = '오늘 별 볼 수 있는 곳 찾아줘'

async function submitToServer(server, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  Object.assign(request, { url: '/api/run', method: 'POST', headers: { host: 'localhost:4173', 'content-type': 'application/json' } })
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
  const server = createDemoServer({ apiKey: 'local-test-only', async fetchAgent(url, options) {
    assert.equal(url, 'https://byeolbureum-8ac365.agent.be-myagent.ai/agent/v1/run')
    inputs.push(JSON.parse(options.body))
    return Response.json({ outputs: [{ outputs: [{ results: { message: { text: '로컬 고정 응답' } } }] }] })
  } })
  assert.equal((await submitToServer(server, { prompt: '경북대 근처에서 별을 볼래.' }))[0], 200)
  assert.deepEqual(inputs[0], { input_value: '경북대 근처에서 별을 볼래.' })
  assert.equal((await submitToServer(server, { prompt: question, location }))[0], 200)
  const coordinateBlock = '[시연 페이지 위치 정보]\n{"lat":35.889,"lng":128.616,"label":"현재 위치"}'
  assert.deepEqual(inputs[1], { input_value: `${coordinateBlock}\n\n[사용자 질문]\n${question}` })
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

async function renderToolReply(name, structured) {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const agent = { outputs: [{ outputs: [{ results: { message: { text: '모델이 재서술한 답변', data: {
    content_blocks: [{ contents: [{ name, output: { structured_content: structured } }] }],
  } } } }] }] }
  get('#prompt').value = question
  runInNewContext(script, { document: { querySelector: get, createElement: () => new Element() },
    fetch: async () => Response.json(readRun(agent)) })
  await get('#observation-form').fire('submit')
  return get('#result')
}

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
})

test('focused evaluation shows the tool answer without unrelated search details', async () => {
  const focus = { focus: 'clouds_and_moon', answer: '구름 8% 예보예요. 달은 지평선 아래에 있어요.' }
  const clouds = await renderToolReply('evaluate_location', focus)
  assert.ok(clouds.textContent.includes(focus.answer))
  assert.doesNotMatch(clouds.textContent, /점수|대기질|탐색 내역|재서술/)

})

test('demo asks for location after the button, handles denial, and removes coordinates on clear', async () => {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const requests = []
  let allow, deny
  get('#prompt').value = '내가 쓴 질문'
  runInNewContext(script, {
    document: { querySelector: get, createElement: () => new Element() },
    navigator: { geolocation: { getCurrentPosition(success, failure) { allow = success; deny = failure } } },
    fetch: async (_, options) => {
      requests.push(JSON.parse(options.body))
      return Response.json({ answer: '로컬 고정 응답' })
    },
  })
  assert.equal(allow, undefined)
  get('#locate').fire('click')
  deny({ code: 1 })
  assert.match(get('#location-status').textContent, /권한이 거부/)
  assert.equal(get('#prompt').value, '내가 쓴 질문')
  await get('#observation-form').fire('submit')
  assert.deepEqual(requests.at(-1), { prompt: '내가 쓴 질문' })

  get('#prompt').value = ''
  get('#locate').fire('click')
  allow({ coords: { latitude: location.lat, longitude: location.lng } })
  assert.match(get('#location-status').textContent, /현재 위치 사용 중/)
  assert.equal(get('#prompt').value, question)
  await get('#observation-form').fire('submit')
  assert.deepEqual(requests.at(-1), { prompt: question, location })

  get('#clear-location').fire('click')
  await get('#observation-form').fire('submit')
  assert.deepEqual(requests.at(-1), { prompt: question })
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
  function weather(points, forecastDays) {
    const time = Array.from({ length: forecastDays * 24 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 9, i)).toISOString().slice(0, 16))
    return points.map(() => ({ weather: { status: 'available', value: { time, cloud_cover: time.map(() => cloud),
      weather_code: time.map(() => cloud > 50 ? 3 : 0), precipitation: time.map(() => 0),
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
      return { status: 'route_found', duration_seconds: 16 * 60, road_endpoint: parking }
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
  assert.deepEqual(calls, [4])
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
})
