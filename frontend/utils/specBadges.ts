/**
 * 卡片参数徽章的客户端格式化。
 *
 * 真正的「哪个参数更重要」由后端 worker/specSchemas.ts 决定（它有品类知识），
 * 前端这里只做三件事：清洗脏数据、去重、封顶 3 个。
 *
 * 为什么前端不自己挑：同一个商品在列表页/详情页/分享卡上必须显示同一组参数，
 * 一旦前端各挑各的，用户会看到互相矛盾的「核心参数」。
 */

export interface SpecBadgeLike {
  key: string
  label: string
  value: string
}

const MAX_BADGES = 3

export function normalizeBadges(raw: unknown, limit = MAX_BADGES): SpecBadgeLike[] {
  if (!Array.isArray(raw)) {
    return []
  }

  const seen = new Set<string>()
  const badges: SpecBadgeLike[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue

    const record = item as Record<string, unknown>
    const value = typeof record.value === 'string' ? record.value.trim() : ''

    if (!value) continue

    // 同一个值出现两次（比如「防风」既是防护又是卖点）只留一个，
    // 卡片上出现两枚一模一样的徽章非常业余。
    const dedupeKey = value.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    badges.push({
      key: typeof record.key === 'string' && record.key.trim() ? record.key.trim() : value,
      label: typeof record.label === 'string' ? record.label.trim() : '',
      value,
    })

    if (badges.length >= limit) break
  }

  return badges
}

/**
 * 品牌字标：给「无图降级」用的品牌铭牌。
 *
 * 不用 favicon/远程 logo 是有意的：那正是我们在 R2 化里要消灭的「不可控外链」。
 * 一个排版干净的字母标 + 品牌名，比一张随时可能 403 的图更可靠，也更像规格卡。
 */
export function brandMonogram(brand: string): string {
  const text = (brand ?? '').trim()

  if (!text) {
    return '★'
  }

  // 中文品牌取首字（「全友」→「全」），拉丁品牌取首字母大写（「adidas」→「A」）。
  const first = [...text][0]
  return /[a-z]/i.test(first) ? first.toUpperCase() : first
}

export type ImageMode = 'photo' | 'logo' | 'spec'

export interface ImageModeInput {
  image?: string
  imageStatus?: string
  imageKind?: string
  /** 代理地址（已被上游计算出可用的 src） */
  displaySrc?: string
  /** <img> 已经触发过 error */
  failed?: boolean
}

/**
 * 封面版式判定。
 *
 * 抽成纯函数是为了能被单测覆盖 —— 这段逻辑出错的直接后果就是用户看到裂图，
 * 而裂图在浏览器里几乎没法用集成测试稳定复现（取决于网络与 CDN）。
 *
 * 判定顺序（先后不能换）：
 *   1. 后端声明 missing → 直接 spec，**连请求都不发**；
 *   2. 没有可用 src 或已经加载失败 → spec；
 *   3. 有图 + image_kind=logo → logo 版式；
 *   4. 其余 → photo。
 */
export function resolveImageMode(input: ImageModeInput): ImageMode {
  if (input.imageStatus === 'missing') {
    return 'spec'
  }

  if (!input.displaySrc || input.failed) {
    return 'spec'
  }

  return input.imageKind === 'logo' ? 'logo' : 'photo'
}
