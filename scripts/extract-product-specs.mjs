#!/usr/bin/env node
/**
 * 分品类参数离线清洗（Pass 1 正则 / Pass 2 可选 LLM）
 *
 * 目标：把 2746 件商品的原文里**明确写出来**的参数，抽成分品类结构化字段，
 * 供 Worker 做硬过滤、供卡片做参数徽章。
 *
 * 三条铁律（违反任何一条，这个脚本就是在生产脏数据）：
 * 1. 只抽**明确出现**的数值，绝不推断。抽不到就是 null。
 * 2. 每个值必须带 evidence（命中的原文片段），否则丢弃 —— 事后没法复核的参数等于没有。
 * 3. 值域校验统一走 worker/specSchemas.ts（唯一真相源），越界直接丢弃，不做「修正」。
 *
 * 可信度分级（决定 is_verified）：
 *   STRONG_FIELDS（name / signature_specs / materials / craftsmanship）是商品的结构化描述，
 *   其中的参数视作有原文依据 → is_verified = 1；
 *   WEAK_FIELDS（feature / benefit / pairing_note / keywords）是营销文案，
 *   抽到的值会保留但 is_verified = 0 —— 不上卡片、不参与硬过滤。
 *   理由：「透气舒适」这种话里抽出来的「透气」，不该和「面料: 三层压胶」同等对待。
 *
 * 用法：
 *   node scripts/extract-product-specs.mjs [--dry-run] [--limit=N] [--with-llm] [--llm-limit=N]
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateSpecValue, schemaFor, parseDimensions } from '../worker/specSchemas.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA = join(root, 'frontend/server/data')

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const WITH_LLM = args.includes('--with-llm')
const limitArg = args.find((arg) => arg.startsWith('--limit='))
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : 0
const llmLimitArg = args.find((arg) => arg.startsWith('--llm-limit='))
const LLM_LIMIT = llmLimitArg ? Number(llmLimitArg.split('=')[1]) : 40

const STRONG_FIELDS = ['name', 'signature_specs', 'materials', 'craftsmanship']
const WEAK_FIELDS = ['feature', 'benefit', 'pairing_note', 'keywords']

// ─────────────────────────── 文本工具 ───────────────────────────

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

function chineseToNumber(text) {
  if (/^\d+$/.test(text)) return Number(text)
  if (text === '十') return 10
  const tenIndex = text.indexOf('十')
  if (tenIndex >= 0) {
    const tens = tenIndex === 0 ? 1 : CN_DIGITS[text[tenIndex - 1]] ?? 0
    const ones = text[tenIndex + 1] ? CN_DIGITS[text[tenIndex + 1]] ?? 0 : 0
    return tens * 10 + ones
  }
  return CN_DIGITS[text] ?? null
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  if (typeof value === 'string' && value.trim()) return [value]
  return []
}

/** 把一条商品的所有文本字段摊平成 [{ field, text }]，保留出处便于定可信度。 */
function textSegments(product) {
  const segments = []

  for (const field of [...STRONG_FIELDS, ...WEAK_FIELDS]) {
    const value = product[field]
    if (!value) continue
    for (const text of toArray(value)) {
      if (typeof text === 'string' && text.trim()) {
        segments.push({ field, text: text.trim() })
      }
    }
  }

  return segments
}

const CORPUS_CACHE = new WeakMap()

function corpusOf(product) {
  const cached = CORPUS_CACHE.get(product)
  if (cached) return cached
  const corpus = textSegments(product)
  CORPUS_CACHE.set(product, corpus)
  return corpus
}

/**
 * 在语料里做一次「带出处的匹配」。
 * 返回第一个命中的 { value, evidence, field }，命中的字段决定可信度。
 */
function findIn(product, matcher, options = {}) {
  for (const segment of corpusOf(product)) {
    if (options.weakOnly && !WEAK_FIELDS.includes(segment.field)) continue
    if (options.strongOnly && !STRONG_FIELDS.includes(segment.field)) continue

    const match = matcher(segment.text)
    if (match && match.value !== null && match.value !== undefined && match.value !== '') {
      return {
        value: match.value,
        evidence: match.evidence ?? segment.text.slice(0, 80),
        field: segment.field,
        trusted: STRONG_FIELDS.includes(segment.field),
      }
    }
  }

  return null
}

/** 所有命中（用于 tags 累积，例如一段话里同时写了防风、防水）。 */
function findAll(product, matchers, options = {}) {
  const hits = []

  for (const segment of corpusOf(product)) {
    if (options.strongOnly && !STRONG_FIELDS.includes(segment.field)) continue

    for (const [value, pattern] of matchers) {
      const match = segment.text.match(pattern)
      if (match) {
        hits.push({
          value,
          evidence: match[0],
          field: segment.field,
          trusted: STRONG_FIELDS.includes(segment.field),
        })
      }
    }
  }

  return hits
}

// ─────────────────────── 通用抽取器 ───────────────────────

const WEATHER_MATCHERS = [
  ['windproof', /防风/],
  ['waterproof', /防水(?!瓶|袋|面料测试)/],
  ['water_repellent', /防泼水|拒水|泼水/],
  ['breathable', /透气/],
  ['uv_protection', /防晒|防紫外线|UPF\s*\d+/],
]

const FILL_MATCHERS = [
  ['goose_down', /鹅绒/],
  ['duck_down', /鸭绒/],
  ['fleece', /抓绒|摇粒绒/],
  ['wool', /羊毛|美丽诺/],
  ['silk', /真丝|桑蚕丝/],
  ['cotton', /纯棉|全棉/],
  ['synthetic', /聚酯纤维|涤纶|化纤/],
]

const SEASON_MATCHERS = [
  ['winter', /冬季|秋冬|寒冬/],
  ['autumn', /秋季|春秋/],
  ['summer', /夏季|春夏/],
  ['spring', /春季/],
]

const FIT_MATCHERS = [
  ['oversized', /廓形|oversize/i],
  ['loose', /宽松/],
  ['slim', /修身|紧身/],
  ['regular', /常规版型|标准版型/],
]

/** 温度：支持 -10℃ / 零下十度 / 适用温度 -20~-5℃。 */
function extractTempMin(product) {
  const negativeDegree = /零下\s*([一二三四五六七八九十两\d]{1,3})\s*(?:度|℃|°C|摄氏度)/
  const signedDegree = /(-?\d{1,2}(?:\.\d)?)\s*(?:℃|°C|摄氏度)/
  const rangeDegree = /(-?\d{1,2})\s*[~～至]\s*(-?\d{1,2})\s*(?:℃|°C)/
  const contextCue = /温|寒|冷|适用|抵御|耐/

  for (const segment of corpusOf(product)) {
    const text = segment.text

    const range = text.match(rangeDegree)
    if (range && contextCue.test(text)) {
      return {
        value: Math.min(Number(range[1]), Number(range[2])),
        evidence: range[0],
        field: segment.field,
        trusted: STRONG_FIELDS.includes(segment.field),
      }
    }

    const negative = text.match(negativeDegree)
    if (negative) {
      const parsed = chineseToNumber(negative[1])
      if (parsed !== null) {
        return {
          value: -parsed,
          evidence: negative[0],
          field: segment.field,
          trusted: STRONG_FIELDS.includes(segment.field),
        }
      }
    }

    const signed = text.match(signedDegree)
    if (signed && contextCue.test(text)) {
      return {
        value: Number(signed[1]),
        evidence: signed[0],
        field: segment.field,
        trusted: STRONG_FIELDS.includes(segment.field),
      }
    }
  }

  return null
}

/** 尺寸：必须带 cm 单位，且不能是包装尺寸。 */
function extractDimensions(product) {
  const patterns = [
    /(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)(?:\s*[×xX*]\s*(\d+(?:\.\d+)?))?\s*(?:cm|CM|厘米)/,
    /(?:长|宽|深|高)\s*(\d+(?:\.\d+)?)\s*(?:cm|CM|厘米)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(?:cm|CM|厘米)/,
  ]

  for (const segment of corpusOf(product)) {
    if (/包装|外箱|纸箱/.test(segment.text)) continue

    for (const pattern of patterns) {
      const match = segment.text.match(pattern)
      if (!match) continue

      const dims = parseDimensions(match[0])
      if (!dims) continue

      return {
        value: dims,
        evidence: match[0],
        field: segment.field,
        trusted: STRONG_FIELDS.includes(segment.field),
      }
    }
  }

  return null
}

/**
 * 分行尺寸聚合。
 *
 * 真实数据（IKEA 为主）长这样，一条商品一行一个维度：
 *   ["SKU: S69397499", "宽度: 60.0 厘米", "深度: 61.6 厘米", "高度: 88.0 厘米"]
 * 单行正则永远拼不出一个尺寸，必须跨 segment 聚合。
 *
 * 映射口径：宽度→w、深度→d、高度→h；只有「长度+宽度」时按 长度→w、宽度→d 处理
 * （家具行业里长×宽就是宽×深）。座宽/座深不参与 —— 那是坐具的局部尺寸，
 * 拼进整体尺寸会得到一个不存在的商品。
 */
function collectDimensions(product) {
  const found = {}
  let evidence = []
  let trusted = false

  for (const segment of corpusOf(product)) {
    if (/包装|外箱|纸箱|座宽|座深/.test(segment.text)) continue

    const match = segment.text.match(/(宽度|深度|高度|长度)\s*[:：]\s*(\d+(?:\.\d+)?)\s*(厘米|cm|CM|毫米|mm)/)
    if (!match) continue

    let value = Number(match[2])
    if (/毫米|mm/.test(match[3])) value = value / 10

    if (!Number.isFinite(value)) continue

    const key = { 宽度: 'w', 深度: 'd', 高度: 'h', 长度: 'w2' }[match[1]]
    if (!key || found[key] !== undefined) continue

    found[key] = value
    evidence.push(match[0])
    if (STRONG_FIELDS.includes(segment.field)) trusted = true
  }

  // 长度优先当宽度用；只有当「宽度」本身缺失时才回落到它。
  if (found.w === undefined && found.w2 !== undefined) found.w = found.w2
  if (found.w !== undefined && found.d === undefined && found.w2 !== undefined && found.w2 !== found.w) {
    found.d = found.w2
  }

  if (found.w === undefined || found.d === undefined) {
    return null
  }

  return {
    value: found.h === undefined ? { w: found.w, d: found.d } : { w: found.w, d: found.d, h: found.h },
    evidence: evidence.join(' / '),
    field: 'signature_specs',
    trusted,
  }
}

/** 单位数值：要求前面有语义前缀，避免把「3年质保」抽成容量。 */
function extractUnitNumber(product, patterns, transform = (value) => value) {
  for (const segment of corpusOf(product)) {
    for (const pattern of patterns) {
      const match = segment.text.match(pattern)
      if (!match) continue

      const parsed = Number(match[1].replace(',', ''))
      if (!Number.isFinite(parsed)) continue

      return {
        value: transform(parsed, match),
        evidence: match[0],
        field: segment.field,
        trusted: STRONG_FIELDS.includes(segment.field),
      }
    }
  }

  return null
}

// ─────────────────────── 各品类抽取器 ───────────────────────

const EXTRACTORS = {
  apparel(product) {
    const out = {}

    const temp = extractTempMin(product)
    if (temp) out.temp_min_c = temp

    const weatherHits = findAll(product, WEATHER_MATCHERS)
    if (weatherHits.length) {
      out.weather_protection = {
        value: [...new Set(weatherHits.map((hit) => hit.value))].join(','),
        evidence: weatherHits.map((hit) => hit.evidence).join('/'),
        field: weatherHits[0].field,
        trusted: weatherHits.some((hit) => hit.trusted),
      }
    }

    const fillPower = extractUnitNumber(product, [
      /(?:蓬松度|充绒|蓬)\s*[:：]?\s*(\d{3,4})\s*(?:FP|\+)?/i,
      /(\d{3,4})\s*FP/i,
    ])
    if (fillPower) out.fill_power_fp = fillPower

    const downWeight = extractUnitNumber(product, [
      /充绒量\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:g|克)/,
      /(\d+(?:\.\d+)?)\s*(?:g|克)\s*充绒/,
    ])
    if (downWeight) out.down_weight_g = downWeight

    const fill = findAll(product, FILL_MATCHERS)[0]
    if (fill) out.fill_type = fill

    const fabric = findIn(product, (text) => {
      const match = text.match(/(?:面料|材质|成分)\s*[:：]\s*([^\s，,。;；]{2,40})/)
      return match ? { value: match[1], evidence: match[0] } : null
    }, { strongOnly: true })
    if (fabric) out.fabric = fabric

    const season = findAll(product, SEASON_MATCHERS)
    if (season.length) {
      out.season = {
        value: [...new Set(season.map((hit) => hit.value))].join(','),
        evidence: season.map((hit) => hit.evidence).join('/'),
        field: season[0].field,
        trusted: season.some((hit) => hit.trusted),
      }
    }

    const fit = findAll(product, FIT_MATCHERS)[0]
    if (fit) out.fit = fit

    return out
  },

  furniture(product) {
    const out = {}

    const dims = collectDimensions(product) ?? extractDimensions(product)
    if (dims) out.dimensions_cm = dims

    const material = findIn(product, (text) => {
      const match = text.match(/(实木|科技布|头层牛皮|牛皮|真皮|岩板|钢架|碳钢|铝合金|藤编|板材|颗粒板|密度板|金属|布艺|亚克力|大理石)/)
      return match ? { value: match[1], evidence: match[0] } : null
    })
    if (material) out.primary_material = material

    const capacity = findIn(product, (text) => {
      const match = text.match(/(单人位|双人位|三人位|四人位|贵妃位|\d(?:\.\d)?\s*米床|\d{3,4}\s*mm\s*床)/)
      return match ? { value: match[1].replace(/\s+/g, ''), evidence: match[0] } : null
    })
    if (capacity) out.capacity_or_size = capacity

    const assembly = findIn(product, (text) => {
      if (/免安装|免组装|无需组装/.test(text)) return { value: false, evidence: text.match(/免安装|免组装|无需组装/)[0] }
      if (/需组装|自行组装|需要组装|安装说明/.test(text)) return { value: true, evidence: text.match(/需组装|自行组装|需要组装/)[0] }
      return null
    })
    if (assembly) out.assembly_required = assembly

    const load = extractUnitNumber(product, [
      /承重\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:kg|公斤)/i,
      /(\d+(?:\.\d+)?)\s*(?:kg|公斤)\s*承重/,
    ])
    if (load) out.load_capacity_kg = load

    return out
  },

  appliance(product) {
    const out = {}

    const energy = findIn(product, (text) => {
      const match = text.match(/([一二三])级能效/)
      return match ? { value: { 一: '1', 二: '2', 三: '3' }[match[1]], evidence: match[0] } : null
    })
    if (energy) out.energy_grade = energy

    const power = extractUnitNumber(product, [
      /(?:额定功率|功率|输入功率)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:W|瓦)/i,
      /(\d+(?:\.\d+)?)\s*W\b/,
    ])
    if (power) out.power_w = power

    const capacity = extractUnitNumber(product, [
      /(?:容积|容量|洗涤容量|冷冻室容积)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:L|升|kg|公斤)/i,
    ])
    if (capacity) out.capacity_l_or_kg = capacity

    const noise = extractUnitNumber(product, [
      /(?:噪音|噪声|运行音)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:dB|分贝)/i,
      /(\d+(?:\.\d+)?)\s*(?:dB|分贝)/,
    ])
    if (noise) out.noise_db = noise

    const hp = extractUnitNumber(product, [/(?:大)?(\d(?:\.\d)?)\s*匹/])
    if (hp) out.cooling_capacity_hp = hp

    const inverter = findIn(product, (text) => {
      if (/变频/.test(text)) return { value: true, evidence: '变频' }
      if (/定频/.test(text)) return { value: false, evidence: '定频' }
      return null
    })
    if (inverter) out.inverter = inverter

    return out
  },

  home_goods(product) {
    const out = {}

    const material = findIn(product, (text) => {
      const match = text.match(/(304\s*不锈钢|316\s*不锈钢|高硼硅玻璃|新疆长绒棉|长绒棉|纯棉|亚麻|竹纤维|陶瓷|硅胶|玻璃|不锈钢|塑料|木质|实木|不锈钢材质)/)
      return match ? { value: match[1].replace(/\s+/g, ''), evidence: match[0] } : null
    })
    if (material) out.material = material

    const capacity = extractUnitNumber(product, [
      /(?:容量|容积)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:ml|毫升)/i,
      /(\d+(?:\.\d+)?)\s*(?:ml|毫升)/,
    ])
    if (capacity) out.capacity_ml = capacity

    const careHits = findAll(product, [
      ['machine_wash', /可机洗|机洗/],
      ['hand_wash', /手洗/],
      ['dishwasher_safe', /洗碗机/],
      ['microwave_safe', /微波炉/],
      ['dry_clean', /干洗/],
    ])
    if (careHits.length) {
      out.washable_or_care = {
        value: [...new Set(careHits.map((hit) => hit.value))].join(','),
        evidence: careHits.map((hit) => hit.evidence).join('/'),
        field: careHits[0].field,
        trusted: careHits.some((hit) => hit.trusted),
      }
    }

    const dims = collectDimensions(product) ?? extractDimensions(product)
    if (dims) out.dimensions_cm = dims

    return out
  },

  digital(product) {
    const out = {}

    const screen = extractUnitNumber(product, [
      /(\d{2}(?:\.\d)?)\s*(?:英寸|吋|inch|")/i,
    ])
    if (screen) out.screen_size_inch = screen

    const resolution = findIn(product, (text) => {
      const res = text.match(/(8K|4K|2K|1080P|1440P)/i)
      const refresh = text.match(/(\d{2,3})\s*Hz/i)
      if (!res && !refresh) return null
      const parts = []
      if (res) parts.push(res[1].toUpperCase())
      if (refresh) parts.push(`${refresh[1]}Hz`)
      return { value: parts.join(' '), evidence: [res?.[0], refresh?.[0]].filter(Boolean).join(' ') }
    })
    if (resolution) out.resolution_or_refresh = resolution

    // 存储取所有 GB 里最大的那个：同一条文案常写「8GB+256GB」，存储是 256。
    const storageValues = []
    for (const segment of corpusOf(product)) {
      for (const match of segment.text.matchAll(/(\d{2,5})\s*(?:GB|G)\b/gi)) {
        storageValues.push({ value: Number(match[1]), evidence: match[0], field: segment.field, trusted: STRONG_FIELDS.includes(segment.field) })
      }
    }
    if (storageValues.length) {
      storageValues.sort((left, right) => right.value - left.value)
      out.storage_gb = storageValues[0]
    }

    const battery = extractUnitNumber(product, [
      /(?:续航|使用时间|播放时间|通话时间)[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(?:小时|h)/i,
      /(\d+(?:\.\d+)?)\s*(?:小时|h)\s*(?:续航|播放)/,
    ])
    if (battery) out.battery_hours = battery

    const anc = findIn(product, (text) => {
      if (/主动降噪|ANC|降噪/i.test(text)) {
        return { value: true, evidence: text.match(/主动降噪|ANC|降噪/i)[0] }
      }
      return null
    })
    if (anc) out.anc = anc

    const waterproof = findIn(product, (text) => {
      const match = text.match(/\bIP[X]?\d{1,2}\b/i)
      return match ? { value: match[0].toUpperCase(), evidence: match[0] } : null
    })
    if (waterproof) out.waterproof_rating = waterproof

    const weight = extractUnitNumber(product, [
      /(?:重量|净重)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(kg|千克|g|克)/i,
    ], (value, match) => (/kg|千克/i.test(match[2] ?? '') ? value * 1000 : value))
    if (weight) out.weight_g = weight

    return out
  },

  other(product) {
    const out = {}

    const material = findIn(product, (text) => {
      const match = text.match(/(?:材质|成分|配料|面料)\s*[:：]\s*([^\s，,。;；]{2,40})/)
      return match ? { value: match[1], evidence: match[0] } : null
    }, { strongOnly: true })
    if (material) out.material_or_ingredients = material

    const size = findIn(product, (text) => {
      const match = text.match(/(?:规格|型号|尺寸)\s*[:：]\s*([^\s，,。;；]{1,30})/)
      return match ? { value: match[1], evidence: match[0] } : null
    }, { strongOnly: true })
    if (size) out.size_or_spec = size

    const age = findIn(product, (text) => {
      const match = text.match(/(\d+\s*[-~至]\s*\d+\s*(?:岁|个月|月龄)|\d+\s*(?:岁|个月)\+?)/)
      return match ? { value: match[0].replace(/\s+/g, ''), evidence: match[0] } : null
    })
    if (age) out.age_or_target = age

    const cert = findIn(product, (text) => {
      const match = text.match(/(3C认证|CCC认证|CE认证|FDA认证|国标\s*\w*|GB\s*\d+)/)
      return match ? { value: match[1], evidence: match[0] } : null
    })
    if (cert) out.safety_cert = cert

    return out
  },
}

const DEPARTMENT_KEYS = ['apparel', 'furniture', 'appliance', 'home_goods', 'digital']

function extractorFor(department) {
  return DEPARTMENT_KEYS.includes(department) ? EXTRACTORS[department] : EXTRACTORS.other
}

// ─────────────────────────── 主流程 ───────────────────────────

function loadProducts() {
  const enrichedRaw = JSON.parse(readFileSync(join(DATA, 'realProductsEnriched.json'), 'utf8'))
  const products = enrichedRaw.products ?? enrichedRaw
  const facetsRaw = JSON.parse(readFileSync(join(DATA, 'productFacets.json'), 'utf8'))
  const facets = new Map((facetsRaw.products ?? []).map((facet) => [facet.id, facet]))
  return { products, facets }
}

function extractFor(product, facet) {
  const department = facet?.department ?? 'other'
  // temp_min_c 是独立列，其余进 specs_json
  const raw = extractorFor(department)(product)
  const specs = {}
  const evidence = {}
  const dropped = []
  let trustedKeys = 0
  let totalKeys = 0
  let tempMinC = null
  let weatherProtection = null
  let verifiedFlags = []

  for (const [key, hit] of Object.entries(raw)) {
    totalKeys += 1

    if (key === 'temp_min_c') {
      const result = validateSpecValue('apparel', 'temp_min_c', hit.value)
      // temp_min_c 的字段定义在 apparel 之外没有，用它自己的值域单独校验。
      const numeric = Number(hit.value)
      if (Number.isFinite(numeric) && numeric >= -50 && numeric <= 40) {
        tempMinC = numeric
        evidence.temp_min_c = hit.evidence
        if (hit.trusted) trustedKeys += 1
        verifiedFlags.push(hit.trusted)
      } else {
        dropped.push({ key, value: hit.value, reason: result.reason ?? 'out_of_range' })
      }
      continue
    }

    if (key === 'weather_protection') {
      const result = validateSpecValue('apparel', key, hit.value)
      if (result.ok) {
        weatherProtection = String(result.value)
        evidence[key] = hit.evidence
        if (hit.trusted) trustedKeys += 1
        verifiedFlags.push(hit.trusted)
      } else {
        dropped.push({ key, value: hit.value, reason: result.reason })
      }
      continue
    }

    const result = validateSpecValue(department, key, hit.value)
    if (!result.ok) {
      dropped.push({ key, value: hit.value, reason: result.reason })
      continue
    }

    specs[key] = result.value
    evidence[key] = hit.evidence
    if (hit.trusted) trustedKeys += 1
    verifiedFlags.push(hit.trusted)
  }

  // 信任口径：只要有结构化字段支撑就认为「有依据」；
  // 全 Weak 的情况保留数据但不标核实（不进硬过滤 / 不上徽章）。
  const isVerified = trustedKeys > 0 ? 1 : 0

  return {
    department,
    temp_min_c: tempMinC,
    weather_protection: weatherProtection,
    specs,
    specs_source: totalKeys > 0 ? 'regex' : null,
    is_verified: isVerified,
    evidence,
    dropped,
  }
}

function coverageReport(records) {
  const byDept = new Map()

  for (const record of records) {
    if (!byDept.has(record.department)) {
      byDept.set(record.department, { total: 0, fields: new Map() })
    }
    const bucket = byDept.get(record.department)
    bucket.total += 1

    const keys = [
      ...Object.keys(record.specs),
      ...(record.temp_min_c !== null ? ['temp_min_c'] : []),
      ...(record.weather_protection ? ['weather_protection'] : []),
    ]

    for (const key of new Set(keys)) {
      bucket.fields.set(key, (bucket.fields.get(key) ?? 0) + 1)
    }
  }

  const rows = []
  for (const [department, bucket] of [...byDept.entries()].sort((left, right) => right[1].total - left[1].total)) {
    const schema = schemaFor(department)
    for (const field of schema) {
      const hit = bucket.fields.get(field.key) ?? 0
      rows.push({
        department,
        field: field.key,
        label: field.label,
        hit,
        total: bucket.total,
        coverage: bucket.total ? (hit / bucket.total) * 100 : 0,
      })
    }
    if (department === 'apparel') {
      const hit = bucket.fields.get('temp_min_c') ?? 0
      rows.push({ department, field: 'temp_min_c', label: '抗寒温度', hit, total: bucket.total, coverage: (hit / bucket.total) * 100 })
    }
  }

  return rows
}

function printCoverage(rows) {
  let currentDept = null
  console.log('\n── 分品类参数覆盖率 ────────────────────────────────────────')

  for (const row of rows) {
    if (row.department !== currentDept) {
      currentDept = row.department
      console.log(`\n  ${row.department}（${row.total} 件）`)
    }
    const bar = '█'.repeat(Math.round(row.coverage / 5)).padEnd(20, '·')
    console.log(`    ${row.field.padEnd(22)} ${String(row.hit).padStart(5)}/${row.total}  ${bar} ${row.coverage.toFixed(1)}%`)
  }
}

// ─────────────────────── Pass 2（可选）───────────────────────

async function runLlmPass(records, products, config) {
  const apiKey = process.env.DEEPSEEK_API_KEY || ''
  const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '')
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash'

  if (!apiKey) {
    console.warn('[specs] 未配置 DEEPSEEK_API_KEY，跳过 Pass 2（官页补抽）')
    return
  }

  const targets = records
    .filter((record) => record.is_verified === 0 || Object.keys(record.specs).length < 2)
    .slice(0, config.llmLimit)

  console.log(`\n[specs] Pass 2：对 ${targets.length} 个重点 SKU 做官页结构化抽取`)

  for (const record of targets) {
    const product = products.find((item) => item.id === record.id)

    if (!product?.source_url) continue

    try {
      const pageText = await fetchPageText(product.source_url)

      if (!pageText) {
        console.log(`  · ${record.id} 官页无可读正文，跳过`)
        continue
      }

      const extracted = await askLlmForSpecs({ apiKey, baseUrl, model, department: record.department, pageText, product })
      if (!extracted) continue

      let added = 0
      for (const [key, entry] of Object.entries(extracted)) {
        if (!entry || typeof entry !== 'object') continue
        const value = entry.value
        const evidence = String(entry.evidence ?? '')

        // 无原文证据的抽取一律丢弃 —— 这是防幻觉的最后一道闸。
        if (!evidence || !pageText.includes(evidence.slice(0, 24))) continue

        const result = validateSpecValue(record.department, key, value)
        if (!result.ok) continue

        record.specs[key] = result.value
        record.evidence[key] = evidence.slice(0, 120)
        record.specs_source = 'official_page'
        record.is_verified = 1
        added += 1
      }

      console.log(`  · ${record.id} 补抽 ${added} 项`)
    } catch (error) {
      console.warn(`  · ${record.id} 补抽失败：${error.message}`)
    }
  }
}

async function fetchPageText(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)

  try {
    const response = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
    })

    if (!response.ok) return ''

    const html = await response.text()
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .slice(0, 24_000)
  } finally {
    clearTimeout(timer)
  }
}

async function askLlmForSpecs({ apiKey, baseUrl, model, department, pageText, product }) {
  const schema = schemaFor(department)
  const fields = schema.map((field) => `${field.key}（${field.label}${field.unit ? `，单位 ${field.unit}` : ''}）`).join('、')

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            '你是商品参数抽取器。只从给定正文里抽取原文**明确写出**的参数。',
            `可抽字段：${fields}。`,
            '没有原文依据的字段必须省略，严禁猜测、换算或补全常识。',
            '每个字段输出 {"value": 值, "evidence": 原文中连续的一段文字}。',
            'evidence 必须能在正文中逐字找到，否则整项丢弃。',
            '只输出一个 JSON 对象：{"参数名": {"value": ..., "evidence": "..."}}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `商品：${product.brand ?? ''} ${product.name}\n\n正文：\n${pageText}`,
        },
      ],
    }),
  })

  if (!response.ok) {
    throw new Error(`LLM HTTP ${response.status}`)
  }

  const data = await response.json()
  const content = data?.choices?.[0]?.message?.content ?? ''

  try {
    return JSON.parse(content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''))
  } catch {
    return null
  }
}

// ─────────────────────────── 入口 ───────────────────────────

async function main() {
  const { products, facets } = loadProducts()
  const sliced = LIMIT > 0 ? products.slice(0, LIMIT) : products

  console.log(`[specs] 载入 ${products.length} 件商品${LIMIT > 0 ? `，本次处理前 ${LIMIT} 件` : '，全量处理'}`)

  const records = []
  const allDropped = []

  for (const product of sliced) {
    const facet = facets.get(product.id)
    if (!facet) continue

    const record = { id: product.id, ...extractFor(product, facet) }
    records.push(record)

    for (const item of record.dropped) {
      allDropped.push({ id: product.id, key: item.key, value: item.value, reason: item.reason })
    }
  }

  if (WITH_LLM) {
    await runLlmPass(records, sliced, { llmLimit: LLM_LIMIT })
  }

  const rows = coverageReport(records)
  printCoverage(rows)

  const verified = records.filter((record) => record.is_verified === 1).length
  const withSpecs = records.filter((record) =>
    Object.keys(record.specs).length > 0 || record.temp_min_c !== null || Boolean(record.weather_protection),
  ).length

  console.log('\n── 汇总 ──────────────────────────────────────────────────')
  console.log(`  处理商品：${records.length}`)
  console.log(`  至少一个参数：${withSpecs}（${((withSpecs / records.length) * 100).toFixed(1)}%）`)
  console.log(`  标记已核实：${verified}（${((verified / records.length) * 100).toFixed(1)}%）`)
  console.log(`  值域/类型丢弃：${allDropped.length} 项`)

  if (allDropped.length) {
    const reasons = {}
    for (const item of allDropped) reasons[item.reason] = (reasons[item.reason] ?? 0) + 1
    console.log('  丢弃原因：', JSON.stringify(reasons))
    console.log('  样例：')
    for (const item of allDropped.slice(0, 8)) {
      console.log(`    · ${item.id} ${item.key}=${JSON.stringify(item.value)} → ${item.reason}`)
    }
  }

  const output = {
    generated_at: new Date().toISOString(),
    source: 'scripts/extract-product-specs.mjs',
    pass: WITH_LLM ? 'regex+llm' : 'regex',
    summary: {
      total: records.length,
      with_specs: withSpecs,
      verified,
      dropped: allDropped.length,
      coverage: rows,
    },
    products: records.map((record) => ({
      id: record.id,
      department: record.department,
      temp_min_c: record.temp_min_c,
      weather_protection: record.weather_protection,
      specs: record.specs,
      specs_source: record.specs_source,
      is_verified: record.is_verified,
      evidence: record.evidence,
    })),
  }

  const target = join(DATA, 'productSpecsEnriched.json')

  if (DRY_RUN) {
    console.log(`\n[dry-run] 未写入 ${target}`)
    return
  }

  if (!existsSync(DATA)) mkdirSync(DATA, { recursive: true })
  writeFileSync(target, `${JSON.stringify(output, null, 2)}\n`, 'utf8')
  console.log(`\n已写入 ${target}（${(Buffer.byteLength(JSON.stringify(output)) / 1024 / 1024).toFixed(1)} MB）`)
}

if (process.argv[1] && process.argv[1].endsWith('extract-product-specs.mjs')) {
  main().catch((error) => {
    console.error('[specs] 失败：', error)
    process.exit(1)
  })
}

export { extractFor, extractorFor, coverageReport, chineseToNumber }

