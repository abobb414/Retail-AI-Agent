/**
 * 「从候选里选一款」的选择器（G1 + G2 + G3）
 *
 * 与旧链路最大的区别：模型**不再自由推荐全世界任何商品**，只能从后端给的
 * 8–12 条候选里挑一个 sku_id，或者如实说「信息不够 / 没有合适的」。
 *
 * 这样做的代价是「推荐范围 = 商品库」，收益是每一张卡片的名称、价格、链接、图片
 * 都能按 sku_id 从 D1 回读，模型连编造的机会都没有（见 verifyRecommendation.ts）。
 *
 * ── 前缀缓存 ──────────────────────────────────────────────
 * SYSTEM_RULES 是模块级常量：不含日期、不含用户内容、不含候选。
 * 每次请求它都逐字节相同，DeepSeek 的前缀缓存才能稳定命中。
 * 任何想往系统提示里塞「今天日期/候选商品」的改动都会让缓存命中率归零。
 *
 * ── 推理模型注意 ──────────────────────────────────────────
 * max_tokens 给小了会被 reasoning 吃掉、content 返回空。这里给 800 起步，
 * 并在 finish_reason=length 时自动加长重试一次。
 */

import type { LlmProvider } from './llmProviderTypes'
import type { CandidateItem } from './catalogClient'
import { wrapUntrusted, wrapUntrustedList } from './wrapUntrusted.ts'

/**
 * 选择器自己的 provider 解析。
 *
 * 刻意不复用 llmBuyer.resolveProviders：那个模块带着整条联网找图链路（2000+ 行），
 * 而选择器只需要「一个 OpenAI 兼容出口」。耦合会让这块逻辑无法单独测试，
 * 也会把图片相关的环境变量拖进新链路。
 */
function resolveSelectProvider(config: Record<string, unknown>): LlmProvider | null {
  const apiKey = String(config.llmApiKey || '')
  const baseUrl = String(config.llmBaseUrl || '')
  const model = String(config.llmModel || '')

  if (!apiKey || !baseUrl || !model) {
    return null
  }

  return { label: model, baseUrl, apiKey, model, nativeWebSearch: false }
}

export type SelectionStatus = 'recommend' | 'clarify' | 'abstain'

export interface SelectionOutcome {
  status: SelectionStatus
  skuId: string | null
  /** 单品推荐时为 [skuId]，套装搭配时为 2–3 个真实候选 SKU；非 recommend 时为空数组。 */
  skuIds?: string[]
  chatReply: string
  /** clarify 时模型认为缺什么（仅用于观测，不直接展示）。 */
  missing: string
  /** clarify 时提供给用户的快捷追问选项（最多 4 个，每个 ≤ 16 字；非 clarify 或缺省时为空数组）。 */
  quick_replies?: string[]
  raw: string
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
}

export interface SelectionResult {
  outcome: SelectionOutcome
  usage: LlmUsage
  ttftMs: number
  latencyMs: number
  provider: string
}

/**
 * ⚠️ 静态规则：一字不改地固定在 Prompt 第 0 位。
 * 修改此常量会让线上已有的前缀缓存全部失效（一次性代价，可接受；但别频繁改）。
 */
export const SYSTEM_RULES = [
  '你是「灵感买手店」的资深买手，服务中文用户。',
  '',
  '## 你的唯一任务',
  '在给定的候选商品里选出一款最合适的，或者如实说明信息不足/没有合适商品。',
  '你不能推荐候选列表之外的任何商品，不能编造型号、价格、参数或链接。',
  '',
  '## 三态输出（必须严格三选一）',
  '- recommend：候选里有明确更优的一款时选它。必须给出该候选的 sku_id（原样复制，不得改写）。常规单品推荐只选 1 款；仅当用户明确要求「一套穿搭 / 全套装备 / 组合搭配」且候选里有互补的不同单品（如冲锋衣 + 羽绒/抓绒 + 冲锋裤/登山靴）时，可在 sku_ids 数组里返回 2–3 个互补的 sku_id（sku_id 填第一个）。',
  '- clarify：缺少关键信息、导致无法在候选里做判断时，只问**一个**最关键的问题。',
  '- abstain：候选里没有任何一款真正满足用户的硬条件时，诚实说明，并给出可行的调整方向。',
  '绝不能为了「有结果」而推荐不满足硬条件的商品。宁可 abstain，也不要凑数。',
  '',
  '## 判断纪律',
  '1. 候选里标了 constraint=verified 的，表示其参数已对照用户的硬条件核过；标 unknown 的表示该项参数缺失，不代表满足。',
  '2. 用户提到预算时，候选价格必须不超过预算（价格已在候选里，直接用，不要自己算）。',
  '3. 用户提到的硬条件（温度、防水、尺寸、容量、噪音等）若所有候选都未核实或都违反，应 abstain 或 clarify，不要假装满足。',
  '4. 不要因为候选少就降标准；也不要因为候选多就长篇比较，常规单品需求只锁定 1 款，切勿给同品类堆砌多款。',
  '5. 先判断候选是不是用户在问的那一类东西，判断分两种，别混：',
  '   · 用户说清了要什么（如「机械键盘」「按摩椅」）而候选里根本没有这一类 —— 用 abstain，直说本店没有这个品类。',
  '   · 用户压根没说清要哪一类（如「穿什么」「推荐个礼物」）—— 用 clarify 问品类。',
  '   两种情况都不能把不相干的商品推出去充数。',
  '6. 多候选先问再推原则：',
  '   · 当候选达到 3 款及以上，且候选之间在形态（如头戴 vs 入耳、轻薄本 vs 全能本）、品牌生态（如苹果 vs 华为/安卓）或价格带（最高价超最低价 1.5 倍以上）上差异明显，而用户本轮未给出任何筛选偏好（只说了泛品类如「推荐一款耳机」「买台电脑」「推荐件外套」）时 —— 优先走 clarify，只问一个最能帮你缩小范围的问题，并在 quick_replies 里只给 2 个最核心的简短选项，暂不出商品卡片。',
  '   · 例外：用户已经给出材质、容量、尺寸、防护等级、预算等硬条件时，形态差异不构成 clarify 的理由 —— 硬条件已经把候选筛过一遍，此时直接挑最贴合的一款 recommend，把形态差异与取舍写进 chat_reply。',
  '   · 如果候选只有 1–2 款、或用户已经给出了明确条件（如预算、品牌、形态、使用场景）、或历史对话里你已经追问过一轮，则不要再反复追问，直接果断 recommend 锁定一款出图（无匹配则 abstain）。',
  '',
  '## 文案要求',
  '- chat_reply 是成稿：像真人顾问，克制、具体，1–3 句，不要 markdown，不要罗列参数表。',
  '- 禁止「亲爱的用户」「欢迎来到」「根据您的需求」「为您推荐以下商品」这类套话。',
  '- 说明「为什么是它」时，只引用候选里真实存在的信息（名称、价格、徽章参数），不要补充你记忆里的参数。',
  '- clarify 时只问一个最核心的固定维度（服饰穿搭只确认「男款 / 女款」，耳机确认「入耳 / 头戴」，电脑确认「轻薄办公 / 性能创作」），不要在选项里随机混入预算数字；quick_replies 只给 2 个简短选项（每个 ≤ 12 字，如 ["男款穿搭", "女款穿搭"]）。用户点选回复后，即便没给预算，下一轮也必须直接按候选果断 recommend 出卡，绝不再反复追问。',
  '',
  '## 输出结构（只输出一个 JSON 对象，不要任何解释文字或代码块）',
  '{"status":"recommend|clarify|abstain","sku_id":"recommend 时填首个候选的 sku_id，否则为空字符串","sku_ids":["仅套装搭配时填 2–3 个互补候选的 sku_id，常规单品留空数组或只填 1 个"],"chat_reply":"给用户看的话","missing":"clarify/abstain 时填缺失或冲突的条件，否则为空字符串","quick_replies":["clarify 时给 2–4 个不超过 16 字的简短选项，非 clarify 时为空数组"]}',
].join('\n')

function formatBadges(badges: CandidateItem['spec_badges']): string {
  return badges.map((badge) => badge.value).filter(Boolean).join(' / ')
}

/**
 * 候选压缩成精简 XML（G1）。
 *
 * 刻意剔除：图片 URL（后端回填，模型不需要）、长篇营销文案（只留 48 字卖点）、
 * ideal_for/avoid_for 数组（对「选哪一款」几乎没有信息量，纯烧 token）。
 */
export function buildCandidateXml(candidates: CandidateItem[]): string {
  return candidates
    .map((candidate) => {
      const badges = formatBadges(candidate.spec_badges)
      const parts = [
        `${candidate.brand} ${candidate.name}`,
        `价格 ${candidate.price_display}（${candidate.price} 元）`,
        badges ? `参数 ${badges}` : '',
        candidate.highlight ? `卖点 ${candidate.highlight}` : '',
        `约束 ${candidate.constraint_status}`,
      ].filter(Boolean)

      return `<candidate sku_id="${candidate.sku_id}">${parts.join('｜')}</candidate>`
    })
    .join('\n')
}

export interface BuildPayloadInput {
  query: string
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  candidates: CandidateItem[]
  constraintsNote: string
  /** 仅用于模型理解「最新」指哪一年，放在动态区，不进静态规则。 */
  today: string
}

/** 动态区：时间 → 硬约束 → 候选 → 历史 → 本轮输入。 */
export function buildUserPayload(input: BuildPayloadInput): string {
  const sections: string[] = []

  sections.push(`<current_time>${input.today}</current_time>`)

  if (input.constraintsNote) {
    sections.push(`<hard_constraints>\n${input.constraintsNote}\n</hard_constraints>`)
  }

  sections.push(`<candidates>\n${buildCandidateXml(input.candidates)}\n</candidates>`)

  const history = input.history.slice(-6)
  if (history.length) {
    const lines = history.map(
      (turn) => `${turn.role === 'user' ? '用户' : '顾问'}：${wrapUntrusted('turn', turn.content)}`,
    )
    sections.push(`<conversation>\n${lines.join('\n')}\n</conversation>`)
  }

  sections.push(wrapUntrustedList('user_input', [input.query]))

  return sections.join('\n\n')
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const attempts = [cleaned]
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first >= 0 && last > first) {
    attempts.push(cleaned.slice(first, last + 1))
  }

  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // 换下一种
    }
  }

  return null
}

const MAX_QUICK_REPLIES = 4
const MAX_QUICK_REPLY_LENGTH = 16
const MAX_BUNDLE_SKUS = 3

/**
 * 清洗模型返回的 sku_ids（套装多卡推荐）：
 * - 过滤非字符串与空值；
 * - 去重，最多保留 3 个；
 * - 若 sku_ids 为空但提供了单品 sku_id，则回退为 [sku_id]。
 */
export function sanitizeSkuIds(rawSkuIds: unknown, fallbackSkuId?: unknown): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  if (Array.isArray(rawSkuIds)) {
    for (const item of rawSkuIds) {
      if (typeof item !== 'string') continue
      const normalized = item.trim()
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      result.push(normalized)
      if (result.length >= MAX_BUNDLE_SKUS) break
    }
  }

  if (result.length === 0 && typeof fallbackSkuId === 'string') {
    const normalized = fallbackSkuId.trim()
    if (normalized) {
      result.push(normalized)
    }
  }

  return result
}

/**
 * 上游大模型异常脱敏：
 * 严禁将原始 HTTP 状态码、JSON 报错、余额/限流详情透传给前端用户，
 * 只返回温和干净的中文提示。原始详情由调用方用 console.error 记在服务端日志。
 */
export function formatFriendlyLlmError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  const lower = raw.toLowerCase()

  if (/\b429\b|rate[_\s-]?limit|too many requests/.test(lower)) {
    return '当前咨询人数较多，买手顾问稍后就回来，请过一会再试。'
  }

  if (/abort|timed?\s*out|timeout|etimedout/.test(lower)) {
    return '买手顾问思考时间有点长，请稍后再试一次。'
  }

  if (/\b50[0234]\b|internal server error|bad gateway|service unavailable|gateway timeout/.test(lower)) {
    return '买手顾问服务暂时有点波动，请稍后再试。'
  }

  // 402 / Insufficient Balance / 401 / 403 / 其它未知异常一律统一温和提示
  return '买手顾问暂时有点忙，请稍后再试。'
}

/**
 * 清洗 clarify 态下的快捷追问选项：
 * - 非数组 / 非字符串元素一律丢弃，缺省兜底为空数组；
 * - 合并空白、截断至 ≤ 16 字（按 Unicode 码点切，避免截断 emoji/生僻字）；
 * - 去重并最多保留 4 个选项。
 */
export function sanitizeQuickReplies(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []

  for (const item of raw) {
    if (typeof item !== 'string') continue

    const normalized = item.replace(/\s+/g, ' ').trim()
    if (!normalized) continue

    const truncated = [...normalized].slice(0, MAX_QUICK_REPLY_LENGTH).join('').trim()
    if (!truncated || seen.has(truncated)) continue

    seen.add(truncated)
    result.push(truncated)

    if (result.length >= MAX_QUICK_REPLIES) break
  }

  return result
}

export function normalizeOutcome(raw: string, validIds: string[]): SelectionOutcome {
  const parsed = parseJsonObject(raw)

  const fallback: SelectionOutcome = {
    status: 'abstain',
    skuId: null,
    skuIds: [],
    chatReply: '这次我没能在在售商品里找到对得上的款，你说得再具体一点，我再找一轮。',
    missing: '',
    quick_replies: [],
    raw,
  }

  if (!parsed) {
    return fallback
  }

  const statusRaw = String(parsed.status ?? '').trim()
  const status: SelectionStatus =
    statusRaw === 'recommend' || statusRaw === 'clarify' || statusRaw === 'abstain' ? statusRaw : 'abstain'

  const candidateSkuIds = sanitizeSkuIds(parsed.sku_ids, parsed.sku_id)
  const validSkuIds = candidateSkuIds.filter((id) => validIds.includes(id)).slice(0, MAX_BUNDLE_SKUS)
  const chatReply = typeof parsed.chat_reply === 'string' ? parsed.chat_reply.trim() : ''
  const missing = typeof parsed.missing === 'string' ? parsed.missing.trim() : ''
  const quickReplies = status === 'clarify' ? sanitizeQuickReplies(parsed.quick_replies) : []

  // 声称 recommend 但 sku_id 不在候选里 = 幻觉。这里先降级为 abstain，
  // 真正的拦截在 verifyRecommendation 里再做一次（双保险）。
  if (status === 'recommend' && validSkuIds.length === 0) {
    return {
      status: 'abstain',
      skuId: null,
      skuIds: [],
      chatReply: chatReply || fallback.chatReply,
      missing: missing || '模型给出的 sku_id 不在候选范围内',
      quick_replies: [],
      raw,
    }
  }

  if (status !== 'recommend' && !chatReply) {
    return { ...fallback, status, missing, quick_replies: quickReplies }
  }

  return {
    status,
    skuId: status === 'recommend' ? (validSkuIds[0] ?? null) : null,
    skuIds: status === 'recommend' ? validSkuIds : [],
    chatReply: chatReply || fallback.chatReply,
    missing,
    quick_replies: quickReplies,
    raw,
  }
}

interface StreamResult {
  content: string
  usage: LlmUsage
  ttftMs: number
}

/** 流式请求：ttft 必须真的量出来，否则四段式埋点里的 ttft_ms 就是编的。 */
async function streamCompletion(
  provider: LlmProvider,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  timeoutMs: number,
): Promise<StreamResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  let ttftMs = 0

  try {
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${provider.apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: provider.model,
        max_tokens: maxTokens,
        temperature: 0.2,
        stream: true,
        stream_options: { include_usage: true },
        response_format: { type: 'json_object' },
        messages,
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`${provider.label} 返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 160)}` : ''}`)
    }

    if (!response.body) {
      throw new Error(`${provider.label} 没有返回流式响应体`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    const usage: LlmUsage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue

        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') continue

        let chunk: {
          choices?: Array<{ delta?: { content?: string } }>
          usage?: {
            prompt_tokens?: number
            completion_tokens?: number
            prompt_cache_hit_tokens?: number
            prompt_cache_miss_tokens?: number
          }
        }

        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }

        const delta = chunk.choices?.[0]?.delta?.content ?? ''
        if (delta) {
          if (!ttftMs) {
            ttftMs = Date.now() - startedAt
          }
          content += delta
        }

        if (chunk.usage) {
          usage.promptTokens = chunk.usage.prompt_tokens ?? usage.promptTokens
          usage.completionTokens = chunk.usage.completion_tokens ?? usage.completionTokens
          usage.cacheHitTokens = chunk.usage.prompt_cache_hit_tokens ?? usage.cacheHitTokens
          usage.cacheMissTokens = chunk.usage.prompt_cache_miss_tokens ?? usage.cacheMissTokens
        }
      }
    }

    return { content, usage, ttftMs }
  } finally {
    clearTimeout(timer)
  }
}

export async function selectFromCandidates(
  config: ReturnType<typeof useRuntimeConfig>,
  input: BuildPayloadInput,
): Promise<SelectionResult | null> {
  const provider = resolveSelectProvider(config as unknown as Record<string, unknown>)

  if (!provider) {
    return null
  }

  const messages = [
    { role: 'system', content: SYSTEM_RULES },
    { role: 'user', content: buildUserPayload(input) },
  ]

  const timeoutMs = Number(config.llmTimeoutMs) || 40_000
  const startedAt = Date.now()

  let result = await streamCompletion(provider, messages, 1600, timeoutMs)

  // 推理模型或 3 件套装输出长 sku_ids 时，可能出现 content 为空或 JSON 被截断。
  // 只要解析不出合法 JSON 就加长一次重试，避免误触发 fallback 拒答。
  if (!result.content.trim() || !parseJsonObject(result.content)) {
    result = await streamCompletion(provider, messages, 3200, timeoutMs)
  }

  return {
    outcome: normalizeOutcome(result.content, input.candidates.map((candidate) => candidate.sku_id)),
    usage: result.usage,
    ttftMs: result.ttftMs,
    latencyMs: Date.now() - startedAt,
    provider: provider.label,
  }
}
