/**
 * 场景 → 数值约束翻译器（G10）
 *
 * 用户不会说「temp_min_c <= -10」，他们说「我十二月去爬五台山」。
 * 这一层负责把生活语言翻译成可比较的结构化条件，让检索能真的筛掉不抗冻的外套。
 *
 * ⚠️ 最重要的一条设计决策：**对「没有该参数的商品」不做一刀切排除**。
 *
 * 为什么不能按文档字面直接 `WHERE temp_min_c <= -10`：本地数据里 temp_min_c 的
 * 覆盖率接近 0（2746 件里 0 件带明确抗寒温度），一刀切的结果是「每次问冬季户外都
 * 返回空 → 永远 abstain」。那不是严格，那是把用户拒之门外。
 *
 * 所以策略是「三态判定」而不是二态：
 *   violated —— 商品**有**该参数且不达标 → 直接淘汰（这是真硬过滤，一步不让）
 *   verified —— 商品有该参数且达标 → 优先排序，可在卡片上写「已核实满足」
 *   unknown  —— 商品没有该参数 → 保留但降权，并在响应里如实标注「参数未核实」
 *
 * 只要库里有数据，违反者就一定出不来；库里的数据缺失则诚实暴露，不假装满足。
 */

export interface SceneConstraints {
  /** temp_min_c 必须 <= 该值（越低越抗寒） */
  maxTempC: number | null;
  /** 必须同时具备的防护标签 */
  requiredWeather: string[];
  minCapacity: { key: 'capacity_l_or_kg' | 'capacity_ml'; value: number } | null;
  maxNoiseDb: number | null;
  minLoadKg: number | null;
  minScreenInch: number | null;
  minStorageGb: number | null;
  requireAnc: boolean;
  requireInverter: boolean;
  /** 1 = 一级能效（数值越小越好） */
  maxEnergyGrade: number | null;
  /** 命中的原文片段，用于向用户解释「我按什么条件筛的」 */
  evidence: string[];
}

export interface ConstraintProduct {
  name: string;
  description?: string;
  department: string;
  temp_min_c: number | null;
  weather_protection: string | null;
  specs: Record<string, unknown>;
}

export type ConstraintVerdict = 'verified' | 'unknown' | 'violated';

export interface ConstraintCheck {
  verdict: ConstraintVerdict;
  /** 未满足 / 无法判定的条件描述 */
  missing: string[];
  /** 明确违反的条件（有值且不达标） */
  violated: string[];
}

const EMPTY: SceneConstraints = {
  maxTempC: null,
  requiredWeather: [],
  minCapacity: null,
  maxNoiseDb: null,
  minLoadKg: null,
  minScreenInch: null,
  minStorageGb: null,
  requireAnc: false,
  requireInverter: false,
  maxEnergyGrade: null,
  evidence: [],
};

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function chineseToNumber(text: string): number | null {
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if (text === '十') return 10
  const tenIndex = text.indexOf('十')
  if (tenIndex >= 0) {
    const tens = tenIndex === 0 ? 1 : CN_DIGITS[text[tenIndex - 1]] ?? 0
    const ones = text[tenIndex + 1] ? CN_DIGITS[text[tenIndex + 1]] ?? 0 : 0
    return tens * 10 + ones
  }
  return CN_DIGITS[text] ?? null
}

/**
 * 场景关键词表。
 *
 * 只收「会改变选品结果」的词，不做通用同义词扩展 —— 每多一个词就多一次误伤，
 * 比如「防水台」（鞋跟）不是防水性能。
 */
const WEATHER_WORDS: Array<[string, RegExp]> = [
  ['windproof', /防风|挡风|抗风/],
  ['waterproof', /防水(?!台|袋|瓶)|防雨|雨雪/],
  ['water_repellent', /防泼水|拒水/],
  ['breathable', /透气|排汗/],
  ['uv_protection', /防晒|防紫外线|高原紫外线/],
]

export function parseSceneConstraints(message: string): SceneConstraints {
  const text = message.replace(/\s+/g, '')
  const constraints: SceneConstraints = { ...EMPTY, requiredWeather: [], evidence: [] }

  // ── 温度 ────────────────────────────────────────────────
  const negative = text.match(/零下([一二三四五六七八九十两\d]{1,3})(?:度|℃|°C)?/)
  if (negative) {
    const value = chineseToNumber(negative[1])
    if (value !== null) {
      constraints.maxTempC = -value
      constraints.evidence.push(negative[0])
    }
  }

  if (constraints.maxTempC === null) {
    const signed = text.match(/(-?\d{1,2})\s*(?:℃|°C|摄氏度)/)
    const range = text.match(/(-?\d{1,2})\s*[~～至到]\s*(-?\d{1,2})\s*(?:℃|°C)/)

    if (range) {
      constraints.maxTempC = Math.min(Number(range[1]), Number(range[2]))
      constraints.evidence.push(range[0])
    } else if (signed && /温|寒|冷|天气|零下/.test(text)) {
      constraints.maxTempC = Number(signed[1])
      constraints.evidence.push(signed[0])
    }
  }

  // ── 防护 ────────────────────────────────────────────────
  for (const [tag, pattern] of WEATHER_WORDS) {
    const match = text.match(pattern)
    if (match) {
      constraints.requiredWeather.push(tag)
      constraints.evidence.push(match[0])
    }
  }

  // ── 容量 / 噪音 / 承重 / 屏幕 / 存储 ────────────────────
  // 「300ml 以内/以下」表达的是上限，不要当成最低容量下限。
  const ml = text.match(/(\d{2,5})\s*(?:ml|毫升)(?!以内|以下|不超)/i)
  if (ml && !/(?:不超过|不超|小于|低于)\d{2,5}\s*(?:ml|毫升)/i.test(text)) {
    constraints.minCapacity = { key: 'capacity_ml', value: Number(ml[1]) }
    constraints.evidence.push(ml[0])
  } else {
    const litres = text.match(/(\d{1,4}(?:\.\d)?)\s*(?:l|升|公斤|kg)(?:以上|起|\+)?/i)
    if (litres && /洗衣|冰箱|冷柜|容量|容积|升/.test(text) && !/(?:以内|以下|不超)/.test(text.slice((litres.index ?? 0) + litres[0].length, (litres.index ?? 0) + litres[0].length + 4))) {
      constraints.minCapacity = { key: 'capacity_l_or_kg', value: Number(litres[1]) }
      constraints.evidence.push(litres[0])
    }
  }

  const noise = text.match(/(?:噪音|噪声|静音|安静)[^0-9]{0,6}(\d{2,3})\s*(?:db|分贝)?/i)
  if (noise) {
    constraints.maxNoiseDb = Number(noise[1])
    constraints.evidence.push(noise[0])
  } else if (/静音|安静|低噪/.test(text)) {
    // 「要静音」不给数字时按行业常识取 45dB —— 这是唯一一处使用默认值的地方，
    // 因为它表达的是用户的定性偏好，而不是某个商品的物理参数。
    constraints.maxNoiseDb = 45
    constraints.evidence.push('静音')
  }

  const load = text.match(/承重[^0-9]{0,6}(\d{1,4})\s*(?:kg|公斤)?/i)
  if (load) {
    constraints.minLoadKg = Number(load[1])
    constraints.evidence.push(load[0])
  }

  // 「14 寸以内 / 13 寸以下」要的是小屏上限，不要反过来当成 >=14 寸。
  const screen = text.match(/(\d{2}(?:\.\d)?)\s*(?:寸|英寸|吋)(?!以内|以下|小屏|不超)/)
  if (screen && !/(?:不超过|不超|小于|低于)\d{2}(?:\.\d)?\s*(?:寸|英寸|吋)/.test(text)) {
    constraints.minScreenInch = Number(screen[1])
    constraints.evidence.push(screen[0])
  }

  const storage = text.match(/(\d{1,5})\s*(tb|gb|g)\s*(?:以上|起|\+)?/i)
  if (storage && /存储|内存|硬盘|容量|手机|平板|电脑|笔记本|轻薄本|办公本|游戏本/.test(text)) {
    const unit = storage[2].toLowerCase()
    const valueGb = unit === 'tb' ? Number(storage[1]) * 1024 : Number(storage[1])
    if (valueGb >= 32) {
      constraints.minStorageGb = valueGb
      constraints.evidence.push(storage[0])
    }
  }

  // ── 布尔 / 能效 ─────────────────────────────────────────
  if (/降噪/.test(text)) {
    constraints.requireAnc = true
    constraints.evidence.push('降噪')
  }

  if (/变频/.test(text)) {
    constraints.requireInverter = true
    constraints.evidence.push('变频')
  }

  if (/一级能效/.test(text)) {
    constraints.maxEnergyGrade = 1
    constraints.evidence.push('一级能效')
  }

  return constraints
}

export function hasSceneConstraints(constraints: SceneConstraints): boolean {
  return Boolean(
    constraints.maxTempC !== null ||
      constraints.requiredWeather.length ||
      constraints.minCapacity ||
      constraints.maxNoiseDb !== null ||
      constraints.minLoadKg !== null ||
      constraints.minScreenInch !== null ||
      constraints.minStorageGb !== null ||
      constraints.requireAnc ||
      constraints.requireInverter ||
      constraints.maxEnergyGrade !== null,
  )
}

function readNumber(specs: Record<string, unknown>, key: string): number | null {
  const value = specs[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^\d.-]/g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function readBoolean(specs: Record<string, unknown>, key: string): boolean | null {
  const value = specs[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return null
}

/**
 * 单个商品对场景约束的判定。
 *
 * 关键：`violated` 只在「有值且不达标」时产生；「没值」进 missing，不淘汰。
 * 调用方拿到 violated 必须直接丢弃，拿到 missing 只降权。
 */
export function checkSceneConstraints(product: ConstraintProduct, constraints: SceneConstraints): ConstraintCheck {
  const missing: string[] = []
  const violated: string[] = []

  if (constraints.maxTempC !== null) {
    const temp = product.temp_min_c

    if (temp === null || temp === undefined) {
      missing.push(`抗寒温度（需 ≤ ${constraints.maxTempC}℃）`)
    } else if (temp > constraints.maxTempC) {
      violated.push(`抗寒只到 ${temp}℃，达不到 ${constraints.maxTempC}℃`)
    }
  }

  if (constraints.requiredWeather.length) {
    const tags = (product.weather_protection ?? '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean)

    const absent = constraints.requiredWeather.filter((tag) => !tags.includes(tag))

    // 一律按 unknown 处理，不淘汰。
    // weather_protection 是从营销文案里抽出的标签集合，**并不穷尽**：
    // 一件标着 breathable 的冲锋衣完全可能同时防风，只是文案没写。
    // 判成 violated 会把这件唯一的合格品直接删掉；判 unknown 则保留降权，
    // 让「已声明满足」的排前面（applyQualityBoost 给 verified ×1.05），
    // 其余交给下游 LLM 结合标题/描述判断。数值型参数（temp_min_c 等）
    // 仍是硬参数，有值不达标照样 violated。
    if (tags.length === 0) {
      missing.push(`防护属性（需 ${constraints.requiredWeather.join('/')}）`)
    } else if (absent.length) {
      missing.push(`防护属性未声明 ${absent.join('/')}`)
    }
  }

  if (constraints.minCapacity) {
    const value = readNumber(product.specs, constraints.minCapacity.key)
    if (value === null) {
      missing.push(`容量（需 ≥ ${constraints.minCapacity.value}）`)
    } else if (value < constraints.minCapacity.value) {
      violated.push(`容量 ${value} 小于 ${constraints.minCapacity.value}`)
    }
  }

  if (constraints.maxNoiseDb !== null) {
    const value = readNumber(product.specs, 'noise_db')
    if (value === null) {
      missing.push(`噪音（需 ≤ ${constraints.maxNoiseDb}dB）`)
    } else if (value > constraints.maxNoiseDb) {
      violated.push(`噪音 ${value}dB 高于 ${constraints.maxNoiseDb}dB`)
    }
  }

  if (constraints.minLoadKg !== null) {
    const value = readNumber(product.specs, 'load_capacity_kg')
    if (value === null) {
      missing.push(`承重（需 ≥ ${constraints.minLoadKg}kg）`)
    } else if (value < constraints.minLoadKg) {
      violated.push(`承重 ${value}kg 小于 ${constraints.minLoadKg}kg`)
    }
  }

  if (constraints.minScreenInch !== null) {
    const value = readNumber(product.specs, 'screen_size_inch')
    if (value === null) {
      missing.push(`屏幕尺寸（需 ≥ ${constraints.minScreenInch} 英寸）`)
    } else if (value < constraints.minScreenInch) {
      violated.push(`屏幕 ${value} 英寸小于 ${constraints.minScreenInch} 英寸`)
    }
  }

  if (constraints.minStorageGb !== null) {
    const value = readNumber(product.specs, 'storage_gb')
    if (value === null) {
      missing.push(`存储（需 ≥ ${constraints.minStorageGb}GB）`)
    } else if (value < constraints.minStorageGb) {
      violated.push(`存储 ${value}GB 小于 ${constraints.minStorageGb}GB`)
    }
  }

  if (constraints.requireAnc) {
    const value = readBoolean(product.specs, 'anc')
    if (value === null) missing.push('主动降噪')
    else if (!value) violated.push('没有主动降噪')
  }

  if (constraints.requireInverter) {
    const value = readBoolean(product.specs, 'inverter')
    if (value === null) missing.push('变频')
    else if (!value) violated.push('不是变频')
  }

  if (constraints.maxEnergyGrade !== null) {
    const value = readNumber(product.specs, 'energy_grade')
    if (value === null) {
      missing.push('能效等级')
    } else if (value > constraints.maxEnergyGrade) {
      violated.push(`能效等级 ${value} 级，要求 ${constraints.maxEnergyGrade} 级`)
    }
  }

  const verdict: ConstraintVerdict = violated.length ? 'violated' : missing.length ? 'unknown' : 'verified'

  return { verdict, missing, violated }
}

export interface AmbientConstraintInput {
  temp_min_c?: number | null
  wind_level?: string | null
  summary?: string | null
}

/**
 * 把「实时背景」并入约束。
 *
 * 只做加法，不夺权：
 * - 用户消息里已经说了温度，就以用户为准（用户可能故意问「零下 30 度」的极端场景）；
 * - 实时气温只用来补「用户没说、但环境决定」的那部分，比如「下周去五台山穿什么」；
 * - 风力 ≥5 级时补一条 windproof 需求。注意它只会让候选降权、不会淘汰 ——
 *   weather_protection 覆盖率极低，判 violated 等于把货删光。
 */
export function mergeAmbientConstraints(
  constraints: SceneConstraints,
  ambient?: AmbientConstraintInput | null,
): SceneConstraints {
  if (!ambient) {
    return constraints
  }

  const next: SceneConstraints = { ...constraints, evidence: [...constraints.evidence] }
  let changed = false

  if (constraints.maxTempC === null && typeof ambient.temp_min_c === 'number' && Number.isFinite(ambient.temp_min_c)) {
    next.maxTempC = ambient.temp_min_c
    next.evidence.push(`当地气温约 ${ambient.temp_min_c}℃`)
    changed = true
  }

  if (parseWindLevel(ambient.wind_level) >= 5 && !next.requiredWeather.includes('windproof')) {
    next.requiredWeather = [...next.requiredWeather, 'windproof']
    next.evidence.push(`当地风力 ${ambient.wind_level}`)
    changed = true
  }

  if (!changed && ambient.summary) {
    // 没改变筛选条件，但用户仍需要知道「我参考了实时天气」
    next.evidence.push(ambient.summary)
  }

  return next
}

/**
 * 单点入口：从消息 + 实时背景算出最终约束。
 * 检索和「约束摘要」必须用同一份结果，否则会出现「摘要说按 -10℃ 筛，
 * 实际筛选没带温度」这种前后不一致。
 */
export function resolveSceneConstraints(
  message: string,
  ambient?: AmbientConstraintInput | null,
): SceneConstraints {
  return mergeAmbientConstraints(parseSceneConstraints(message), ambient)
}

/** 「4-5 级」「6级」→ 取上界，用来判断是否达到需要防风的程度。 */
function parseWindLevel(raw?: string | null): number {  if (!raw) return 0
  const matches = raw.match(/\d+/g)
  if (!matches?.length) return 0
  return Math.max(...matches.map(Number).filter((n) => Number.isFinite(n)))
}

/** 给模型的约束摘要。写成人话，避免模型把「temp_min_c ≤ -10」当成要复述的实现细节。 */
export function describeSceneConstraints(constraints: SceneConstraints): string {
  if (!hasSceneConstraints(constraints)) {
    return ''
  }

  const parts: string[] = []

  if (constraints.maxTempC !== null) {
    parts.push(`能扛住 ${constraints.maxTempC}℃ 低温`)
  }

  const weatherLabels: Record<string, string> = {
    windproof: '防风',
    waterproof: '防水',
    water_repellent: '防泼水',
    breathable: '透气',
    uv_protection: '防晒',
  }

  if (constraints.requiredWeather.length) {
    parts.push(constraints.requiredWeather.map((tag) => weatherLabels[tag] ?? tag).join('+'))
  }

  if (constraints.minCapacity) parts.push(`容量 ≥ ${constraints.minCapacity.value}`)
  if (constraints.maxNoiseDb !== null) parts.push(`噪音 ≤ ${constraints.maxNoiseDb}dB`)
  if (constraints.minLoadKg !== null) parts.push(`承重 ≥ ${constraints.minLoadKg}kg`)
  if (constraints.minScreenInch !== null) parts.push(`屏幕 ≥ ${constraints.minScreenInch} 英寸`)
  if (constraints.minStorageGb !== null) parts.push(`存储 ≥ ${constraints.minStorageGb}GB`)
  if (constraints.requireAnc) parts.push('主动降噪')
  if (constraints.requireInverter) parts.push('变频')
  if (constraints.maxEnergyGrade !== null) parts.push(`能效 ≤ ${constraints.maxEnergyGrade} 级`)

  return parts.join('，')
}
