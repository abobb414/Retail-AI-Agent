/**
 * Legacy 对话链路（仅在 CATALOG_PIPELINE=0 时启用）。
 *
 * 将旧的「大模型自由定品 + Worker 兜底」完整隔离在本模块，避免与默认
 * catalog_grounded 主链路混写在一起，后续下线旧链路时只需移除此文件与 llmBuyer.ts。
 */

import https from 'node:https'
import type { H3Event } from 'h3'
import {
  decideProductWithLlm,
  describeSearchSource,
  toLlmRecommendation,
  type LlmProductLockedEvent,
} from './llmBuyer'
import { formatFriendlyLlmError } from './llmSelect'
import type { PipelineMetrics } from './pipelineMetrics'
import {
  buildRetrievalQuery,
  getLatestUserText,
  toChatHistory,
  writeEvent,
  type Engine,
  type IncomingMessage,
} from './chatStream'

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

function lockedFallbackText(locked: LlmProductLockedEvent) {
  if (locked.action === 'recommend' && locked.product) {
    const name = [locked.product.brand, locked.product.name].filter(Boolean).join(' ')
    return name ? `我建议先看这一款：${name}。` : '我给你锁定了一款，卡片马上来。'
  }

  return '再多说一句你的使用场景，我好给你定一款。'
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
 * ⚠️ `source_url` 直接取 `product.url`，任何情况下都不要清空它 ——
 * 卡片上的「查看官网」按钮就靠这个字段。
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
  workerApiToken = '',
): Promise<WorkerChatResponse> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (workerApiToken) {
    headers['x-worker-token'] = workerApiToken
  }

  if (!resolveIp) {
    const response = await fetch(workerChatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })

    const text = await response.text()

    if (!response.ok) {
      throw new Error(parseWorkerError(text, `Worker returned HTTP ${response.status}`))
    }

    return JSON.parse(text)
  }

  return await postWorkerChatWithResolvedIp(workerChatUrl, resolveIp, payload, workerApiToken)
}

/** resolveIp 非空时的替代传输路径（仅在 env 显式配置 WORKER_RESOLVE_IP 时启用）。 */
function postWorkerChatWithResolvedIp(
  workerChatUrl: string,
  resolveIp: string,
  payload: { message: string },
  workerApiToken = '',
): Promise<WorkerChatResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(workerChatUrl)
    const body = JSON.stringify(payload)
    const headers: Record<string, string | number> = {
      host: target.host,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    }
    if (workerApiToken) {
      headers['x-worker-token'] = workerApiToken
    }
    const request = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        servername: target.hostname,
        headers,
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
    request.setTimeout(90_000, () => {
      request.destroy(new Error('Worker request timed out.'))
    })
    request.write(body)
    request.end()
  })
}

async function runLlmPrimary(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  messages: IncomingMessage[],
): Promise<{ handled: boolean; reason?: string }> {
  const history = toChatHistory(messages)

  if (history.length === 0) {
    return { handled: false, reason: '对话历史为空' }
  }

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
      String(config.workerApiToken || process.env.WORKER_API_TOKEN || '').trim(),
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

/** 执行完整 legacy 链路（LLM 主链路 + Worker 降级兜底）。 */
export async function runLegacyPipeline(
  event: H3Event,
  config: ReturnType<typeof useRuntimeConfig>,
  messages: IncomingMessage[],
  metrics: PipelineMetrics,
): Promise<void> {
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
}
