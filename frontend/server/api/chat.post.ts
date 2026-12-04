import type { H3Event } from 'h3'
import { hasLlmProvider } from '../utils/llmBuyer'
import {
  fetchCandidates,
  fetchProductsByIds,
  type AmbientInput,
  type CandidateItem,
  type CandidatesPayload,
} from '../utils/catalogClient'
import { formatFriendlyLlmError, selectFromCandidates } from '../utils/llmSelect'
import {
  buildAbstainQuickReplies,
  buildEmptyCatalogFallback,
  buildRelaxedProbeQuery,
} from '../utils/abstainFallback'
import { detectAmbientNeed, resolveAmbientContext, type AmbientContext } from '../utils/sceneContext'
import { toRecommendation, verifySelection } from '../utils/verifyRecommendation'
import {
  cacheHitRate,
  createMetrics,
  createRequestId,
  logPipelineMetrics,
  type PipelineMetrics,
} from '../utils/pipelineMetrics'
import {
  SSE_HEARTBEAT_MS,
  buildBundleSlotQueries,
  buildRetrievalQuery,
  emitStage,
  getLatestUserText,
  isSwapOrCheaperIntent,
  mergeBundlePayloads,
  sanitizeExcludedSkuIds,
  sanitizeMessages,
  toChatHistory,
  writeEvent,
  writeHeartbeat,
  type Engine,
  type IncomingMessage,
} from '../utils/chatStream'
import { runLegacyPipeline } from '../utils/legacyChatPipeline'
import { checkChatRateLimit, isAllowedOrigin } from '../utils/rateLimit'

interface ChatRequest {
  messages?: IncomingMessage[]
  excluded_sku_ids?: string[]
  showcase?: string
}

/**
 * 两条链路：
 *   catalog —— 默认：Worker 检索 Top 8–12 候选 → 大模型只挑 sku_id → D1 回读验钞机校验。
 *   legacy  —— 显式回退（CATALOG_PIPELINE=0）：隔离在 legacyChatPipeline.ts 中。
 */
const LEGACY_PIPELINE = process.env.CATALOG_PIPELINE === '0'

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
    return `我按「${constraintsNote}」筛了一遍**本店在售**商品，没有能同时满足的款。可以放宽其中一条，或者换个区间，我再找一轮；如果你就是要这个组合，这类东西可能得去更专门的渠道找，我这边给不了本店货号。`
  }

  return '本店在售商品里暂时没有对得上的款。可以说得更具体一点，或者换个品牌、预算区间，我再找一轮。'
}

function ambiguousIntentCopy(ambient: AmbientContext | null) {
  const weather = ambient ? `${ambient.summary}。` : ''
  const tail = ambient && ambient.tempMinC !== null ? '我按这个温度' : '我'
  return `${weather}你想买哪一类商品？说个具体品类（比如「外套」「保温杯」「沙发」），${tail}在店里帮你挑。`
}

/**
 * 实时背景阶段（Local-First 架构里唯一允许联网的一步）。
 * 没有明确「地点 + 时间/天气意图」就一次请求都不发；查不到则静默跳过。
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

  // ── 1. intent：多轮压缩成检索句 ───────────────────────────
  const intentStartedAt = Date.now()
  const query = buildRetrievalQuery(messages) || latestUserText
  const activeExcludedSkuIds = isSwapOrCheaperIntent(latestUserText) ? excludedSkuIds : []
  metrics.intent_ms = Date.now() - intentStartedAt

  // ── 2. ambient：实时天气约束（仅在命中地点+时间时触发）──────
  const ambient = await resolveAmbientStage(event, config, query, metrics)
  const ambientInput = ambient ? toAmbientInput(ambient) : null

  // ── 3. retrieval：从商品库召回 Top 8–12 候选 ──────────────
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

  // ── 4a. 候选为空：克制兜底（绝不凑数，也不主动弹未达标商品卡）──
  if (candidates.length === 0) {
    let relaxedCandidates: CandidateItem[] = []
    const probeQuery = buildRelaxedProbeQuery(payload.profile)
    if (probeQuery && probeQuery !== latestUserText.trim()) {
      const probe = await fetchCandidates(config, probeQuery, 2500)
      if (probe.payload?.candidates?.length) {
        relaxedCandidates = probe.payload.candidates
      }
    }

    const fallback = buildEmptyCatalogFallback({
      query: latestUserText,
      profile: payload.profile,
      constraintsNote: payload.constraints.note,
      ambientSummary: ambient?.summary,
      relaxedCandidates,
      defaultAbstainText: abstainCopy(payload.constraints.note),
      defaultClarifyText: clarifyCopy(false),
    })

    writeEvent(event, 'chunk', { text: fallback.text })
    writeEvent(event, 'meta', {
      mode: 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: fallback.status,
      stage: fallback.status === 'abstain' ? 'no_vector_match' : 'clarify_slots',
      quick_replies: fallback.quickReplies.length ? fallback.quickReplies : undefined,
      candidate_count: 0,
      constraints_note: payload.constraints.note || undefined,
      ambient_note: ambient?.summary || undefined,
    })
    writeEvent(event, 'done', { source: 'catalog_empty' })

    metrics.status = fallback.status
    metrics.pipeline = fallback.status === 'abstain' ? 'abstain' : 'clarify'
    return { handled: true }
  }

  // ── 4b. 意图不明：有场景但未说品类时直接追问 ──────────────
  const intentKnown = Boolean(payload.profile?.department || payload.profile?.product_type)
  if (!intentKnown && (ambient || !hasLlmProvider(config))) {
    writeEvent(event, 'chunk', { text: ambiguousIntentCopy(ambient) })
    writeEvent(event, 'meta', {
      mode: 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: 'clarify',
      stage: 'clarify_slots',
      quick_replies: ['外套/冲锋衣', '跑鞋/运动鞋', '沙发/床具', '耳机/笔记本'],
      candidate_count: candidates.length,
      constraints_note: payload.constraints.note || undefined,
      ambient_note: ambient?.summary || undefined,
    })
    writeEvent(event, 'done', { source: 'clarify_intent' })

    metrics.status = 'clarify'
    metrics.pipeline = 'clarify'
    return { handled: true }
  }

  // ── 5. select：模型只允许从候选里挑 sku_id ────────────────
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
    const quickReplies =
      outcome.status === 'clarify'
        ? (outcome.quick_replies?.length ? outcome.quick_replies : undefined)
        : buildAbstainQuickReplies({
            query: latestUserText,
            profile: payload.profile,
            candidates,
          })

    writeEvent(event, 'chunk', { text })
    writeEvent(event, 'meta', {
      mode: llmResult ? 'llm' : 'catalog',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: outcome.status,
      stage: outcome.status === 'clarify' ? 'clarify_slots' : 'no_vector_match',
      quick_replies: quickReplies?.length ? quickReplies : undefined,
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

  // ── 6. verify：验钞机（G7）────────────────────────────────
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
    const reason = firstRejected?.reason ?? 'empty_sku'
    const text = reason === 'budget_exceeded'
      ? '我核了一下价格，这款超出你的预算，就不硬推了。要不要我把预算放宽一点再找？'
      : '这次核验货号没通过，我不敢直接给你卡片。要不要我换一个条件再找一轮？'
    const quickReplies = buildAbstainQuickReplies({
      query: latestUserText,
      profile: payload.profile,
      candidates,
      verifyRejectReason: reason,
    })

    writeEvent(event, 'chunk', { text })
    writeEvent(event, 'meta', {
      mode: 'llm',
      engine: 'catalog' satisfies Engine,
      pipeline: 'catalog_grounded',
      status: 'abstain',
      stage: 'no_vector_match',
      quick_replies: quickReplies.length ? quickReplies : undefined,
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

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig()

  if (!isAllowedOrigin(event)) {
    setResponseStatus(event, 403)
    return { message: '不允许的跨域请求。' }
  }

  const rateLimit = checkChatRateLimit(event, Number(config.chatRateLimitPerMin ?? 20))
  if (!rateLimit.allowed) {
    setResponseStatus(event, 429)
    setResponseHeader(event, 'Retry-After', String(rateLimit.retryAfterSec))
    return { message: '提问有点频繁，歇几秒再问我吧。' }
  }

  const body = await readBody<ChatRequest>(event).catch(() => null)
  const messages = sanitizeMessages(body?.messages)
  const excludedSkuIds = sanitizeExcludedSkuIds(body?.excluded_sku_ids)
  const latestUserText = getLatestUserText(messages)

  const metrics = createMetrics(createRequestId())
  const requestStartedAt = Date.now()

  event.node.res.setHeader('Cache-Control', 'no-cache')
  event.node.res.setHeader('Connection', 'keep-alive')
  event.node.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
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

  let heartbeat: ReturnType<typeof setInterval> | undefined

  try {
    heartbeat = setInterval(() => writeHeartbeat(event), SSE_HEARTBEAT_MS)

    emitStage(event, 'intent')
    writeEvent(event, 'meta', {
      mode: 'llm',
      engine: 'llm' satisfies Engine,
      stage: 'thinking',
      pending: true,
    })

    if (LEGACY_PIPELINE) {
      await runLegacyPipeline(event, config, messages, metrics)
      return
    }

    const catalog = await runCatalogGrounded(event, config, messages, metrics, excludedSkuIds)
    if (catalog.handled) {
      return
    }

    // 商品库不可用：如实告知而非降级编造卡片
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
