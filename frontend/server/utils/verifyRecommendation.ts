/**
 * 输出「验钞机」（G7）
 *
 * 模型说的话可以信，模型给的**事实**一律不信。
 *
 * 这里的职责只有一个：模型说「推荐 sku_id = X」，我们就去 D1 按 X 取那一行，
 * 只有取到、且价格 > 0，才允许出卡片。卡片的名称、品牌、价格、链接、图片、参数徽章
 * 全部来自这一行 —— 模型输出里的对应字段一概丢弃（它甚至没有机会写这些字段）。
 *
 * 为什么回读失败时宁可 abstain 也不退回候选里那份数据：
 * 候选是几秒前查出来的快照，回读失败说明库/网络此刻有问题。
 * 用快照出一张「看起来对」的卡片，等于把不可用包装成可用 —— 那是更坏的失败模式。
 */

import type { CandidateItem, CatalogLookup, CatalogProduct } from './catalogClient'
import type { Recommendation } from '~/types/recommendation'

export type VerifyFailureReason =
  | 'empty_sku'
  | 'not_in_candidates'
  | 'catalog_unreachable'
  | 'not_in_catalog'
  | 'invalid_price'
  | 'budget_exceeded'

export type VerifyResult =
  | { ok: true; product: CatalogProduct; candidate: CandidateItem | null }
  | { ok: false; reason: VerifyFailureReason; detail?: string }

export interface VerifyInput {
  skuId: string | null
  /** 本轮检索结果里的合法 ID 集合（Worker 返回的 valid_ids）。 */
  validIds: string[]
  lookup: CatalogLookup | null
  candidates: CandidateItem[]
  budget?: number | null
}

export function verifySelection(input: VerifyInput): VerifyResult {
  const skuId = (input.skuId ?? '').trim()

  if (!skuId) {
    return { ok: false, reason: 'empty_sku' }
  }

  // 闸一：必须来自本轮候选。模型「记得」的型号不在此列。
  if (!input.validIds.includes(skuId)) {
    return { ok: false, reason: 'not_in_candidates', detail: skuId }
  }

  // 闸二：必须能回读到真实行。
  if (!input.lookup) {
    return { ok: false, reason: 'catalog_unreachable', detail: skuId }
  }

  const product = input.lookup.products.find((item) => item.sku_id === skuId)

  if (!product) {
    return { ok: false, reason: 'not_in_catalog', detail: skuId }
  }

  // 闸三：红线一。D1 里若真有 0 元行，也绝不放行。
  if (!(typeof product.price === 'number' && product.price > 0)) {
    return { ok: false, reason: 'invalid_price', detail: String(product.price) }
  }

  // 闸四：预算。模型可能忽略预算，这里用真实价格再卡一次。
  if (typeof input.budget === 'number' && input.budget > 0 && product.price > input.budget) {
    return { ok: false, reason: 'budget_exceeded', detail: `${product.price} > ${input.budget}` }
  }

  return {
    ok: true,
    product,
    candidate: input.candidates.find((item) => item.sku_id === skuId) ?? null,
  }
}

/**
 * 回填成前端卡片。
 *
 * 只做「字段搬运 + 空值兜底」，不做任何文案创作 —— 文案由模型写，
 * 但文案里的**事实**由这里的数据兜住。
 */
export function toRecommendation(product: CatalogProduct, candidate: CandidateItem | null, chatReply: string): Recommendation {
  const category = product.category || product.department || '商品'

  return {
    sku_id: product.sku_id,
    name: product.name,
    brand: product.brand,
    category,
    image: product.image,
    image_status: product.image_status,
    spec_badges: product.spec_badges ?? [],
    is_verified: product.is_verified,
    department: product.department,
    price: product.price,
    price_range: product.price_display || `¥${product.price}`,
    budget_tier: '',
    consultant_summary: chatReply,
    materials: '',
    craftsmanship: candidate?.highlight ?? '',
    pairing_note: product.is_verified
      ? '页面上的参数来自官方信息，下单前再核对一次库存与尺码/安装条件。'
      : '这款的部分参数暂未核实，下单前先到官网确认关键规格。',
    style_tags: [],
    room_tags: [],
    signature_specs: (product.spec_badges ?? []).map((badge) => `${badge.label}：${badge.value}`),
    matched_preferences: [],
    why_this: [],
    ideal_for: product.ideal_for ?? [],
    avoid_for: product.avoid_for ?? [],
    why_not_others: '',
    scenarios: [],
    source_url: product.url,
  }
}
