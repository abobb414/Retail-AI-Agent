import https from 'node:https'

import {
  decideProductWithLlm,
  describeSearchSource,
  hasLlmProvider,
  toLlmRecommendation,
  type LlmProductLockedEvent,
} from '../utils/llmBuyer'
import {
  fetchCandidates,
  fetchProductsByIds,
  type AmbientInput,
  type CandidateItem,
  type CandidatesPayload,
} from '../utils/catalogClient'
import { formatFriendlyLlmError, selectFromCandidates } from '../utils/llmSelect'
import { detectAmbientNeed, resolveAmbientContext, type AmbientContext } from '../utils/sceneContext'
import { toRecommendation, verifySelection } from '../utils/verifyRecommendation'
import {
  cacheHitRate,
  createMetrics,
  createRequestId,
  logPipelineMetrics,
  type PipelineMetrics,
} from '../utils/pipelineMetrics'

interface IncomingMessage {
  role: 'assistant' | 'user'
  content: string
}

interface ChatRequest {
  messages?: IncomingMessage[]
  excluded_sku_ids?: string[]
}

/** Worker 端返回的商品结构（对应 worker/index.ts 的 rag_recommendation 分支）。 */
interface WorkerRecommendedProduct {
  id: string
  sku_id?: string
  name: string
  brand: string
  category?: string
  department?: string
  product_type?: string
  gender?: string | null
  attributes?: Record<string, unknown>
  price?: number
  price_display: string
  image: string
  image_status?: string
  spec_badges?: Array<{ key: string; label: string; value: string }>
  is_verified?: boolean
  url: string
  why_buy: string
  ideal_for: string[]
  avoid_for: string[]
  next_step_tip: string
}

interface WorkerChatResponse {
  chat_reply: string
  status?: 'recommend' | 'clarify' | 'abstain'
  recommended_product: WorkerRecommendedProduct | null
  stage?: 'clarify_slots' | 'rag_recommendation' | 'no_vector_match'
}

/**
 * 两条链路，缺一不可。
 *
 *   catalog —— **默认**：Worker 检索出 Top 8–12 候选 → 大模型只从中挑 sku_id
 *              → 后端按 sku_id 从 D1 回填卡片。模型没有编造价格/图片/链接的机会。
 *   legacy  —— 显式回退（CATALOG_PIPELINE=0）：旧「大模型自由定品 + 联网找图」。
 *              只在需要对比新旧效果、或商品库整体不可用时使用。
 *
 * 为什么默认切到 catalog：
 * 旧链路里「商品是什么」完全由模型说什么算数，后端只能事后核验链接和图片，
 * 价格和型号没有任何硬依据。G7 的红线要求卡片字段一律按 sku_id 回填 D1，
 * 这只有「先检索、后选择」才能做到。
 *
 * 商品库不可用（网络/部署故障）时仍然降级到 legacy —— 那是可用性保险，
 * 与「模型幻觉」是两件不同的事，不能因为要防幻觉就把可用性丢掉。
 */
type Engine = 'llm' | 'catalog'

const LEGACY_PIPELINE = process.env.CATALOG_PIPELINE === '0'

/** 客户端传什么都可能：丢掉结构不对的条目，别让一条脏数据把整个接口打成 500。 */
function sanitizeMessages(raw: unknown): IncomingMessage[] {
  if (!Array.isArray(raw)) {
    return []
  }

  return raw.filter(
    (message): message is IncomingMessage =>
      (message?.role === 'user' || message?.role === 'assistant') && typeof message.content === 'string',
  )
}

function getLatestUserText(messages: IncomingMessage[]) {
  return [...messages]
    .reverse()
    .find((message) => message.role === 'user')
    ?.content
    .trim() ?? ''
}

function writeEvent(event: H3Event, name: string, data: unknown) {
  const res = event.node.res

  // 客户端断开后继续 write 会抛 ERR_STREAM_DESTROYED。SSE 是「尽力送达」：
  // 写不进去就不写，但**这个异常绝不能把降级逻辑（乃至兜底链路）带崩**。
  if (res.writableEnded || res.destroyed) {
    return
  }

  try {
    res.write(`event: ${name}\n`)
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  } catch (error) {
    console.warn(
      '[chat] 事件写入失败（客户端可能已断开）：',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * SSE 心跳间隔。
 *
 * 2026-10-02 实测出来的必要性：定品链路从 0.5s 发完等待态到最终产出，
 * 中间 **30~58s 一个字节都不发**。这段时间里连接在跨境链路上被中间设备
 * 随机 RST（实测 31.9s / 38.0s / 46.1s 都出现过），前端读到一半就报
 * `network error` —— 而后端其实是跑完了的，东西全烂在路上。
 * 5s 一次的空注释行不改变协议语义（前端与测试脚本都会跳过无 event/data 的块），
 * 但它让连接「一直在动」，也顺带顶掉各种代理的空闲回收。
 */
const SSE_HEARTBEAT_MS = 5_000

/** 空注释行是 SSE 标准里合法的「心跳」，客户端会直接忽略。 */
function writeHeartbeat(event: H3Event) {
  const res = event.node.res

  if (res.writableEnded || res.destroyed) {
    return
  }

  try {
    res.write(': ping\n\n')
  } catch {
    // 连接不可写：交给后续写事件时的守卫处理。
  }
}

/**
 * 阶段进度事件（G4）。
 *
 * 前端不需要知道「检索」「验钞机」这些实现细节，它只需要知道
 * 「现在卡在哪一步、还要等多久」。所以 label 用用户能懂的话。
 */
const STAGE_LABELS: Record<string, string> = {
  intent: '正在理解你的需求',
  ambient: '正在查当地天气',
  retrieval: '正在从在售商品库检索',
  select: '正在为你比对候选',
  verify: '正在核验货号与价格',
}

function emitStage(event: H3Event, stage: string, extra: Record<string, unknown> = {}) {
  writeEvent(event, 'stage', { stage, label: STAGE_LABELS[stage] ?? stage, ...extra })
}

function lockedFallbackText(locked: LlmProductLockedEvent) {
  if (locked.action === 'recommend' && locked.product) {
    const name = [locked.product.brand, locked.product.name].filter(Boolean).join(' ')
    return name ? `我建议先看这一款：${name}。` : '我给你锁定了一款，卡片马上来。'
  }

  return '再多说一句你的使用场景，我好给你定一款。'
}

/** 只保留有内容的对话轮次，供大模型读取上下文。 */
function toChatHistory(messages: IncomingMessage[]) {
  return messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({ role: message.role, content: message.content.trim() }))
    .filter((message) => message.content.length > 0)
}

/** 把多轮对话压成一句给 Worker 的检索问题（纯文本处理，几十微秒）。 */
function buildRetrievalQuery(messages: IncomingMessage[]) {
  const userMessages = messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content.trim())
    .filter(Boolean)

  if (userMessages.length === 0) {
    return ''
  }

  const latest = userMessages.at(-1) ?? ''

  if (isStandaloneProductRequest(latest)) {
    return latest
  }

  return userMessages.slice(-4).join('；')
}

function isStandaloneProductRequest(message: string) {
  const text = normalizeIntentText(message)
  const hasKind = /服饰|服装|数码|手机|平板|电脑|显示器|耳机|手机壳|电器|空调|冰箱|洗衣机|厨房电器|家具|沙发|床|桌|椅|收纳|家居用品|床品|餐具|香薰|个护|护手霜|护肤|食品|零食|宠物|母婴|文具|办公|灯|照明|玩具|围巾|口罩|太阳镜/.test(text)
  const hasReference = /这个|它|上面|刚才|同款|类似/.test(text)
  const hasTargetedShoppingCue = /(?:想要|买)(?:(?:一|个|套|台|把|张|件|双|款|块|副|部|条|只)\s*)?(?:服饰|服装|数码|手机|平板|电脑|显示器|耳机|手机壳|电器|空调|冰箱|洗衣机|厨房电器|家具|沙发|床|桌|椅|收纳|家居用品|床品|餐具|香薰|个护|护手霜|护肤|食品|零食|宠物|母婴|文具|办公|灯|照明|玩具|围巾|口罩|太阳镜)/.test(text)
  const hasStandaloneCue = /推荐|想买|想找|需要|有没有|给我|购买|选购|预算|价格|价位|不超过|不高于|元|块|人民币|rmb|cny/.test(text) || hasTargetedShoppingCue

  return hasKind && !hasReference && hasStandaloneCue
}

function sanitizeExcludedSkuIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
    if (result.length >= 50) break
  }
  return result
}

function isSwapOrCheaperIntent(message: string): boolean {
  const text = normalizeIntentText(message)
  return /换一款|换一个|换个|换一换|别的款|其他款|其它款|再推荐|太贵|贵了|平替|便宜点|便宜些|更便宜|低价|性价比更高|预算低/.test(text)
}

function isBundleRequest(message: string): boolean {
  const text = normalizeIntentText(message)
  return /一套|全套|整套|穿搭|搭配|全家桶/.test(text)
}

function buildBundleSlotQueries(query: string): string[] {
  if (!isBundleRequest(query)) {
    return []
  }

  const text = normalizeIntentText(query)
  if (/户外|徒步|登山|爬山|露营|滑雪|五台山|高海拔|冲锋衣|雪山|防风|防寒|装备|抗寒/.test(text)) {
    return [
      `${query} 冲锋衣 外套`,
      `${query} 羽绒服 抓绒 保暖中层`,
      `${query} 冲锋裤 登山鞋 徒步鞋`,
    ]
  }

  if (/穿搭|服饰|服装|衣服|通勤|秋冬|春夏|男士|女士|出门|穿什么|上班/.test(text)) {
    return [
      `${query} 外套 上衣`,
      `${query} 裤子 下装`,
      `${query} 鞋 靴`,
    ]
  }

  return []
}

const MAX_BUNDLE_CANDIDATES = 12

function mergeBundlePayloads(
  results: Array<{ payload: CandidatesPayload | null; error?: string; latencyMs: number }>,
): { payload: CandidatesPayload | null; error?: string; latencyMs: number } {
  const validResults = results.filter((item): item is { payload: CandidatesPayload; error?: string; latencyMs: number } => Boolean(item.payload))
  const maxLatency = results.reduce((max, item) => Math.max(max, item.latencyMs), 0)

  if (validResults.length === 0) {
    return {
      payload: null,
      error: results.find((item) => item.error)?.error ?? '商品库不可用',
      latencyMs: maxLatency,
    }
  }

  const merged: CandidateItem[] = []
  const seen = new Set<string>()
  const maxSlotLen = Math.max(...validResults.map((item) => item.payload.candidates.length), 0)

  // 轮询交错合并，确保 2–3 个子槽位都能均衡进入 Top 12 候选池
  for (let i = 0; i < maxSlotLen && merged.length < MAX_BUNDLE_CANDIDATES; i++) {
    for (const item of validResults) {
      const candidate = item.payload.candidates[i]
      if (!candidate || seen.has(candidate.sku_id)) continue
      seen.add(candidate.sku_id)
      merged.push(candidate)
      if (merged.length >= MAX_BUNDLE_CANDIDATES) break
    }
  }

  const evidenceSet = new Set<string>()
  let bestNote = ''
  let bestProfile: CandidatesPayload['profile']
  let maxRetrievalMs = 0

  for (const item of validResults) {
    if (item.payload.constraints?.note && item.payload.constraints.note.length > bestNote.length) {
      bestNote = item.payload.constraints.note
    }
    for (const ev of item.payload.constraints?.evidence ?? []) {
      if (ev) evidenceSet.add(ev)
    }
    if (!bestProfile && item.payload.profile) {
      bestProfile = item.payload.profile
    }
    if (typeof item.payload.retrieval_ms === 'number') {
      maxRetrievalMs = Math.max(maxRetrievalMs, item.payload.retrieval_ms)
    }
  }

  return {
    payload: {
      candidates: merged,
      constraints: { note: bestNote, evidence: [...evidenceSet] },
      valid_ids: merged.map((candidate) => candidate.sku_id),
      profile: bestProfile,
      retrieval_ms: maxRetrievalMs || maxLatency,
    },
    latencyMs: maxLatency,
  }
}

function normalizeIntentText(message: string) {
  return message.toLowerCase().replace(/\s+/g, '')
}

/** 把 Worker 返回的导购话术洗一遍（称呼统一成「你」，去掉模板腔）。 */
function cleanCopyText(value: unknown) {
  return typeof value === 'string'
    ? value
        .replace(/您/g, '你')
        .replace(/亲爱的用户/g, '')
        .replace(/欢迎来到[^，,。!！]*[，,。!！\s]*/g, '')
        .replace(/^(推荐理由|为什么推荐|导购建议)[：:]\s*/g, '')
        .trim()
    : ''
}

/**
 * Worker 商品 → 前端卡片结构（legacy / 兜底链路用）。
 *
 * ⚠️ `source_url` 直接取 `product.url`，**任何情况下都不要清空它** ——
 * 卡片上的「查看官网」按钮就靠这个字段（用户 2026-09-29 明确要求保留）。
 */
function toRecommendationFromWorker(product: WorkerRecommendedProduct) {
  return {
    sku_id: product.sku_id || product.id,
    name: product.name,
    brand: product.brand,
    category: product.category || product.department || '商品',
    image: product.image,
    image_status: (product.image_status as 'r2_verified' | 'source_verified' | 'missing' | 'unknown') ?? 'unknown',
    spec_badges: product.spec_badges ?? [],
    is_verified: product.is_verified ?? false,
    price: product.price,
    price_range: product.price_display,
    budget_tier: '',
    consultant_summary: product.why_buy,
    materials: '',
    craftsmanship: product.why_buy,
    pairing_note: product.next_step_tip,
    style_tags: [],
    room_tags: [],
    signature_specs: (product.spec_badges ?? []).map((badge) => `${badge.label}：${badge.value}`),
    matched_preferences: [],
    why_this: [product.why_buy],
    ideal_for: product.ideal_for,
    avoid_for: product.avoid_for,
    why_not_others: '',
    scenarios: [],
    source_url: product.url,
  }
}

function parseWorkerError(responseText: string, fallback: string) {
  try {
    const parsed = JSON.parse(responseText) as { error?: unknown; message?: unknown }
    const message = parsed.error ?? parsed.message

    if (typeof message === 'string' && message.trim()) {
      return message
    }
  } catch {
    // Not JSON — fall through and use the raw body below.
  }

  return responseText || fallback
}

async function postWorkerChat(
  workerChatUrl: string,
  resolveIp: string,
  payload: { message: string },
): Promise<WorkerChatResponse> {
  if (!resolveIp) {
    const response = await fetch(workerChatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    const text = await response.text()

    if (!response.ok) {
      throw new Error(parseWorkerError(text, `Worker returned HTTP ${response.status}`))
    }

    return JSON.parse(text)
  }

  return await postWorkerChatWithResolvedIp(workerChatUrl, resolveIp, payload)
}

/**
 * resolveIp 非空时的替代传输路径。
 *
 * 存在的理由：国内环境偶尔解析不到 `*.workers.dev`，把域名钉死在 IP 上能绕开。
 * 但钉 IP 会丢掉 SNI 之外的灵活性（Worker 换 Anycast IP 就失联），所以它是**可选**的，
 * 只在 env 里显式配了 WORKER_RESOLVE_IP 才走这条路。
 */
function postWorkerChatWithResolvedIp(
  workerChatUrl: string,
  resolveIp: string,
  payload: { message: string },
): Promise<WorkerChatResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(workerChatUrl)
    const body = JSON.stringify(payload)
    const request = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        servername: target.hostname,
        headers: {
          host: target.host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        lookup: (_hostname, options, callback) => {
          if (typeof options === 'function') {
            options(null, resolveIp, 4)
            return
          }

          if (options?.all) {
            callback(null, [{ address: resolveIp, family: 4 }])
            return
          }

          callback(null, resolveIp, 4)
        },
      },
      (response) => {
        let responseText = ''

        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          responseText += chunk
        })
        response.on('end', () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(parseWorkerError(responseText, `Worker returned HTTP ${response.statusCode}`)))
            return
          }

          try {
            resolve(JSON.parse(responseText))
          } catch (error) {
            reject(error)
          }
        })
      },
    )

    request.on('error', reject)
    // Worker 端要跑 embedding + 向量召回 + D1 查询，给它 90s 的宽裕上限。
    request.setTimeout(90_000, () => {
      request.destroy(new Error('Worker request timed out.'))
    })
    request.write(body)
    request.end()
  })
}

// ────────────────────────────────────────────────────────────────
// 主链路：catalog_grounded（默认）
// ────────────────────────────────────────────────────────────────

/** 没有配置大模型时的确定性兜底：直接取排序后的第一名（候选本身已按相关性排好）。 */
function pickTopCandidate(candidates: CandidatesPayload['candidates']) {
  return candidates.find((candidate) => candidate.constraint_status === 'verified') ?? candidates[0]
}

function describeCandidate(candidate: CandidatesPayload['candidates'][number]) {
  const badges = candidate.spec_badges.map((badge) => badge.value).filter(Boolean)
  return `${candidate.brand} ${candidate.name}${badges.length ? `（${badges.slice(0, 3).join(' / ')}）` : ''}，${candidate.price_display}`
}

function clarifyCopy(hasDepartment: boolean) {
  if (hasDepartment) {
    return '你大概想控制在什么预算、主要用在什么场景？说一句我就能在这类商品里挑一款。'
  }

  return '你想买哪一类商品、主要用来做什么？比如「冬天通勤穿的羽绒服，预算 1500」。'
}

function abstainCopy(constraintsNote: string) {
  if (constraintsNote) {
    // ⚠️ 这里曾经写死「比如温度或预算」。用户问显示器时被建议「放宽温度」，很荒唐。
    return `我按「${constraintsNote}」筛了一遍**本店在售**商品，没有能同时满足的款。可以放宽其中一条，或者换个区间，我再找一轮；如果你就是要这个组合，这类东西可能得去更专门的渠道找，我这边给不了本店货号。`
  }

  return '本店在售商品里暂时没有对得上的款。可以说得更具体一点，或者换个品牌、预算区间，我再找一轮。'
}

/**
 * 没解析出「买什么」时的追问。
 *
 * 「下周去五台山穿什么」这类问句，天气查得到、部门也猜得到，
 * 但用户并没有说要买外套还是内搭还是鞋。这时候把整库前 12 条端出去
 * 就是最坏的结果 —— 背心、T恤、跑鞋全上，用户立刻不信任。
 * 先问一句，比硬推准得多。
 */
function ambiguousIntentCopy(ambient: AmbientContext | null) {
  // ⚠️ 「不过」是转折词，只有前面真有一句天气时才能用。
  //    没有背景却照发，读起来是「不过你还没说想买哪一类」—— 像在纠正用户，很别扭。
  // ⚠️ 举例必须是跨品类的：这里曾经写死「外套」「登山鞋」「保暖内搭」，
  //    结果用户问保温杯时被建议去买外套。
  const weather = ambient ? `${ambient.summary}。` : ''
  const tail = ambient && ambient.tempMinC !== null ? '我按这个温度' : '我'
  return `${weather}你想买哪一类商品？说个具体品类（比如「外套」「保温杯」「沙发」），${tail}在店里帮你挑。`
}

/**
 * 实时背景阶段。
 *
 * 这是 Local-First 架构里唯一允许联网的地方，因此判定条件写得很紧：
 * 没有明确「地点 + 时间/天气意图」就一次请求都不发。
 * 查不到就静默跳过 —— 宁可少一个温度约束，也不能让整轮对话卡在一次搜索上。
 */
async function resolveAmbientStage(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  query: string,
  metrics: PipelineMetrics,
): Promise<AmbientContext | null> {
  const need = detectAmbientNeed(query)
  if (!need) {
    return null
  }

  const startedAt = Date.now()
  emitStage(event, 'ambient', {
    location: need.location,
    time_hint: need.timeHint ?? undefined,
  })

  const { context: ambient, reason } = await resolveAmbientContext(config, need)
  metrics.ambient_ms = Date.now() - startedAt

  if (!ambient) {
    // 失败不阻塞对话，但原因要留痕：`failed:true` 背后可能是超时、400 或空回复，
    // 三者修法完全不同，不记录就只能靠猜。
    console.warn('[chat] 实时背景未取到 | need=%s | reason=%s', `${need.location}/${need.timeHint ?? '-'}`, reason ?? 'unknown')
    emitStage(event, 'ambient', { done: true, failed: true, reason })
    return null
  }

  emitStage(event, 'ambient', { done: true, summary: ambient.summary })
  return ambient
}

/** 只把「筛选参数」传给 Worker，摘要仅用于展示。 */
function toAmbientInput(ambient: AmbientContext): AmbientInput {
  return {
    temp_min_c: ambient.tempMinC,
    wind_level: ambient.windLevel,
    summary: ambient.summary,
  }
}

async function runCatalogGrounded(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  messages: IncomingMessage[],
  metrics: PipelineMetrics,
  excludedSkuIds: string[] = [],
): Promise<{ handled: boolean; reason?: string }> {
  const latestUserText = getLatestUserText(messages)

  // ── intent：把多轮压成检索句（条件解析本身在 Worker 里，计入 retrieval）──
  const intentStartedAt = Date.now()
  const query = buildRetrievalQuery(messages) || latestUserText
  const activeExcludedSkuIds = isSwapOrCheaperIntent(latestUserText) ? excludedSkuIds : []
  metrics.intent_ms = Date.now() - intentStartedAt

  // ── ambient：全程唯一允许联网的一步 ───────────────────────
  // 只有「地点 + 时间/天气意图」同时成立才发请求。它不产出任何商品，
  // 只带回一个气温/风力数字，立刻交给本地库去筛。
  const ambient = await resolveAmbientStage(event, config, query, metrics)
  const ambientInput = ambient ? toAmbientInput(ambient) : null

  // ── retrieval ─────────────────────────────────────────────
  emitStage(event, 'retrieval')

  const bundleSlotQueries = buildBundleSlotQueries(query)
  const retrieval = bundleSlotQueries.length > 0
    ? mergeBundlePayloads(
        await Promise.all(
          bundleSlotQueries.map((slotQuery) =>
            fetchCandidates(config, slotQuery, 6000, ambientInput, activeExcludedSkuIds),
          ),
        ),
      )
    : await fetchCandidates(config, query, 6000, ambientInput, activeExcludedSkuIds)
  const payload = retrieval.payload

  metrics.retrieval_ms = payload?.retrieval_ms ?? retrieval.latencyMs

  if (!payload) {
    return { handled: false, reason: retrieval.error ?? '商品库不可用' }
  }

  const candidates = payload.candidates
  const validIds = payload.valid_ids ?? candidates.map((candidate) => candidate.sku_id)
  metrics.candidate_count = candidates.length

  emitStage(event, 'retrieval', { candidate_count: candidates.length, done: true })

  // ── 候选为空：clarify 或 abstain（绝不凑数）───────────────
  if (candidates.length === 0) {
    const hasDepartment = Boolean(payload.profile?.department)
    const status = hasDepartment ? 'abstain' : 'clarify'
    const base = status === 'abstain' ? abstainCopy(payload.constraints.note) : clarifyCopy(false)
    // 空手而归时，刚查到的天气是最有价值的信息：说明「不是没听懂，是店里真没有」
    const text = status === 'abstain' && ambient ? `${ambient.summary}。${base}` : base

    writeEvent(event, 'chunk', { text })
    writeEvent(event, 'meta', {
      mode: 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status,
      stage: status === 'abstain' ? 'no_vector_match' : 'clarify_slots',
      candidate_count: 0,
      constraints_note: payload.constraints.note || undefined,
      ambient_note: ambient?.summary || undefined,
    })
    writeEvent(event, 'done', { source: 'catalog_empty' })

    metrics.status = status
    metrics.pipeline = status === 'abstain' ? 'abstain' : 'clarify'
    return { handled: true }
  }

  // ── 意图不明：按「有没有场景」分流 ────────────────────────
  // 线上把这条边界试了三轮，结论是它不该交给模型自由裁量：
  //   · 有实时背景（「下周去五台山穿什么」）= 用户在描述场景，没说买什么。
  //     这时唯一的有效信息就是「买哪一类」，必须问。模型却容易判成「店里没有冬装」→ abstain，
  //     而 abstain 的语义是「店里有这个品类但没有合适的」，两回事。
  //   · 没有背景（「500ml以上304不锈钢保温杯」）= 用户说清了要什么，只是词表没覆盖这个词。
  //     这时该让模型拿到候选去判断：它可能直接推荐（Muji 的保温杯就在库里），
  //     也可能因为店里确实没有而 abstain。一刀切追问会把这两类全废掉。
  const intentKnown = Boolean(payload.profile?.department || payload.profile?.product_type)

  if (!intentKnown && (ambient || !hasLlmProvider(config))) {
    writeEvent(event, 'chunk', { text: ambiguousIntentCopy(ambient) })
    writeEvent(event, 'meta', {
      mode: 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: 'clarify',
      stage: 'clarify_slots',
      quick_replies: ['外套/冲锋衣', '跑鞋/运动鞋', '沙发/床具', '耳机/显示器'],
      candidate_count: candidates.length,
      constraints_note: payload.constraints.note || undefined,
      ambient_note: ambient?.summary || undefined,
    })
    writeEvent(event, 'done', { source: 'clarify_intent' })

    metrics.status = 'clarify'
    metrics.pipeline = 'clarify'
    return { handled: true }
  }

  // ── select：模型只允许挑 sku_id ───────────────────────────
  emitStage(event, 'select', { candidate_count: candidates.length })

  let llmResult = null
  if (hasLlmProvider(config)) {
    try {
      llmResult = await selectFromCandidates(config, {
        query: latestUserText,
        history: toChatHistory(messages).slice(0, -1),
        candidates,
        constraintsNote: payload.constraints.note,
        today: new Date().toISOString().slice(0, 10),
      })
    } catch (error) {
      const rawReason = error instanceof Error ? error.message : String(error)
      console.error('[chat] 上游模型选择失败：', error)
      metrics.status = 'error'
      metrics.pipeline = 'catalog_grounded'
      metrics.error = rawReason

      writeEvent(event, 'error', { message: formatFriendlyLlmError(error) })
      writeEvent(event, 'done', { source: 'llm_error' })
      return { handled: true }
    }
  }

  if (llmResult) {
    metrics.ttft_ms = llmResult.ttftMs
    metrics.prompt_tokens = llmResult.usage.promptTokens
    metrics.completion_tokens = llmResult.usage.completionTokens
    metrics.prompt_cache_hit_tokens = llmResult.usage.cacheHitTokens
    metrics.cache_hit_rate = cacheHitRate(llmResult.usage.cacheHitTokens, llmResult.usage.cacheMissTokens)
  }

  const fallbackCandidate = pickTopCandidate(candidates)
  const outcome = llmResult?.outcome ?? {
    status: 'recommend' as const,
    skuId: fallbackCandidate?.sku_id ?? null,
    skuIds: fallbackCandidate?.sku_id ? [fallbackCandidate.sku_id] : [],
    chatReply: `我建议先看这款：${describeCandidate(fallbackCandidate)}。`,
    missing: '',
    raw: '',
  }

  // ── clarify / abstain：不需要回读商品 ─────────────────────
  if (outcome.status !== 'recommend') {
    const text = outcome.chatReply || (outcome.status === 'clarify' ? clarifyCopy(true) : abstainCopy(payload.constraints.note))

    writeEvent(event, 'chunk', { text })
    writeEvent(event, 'meta', {
      mode: llmResult ? 'llm' : 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: outcome.status,
      stage: outcome.status === 'clarify' ? 'clarify_slots' : 'no_vector_match',
      quick_replies: outcome.status === 'clarify' && outcome.quick_replies?.length ? outcome.quick_replies : undefined,
      model: llmResult?.provider,
      candidate_count: candidates.length,
      constraints_note: payload.constraints.note || undefined,
      ambient_note: ambient?.summary || undefined,
      metrics,
    })
    writeEvent(event, 'done', { source: 'catalog_select' })

    metrics.status = outcome.status
    metrics.pipeline = outcome.status === 'clarify' ? 'clarify' : 'abstain'
    return { handled: true }
  }

  // ── verify：验钞机（G7）───────────────────────────────────
  emitStage(event, 'verify')
  const verifyStartedAt = Date.now()

  const targetSkuIds = outcome.skuIds?.length
    ? outcome.skuIds
    : outcome.skuId
      ? [outcome.skuId]
      : []

  const lookup = await fetchProductsByIds(config, targetSkuIds)
  const verdicts = targetSkuIds.map((skuId) => ({
    skuId,
    verdict: verifySelection({
      skuId,
      validIds,
      lookup: lookup.payload,
      candidates,
      budget: payload.profile?.budget ?? null,
    }),
  }))

  metrics.verify_ms = Date.now() - verifyStartedAt

  const verifiedRecs = []
  let firstRejected: { skuId: string; reason: string; detail?: string } | null = null

  for (const item of verdicts) {
    if (item.verdict.ok) {
      verifiedRecs.push(toRecommendation(item.verdict.product, item.verdict.candidate, outcome.chatReply))
    } else {
      console.warn(
        '[chat] 验钞机拦截：%s sku=%s detail=%s',
        item.verdict.reason,
        item.skuId || '无',
        item.verdict.detail ?? '',
      )
      if (!firstRejected) {
        firstRejected = { skuId: item.skuId, reason: item.verdict.reason, detail: item.verdict.detail }
      }
    }
  }

  if (verifiedRecs.length === 0) {
    // 回读失败/货号不合法：宁可如实 abstain，也不拿候选快照糊一张卡。
    const reason = firstRejected?.reason ?? 'empty_sku'
    const text = reason === 'budget_exceeded'
      ? '我核了一下价格，这款超出你的预算，就不硬推了。要不要我把预算放宽一点再找？'
      : '这次核验货号没通过，我不敢直接给你卡片。要不要我换一个条件再找一轮？'

    writeEvent(event, 'chunk', { text })
    writeEvent(event, 'meta', {
      mode: 'llm',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: 'abstain',
      stage: 'no_vector_match',
      model: llmResult?.provider,
      candidate_count: candidates.length,
      rejected: { reason, sku_id: firstRejected?.skuId ?? outcome.skuId },
    })
    writeEvent(event, 'done', { source: 'catalog_verify_rejected' })

    metrics.status = 'abstain'
    metrics.pipeline = 'abstain'
    return { handled: true }
  }

  const primaryRecommendation = verifiedRecs[0]

  writeEvent(event, 'chunk', { text: outcome.chatReply })
  writeEvent(event, 'product', { product: primaryRecommendation })
  writeEvent(event, 'meta', {
    mode: llmResult ? 'llm' : 'catalog',
    engine: 'catalog' satisfies Engine,
    pipeline: 'catalog_grounded',
    status: 'recommend',
    stage: 'rag_recommendation',
    model: llmResult?.provider,
    candidate_count: candidates.length,
    constraints_note: payload.constraints.note || undefined,
    ambient_note: ambient?.summary || undefined,
    verified: true,
    sku_id: primaryRecommendation.sku_id,
    sku_ids: verifiedRecs.map((item) => item.sku_id).filter(Boolean),
    recommendation: primaryRecommendation,
    recommendations: verifiedRecs.length > 1 ? verifiedRecs : undefined,
  })
  writeEvent(event, 'done', { source: 'catalog_grounded' })

  metrics.status = 'recommend'
  metrics.pipeline = 'catalog_grounded'
  return { handled: true }
}

// ────────────────────────────────────────────────────────────────
// legacy 链路：大模型自由定品（CATALOG_PIPELINE=0 时启用）
// ────────────────────────────────────────────────────────────────

/** 首选链路：大模型亲自定品。命中则事件已写完，返回 true。 */
async function runLlmPrimary(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  messages: IncomingMessage[],
): Promise<{ handled: boolean; reason?: string }> {
  const history = toChatHistory(messages)

  if (history.length === 0) {
    return { handled: false, reason: '对话历史为空' }
  }

  /** 定品结论是否已经提前下发过（下发过就不再重发同一段文字与同一份 meta）。 */
  let announced = false

  try {
    const outcome = await decideProductWithLlm(config, history, {
      onProductLocked: (locked) => {
        announced = true

        writeEvent(event, 'chunk', { text: locked.chatReply || lockedFallbackText(locked) })
        writeEvent(event, 'meta', {
          mode: 'llm',
          engine: 'llm' satisfies Engine,
          model: locked.provider,
          stage: locked.action === 'recommend' ? 'rag_recommendation' : 'clarify_slots',
          latency_ms: locked.latencyMs,
          searched: locked.searched,
          search_queries: locked.searchQueries,
          search_note: locked.searchNote,
          search_source: describeSearchSource(config),
        })
      },
    })

    if (outcome.action === 'recommend' && outcome.locked_product) {
      const recommendation = toLlmRecommendation(outcome.locked_product)

      if (!announced) {
        writeEvent(event, 'chunk', {
          text: outcome.chat_reply || `我建议先看这款：${recommendation.brand} ${recommendation.name}。`,
        })
      }

      writeEvent(event, 'product', { product: recommendation })
      writeEvent(event, 'meta', {
        mode: 'llm',
        engine: 'llm' satisfies Engine,
        model: outcome.provider,
        stage: 'rag_recommendation',
        latency_ms: outcome.latencyMs,
        searched: outcome.searched,
        search_queries: outcome.searchQueries,
        search_note: outcome.searchNote,
        search_source: describeSearchSource(config),
        source_verified: outcome.sourceVerified,
        image_from: outcome.imageFrom,
      })
      writeEvent(event, 'done', { source: 'llm_primary' })

      return { handled: true }
    }

    if (!announced) {
      writeEvent(event, 'chunk', {
        text: outcome.chat_reply || '再多说一句你的使用场景，我好给你定一款。',
      })
      writeEvent(event, 'meta', {
        mode: 'llm',
        engine: 'llm' satisfies Engine,
        model: outcome.provider,
        stage: 'clarify_slots',
        latency_ms: outcome.latencyMs,
        searched: outcome.searched,
        search_queries: outcome.searchQueries,
        search_source: describeSearchSource(config),
      })
    }
    writeEvent(event, 'done', { source: 'llm_primary' })

    return { handled: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn('[chat] 买手大模型定品失败：', reason)
    return { handled: false, reason }
  }
}

/** 兜底链路：商品库 RAG 的确定性回答（不依赖任何大模型）。 */
async function runCatalogFallback(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  messages: IncomingMessage[],
  fallbackReason: string,
): Promise<{ handled: boolean; reason?: string }> {
  const workerChatUrl = String(config.workerChatUrl || '')

  if (!workerChatUrl) {
    return { handled: false, reason: '未配置商品库兜底（WORKER_CHAT_URL）' }
  }

  const latestUserText = getLatestUserText(messages)
  const workerMessage = buildRetrievalQuery(messages) || latestUserText

  try {
    const workerResponse = await postWorkerChat(
      workerChatUrl,
      String(config.workerResolveIp || ''),
      { message: workerMessage },
    )

    writeEvent(event, 'chunk', {
      text: cleanCopyText(workerResponse.chat_reply) || '我从在售商品库里挑了一款。',
    })

    if (workerResponse.recommended_product) {
      writeEvent(event, 'product', {
        product: toRecommendationFromWorker(workerResponse.recommended_product),
      })
    }

    writeEvent(event, 'meta', {
      mode: 'cloudflare_worker',
      engine: 'catalog' satisfies Engine,
      status: workerResponse.status,
      stage: workerResponse.stage
        ?? (workerResponse.recommended_product ? 'rag_recommendation' : 'no_vector_match'),
      fallback_reason: fallbackReason,
    })
    writeEvent(event, 'done', { source: 'catalog_fallback' })

    return { handled: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn('[chat] 商品库兜底失败：', reason)
    return { handled: false, reason }
  }
}

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig()
  const body = await readBody<ChatRequest>(event).catch(() => null)
  const messages = sanitizeMessages(body?.messages)
  const excludedSkuIds = sanitizeExcludedSkuIds(body?.excluded_sku_ids)
  const latestUserText = getLatestUserText(messages)

  const metrics = createMetrics(createRequestId())
  const requestStartedAt = Date.now()

  event.node.res.setHeader('Cache-Control', 'no-cache')
  event.node.res.setHeader('Connection', 'keep-alive')
  event.node.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  // 明确告诉路上任何一层反向代理「别缓冲」，否则 SSE 会被攒成一坨再吐。
  event.node.res.setHeader('X-Accel-Buffering', 'no')

  if (!latestUserText) {
    writeEvent(event, 'chunk', { text: '你可以告诉我想找的品类、预算或使用场景，我再帮你挑一款。' })
    writeEvent(event, 'done', { source: 'empty_input' })
    event.node.res.end()

    metrics.status = 'clarify'
    metrics.pipeline = 'clarify'
    metrics.total_ms = Date.now() - requestStartedAt
    logPipelineMetrics(metrics)
    return
  }

  /** 心跳定时器。放在 try 外面是为了在 finally 里一定能清掉。 */
  let heartbeat: ReturnType<typeof setInterval> | undefined

  try {
    heartbeat = setInterval(() => writeHeartbeat(event), SSE_HEARTBEAT_MS)

    // 先把等待态发出去：检索 + 模型 + 验钞机叠起来也要好几秒。
    emitStage(event, 'intent')
    writeEvent(event, 'meta', {
      mode: 'llm',
      engine: 'llm' satisfies Engine,
      stage: 'thinking',
      pending: true,
    })

    if (LEGACY_PIPELINE) {
      metrics.pipeline = 'legacy_llm'

      const primary = await runLlmPrimary(event, config, messages)

      if (primary.handled) {
        metrics.status = 'recommend'
        return
      }

      console.warn('[chat] 买手大模型定品失败，降级商品库兜底：', primary.reason)

      if (String(config.workerChatUrl || '')) {
        writeEvent(event, 'meta', {
          mode: 'llm',
          engine: 'llm' satisfies Engine,
          stage: 'thinking',
          pending: true,
          hint: '大模型这会儿不稳，正在从在售商品库里找…',
        })
      }

      const fallback = await runCatalogFallback(event, config, messages, primary.reason ?? '原因未知')

      if (fallback.handled) {
        metrics.status = 'recommend'
        return
      }

      metrics.status = 'error'
      metrics.error = `legacy: ${primary.reason ?? '未知'} / fallback: ${fallback.reason ?? '未知'}`

      console.error(
        '[chat] 两条链路都不可用 | primary=%s | fallback=%s',
        primary.reason ?? '原因未知',
        fallback.reason ?? '原因未知',
      )
      if (!event.node.res.headersSent) {
        event.node.res.statusCode = 503
      }
      writeEvent(event, 'error', {
        message: formatFriendlyLlmError(primary.reason ?? fallback.reason ?? '服务暂时不可用'),
      })
      return
    }

    // ── 默认：catalog_grounded ───────────────────────────────
    const catalog = await runCatalogGrounded(event, config, messages, metrics, excludedSkuIds)

    if (catalog.handled) {
      return
    }

    // 商品库不可用：**不再**自动降级到「联网自由定品」。
    //
    // 那条老链路会自己挑商品、联网找图、编一条带图带价的卡片出来。在
    // Local-First 里这是最坏的失败模式：用户以为看到的是本店的货号和价格，
    // 实际上图和价都不是本店的，验钞机也根本无从校验。
    // 拿不到本地事实就如实说拿不到 —— 这比给一张假卡诚实得多。
    console.warn('[chat] 商品库不可用，如实告知而非编造：', catalog.reason)

    const unavailableText =
      '本店商品库这会儿连不上，我核对不了真实货号、价格和图片，所以不给你编一张卡。' +
      '稍等几分钟再问我一次；或者先把预算和用途说清楚，等库恢复了直接给你锁款。'

    writeEvent(event, 'chunk', { text: unavailableText })
    writeEvent(event, 'meta', {
      mode: 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: 'abstain',
      stage: 'catalog_unavailable',
      hint: '商品库不可用',
    })
    writeEvent(event, 'done', { source: 'catalog_unavailable' })

    metrics.status = 'abstain'
    metrics.pipeline = 'abstain'
    metrics.error = `catalog: ${catalog.reason ?? '未知'}`
    return
  } catch (error) {
    metrics.status = 'error'
    metrics.error = error instanceof Error ? error.message : String(error)

    console.error('[chat] 未捕获异常：', error)
    if (!event.node.res.headersSent) {
      event.node.res.statusCode = 502
    }
    writeEvent(event, 'error', {
      message: formatFriendlyLlmError(error),
    })
  } finally {
    if (heartbeat) {
      clearInterval(heartbeat)
    }

    metrics.total_ms = Date.now() - requestStartedAt
    logPipelineMetrics(metrics)

    event.node.res.end()
  }
})
