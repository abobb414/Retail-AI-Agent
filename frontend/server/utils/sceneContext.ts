/**
 * 实时背景补全 —— Local-First 架构里**唯一**允许联网的入口之一。
 *
 * 原则（不要改）：
 * 1. 商品事实永远来自本地库（D1 + Vectorize + R2）。这个模块**绝不**产出商品。
 *    它只回答一个问题：「用户提到的那个地方、那个时间，大概什么气温/风力」。
 *    拿到数字后立刻回到本地库做精确筛选。
 * 2. 只在明确的「地点 + 时间/天气意图」同时出现时才联网。
 *    否则每次聊天都打一次搜索，既慢又贵，还容易把无关内容带进检索。
 * 3. 联网失败一律静默降级（返回 null），继续走本地检索。
 *    宁可少一个温度约束，也不能因为搜索超时让整轮对话失败。
 * 4. 不编造：拿不到就 tempMinC=null，绝不猜一个「大概 -5℃」。
 */

export interface AmbientNeed {
  location: string
  timeHint: string | null
}

export interface AmbientContext {
  location: string
  /** 该地点该时段的最低气温（℃）。拿不到就是 null，不猜。 */
  tempMinC: number | null
  windLevel: string | null
  /** 一句话摘要，给用户看的（不超过 60 字），一定包含已查到的数字。 */
  summary: string
  fetchedAt: string
}

/** 「去/到/爬 + 地名」这类结构；地名取到动词性/场景性词之前为止。 */
const LOCATION_PATTERN =
  /(?:去|到|在|爬|前往|飞|自驾去|出差去|徒步去)\s*([\u4e00-\u9fa5]{2,8}?)(?=穿|用|要|买|带|玩|旅游|旅行|徒步|爬山|露营|滑雪|出差|骑行|钓鱼|冷|热|雨|雪|风|晒|几度|多少度|$|[\s，。,.!？?、])/

const TIME_HINT_PATTERN = /(下周|本周|这周|下下周|周末|明天|后天|今天|今晚|下个月|这个月|月底|月初|元旦|春节|寒假|暑假|清明|五一|十一|国庆|假期|最近)/

const WEATHER_INTENT_PATTERN = /(穿什么|穿啥|穿点|冷不冷|多冷|气温|温度|天气|下雨|下雪|刮风|风力|风大|带什么|保暖)/

/**
 * 判断这条消息是否值得联网补背景。
 * 纯规则判断，不调模型：这一步必须在毫秒级完成，因为它挡在检索前面。
 */
export function detectAmbientNeed(message: string): AmbientNeed | null {
  if (!message) return null

  const locationMatch = message.match(LOCATION_PATTERN)
  if (!locationMatch) return null

  const location = locationMatch[1].trim()
  // 「去商场」「在公司」这类泛地点没有查询价值
  if (GENERIC_PLACES.has(location)) return null

  const timeHint = message.match(TIME_HINT_PATTERN)?.[1] ?? null
  const hasWeatherIntent = WEATHER_INTENT_PATTERN.test(message)

  // 只提地点不提时间也不提天气 → 大概率是在说商品用途，不需要联网
  if (!timeHint && !hasWeatherIntent) return null

  return { location, timeHint }
}

const GENERIC_PLACES = new Set([
  '商场', '超市', '公司', '学校', '家里', '家中', '单位', '店里', '店内', '本店', '网上', '线下', '附近',
  '办公室', '工位', '宿舍', '客厅', '卧室', '书房', '厨房', '阳台', '浴室', '卫生间', '室内', '室外', '户外',
  '地铁', '高铁', '飞机', '车里', '车上', '健身房', '操场', '公园', '海边', '山上', '雪场',
  '上班', '上学', '通勤', '出差', '跑步', '慢跑', '散步', '逛街', '运动', '健身', '徒步', '爬山', '露营', '滑雪',
  '骑行', '游泳', '瑜伽', '旅游', '旅行', '自驾', '约会', '聚会', '面试', '出游',
])

export interface AmbientResolution {
  context: AmbientContext | null
  /** 失败原因（`timeout_20000ms` / `http_400` / `empty_content:length` / …）。只用于日志与阶段事件，不展示给用户。 */
  reason?: string
}

/** 首轮 token 上限；推理模型的思考过程会吃掉 token，被 length 截断时加长再试一次。 */
const AMBIENT_MAX_TOKENS = 1_600
const AMBIENT_MAX_TOKENS_RETRY = 3_600

/**
 * 查一次实时天气。
 *
 * 刻意不做多轮工具调用：deepseek_web_search 由服务端执行，我们只等一个结论。
 *
 * 🔴 超时**不能**按纯生成估。联网那一轮包含搜索 + 读页，比生成慢一个量级：
 *    定品链路给的是 40s。原来这里给 9s，线上表现为稳定 `failed: true` ——
 *    请求还没回来就被 abort，而 `catch` 把原因吞成 null，看起来像是「模型不支持工具」。
 *    现在取 20s：它串在检索前面，再长用户就真觉得卡了。
 */
export async function resolveAmbientContext(
  config: Record<string, unknown>,
  need: AmbientNeed,
  timeoutMs = 20_000,
): Promise<AmbientResolution> {
  const apiKey = String(config.llmApiKey || '')
  const baseUrl = String(config.llmBaseUrl || '')
  const model = String(config.llmModel || '')

  if (!apiKey || !baseUrl || !model) {
    // 没有模型就没有联网能力，静默跳过
    return { context: null, reason: 'no_llm_config' }
  }

  const first = await requestAmbient(apiKey, baseUrl, model, need, AMBIENT_MAX_TOKENS, timeoutMs)
  if (first.reason) {
    return { context: null, reason: first.reason }
  }

  let content = first.content

  // 推理模型常见坑：答案还没开始写，token 已经被思考过程吃光
  // （finish_reason=length 且 content 为空）。加长 token 预算再来一次。
  if (!content.trim() && first.finishReason === 'length') {
    const retry = await requestAmbient(apiKey, baseUrl, model, need, AMBIENT_MAX_TOKENS_RETRY, timeoutMs)
    if (retry.reason) {
      return { context: null, reason: retry.reason }
    }
    content = retry.content
  }

  if (!content.trim()) {
    return { context: null, reason: `empty_content:${first.finishReason || 'unknown'}` }
  }

  const parsed = parseAmbientResponse(content, need)
  if (!parsed) {
    return { context: null, reason: 'unparsable_content' }
  }

  return { context: withNumericEvidence(parsed) }
}

/**
 * 模型给的摘要常常只有定性描述（「气温偏低」「风有点大」），
 * 而真正驱动筛选的是数字。数字我们自己有，缺就补上 ——
 * 用户看不到依据时，会以为这些商品是拍脑袋挑的。
 */
function withNumericEvidence(ambient: AmbientContext): AmbientContext {
  const base = ambient.summary.replace(/[。．.]+$/, '')
  const extra: string[] = []

  if (ambient.tempMinC !== null && !/[-−\d]\s*(℃|度)/.test(base)) {
    extra.push(`最低约 ${ambient.tempMinC}℃`)
  }
  if (ambient.windLevel && !/风/.test(base)) {
    extra.push(`风力 ${ambient.windLevel}`)
  }

  return {
    ...ambient,
    summary: (extra.length ? `${base}，${extra.join('，')}` : base).slice(0, 60),
  }
}

async function requestAmbient(
  apiKey: string,
  baseUrl: string,
  model: string,
  need: AmbientNeed,
  maxTokens: number,
  timeoutMs: number,
): Promise<{ content: string; finishReason: string; reason?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'system',
            content: [
              '你只做一件事：查询指定地点在指定时间段的天气，然后输出一行 JSON。',
              '不要输出解释、不要输出 markdown 代码块、不要推荐任何商品。',
              '格式：{"temp_min_c": 数字或 null, "wind_level": "如 4-5 级" 或 null, "summary": "不超过40字的一句话"}',
              'temp_min_c 只填最低气温的数值（摄氏度，可负数）；查不到确定值就填 null，绝对不要估算。',
              'summary 必须以地点开头。不要以「下周」「明天」「周末」这类时间词开头 ——',
              '   写成「下周五台山…」会被读成「下周五 / 台山」，与地名连读产生歧义。',
              '    正确写法：「五台山下周最低 7℃、风力 3-4 级」。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `地点：${need.location}\n时间：${need.timeHint ?? '最近三天'}`,
          },
        ],
        tools: [{ type: 'deepseek_web_search' }],
        temperature: 0,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return {
        content: '',
        finishReason: '',
        reason: `http_${response.status}${detail ? `:${detail.slice(0, 80)}` : ''}`,
      }
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>
    }

    return {
      content: data.choices?.[0]?.message?.content ?? '',
      finishReason: data.choices?.[0]?.finish_reason ?? '',
    }
  } catch (error) {
    const aborted = controller.signal.aborted
    return {
      content: '',
      finishReason: '',
      reason: aborted ? `timeout_${timeoutMs}ms` : `network:${(error as Error)?.name || 'error'}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 从模型回复里抠出 JSON。模型有时会包代码块或加前言，这里做容错解析。 */
export function parseAmbientResponse(content: string, need: AmbientNeed): AmbientContext | null {
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start < 0 || end <= start) return null

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }

  const rawTemp = parsed.temp_min_c
  const tempMinC =
    typeof rawTemp === 'number' && Number.isFinite(rawTemp) && rawTemp > -60 && rawTemp < 60
      ? Math.round(rawTemp)
      : null

  const windLevel = typeof parsed.wind_level === 'string' && parsed.wind_level.trim() ? parsed.wind_level.trim().slice(0, 20) : null

  const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
    ? parsed.summary.trim().slice(0, 40)
    : buildSummary(need, tempMinC, windLevel)

  // 什么都没查到就不要往上游传一个空壳
  if (tempMinC === null && !windLevel) return null

  return {
    location: need.location,
    tempMinC,
    windLevel,
    summary,
    fetchedAt: new Date().toISOString(),
  }
}

function buildSummary(need: AmbientNeed, tempMinC: number | null, windLevel: string | null) {
  const when = need.timeHint ?? '近期'
  const parts = [`${need.location}${when}`]
  if (tempMinC !== null) parts.push(`最低约 ${tempMinC}℃`)
  if (windLevel) parts.push(`风力 ${windLevel}`)
  return parts.join('，').slice(0, 40)
}
