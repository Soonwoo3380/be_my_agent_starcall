import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { formatObservationExtras, formatObservationPlan, parkingHoldAction, parkingHoldConclusion, parkingHoldDetail, parkingPlanCoverage, parkingSearchDisplay,
  parkingTripComparison } from '../src/observation-plan-answer.mjs'
import { extendedForecastDays, forecastLimitKst } from '../src/observation-horizon.mjs'
import { parkingForecastSummary } from '../src/plan-observation.mjs'
import { createProviders, hourMs } from '../src/providers.mjs'

const endpoint = 'https://byeolbureum-492802.agent.be-myagent.ai/agent/v1/run'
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

function completeEvaluationAnswer(answer, tools) {
  const clauses = answer.split(/[,\n]|(?<=[.!?])\s+/).map(clause => clause.replace(/\s/g, '').toLowerCase())
  const fieldShown = (label, pct) => clauses.some(clause => label.test(clause) && (pct === null
    ? /미확인|확인하지못|자료가없|불명/.test(clause) : clause.includes(`${pct}%`)))
  const unknown = /미확인|확인하지못|자료가없|불명/
  const missing = tools.flatMap(({ name, value }) => {
    if (name !== 'evaluate_location' || typeof value.answer !== 'string') return []
    if (value.focus === 'target_direction') {
      const targets = value.target_directions ?? [value.target_direction ?? { requested_name: value.target_name }]
      return targets.flatMap(target => {
        const label = target.name ?? target.requested_name
        if (!label || clauses.some(clause => [label, target.requested_name].some(alias =>
          alias && clause.includes(alias.replace(/\s/g, '').toLowerCase())) && (target.direction
          ? clause.includes(target.direction.replace(/\s/g, '')) || clause.includes(`${target.altitude_deg}°`) ||
            !target.above_horizon && clause.includes('지평선아래')
          : target.status === 'target_unavailable' ? /미확인|확인하지못|계산할.*못/.test(clause) : true))) return []
        const line = value.answer.split('\n').find(line => line.includes(label))
        return line ? [line] : []
      })
    }
    if (value.focus !== 'clouds_and_precipitation' && value.focus !== 'clouds_and_moon') return []
    const cloud = !fieldShown(/구름|운량/, value.cloud_cover_pct) && (value.cloud_cover_pct === null
      ? '구름 예보는 확인하지 못했어요.' : Number.isFinite(value.cloud_cover_pct) && `구름은 ${value.cloud_cover_pct}%예요.`)
    const rain = value.focus === 'clouds_and_precipitation' && !fieldShown(/강수확률|비올확률|강수가능성|비가올확률/, value.precipitation_probability_pct) &&
      (value.precipitation_probability_pct === null ? '강수확률 예보는 확인하지 못했어요.' :
        Number.isFinite(value.precipitation_probability_pct) && `강수확률은 ${value.precipitation_probability_pct}%예요.`)
    const moon = value.focus === 'clouds_and_moon' && !clauses.some(clause => /달빛|달은|달이|달고도|월광/.test(clause) &&
        (/지평선|고도|%/.test(clause) || unknown.test(clause))) &&
      (value.moon_above_horizon === false ? '달은 지평선 아래에 있어요.' : Number.isFinite(value.moon_altitude_deg) &&
        `달은 고도 ${value.moon_altitude_deg}°에 떠 있어요.`)
    return [cloud, rain, moon].filter(Boolean)
  })
  return [answer, ...new Set(missing)].join('\n\n')
}

export function readRun(body, currentLocation) {
  if (body?.guardrail?.blocked) return { answer: '운영 Agent가 이 요청의 처리를 제한했어요.' }
  const message = body?.outputs?.[0]?.outputs?.[0]?.results?.message
  const answer = [message?.data?.text, message?.text].find(value => typeof value === 'string' && value.trim())
  const blocks = [...(message?.content_blocks ?? []), ...(message?.data?.content_blocks ?? [])]
  const tools = blocks.flatMap(block => block.contents ?? []).flatMap(entry => {
    const value = !entry.error && structuredToolResult(entry)
    return value ? [{ name: entry.name, value }] : []
  })
  const completeAnswer = answer && completeEvaluationAnswer(answer, tools)
  const plans = tools.filter(tool => tool.name === 'plan_stargazing')
  const observation = plans.at(-1)?.value
  const fallback = () => [...new Set(tools.map(({ name, value }) => name === 'plan_stargazing'
    ? formatObservationPlan(value) : value.answer).filter(value => typeof value === 'string' && value.trim()))].join('\n\n')
  if (!observation) {
    const combined = completeAnswer || fallback()
    if (!combined) throw new Error('Agent response did not contain an answer')
    return { answer: combined, observation: null }
  }
  const { status, tonight_reason, plan, search, recheck, search_area } = observation
  const heldConstraint = status === 'constraint_unverified' || !plan &&
    (search_area || observation.search_scope || observation.requested_place_type || observation.request_context?.search_area)
  const formatted = search_area || status === 'location_unresolved' || heldConstraint
    ? formatObservationPlan(observation) : undefined
  const reason = status === 'location_unresolved' ? formatted : observation.reason
  const parkingSearch = !search_area && (search?.parking_only || search?.viewing_goal === 'naked_eye_sky')
  const independent = [...new Set(tools.filter(tool => tool.name === 'evaluate_location').map(tool => tool.value.answer)
    .filter(value => typeof value === 'string' && value.trim()))]
  let context = observation.request_context
  const origin = context?.origin
  if (isLocation(origin) && currentLocation && Math.abs(origin.lat - currentLocation.lat) < .0001 &&
      Math.abs(origin.lng - currentLocation.lng) < .0001) {
    context = { ...context, origin: { ...origin, label: '현재 위치' } }
  }
  return { answer: heldConstraint ? [formatted, ...independent].filter(Boolean).join('\n\n') : completeAnswer || fallback(), context,
    observation: { status, reason, tonight_reason, plan, search, recheck, search_area,
    ...(heldConstraint && { constraint_hold: true }),
    ...(search_area ? { region_answer: formatted } : { constraints_answer: formatObservationExtras(observation) }),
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

async function readBody(request, maxBytes = 12_000) {
  let bytes = 0
  const chunks = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBytes) throw new Error('Request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function isLocation(location) {
  return Number.isFinite(location?.lat) && Number.isFinite(location?.lng) &&
    Math.abs(location.lat) <= 90 && Math.abs(location.lng) <= 180
}

function readPrompt({ prompt, location, previous, context }, now) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2_000) throw new Error('Invalid prompt')
  if (location !== undefined && !isLocation(location)) throw new TypeError('Invalid location')
  const blocks = []
  if (location !== undefined) {
    const coordinates = JSON.stringify({ lat: location.lat, lng: location.lng, label: '현재 위치' })
    blocks.push(`[시연 페이지 위치 정보]\n${coordinates}`)
  }
  if (previous !== undefined) {
    if (!Array.isArray(previous) || previous.length > 3 ||
        previous.some(value => typeof value !== 'string' || !value.trim() || value.length > 2000)) throw new Error('Invalid history')
    if (previous.length) blocks.push(`[시연 대화의 이전 사용자 질문]\n${JSON.stringify(previous)}`)
  }
  if (context !== undefined) {
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('Invalid context')
    const fields = ['origin', 'search_area', 'travel_mode', 'max_travel_minutes', 'place_type', 'candidate_count',
      'observe_at', 'observe_from', 'observe_until', 'depart_at', 'tonight_only', 'viewing_goal', 'timing_preference',
      'require_verified_parking', 'allow_distant', 'exclude_origin', 'search_radius_km']
    const previousConditions = Object.fromEntries(fields.flatMap(key => {
      const value = context[key]
      return typeof value === 'string' && value.length <= 120 || typeof value === 'boolean' || Number.isFinite(value)
        ? [[key, value]] : []
    }))
    const origin = context.origin
    if (isLocation(origin) && origin.label !== '현재 위치') {
      previousConditions.origin = { lat: origin.lat, lng: origin.lng,
        ...(typeof origin.label === 'string' && origin.label.length <= 120 && { label: origin.label }) }
    } else if (isLocation(origin) && location !== undefined) {
      previousConditions.origin = { lat: location.lat, lng: location.lng, label: '현재 위치' }
    }
    if (Object.keys(previousConditions).length) blocks.push(`[시연 대화의 이전 조회 조건]\n${JSON.stringify(previousConditions)}`)
  }
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short' }).format(now)
  blocks.push(`[시연 페이지의 오늘 날짜 · 한국 시각]\n${today}`)
  return [...blocks, `[사용자 질문]\n${prompt.trim()}`].join('\n\n')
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
    let prompt, location
    try {
      const body = await readBody(request, 40_000)
      prompt = readPrompt(body, clock())
      location = body.location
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
      json(response, 200, readRun(await upstream.json(), location))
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
