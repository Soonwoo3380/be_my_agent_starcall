import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createDemoServer, readRun } from '../demo/server.mjs'

const location = { lat: 35.889, lng: 128.616 }
const question = '내 위치에서 별 볼 수 있는 곳 찾아줘.'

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
  const server = createDemoServer({ apiKey: 'local-test-only', async fetchAgent(_, options) {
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

test('demo asks for location after the button, handles denial, and removes coordinates on clear', async () => {
  const script = await readFile(new URL('../demo/app.js', import.meta.url), 'utf8')
  const elements = new Map()
  const get = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  const requests = []
  let allow, deny
  get('#prompt').defaultValue = '경북대 근처에서 별 볼 수 있는 곳 찾아줘.'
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

  get('#prompt').value = get('#prompt').defaultValue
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
