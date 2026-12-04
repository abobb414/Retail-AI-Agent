/**
 * 商品库客户端：Nuxt（BFF）→ Cloudflare Worker。
 *
 * 两个接口，职责严格分开：
 *   /api/candidates       —— 本轮「可选的商品」只有这些。模型只能从中挑，不许自由发挥。
 *   /api/products/by-ids  —— 按 sku_id 回读真实行，卡片字段一律以它为准（验钞机）。
 *
 * 全部带超时与失败降级：商品库挂了不能把整个对话打成 500，
 * 上层会转成 clarify / abstain 或走 legacy 链路。
 */

export interface CandidateItem {
  sku_id: string
  name: string
  brand: string
  category: string
  department: string
  price: number
  price_display: string
  image_status: string
  is_verified: boolean
  constraint_status: 'verified' | 'unknown'
  spec_badges: Array<{ key: string; label: string; value: string }>
  highlight: string
  url: string
  image: string
}

export interface CandidatesPayload {
  candidates: CandidateItem[]
  constraints: { note: string; evidence: string[] }
  valid_ids: string[]
  profile?: { department: string | null; product_type: string | null; budget: number | null }
  retrieval_ms?: number
}

export interface CatalogProduct {
  sku_id: string
  name: string
  brand: string
  category: string
  department: string
  product_type: string
  gender: string | null
  price: number
  price_display: string
  image: string
  image_status: 'r2_verified' | 'source_verified' | 'missing' | 'unknown'
  url: string
  spec_badges: Array<{ key: string; label: string; value: string }>
  is_verified: boolean
  ideal_for: string[]
  avoid_for: string[]
}

export interface CatalogLookup {
  products: CatalogProduct[]
  rejected_ids: string[]
}

/**
 * 实时背景（目前只有气温/风力）。由 Worker 侧的场景约束翻译器合并进检索条件。
 * 这只是「筛选参数」，不是商品数据 —— 商品事实仍然 100% 来自本地库。
 */
export interface AmbientInput {
  temp_min_c?: number | null
  wind_level?: string | null
  summary?: string | null
}

/**
 * Worker 基址。
 *
 * `WORKER_CHAT_URL` 历史上是完整的 `/api/chat` 地址，这里按后缀剥掉，
 * 也允许显式配置 `WORKER_BASE_URL`（新部署建议直接用后者）。
 */
export function resolveWorkerBaseUrl(config: Record<string, unknown>): string {
  const explicit = String(config.workerBaseUrl || process.env.WORKER_BASE_URL || '').trim()
  if (explicit) {
    return explicit.replace(/\/$/, '')
  }

  const chatUrl = String(config.workerChatUrl || '').trim()
  if (!chatUrl) {
    return ''
  }

  return chatUrl.replace(/\/api\/chat\/?$/, '').replace(/\/$/, '')
}

async function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
  workerApiToken = '',
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (workerApiToken) {
    headers['x-worker-token'] = workerApiToken
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}${detail ? `：${detail.slice(0, 120)}` : ''}`)
    }

    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchCandidates(
  config: Record<string, unknown>,
  message: string,
  timeoutMs = 6000,
  ambient: AmbientInput | null = null,
  excludedSkuIds: string[] = [],
): Promise<{ payload: CandidatesPayload | null; error?: string; latencyMs: number }> {
  const base = resolveWorkerBaseUrl(config)
  const startedAt = Date.now()

  if (!base) {
    return { payload: null, error: '未配置 WORKER_BASE_URL / WORKER_CHAT_URL', latencyMs: 0 }
  }

  const requestBody: Record<string, unknown> = { message }
  if (ambient) {
    requestBody.ambient = ambient
  }
  const cleanExcluded = excludedSkuIds
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean)
  if (cleanExcluded.length > 0) {
    requestBody.excluded_sku_ids = [...new Set(cleanExcluded)]
  }

  try {
    const workerApiToken = String(config.workerApiToken || process.env.WORKER_API_TOKEN || '').trim()
    const payload = (await postJson(
      `${base}/api/candidates`,
      requestBody,
      timeoutMs,
      workerApiToken,
    )) as CandidatesPayload

    if (!payload || !Array.isArray(payload.candidates)) {
      return { payload: null, error: '商品库返回结构不合法', latencyMs: Date.now() - startedAt }
    }

    return { payload, latencyMs: Date.now() - startedAt }
  } catch (error) {
    return {
      payload: null,
      error: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt,
    }
  }
}

export async function fetchProductsByIds(
  config: Record<string, unknown>,
  ids: string[],
  timeoutMs = 4000,
): Promise<{ payload: CatalogLookup | null; error?: string; latencyMs: number }> {
  const base = resolveWorkerBaseUrl(config)
  const startedAt = Date.now()

  if (!base) {
    return { payload: null, error: '未配置 WORKER_BASE_URL / WORKER_CHAT_URL', latencyMs: 0 }
  }

  try {
    const workerApiToken = String(config.workerApiToken || process.env.WORKER_API_TOKEN || '').trim()
    const payload = (await postJson(`${base}/api/products/by-ids`, { ids }, timeoutMs, workerApiToken)) as CatalogLookup

    if (!payload || !Array.isArray(payload.products)) {
      return { payload: null, error: '商品回读返回结构不合法', latencyMs: Date.now() - startedAt }
    }

    return { payload, latencyMs: Date.now() - startedAt }
  } catch (error) {
    return {
      payload: null,
      error: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt,
    }
  }
}
