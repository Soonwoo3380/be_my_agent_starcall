import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { formatObservationPlan, parkingHoldAction, parkingHoldConclusion, parkingHoldDetail, parkingPlanCoverage, parkingSearchDisplay,
  parkingTripComparison } from '../src/observation-plan-answer.mjs'
import { extendedForecastDays, forecastLimitKst } from '../src/observation-horizon.mjs'
import { parkingForecastSummary } from '../src/plan-observation.mjs'
import { createProviders, hourMs } from '../src/providers.mjs'

const endpoint = 'https://byeolbureum-b1f4de.agent.be-myagent.ai/agent/v1/run'
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
])

function structuredToolResult(tool) {
  if (tool?.output?.is_error || tool?.output?.isError) return null
  const result = tool?.output?.structured_content ?? tool?.output?.structuredContent
  return result && typeof result === 'object' && !Array.isArray(result) ? result : null
}

export function readRun(body) {
  if (body?.guardrail?.blocked) return { answer: '운영 Agent가 이 요청의 처리를 제한했어요.' }
  const message = body?.outputs?.[0]?.outputs?.[0]?.results?.message
  const answer = message?.data?.text || message?.text
  const blocks = [...(message?.content_blocks ?? []), ...(message?.data?.content_blocks ?? [])]
  const tool = blocks.flatMap(block => block.contents ?? [])
    .findLast(entry => !entry.error && ['plan_stargazing', 'evaluate_location'].includes(entry.name) &&
      structuredToolResult(entry))
  const result = structuredToolResult(tool)
  if (tool?.name === 'evaluate_location' && typeof result?.answer === 'string' && result.answer.trim()) {
    return { answer: result.answer, observation: null }
  }
  const observation = tool?.name === 'plan_stargazing' ? result : null
  if (!observation && !(typeof answer === 'string' && answer.trim())) {
    throw new Error('Agent response did not contain an answer')
  }
  if (!observation) return { answer, observation: null }
  const { status, tonight_reason, plan, search, recheck, search_area } = observation
  const reason = status === 'location_unresolved' ? formatObservationPlan(observation) : observation.reason
  const parkingSearch = !search_area && (search?.parking_only || search?.viewing_goal === 'naked_eye_sky')
  return { answer: search_area ? formatObservationPlan(observation) : answer,
    observation: { status, reason, tonight_reason, plan, search, recheck, search_area,
    ...(parkingSearch && { parking_display: parkingSearchDisplay(search) }),
    ...((plan?.journey?.parking_only || plan?.journey?.public_access) && { parking_plan_coverage: parkingPlanCoverage(search, status, plan),
      parking_trip_comparison: parkingTripComparison(plan) }),
    ...(parkingSearch && status === 'no_plan' && !recheck && {
      hold_conclusion: parkingHoldConclusion(search, observation.origin), hold_detail: parkingHoldDetail(search),
      hold_action: parkingHoldAction(search),
    }),
  } }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

async function readBody(request) {
  let bytes = 0
  const chunks = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > 12_000) throw new Error('Request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function isLocation(location) {
  return Number.isFinite(location?.lat) && Number.isFinite(location?.lng) &&
    Math.abs(location.lat) <= 90 && Math.abs(location.lng) <= 180
}

function readPrompt({ prompt, location }) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2_000) throw new Error('Invalid prompt')
  if (location === undefined) return prompt.trim()
  if (!isLocation(location)) throw new TypeError('Invalid location')
  const coordinates = JSON.stringify({ lat: location.lat, lng: location.lng, label: '현재 위치' })
  return `[시연 페이지 위치 정보]\n${coordinates}\n\n[사용자 질문]\n${prompt.trim()}`
}

function readRecheck({ location, window, observe_at: observeAt }) {
  const instant = value => typeof value === 'string' && /(?:Z|\+09:00)$/.test(value) ? Date.parse(value) : NaN
  const from = instant(window?.start_at), until = instant(window?.end_at), at = instant(observeAt)
  if (!isLocation(location) || ![from, until, at].every(Number.isFinite) ||
    at < from || at > until || until - from > 24 * hourMs) return null
  return { point: { lat: location.lat, lng: location.lng }, from, until, at }
}

async function refreshWeather(request, response, forecastWeather, clock) {
  let selected
  try {
    selected = readRecheck(await readBody(request))
  } catch {
    return json(response, 400, { error: '다시 확인할 주차장과 관측 시간대를 읽지 못했어요.' })
  }
  if (!selected) return json(response, 400, { error: '다시 확인할 주차장과 관측 시간대를 읽지 못했어요.' })
  const { point, from, until, at } = selected
  const now = clock()
  if (until <= now) return json(response, 200, { status: 'expired' })
  if (until > forecastLimitKst(now, extendedForecastDays)) return json(response, 200, { status: 'unavailable' })

  const closed = new AbortController()
  response.once('close', () => closed.abort())
  try {
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(12_000)])
    const [row] = await forecastWeather([point], extendedForecastDays, signal)
    if (closed.signal.aborted) return
    if (until <= clock()) return json(response, 200, { status: 'expired' })
    const weather = parkingForecastSummary(row, from, until, at)
    return json(response, 200, weather ? { status: 'checked', weather } : { status: 'unavailable' })
  } catch {
    if (!closed.signal.aborted) return json(response, 502, { error: '예보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.' })
  }
}

export function createDemoServer({ apiKey = process.env.AGENTBUILDER_API_KEY, fetchAgent = fetch,
  forecastWeather = createProviders().parkingRegionForecasts, clock = Date.now } = {}) {
  const key = apiKey?.trim()
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'")

    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(request.headers.host ?? '')) {
      return json(response, 403, { error: '로컬 주소에서 페이지를 열어주세요.' })
    }

    const file = request.method === 'GET' && staticFiles.get(request.url)
    if (file) {
      const [name, type] = file
      try {
        const content = await readFile(new URL(name, import.meta.url))
        response.writeHead(200, { 'Content-Type': type }).end(content)
      } catch {
        json(response, 500, { error: '시연 페이지를 읽지 못했어요.' })
      }
      return
    }
    if (request.method !== 'POST' || (request.url !== '/api/run' && request.url !== '/api/recheck-weather')) {
      return json(response, 404, { error: '요청한 주소를 찾지 못했어요.' })
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      return json(response, 403, { error: '시연 페이지에서 다시 실행해주세요.' })
    }
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(response, 415, { error: '요청 형식이 올바르지 않아요.' })
    }
    if (request.url === '/api/recheck-weather') return refreshWeather(request, response, forecastWeather, clock)
    let prompt
    try {
      prompt = readPrompt(await readBody(request))
    } catch (error) {
      return json(response, 400, { error: error instanceof TypeError && error.message === 'Invalid location'
        ? '위치를 확인하지 못했어요. 위치를 다시 가져오거나 출발지를 직접 입력해주세요.'
        : '질문을 1~2,000자로 입력해주세요.' })
    }
    if (!key) return json(response, 503, { error: '터미널에서 빌더 API 키를 설정한 뒤 로컬 서버를 다시 시작해주세요.' })

    const timeout = AbortSignal.timeout(150_000)
    const closed = new AbortController()
    response.once('close', () => closed.abort())
    try {
      const upstream = await fetchAgent(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': key },
        body: JSON.stringify({ input_value: prompt }),
        signal: AbortSignal.any([timeout, closed.signal]),
        redirect: 'error',
      })
      if (upstream.status === 401 || upstream.status === 403) {
        return json(response, upstream.status, { error: '빌더 API 키를 확인할 수 없어요. 키와 Agent 호출 권한을 확인해주세요.' })
      }
      if (!upstream.ok) throw new Error('Agent call failed')
      json(response, 200, readRun(await upstream.json()))
    } catch {
      if (closed.signal.aborted) return
      json(response, timeout.aborted ? 504 : 502, {
        error: timeout.aborted ? '응답 시간이 길어졌어요. 잠시 후 다시 실행해주세요.' : '별부름 응답을 받지 못했어요. 다시 실행해주세요.',
      })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.BYEOLBUREUM_DEMO_PORT ?? 4173)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('유효한 시연 서버 포트가 필요합니다.')
  createDemoServer().listen(port, '127.0.0.1', () => console.log(`별부름 시연 http://127.0.0.1:${port}`))
}
