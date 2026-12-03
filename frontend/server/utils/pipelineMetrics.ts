/**
 * 四段式结构化埋点（G1）
 *
 * 每次对话输出**一行** JSON，字段固定，便于直接 grep / 导入日志平台：
 *
 *   intent_ms      意图与条件解析（本实现里主要是商品库的画像解析 + 场景约束翻译）
 *   ambient_ms     实时背景补全（联网查当地气温/风力；未触发时为 0）
 *   retrieval_ms   商品库检索（含向量召回）
 *   candidate_count 候选数量
 *   ttft_ms        首个 token 时延
 *   prompt_tokens / completion_tokens / prompt_cache_hit_tokens / cache_hit_rate
 *   verify_ms      验钞机耗时
 *   retried        是否因空响应/超时重试过
 *
 * 为什么要这么细：只看总耗时分不清「慢在检索」还是「慢在模型」；
 * 而 cache_hit_rate 是判断「静态规则有没有被污染」的唯一信号 ——
 * 一旦有人往系统提示里塞了日期，这个值会从 0.8 掉到 0。
 */

export interface PipelineMetrics {
  request_id: string
  pipeline: 'catalog_grounded' | 'legacy_llm' | 'abstain' | 'clarify'
  status: 'recommend' | 'clarify' | 'abstain' | 'error'
  intent_ms: number
  ambient_ms: number
  retrieval_ms: number
  candidate_count: number
  ttft_ms: number
  prompt_tokens: number
  completion_tokens: number
  prompt_cache_hit_tokens: number
  cache_hit_rate: number
  verify_ms: number
  retried: boolean
  total_ms: number
  error?: string
}

export function cacheHitRate(hit: number, miss: number): number {
  const total = hit + miss

  if (total <= 0) {
    // 没有 usage 时返回 -1 而不是 0：0 会被误读成「缓存全没命中」，
    // -1 明确表示「这次没有可用的统计口径」。
    return -1
  }

  return Math.round((hit / total) * 1000) / 1000
}

export function logPipelineMetrics(metrics: PipelineMetrics): void {
  try {
    console.log(`[chat.metrics] ${JSON.stringify(metrics)}`)
  } catch {
    // 埋点永远不能成为失败原因
  }
}

let counter = 0

export function createRequestId(): string {
  counter = (counter + 1) % 1_000_000
  return `${Date.now().toString(36)}-${counter.toString(36)}`
}

export function createMetrics(requestId: string): PipelineMetrics {
  return {
    request_id: requestId,
    pipeline: 'catalog_grounded',
    status: 'error',
    intent_ms: 0,
    ambient_ms: 0,
    retrieval_ms: 0,
    candidate_count: 0,
    ttft_ms: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    prompt_cache_hit_tokens: 0,
    cache_hit_rate: -1,
    verify_ms: 0,
    retried: false,
    total_ms: 0,
  }
}
