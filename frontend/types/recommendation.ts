/**
 * 卡片上的参数徽章。
 *
 * 由后端按 SKU 从 D1 回填后下发（最多 3 个，已核实），前端只负责渲染 ——
 * 前端不参与「哪个参数更重要」的判断，否则同一个商品在不同端会显示不同参数。
 */
export interface SpecBadge {
  key: string
  label: string
  value: string
}

export interface Recommendation {
  /** D1 里的真实主键。有它就说明这张卡是核过的，不是模型编的。 */
  sku_id?: string
  name: string
  brand: string
  category: string
  image: string
  /**
   * 图片类型。空串 = 普通商品图（铺满裁切）；
   * `'logo'` = 品牌官方标兜底（居中等比缩放，不能裁也不能铺满）。
   */
  image_kind?: string
  /**
   * 图片状态（三态 + 未体检）：
   * - r2_verified：已转存 R2，地址稳定；
   * - source_verified：官图可用但未转存，仍可能被防盗链；
   * - missing：无合格官图 → 必须走品牌规格卡，零裂图；
   * - unknown：老数据，按有图处理，失败再降级。
   */
  image_status?: 'r2_verified' | 'source_verified' | 'missing' | 'unknown'
  /** 已核实的结构参数徽章（最多 3 个）。 */
  spec_badges?: SpecBadge[]
  /** 该商品是否有官方/原文依据的结构化参数。 */
  is_verified?: boolean
  department?: string
  /** 数值价格（来自 D1）。评测脚本用它做 price > 0 的确定性断言。 */
  price?: number
  price_range: string
  budget_tier: string
  consultant_summary: string
  materials: string
  craftsmanship: string
  pairing_note: string
  style_tags: string[]
  room_tags: string[]
  signature_specs: string[]
  matched_preferences: string[]
  why_this: string[]
  ideal_for: string[]
  avoid_for: string[]
  why_not_others: string
  scenarios: string[]
  source_url?: string
}

export interface ChatMessage {
  id: number
  role: 'assistant' | 'user'
  content: string
  isStreaming?: boolean
  /** 流式阶段提示（解析条件 → 检索库 → 核验货号），只在还没有正文时展示。 */
  stage?: string
  /**
   * 本轮参考过的实时背景（如「五台山下周夜间 -10℃」）。
   * 只有真的联网查过才有值；商品事实仍然完全来自本地库。
   */
  ambientNote?: string
  /** 助手本轮三态决策结果，用于驱动前端差异化交互（如 clarify 快捷追问）。 */
  status?: 'recommend' | 'clarify' | 'abstain'
  /** clarify 态下提供的快捷追问胶囊选项（最多 4 个，每个 ≤ 16 字）。 */
  quick_replies?: string[]
  recommendation: Recommendation | null
  /** 套装多卡推荐（2–3 件互补单品）；常规单品推荐时为空或未设置。 */
  recommendations?: Recommendation[]
}
