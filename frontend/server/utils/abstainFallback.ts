/**
 * 空结果 / abstain 时的克制兜底策略。
 *
 * 设计原则：
 * 1. 绝不硬凑不相关商品，也不主动弹出未达标的商品卡片；
 * 2. 只在「确认店里确实有这个品类、只是条件太死」时，告知真实在售价格带，
 *    并给出 2 个可一键点击放宽条件的 quick_replies；
 * 3. 当店里压根没有该品类（或完全无法识别品类）时，如实拒答并给出本店主打品类入口，
 *    避免把用户卡死在死胡同里。
 */

import type { CandidateItem, CandidatesPayload } from './catalogClient'

export type CatalogProfile = NonNullable<CandidatesPayload['profile']>

const PRODUCT_TYPE_LABELS: Record<string, string> = {
  phone: '手机',
  tablet: '平板',
  computer: '电脑',
  monitor: '显示器',
  audio: '耳机/音箱',
  television: '电视',
  storage_device: '存储设备',
  network_device: '路由器',
  smart_display: '智能屏',
  media_player: '影音播放器',
  wearable: '手表/手环',
  digital_accessory: '数码配件',
  camera: '相机',
  air_conditioner: '空调',
  refrigerator: '冰箱',
  washer: '洗衣机',
  dishwasher: '洗碗机',
  kitchen_appliance: '厨电',
  cleaning_appliance: '清洁电器',
  personal_care: '个护电器',
  shoes: '鞋靴',
  tops: '上衣',
  pants: '裤装',
  outerwear: '外套',
  dress: '裙装',
  underwear: '内衣家居服',
  apparel_accessory: '服饰配件',
  activewear: '运动服',
  sofa: '沙发',
  bed: '床具',
  chair: '座椅/办公椅',
  table: '桌类家具',
  storage: '收纳家具',
  tableware: '杯具餐厨',
  home_textile: '床品家纺',
  home_organization: '家居收纳',
  home_decor: '家居装饰',
  skincare: '护肤个护',
}

const DEPARTMENT_LABELS: Record<string, string> = {
  digital: '数码产品',
  appliance: '家电',
  apparel: '服饰鞋包',
  furniture: '家具',
  home_goods: '家居日用',
  personal_care: '个护美妆',
}

/** 门店主打品类快捷入口（用于完全无货/跨品类兜底，每个 ≤ 16 字）。 */
const STORE_CATEGORY_CHIPS: Array<{ department: string; label: string }> = [
  { department: 'apparel', label: '看看户外外套/跑鞋' },
  { department: 'furniture', label: '看看办公椅/沙发' },
  { department: 'digital', label: '看看耳机/笔记本' },
  { department: 'home_goods', label: '看看保温杯/家居日用' },
]

const HIGH_BUDGET_RE = /(万元|一万|1万|两万|2万|高端|顶配|旗舰|最贵)/

export function resolveCategoryLabel(profile?: CatalogProfile | null): string {
  if (!profile) return ''
  if (profile.product_type && PRODUCT_TYPE_LABELS[profile.product_type]) {
    return PRODUCT_TYPE_LABELS[profile.product_type]
  }
  if (profile.department && DEPARTMENT_LABELS[profile.department]) {
    return DEPARTMENT_LABELS[profile.department]
  }
  return ''
}

/**
 * 为「有品类但 0 候选」的场景生成放宽约束的探测词（只保留品类词，去掉预算/极端参数）。
 */
export function buildRelaxedProbeQuery(profile?: CatalogProfile | null): string | null {
  if (!profile) return null
  if (profile.product_type && PRODUCT_TYPE_LABELS[profile.product_type]) {
    // 对组合标签取更通用的核心词，提升召回命中率
    const raw = PRODUCT_TYPE_LABELS[profile.product_type]
    return raw.includes('/') ? raw.split('/')[0] : raw
  }
  if (profile.department && DEPARTMENT_LABELS[profile.department]) {
    return DEPARTMENT_LABELS[profile.department]
  }
  return null
}

function getPriceRange(candidates: CandidateItem[]): { min: number; max: number } | null {
  const prices = candidates
    .map((item) => item.price)
    .filter((price) => typeof price === 'number' && Number.isFinite(price) && price > 0)

  if (prices.length === 0) return null
  return {
    min: Math.min(...prices),
    max: Math.max(...prices),
  }
}

function formatPriceBand(range: { min: number; max: number }): string {
  const minText = Math.round(range.min).toLocaleString('zh-CN')
  const maxText = Math.round(range.max).toLocaleString('zh-CN')
  return range.min === range.max ? `约 ¥${minText}` : `约 ¥${minText}–¥${maxText}`
}

function pickStoreCategoryChips(excludeDepartment?: string | null, limit = 3): string[] {
  return STORE_CATEGORY_CHIPS
    .filter((item) => !excludeDepartment || item.department !== excludeDepartment)
    .map((item) => item.label)
    .slice(0, limit)
}

function trimChip(text: string): string {
  return [...text.trim()].slice(0, 16).join('').trim()
}

function buildRelaxedCategoryChips(
  shortLabel: string,
  budget: number | null,
  priceRange: { min: number; max: number } | null,
  query: string,
): string[] {
  const highBudgetIntent =
    (budget !== null && priceRange !== null && budget > priceRange.max) ||
    HIGH_BUDGET_RE.test(query)

  const lowBudgetIntent =
    budget !== null && priceRange !== null && budget < priceRange.min

  if (highBudgetIntent) {
    return [trimChip(`看看店内高配${shortLabel}`), trimChip(`看看店内热门${shortLabel}`)]
  }

  if (lowBudgetIntent) {
    return [trimChip(`放宽预算看${shortLabel}`), trimChip(`看看性价比${shortLabel}`)]
  }

  return [trimChip(`看看店内在售${shortLabel}`), trimChip(`放宽条件找${shortLabel}`)]
}

export interface EmptyFallbackInput {
  query: string
  profile?: CatalogProfile | null
  constraintsNote: string
  ambientSummary?: string | null
  relaxedCandidates: CandidateItem[]
  defaultAbstainText: string
  defaultClarifyText: string
}

export interface FallbackResult {
  status: 'abstain' | 'clarify'
  text: string
  quickReplies: string[]
}

/**
 * candidates.length === 0 时的克制兜底。
 */
export function buildEmptyCatalogFallback(input: EmptyFallbackInput): FallbackResult {
  const hasCategory = Boolean(input.profile?.product_type || input.profile?.department)
  const label = resolveCategoryLabel(input.profile)
  const shortLabel = label.includes('/') ? label.split('/')[0] : label
  const weatherPrefix = input.ambientSummary ? `${input.ambientSummary}。` : ''

  // 情况 1：识别出了品类，但严格约束下 0 候选
  if (hasCategory && shortLabel) {
    const priceRange = getPriceRange(input.relaxedCandidates)

    // 探测确认店内确实有该品类现货 → 克制告知真实价格带 + 给放宽条件按钮（不出未达标卡片）
    if (input.relaxedCandidates.length > 0 && priceRange) {
      const band = formatPriceBand(priceRange)
      const body = input.constraintsNote
        ? `我按「${input.constraintsNote}」筛了一遍本店在售商品，没有完全满足的${shortLabel}。不过店里目前有在售${shortLabel}（${band}），要不要放宽条件看看？`
        : `本店在售商品里暂时没有完全对得上的款，不过店里有在售${shortLabel}（${band}），要不要直接看看店内现货？`

      return {
        status: 'abstain',
        text: `${weatherPrefix}${body}`,
        quickReplies: buildRelaxedCategoryChips(
          shortLabel,
          input.profile?.budget ?? null,
          priceRange,
          input.query,
        ),
      }
    }

    // 探测确认店内有该品类，但商品暂未记录标价（price=0），导致无法按预算硬筛
    if (input.relaxedCandidates.length > 0) {
      const body = input.profile?.budget
        ? `店里目前有在售${shortLabel}，但暂未记录官网实时标价，没法直接按预算筛选。要不要先去掉预算看看店里的${shortLabel}？`
        : `店里目前有在售${shortLabel}，但刚才的组合条件太细没有完全命中的款。要不要先放宽条件看看店里的${shortLabel}？`

      return {
        status: 'abstain',
        text: `${weatherPrefix}${body}`,
        quickReplies: [trimChip(`看看店内在售${shortLabel}`), ...pickStoreCategoryChips(input.profile?.department, 2)],
      }
    }

    // 探测后确认店内确实暂无该品类 → 如实拒答 + 给其他在售品类入口
    return {
      status: 'abstain',
      text: `${weatherPrefix}${input.defaultAbstainText}`,
      quickReplies: pickStoreCategoryChips(input.profile?.department, 3),
    }
  }

  // 情况 2：压根没识别出本店品类（如跨品类无货词或模糊意图）→ 保持追问 + 给出门店主打品类入口
  return {
    status: 'clarify',
    text: input.defaultClarifyText,
    quickReplies: pickStoreCategoryChips(null, 3),
  }
}

export interface AbstainQuickRepliesInput {
  query: string
  profile?: CatalogProfile | null
  candidates: CandidateItem[]
  verifyRejectReason?: string | null
}

/**
 * LLM 判定 abstain 或验钞机拦截时的克制快捷按钮。
 */
export function buildAbstainQuickReplies(input: AbstainQuickRepliesInput): string[] {
  const label = resolveCategoryLabel(input.profile)
  const shortLabel = label.includes('/') ? label.split('/')[0] : label

  if (input.verifyRejectReason === 'budget_exceeded') {
    return shortLabel
      ? [trimChip(`放宽预算看${shortLabel}`), trimChip(`看看性价比${shortLabel}`)]
      : ['放宽预算再找一款', '看看性价比替代款']
  }

  // 有品类且候选里有同部门/相关现货 → 引导放宽条件（不硬出卡）
  if (shortLabel && input.candidates.length > 0) {
    const matching = input.profile?.department
      ? input.candidates.filter((item) => item.department === input.profile?.department)
      : input.candidates

    if (matching.length > 0) {
      return buildRelaxedCategoryChips(
        shortLabel,
        input.profile?.budget ?? null,
        getPriceRange(matching),
        input.query,
      )
    }
  }

  // 跨品类无货（例如问飞机杯）→ 给门店主打品类入口
  return pickStoreCategoryChips(input.profile?.department, 3)
}
