import { readFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod/v4'
import { createPlanning, parseInstant } from './planning.mjs'
import { createProviders } from './providers.mjs'
import { formatObservationPlan } from './observation-plan-answer.mjs'

const location = z.union([
  z.string().trim().min(2).max(120).describe('한국의 장소명 또는 도로명 주소'),
  z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
    label: z.string().trim().min(1).max(120).optional() }).describe('WGS84 좌표'),
])
const instant = z.string().max(35).refine(value => {
  try { parseInstant(value); return true } catch { return false }
}, '유효한 ISO 8601 날짜와 시각을 입력하세요.').describe('ISO 8601 날짜와 시각. 오프셋이 없으면 한국 시간. 예시 2026-12-02T22:00:00+09:00')
const kinds = ['천문 시설', '산·등산로 주변', '전망 지점', '야영장', '해변', '공원·야외 쉼터']
// Older clients can still submit transit and receive a scoped no-plan response.
// New clients see only active options in the published MCP tool schema.
const activeTravelModes = ['car', 'walk', 'bicycle']
const travelMode = z.enum([...activeTravelModes, 'transit']).meta({ enum: activeTravelModes })
const shape = z.looseObject({})
const evaluationFocus = z.enum(['clouds_and_moon', 'clouds_and_precipitation', 'target_direction'])
const agentInstructions = readFileSync(new URL('../AGENT-INSTRUCTIONS.md', import.meta.url), 'utf8')
const outputBase = {
  status: z.string(), timezone: z.literal('Asia/Seoul').optional(), evaluated_at: z.string().optional(),
  message: z.string().optional(), access: shape.optional(),
}
const toolSpecs = {
  plan_stargazing: {
    title: '별 관측 계획 한 번에 찾기',
    description: '일반적인 별 보기에는 viewing_goal=naked_eye_sky를 전달하세요. 지역과 출발지를 지정하지 않은 일반 장소 추천은 search_area=전국으로 바로 호출하세요. 지역 안에서 찾으면 시·도, 시·군·구 또는 제주 동쪽을 search_area에 전달하세요. 오늘 밤 관측 요청은 tonight_only=true, 해안만 원하면 place_type=coastal, 요청한 후보 수는 candidate_count에 전달하세요. 근처 탐색이나 차량 여행은 origin이 필요하고 사용자가 정한 이동 조건을 유지합니다. 주차 확인을 요청했을 때만 require_verified_parking=true를 전달하세요. 차량 접근점만 확인했으면 주차 미확인 표시를 유지하세요. 운전 한도와 원거리 이동 허용은 명시한 경우에만 전달하세요. 보류 응답에는 이동을 권하지 마세요. 8~14일 예보는 재확인용입니다. 밝은 별과 천체 중심 계획은 viewing_goal을 생략합니다.',
    input: z.strictObject({ origin: location.optional(),
      search_area: z.string().trim().min(2).max(40).optional().describe('전국 또는 관측지를 제한할 국내 시·도, 시·군·구, 제주 동쪽. 일반 장소 추천에 지역과 출발지가 없으면 전국. 이동 조건을 함께 요청하면 origin도 전달하세요.'),
      place_type: z.literal('coastal').optional().describe('해안에 있는 곳으로 한정하면 coastal을 전달하세요. 지도 해안선 500m 이내를 비교합니다.'),
      candidate_count: z.number().int().min(1).max(5).optional().describe('사용자가 요청한 서로 다른 추천 후보 수. 기본 1곳, 최대 5곳.'),
      tonight_only: z.boolean().optional().describe('오늘 밤으로 관측이 제한된 경우 true. 지역 안에서 오늘 밤 볼 곳을 물으면 true, 다른 날도 괜찮으면 생략'),
      viewing_goal: z.literal('naked_eye_sky').optional().describe('일반적인 별 보기 요청에서 별이 많이 보일 만한 넓은 밤하늘을 찾을 때 설정'),
      travel_mode: travelMode.optional(),
      max_travel_minutes: z.number().int().min(1).max(180).optional().describe('사용자가 지정한 편도 차량 주행 한도. 사용자가 지정하지 않으면 생략'),
      allow_distant: z.boolean().optional().describe('맨눈 주차 관측에서 사용자가 멀리 운전해도 괜찮다고 명시한 경우에만 true. 명시한 운전 한도와 관측 시각은 유지'),
      require_verified_parking: z.boolean().optional().describe('주차장에서 바로 관측하거나 확인된 주차장을 원한다고 명시한 경우 true. 일반 별 보기 요청에서는 생략'),
      exclude_origin: z.boolean().optional().describe('출발지와 다른 관측 목적지를 요청했을 때 true. 기본 false로 출발지도 후보에 포함합니다.'),
      search_radius_km: z.number().positive().optional().describe('기존 천체 중심 계획에만 적용되는 직선 탐색 반경. 맨눈 주차 관측에서는 생략하세요.'),
      depart_at: instant.optional().describe('사용자가 출발 시각을 정한 경우에만 전달'),
      observe_at: instant.optional().describe('사용자가 정한 단일 관측 시각. 시간대 시작·종료와 함께 보내지 않음'),
      observe_from: instant.optional().describe('사용자가 지정한 관측 시작 시각'),
      observe_until: instant.optional().describe('사용자가 지정한 관측 종료 시각'),
      timing_preference: z.enum(['today_first', 'best_available']).optional().describe('날짜 상관없이 가장 좋은 때를 요청하면 best_available. 맨눈 주차 관측에서는 차량 시간이 같은 후보의 오늘 우선 여부에 적용'),
    }).refine(args => args.observe_at === undefined || args.observe_from === undefined && args.observe_until === undefined,
      '단일 관측 시각과 관측 구간을 함께 입력할 수 없습니다.'),
    output: { origin: shape.optional(), search_area: shape.optional(), search_scope: shape.optional(), search: shape.optional(),
      plan: shape.optional(), candidates: z.array(shape).optional(), reference_candidates: z.array(shape).optional(), request_context: shape.optional(),
      reason: z.string().optional(), tonight_reason: z.string().optional(), recheck: shape.optional() },
    formatAnswer: formatObservationPlan,
  },
  find_nearest_stargazing_spot: {
    title: '가까운 곳에서 별 관측 조건 개선 찾기',
    description: '“지금 별이 보고 싶어”, “동대구역 근처 관측 장소”, “30분 이내로 다시”에 사용합니다. 이름 없는 격자 좌표를 출발지와 같은 시각에 비교합니다. 도착 시각의 기상 장해 또는 공간 표본을 넘는 지역 야간광 개선을 확인하고, 추천과 조건부 추천은 확인한 후보의 차량·보행 합계가 짧은 순으로 선택합니다. recommendation_status와 불확실성을 전달하세요. travel_advice=withhold인 좌표는 참고용이며 이동을 권하지 마세요. lighting_tradeoff이면 출발지보다 가까운 등록 조명과 불확실성을 설명하세요. stay_at_origin이면 이동을 권하지 않습니다. 관측 조건과 야간 출입·주차 가능 여부를 구분하세요. 별 가시성을 보장하지 않습니다. 출발 위치·시간·품질·이동 제한은 사용자가 지정한 값을 유지합니다. 숙박은 요청 시에만 조회합니다.',
    input: z.strictObject({ origin: location, depart_at: instant.optional().describe('ISO 8601 출발 시각. 지금 출발이면 생략합니다. 낮에 오늘 밤 관측을 계획하면 오늘 저녁 시각을 명시하고 가정을 알리세요. 운전 한도만 변경하면 이전 출발 시각을 유지하세요.'),
      observe_from: instant.optional().describe('사용자가 명시한 관측 가능 시작 시각. 출발 시간이 아닙니다.'),
      observe_until: instant.optional().describe('사용자가 명시한 관측 종료 시각. 차량과 보행을 마치고 이 시각 전에 관측을 시작해야 합니다.'),
      max_travel_minutes: z.number().int().min(1).max(180).optional().describe('최대 주행 분, 기본 45'),
      search_radius_km: z.number().positive().max(80).optional().describe('관측 좌표까지의 직선 탐색 반경 km, 기본 30'),
      include_lodging: z.boolean().optional().describe('결과 주변의 지도 등록 숙박 조회, 기본 false'),
      min_observation_quality: z.number().min(0).max(100).optional().describe('사용자가 명시한 상대 관측 품질 하한, 기본 없음'),
    }),
    output: { origin: shape.optional(), origin_observation: shape.nullable().optional(), search: shape.optional(),
      requested_observation_window: shape.optional(),
      candidate: shape.nullable().optional(), reason: z.string().optional() },
  },
  lookup_observation_amenities: {
    title: '관측 좌표 주변 주차 또는 숙박 조회',
    description: '이미 아는 관측 위치 주변의 지도 등록 주차를 조회합니다. 숙박을 요청한 경우에만 include_lodging을 설정하세요. 운영·예약·야간 출입·주차 가능 여부는 미확인입니다. 관측 점수나 차량 경로는 계산하지 않습니다.',
    input: z.strictObject({ location, include_lodging: z.boolean().optional(),
      parking_radius_meters: z.number().int().min(1).max(2000).optional(),
      lodging_radius_meters: z.number().int().min(1).max(20000).optional() }),
    output: { location: shape.optional(), amenities: shape.optional(), reason: z.string().optional() },
  },
  evaluate_location: {
    title: '한 장소의 별 관측 조건 확인',
    description: '한 장소·시각의 구름과 달빛에는 focus=clouds_and_moon, 구름과 강수확률에는 focus=clouds_and_precipitation을 사용하세요. 천체 방향에는 focus=target_direction과 target_name을, 여러 대상에는 target_names를 사용하세요. 계산한 방향과 고도를 먼저 안내하세요. 전체 관측 조건과 점수는 focus를 생략하세요. 여러 시간대 비교에는 get_best_time을 쓰세요.',
    input: z.strictObject({ location, observe_at: instant, focus: evaluationFocus.optional(),
      target_name: z.string().trim().min(1).max(60).optional().describe('방향을 물은 천체 또는 별자리 한 개'),
      target_names: z.array(z.string().trim().min(1).max(60)).min(1).max(8).optional().describe('같은 장소와 시각에 방향을 물은 천체 목록') })
      .refine(({ focus, target_name, target_names }) => focus === 'target_direction' ?
        Boolean(target_name) !== Boolean(target_names) : target_name === undefined && target_names === undefined,
        '방향을 확인할 때는 focus=target_direction과 target_name 또는 target_names 중 하나를 입력하세요.'),
    output: { location: shape.optional(), score: z.number().nullable().optional(), sources: shape.optional(),
      focus: evaluationFocus.optional(), answer: z.string().optional(), target_direction: shape.optional(),
      target_directions: z.array(shape).optional() },
    formatAnswer: value => value.answer,
  },
  find_stargazing_spots: {
    title: '출발지 근처의 관측 후보 탐색',
    description: '사용자가 입력한 이동 한도나 거리로 주변 후보 목록을 요청할 때 사용하는 기존 도구입니다. 출발지 대비 개선과 차량 시간을 비교할 때는 find_nearest_stargazing_spot을 사용하세요. 지도 주차, 차량 경로, 어두운 한 시간의 기상과 관측 점수를 표시합니다. 차량 외 이동 예산과 현장 접근은 미확인입니다.',
    input: z.strictObject({
      origin: location, observe_at: instant, travel_mode: travelMode,
      max_travel_minutes: z.number().int().min(1).max(180).optional(),
      max_distance_km: z.number().positive().max(200).optional(),
      flexible_hours: z.number().int().min(0).max(4).optional().describe('희망 시각 이후 관측 시작의 최대 정시 이동 범위'),
      require_mapped_parking: z.boolean().optional().describe('지도 등록 주차장이 있는 후보만 포함'),
      kinds: z.array(z.enum(kinds)).min(1).max(kinds.length).optional(),
    }).refine(input => input.travel_mode === 'transit' || input.max_travel_minutes !== undefined || input.max_distance_km !== undefined,
      '최대 이동 시간 또는 거리를 입력하세요.'),
    output: { origin: shape.optional(), search: shape.optional(), candidates: z.array(shape).optional(),
      nearest_qualified_by_road_distance: z.string().nullable().optional() },
  },
  get_best_time: {
    title: '시간대별 별 관측 조건 비교',
    description: '현재 위치에서 오늘 밤 언제 별을 볼 만한지, 지정한 관측 시간에 조건이 어떤지 확인합니다. 밤마다 가장 높은 정시 1시간 구간을 반환합니다. 그 구간을 만들 정시 표본이 두 개 미만이면 requested_interval_assessment를 확인하세요. 조회 구간은 최대 72시간입니다.',
    input: z.strictObject({ location, start_at: instant, end_at: instant }),
    output: { location: shape.optional(), sources: shape.optional(), hourly: z.array(shape).optional(),
      requested_interval_assessment: shape.optional(),
      recommended_windows: z.array(shape).optional() },
  },
  compare_locations: {
    title: '관측 장소별 조건 비교',
    description: '2~6개 관측 장소를 같은 시각의 날씨·월간 야간광·달빛과 정책 점수로 비교합니다. 선택 출발지에서 국내 차량 경로가 조회될 때만 주행 시간을 반환합니다. 장소가 지정되지 않으면 이름이나 좌표를 확인하세요.',
    input: z.strictObject({ locations: z.array(location).min(2).max(6), observe_at: instant, origin: location.optional() }),
    output: { sites: z.array(shape).optional(), highest_usable_scores: z.array(z.string()).optional() },
  },
}

export function createServer({ providers = createProviders(), clock = Date.now } = {}) {
  const planning = createPlanning({ providers, clock })
  const server = new McpServer({ name: 'byeolbureum-starcaller', version: '0.4.0' }, {
    instructions: agentInstructions,
  })
  for (const [name, spec] of Object.entries(toolSpecs)) {
    server.registerTool(name, {
      title: spec.title, description: spec.description, inputSchema: spec.input,
      outputSchema: z.looseObject({ ...outputBase, ...spec.output }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    }, async (args, extra) => {
      try {
        const value = await planning[name](args, extra.signal)
        return { content: [{ type: 'text', text: spec.formatAnswer?.(value) ?? JSON.stringify(value) }], structuredContent: value }
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || extra.signal.aborted
        const value = { status: timedOut ? 'request_interrupted' : 'service_error',
          message: timedOut ? '요청이 취소되었거나 처리 제한 시간을 넘었습니다.' : '자료를 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.' }
        console.error('[starcaller]', name, value.status)
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
      }
    })
  }
  return server
}
