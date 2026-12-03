/**
 * 分品类结构化参数 Schema（唯一真相源）
 *
 * 为什么要有这个文件：
 * 「爬五台山 零下 10 度 防风外套」这类需求，靠关键词模糊匹配是选不准的 ——
 * 只有把「抗寒温度」「防风防水」变成可比较的结构化字段，才能在 SQL 里硬过滤。
 * 而不同品类的核心参数完全不同（服饰看蓬松度，空调看匹数，显示器看刷新率），
 * 所以按 department 分开定义，并统一在这里做**值域校验**。
 *
 * 三条硬规则：
 * 1. 校验不过 = 丢弃为 null，绝不「修正」成看起来合理的值。脏参数比没有参数更危险：
 *    前端会把它当成已核实徽章展示给用户。
 * 2. 字段定义里没有的键一律不接收（防止 LLM/脚本往 specs_json 里塞私货）。
 * 3. 徽章顺序由 badgeRank 决定，最多展示 3 个 —— 卡片上放不下更多，也没必要。
 *
 * 本文件同时被 worker（检索过滤 / 响应透出）与离线清洗脚本引用，
 * 不允许 import 任何运行时依赖或 Cloudflare 专有 API。
 */

export type SpecPrimitive = string | number | boolean
export type SpecFieldType =
  /** 标量数值，必须落在 [min, max] */
  | 'number'
  /** 宽×深×高（cm），存成 { w, d, h }，允许只给两维 */
  | 'dimensions'
  /** 枚举，值必须在 values 里 */
  | 'enum'
  /** 短文本，长度受限，不做数值断言 */
  | 'string'
  /** 布尔 */
  | 'boolean'
  /** 多值标签，逗号分隔，每个值都必须在 values 里 */
  | 'tags'

export interface SpecFieldDef {
  key: string
  label: string
  type: SpecFieldType
  unit?: string
  min?: number
  max?: number
  values?: readonly string[]
  /** 徽章优先级，数字越小越靠前。未设置 = 不参与徽章 */
  badgeRank?: number
  /** 文本长度上限（type=string 时生效） */
  maxLength?: number
}

export type SpecRecord = Record<string, SpecPrimitive | { w?: number; d?: number; h?: number }>

export interface SpecValidation {
  ok: boolean
  /** 归一化后的值；ok=false 时恒为 null */
  value: SpecPrimitive | { w: number; d: number; h?: number } | null
  reason?:
    | 'unknown_field'
    | 'not_a_number'
    | 'out_of_range'
    | 'not_allowed'
    | 'bad_dimensions'
    | 'too_long'
    | 'not_a_boolean'
    | 'empty'
  /** 丢弃时的原始输入，供清洗脚本写审计日志 */
  raw?: unknown
}

const WEATHER_TAGS = ['windproof', 'waterproof', 'water_repellent', 'breathable', 'uv_protection'] as const
const SEASON_TAGS = ['spring', 'summer', 'autumn', 'winter'] as const
const CARE_TAGS = ['machine_wash', 'hand_wash', 'dishwasher_safe', 'microwave_safe', 'dry_clean'] as const
const FIT_VALUES = ['slim', 'regular', 'loose', 'oversized'] as const
const FILL_VALUES = ['goose_down', 'duck_down', 'down', 'fleece', 'cotton', 'wool', 'synthetic', 'silk'] as const
const ENERGY_VALUES = ['1', '2', '3'] as const

/** 5 大主力品类（占全库 97.6%）的真实分布见 docs/GAP_DRIVEN_30D.md。 */
export const DEPARTMENT_SCHEMAS: Record<string, readonly SpecFieldDef[]> = {
  apparel: [
    { key: 'weather_protection', label: '防护', type: 'tags', values: WEATHER_TAGS, badgeRank: 20 },
    { key: 'fill_type', label: '填充', type: 'enum', values: FILL_VALUES, badgeRank: 40 },
    { key: 'fill_power_fp', label: '蓬松度', type: 'number', unit: 'FP', min: 300, max: 1000, badgeRank: 30 },
    { key: 'down_weight_g', label: '充绒量', type: 'number', unit: 'g', min: 20, max: 2000, badgeRank: 35 },
    { key: 'fabric', label: '面料', type: 'string', maxLength: 40, badgeRank: 50 },
    { key: 'season', label: '季节', type: 'tags', values: SEASON_TAGS, badgeRank: 60 },
    { key: 'fit', label: '版型', type: 'enum', values: FIT_VALUES, badgeRank: 70 },
  ],
  furniture: [
    { key: 'dimensions_cm', label: '尺寸', type: 'dimensions', unit: 'cm', min: 5, max: 500, badgeRank: 10 },
    { key: 'primary_material', label: '主材', type: 'string', maxLength: 30, badgeRank: 20 },
    { key: 'capacity_or_size', label: '规格', type: 'string', maxLength: 30, badgeRank: 30 },
    { key: 'assembly_required', label: '组装', type: 'boolean', badgeRank: 60 },
    { key: 'load_capacity_kg', label: '承重', type: 'number', unit: 'kg', min: 5, max: 1000, badgeRank: 40 },
  ],
  appliance: [
    { key: 'energy_grade', label: '能效', type: 'enum', values: ENERGY_VALUES, badgeRank: 10 },
    { key: 'cooling_capacity_hp', label: '匹数', type: 'number', unit: '匹', min: 0.5, max: 10, badgeRank: 20 },
    { key: 'capacity_l_or_kg', label: '容量', type: 'number', unit: 'L/kg', min: 1, max: 1000, badgeRank: 30 },
    { key: 'inverter', label: '变频', type: 'boolean', badgeRank: 40 },
    { key: 'power_w', label: '功率', type: 'number', unit: 'W', min: 1, max: 10000, badgeRank: 50 },
    { key: 'noise_db', label: '噪音', type: 'number', unit: 'dB', min: 15, max: 95, badgeRank: 60 },
  ],
  home_goods: [
    { key: 'material', label: '材质', type: 'string', maxLength: 30, badgeRank: 10 },
    { key: 'capacity_ml', label: '容量', type: 'number', unit: 'ml', min: 1, max: 50000, badgeRank: 20 },
    { key: 'washable_or_care', label: '洗护', type: 'tags', values: CARE_TAGS, badgeRank: 30 },
    { key: 'dimensions_cm', label: '尺寸', type: 'dimensions', unit: 'cm', min: 1, max: 500, badgeRank: 40 },
  ],
  digital: [
    { key: 'screen_size_inch', label: '屏幕', type: 'number', unit: '英寸', min: 3, max: 120, badgeRank: 10 },
    { key: 'resolution_or_refresh', label: '规格', type: 'string', maxLength: 30, badgeRank: 20 },
    { key: 'anc', label: '降噪', type: 'boolean', badgeRank: 30 },
    { key: 'storage_gb', label: '存储', type: 'number', unit: 'GB', min: 8, max: 100000, badgeRank: 40 },
    { key: 'battery_hours', label: '续航', type: 'number', unit: 'h', min: 0.5, max: 500, badgeRank: 50 },
    { key: 'waterproof_rating', label: '防水', type: 'string', maxLength: 12, badgeRank: 60 },
    { key: 'weight_g', label: '重量', type: 'number', unit: 'g', min: 10, max: 20000, badgeRank: 70 },
  ],
  /** 杂项品类统一精简字段：宁可少，不要为了「看起来专业」硬凑。 */
  other: [
    { key: 'material_or_ingredients', label: '成分', type: 'string', maxLength: 40, badgeRank: 10 },
    { key: 'size_or_spec', label: '规格', type: 'string', maxLength: 30, badgeRank: 20 },
    { key: 'age_or_target', label: '适龄/适用', type: 'string', maxLength: 24, badgeRank: 30 },
    { key: 'safety_cert', label: '认证', type: 'string', maxLength: 24, badgeRank: 40 },
  ],
}

/** 走精简字段的品类。 */
export const SIMPLE_DEPARTMENTS = [
  'baby',
  'personal_care',
  'lighting',
  'toys',
  'food',
  'fitness',
  'pet',
  'stationery',
] as const

export function schemaFor(department: string | null | undefined): readonly SpecFieldDef[] {
  if (!department) {
    return DEPARTMENT_SCHEMAS.other
  }

  return DEPARTMENT_SCHEMAS[department] ?? DEPARTMENT_SCHEMAS.other
}

export function fieldFor(department: string | null | undefined, key: string): SpecFieldDef | null {
  return schemaFor(department).find((field) => field.key === key) ?? null
}

/** 中文品类名 → department。仅用于兜底（正常链路 department 来自 facets）。 */
const DEPARTMENT_ALIASES: Record<string, string> = {
  服饰: 'apparel',
  服装: 'apparel',
  运动服饰: 'apparel',
  家具: 'furniture',
  电器: 'appliance',
  家用电器: 'appliance',
  家居: 'home_goods',
  家居用品: 'home_goods',
  数码: 'digital',
  母婴: 'baby',
  个护: 'personal_care',
  个护美妆: 'personal_care',
  照明: 'lighting',
  灯具: 'lighting',
  玩具: 'toys',
  食品: 'food',
  饮料: 'food',
  健身: 'fitness',
  宠物: 'pet',
  文具: 'stationery',
}

export function normalizeDepartment(value: string | null | undefined): string {
  if (!value) {
    return 'other'
  }

  const key = value.trim()
  if (DEPARTMENT_SCHEMAS[key] || (SIMPLE_DEPARTMENTS as readonly string[]).includes(key)) {
    return key
  }

  return DEPARTMENT_ALIASES[key] ?? 'other'
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }

  if (typeof raw === 'string') {
    // 「1.5匹」「1200W」「-15℃」都能落到这里：取第一段数字，符号保留。
    const match = raw.replace(/，/g, ',').match(/-?\d+(?:\.\d+)?/)
    if (!match) {
      return null
    }
    const parsed = Number(match[0])
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

/** 长宽高：接受 "180×90×75cm" / "180*90*75" / "180 x 90 x 75 cm" / {w,d,h}。 */
export function parseDimensions(raw: unknown): { w: number; d: number; h?: number } | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const source = raw as Record<string, unknown>
    const w = toNumber(source.w ?? source.width)
    const d = toNumber(source.d ?? source.depth)
    const h = toNumber(source.h ?? source.height)

    if (w === null || d === null) {
      return null
    }

    return h === null ? { w, d } : { w, d, h }
  }

  if (typeof raw !== 'string') {
    return null
  }

  const numbers = raw
    .replace(/[，,]/g, '×')
    .match(/\d+(?:\.\d+)?/g)
    ?.map(Number)

  if (!numbers || numbers.length < 2) {
    return null
  }

  // 只取前三段：后面常跟「座高」「包装尺寸」等别的东西，混进来就错了。
  const [w, d, h] = numbers.slice(0, 3)
  return h === undefined ? { w, d } : { w, d, h }
}

/**
 * 值域校验。**这是唯一的写入口**：任何参数进 specs_json 之前都要过这里。
 * 越界/类型不符/枚举外一律 ok=false，调用方必须写 null，不许兜底成默认值。
 */
export function validateSpecValue(department: string, key: string, raw: unknown): SpecValidation {
  const field = fieldFor(department, key)

  if (!field) {
    return { ok: false, value: null, reason: 'unknown_field', raw }
  }

  if (raw === null || raw === undefined || raw === '') {
    return { ok: false, value: null, reason: 'empty', raw }
  }

  if (field.type === 'number') {
    const value = toNumber(raw)

    if (value === null) {
      return { ok: false, value: null, reason: 'not_a_number', raw }
    }

    const min = field.min ?? Number.NEGATIVE_INFINITY
    const max = field.max ?? Number.POSITIVE_INFINITY

    if (value < min || value > max) {
      return { ok: false, value: null, reason: 'out_of_range', raw }
    }

    return { ok: true, value }
  }

  if (field.type === 'dimensions') {
    const parsed = parseDimensions(raw)

    if (!parsed) {
      return { ok: false, value: null, reason: 'bad_dimensions', raw }
    }

    const min = field.min ?? 0
    const max = field.max ?? Number.POSITIVE_INFINITY
    // 高度单独放宽：地毯、搁板、桌面这类商品「高 2cm」是真实值，
    // 用统一 min 会把它们整条丢掉 —— 宁可在 h 上放宽，也不要在 w/d 上妥协。
    const inRange =
      parsed.w >= min && parsed.w <= max &&
      parsed.d >= min && parsed.d <= max &&
      (parsed.h === undefined || (parsed.h >= 0.5 && parsed.h <= max))

    if (!inRange) {
      return { ok: false, value: null, reason: 'out_of_range', raw }
    }

    return { ok: true, value: parsed }
  }

  if (field.type === 'enum') {
    const value = String(raw).trim()
    return field.values?.includes(value)
      ? { ok: true, value }
      : { ok: false, value: null, reason: 'not_allowed', raw }
  }

  if (field.type === 'tags') {
    const parts = (Array.isArray(raw) ? raw : String(raw).split(/[,，;；|/]+/))
      .map((item) => String(item).trim().toLowerCase())
      .filter(Boolean)

    if (parts.length === 0) {
      return { ok: false, value: null, reason: 'empty', raw }
    }

    const allowed = parts.filter((part) => field.values?.includes(part))
    return allowed.length > 0
      ? { ok: true, value: allowed.join(',') }
      : { ok: false, value: null, reason: 'not_allowed', raw }
  }

  if (field.type === 'boolean') {
    if (typeof raw === 'boolean') {
      return { ok: true, value: raw }
    }

    const text = String(raw).trim().toLowerCase()
    if (['true', '1', 'yes', '是', '支持', '需要'].includes(text)) {
      return { ok: true, value: true }
    }
    if (['false', '0', 'no', '否', '不支持', '不需要'].includes(text)) {
      return { ok: true, value: false }
    }

    return { ok: false, value: null, reason: 'not_a_boolean', raw }
  }

  // string
  const text = String(raw).replace(/\s+/g, ' ').trim()
  const limit = field.maxLength ?? 40

  if (!text) {
    return { ok: false, value: null, reason: 'empty', raw }
  }

  // 超长不是「截断保留」而是整体丢弃：截到一半的规格文本会变成误导性参数。
  if (text.length > limit) {
    return { ok: false, value: null, reason: 'too_long', raw }
  }

  return { ok: true, value: text }
}

export interface CoerceResult {
  specs: SpecRecord
  /** 被丢弃的键与原因，清洗脚本据此输出审计报告。 */
  dropped: Array<{ key: string; reason: string; raw: unknown }>
}

/** 批量校验：只保留合法键值，其余记录丢弃原因。 */
export function coerceSpecRecord(department: string, raw: unknown): CoerceResult {
  const specs: SpecRecord = {}
  const dropped: CoerceResult['dropped'] = []

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { specs, dropped }
  }

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const result = validateSpecValue(department, key, value)

    if (result.ok && result.value !== null) {
      specs[key] = result.value as SpecPrimitive | { w: number; d: number; h?: number }
    } else {
      dropped.push({ key, reason: result.reason ?? 'unknown', raw: value })
    }
  }

  return { specs, dropped }
}

/** 解析库里存着的 specs_json 字符串；坏 JSON 一律当空对象，不让它把整条链路带崩。 */
export function parseSpecsJson(raw: string | null | undefined): SpecRecord {
  if (!raw) {
    return {}
  }

  if (typeof raw === 'object') {
    return raw as SpecRecord
  }

  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as SpecRecord) : {}
  } catch {
    return {}
  }
}

const ENUM_LABELS: Record<string, Record<string, string>> = {
  energy_grade: { '1': '一级能效', '2': '二级能效', '3': '三级能效' },
  inverter: { true: '变频', false: '定频' },
  anc: { true: '主动降噪', false: '' },
  assembly_required: { true: '需组装', false: '免组装' },
  fill_type: {
    goose_down: '鹅绒',
    duck_down: '鸭绒',
    down: '羽绒',
    fleece: '抓绒',
    cotton: '棉',
    wool: '羊毛',
    synthetic: '化纤',
    silk: '真丝',
  },
  fit: { slim: '修身', regular: '常规', loose: '宽松', oversized: '廓形' },
  weather_protection: {
    windproof: '防风',
    waterproof: '防水',
    water_repellent: '拒水',
    breathable: '透气',
    uv_protection: '防晒',
  },
  season: { spring: '春', summer: '夏', autumn: '秋', winter: '冬' },
  washable_or_care: {
    machine_wash: '可机洗',
    hand_wash: '手洗',
    dishwasher_safe: '可洗碗机',
    microwave_safe: '可微波炉',
    dry_clean: '干洗',
  },
}

function trimNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10)
}

/**
 * 单个参数的展示文案。返回 null = 这个值不该出现在卡片上。
 *
 * 文案风格跟着卡片走：能用一个短标签说清的，绝不写成长句。
 */
export function formatSpecBadge(
  department: string,
  key: string,
  value: SpecPrimitive | { w?: number; d?: number; h?: number } | undefined,
  extra?: { tempMinC?: number | null },
): string | null {
  if (value === null || value === undefined || value === '') {
    return null
  }

  // temp_min_c 是独立列（003 迁移），不在 specs_json 的字段表里，
  // 但它是最值钱的服饰徽章，必须单独放行。
  if (key === 'temp_min_c') {
    const numeric = typeof value === 'number' ? value : toNumber(value)
    if (numeric === null) {
      return null
    }
    return numeric < 0 ? `抗寒 ${trimNumber(numeric)}°C` : `适用 ${trimNumber(numeric)}°C 以上`
  }

  const field = fieldFor(department, key)

  if (!field) {
    return null
  }

  if (key === 'weather_protection') {
    const labels = String(value)
      .split(',')
      .map((part) => ENUM_LABELS.weather_protection?.[part.trim()])
      .filter(Boolean)
    return labels.length ? labels.slice(0, 2).join('') : null
  }

  if (key === 'season') {
    const labels = String(value)
      .split(',')
      .map((part) => ENUM_LABELS.season?.[part.trim()])
      .filter(Boolean)
    return labels.length ? labels.join('') : null
  }

  if (key === 'washable_or_care') {
    return ENUM_LABELS.washable_or_care?.[String(value).trim()] ?? null
  }

  if (key === 'energy_grade') {
    return ENUM_LABELS.energy_grade?.[String(value).trim()] ?? null
  }

  if (field.type === 'boolean') {
    // anc=false 不值得占一个徽章位：用户默认不会为「没有降噪」买单。
    const label = ENUM_LABELS[key]?.[String(value)]
    return label ? label : null
  }

  if (field.type === 'enum') {
    return ENUM_LABELS[key]?.[String(value)] ?? null
  }

  if (key === 'dimensions_cm') {
    const dims = parseDimensions(value as unknown)
    if (!dims) {
      return null
    }
    const parts = dims.h === undefined ? [dims.w, dims.d] : [dims.w, dims.d, dims.h]
    return `${parts.map(trimNumber).join('×')}cm`
  }

  if (field.type === 'number') {
    const numeric = typeof value === 'number' ? value : toNumber(value)
    if (numeric === null) {
      return null
    }

    if (key === 'fill_power_fp') {
      return `${trimNumber(numeric)}FP`
    }

    if (key === 'screen_size_inch') {
      return `${trimNumber(numeric)}英寸`
    }

    if (key === 'cooling_capacity_hp') {
      return `${trimNumber(numeric)}匹`
    }

    if (key === 'energy_grade') {
      return ENUM_LABELS.energy_grade?.[String(numeric)] ?? null
    }

    return `${trimNumber(numeric)}${field.unit ?? ''}`
  }

  return String(value)
}

export interface SpecBadge {
  key: string
  label: string
  value: string
}

/**
 * 组装卡片徽章：最多 3 个，按 badgeRank 排序，只出「已核实且有值」的。
 *
 * 为什么 temp_min_c 单独进来：它在 products 表里是独立列（见 003 迁移），
 * 不在 specs_json 内，但恰恰是服饰类最值钱的那个徽章。
 */
export function buildSpecBadges(
  department: string,
  input: {
    specs?: SpecRecord | null
    tempMinC?: number | null
    weatherProtection?: string | null
    isVerified?: boolean
    limit?: number
  },
): SpecBadge[] {
  const limit = input.limit ?? 3
  const specs: SpecRecord = { ...(input.specs ?? {}) }

  if (input.tempMinC !== null && input.tempMinC !== undefined) {
    specs.temp_min_c = input.tempMinC
  }

  if (input.weatherProtection) {
    specs.weather_protection = specs.weather_protection ?? input.weatherProtection
  }

  const candidates: Array<{ rank: number; badge: SpecBadge }> = []

  for (const [key, value] of Object.entries(specs)) {
    const field = key === 'temp_min_c'
      ? ({ key, label: '抗寒', type: 'number', badgeRank: 15 } as SpecFieldDef)
      : fieldFor(department, key)

    if (!field || field.badgeRank === undefined) {
      continue
    }

    // 未核实的数据不上卡片：徽章的意义是「这条我替你查过」，不是「看起来像参数」。
    if (input.isVerified === false) {
      continue
    }

    const text = formatSpecBadge(department, key, value as SpecPrimitive)
    if (!text) {
      continue
    }

    candidates.push({
      rank: field.badgeRank,
      badge: { key, label: field.label, value: text },
    })
  }

  return candidates
    .sort((left, right) => left.rank - right.rank)
    .slice(0, limit)
    .map((item) => item.badge)
}
