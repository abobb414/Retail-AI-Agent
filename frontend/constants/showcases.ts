/**
 * 垂类样板间与首屏高光场景配置。
 *
 * 解决两个体验痛点：
 * 1. 让陌生用户一眼看清当前演示库的真实在售范围，避免拿跨品类冷门词盲测；
 * 2. 提供单垂类「样板间」视角（户外 / 数码 / 居家办公），直接显性化
 *    实时天气联动、预算硬筛、套装搭配等核心导购能力。
 */

export type ShowcaseId = 'all' | 'outdoor' | 'digital' | 'furniture'

export interface ShowcasePrompt {
  tag: string
  text: string
}

export interface ShowcasePreset {
  id: ShowcaseId
  label: string
  scopeNote: string
  welcomeMessage: string
  prompts: ShowcasePrompt[]
}

export const SHOWCASE_PRESETS: ShowcasePreset[] = [
  {
    id: 'all',
    label: '全店体验',
    scopeNote: '演示库覆盖户外服饰 · 数码外设 · 家具家居 · 日用个护（2,700+ 真实在售 SKU）',
    welcomeMessage:
      '欢迎来到灵感买手店。直接告诉我你的使用场景、预算或目的地天气——信息不够我只问一句，信息够了直接帮你锁定在售真实货号。',
    prompts: [
      { tag: '天气+套装', text: '下周去五台山徒步，帮我配一套防风保暖穿搭' },
      { tag: '预算硬筛', text: '预算 1500 以内降噪耳机，平时通勤用' },
      { tag: '场景锁款', text: '久坐写代码的办公椅，预算 1500 以内' },
    ],
  },
  {
    id: 'outdoor',
    label: '户外装备专场',
    scopeNote: '样板间 · 冲锋衣 / 羽绒抓绒 / 跑鞋 / 户外背包 · 支持目的地实时天气联动配装',
    welcomeMessage:
      '已切到「户外装备专场」。告诉我你要去哪、什么时候去、或者日常怎么穿，我会结合当地实时天气和在售参数帮你直接配装或锁款。',
    prompts: [
      { tag: '天气+套装', text: '下周去五台山徒步，帮我配一套防风保暖穿搭' },
      { tag: '人群+预算', text: '夏天通勤穿的男款透气半袖，预算 300 以内' },
      { tag: '跑步场景', text: '日常慢跑 5 公里，预算 800 以内缓震跑鞋' },
    ],
  },
  {
    id: 'digital',
    label: '数码效率专场',
    scopeNote: '样板间 · 耳机音箱 / 笔记本 / 平板 / 智能手表 · 按预算与生态精准筛选',
    welcomeMessage:
      '已切到「数码效率专场」。说清你的使用场景、设备生态和预算上限，我会按在售真实规格帮你筛出最贴合的一款，不甩参数表。',
    prompts: [
      { tag: '通勤降噪', text: '预算 1500 以内降噪耳机，平时通勤用' },
      { tag: '轻办公平板', text: '预算 6000 以内轻办公平板，平时记笔记看资料用' },
      { tag: '差旅轻薄', text: '经常出差用的轻薄办公本，续航要好' },
    ],
  },
  {
    id: 'furniture',
    label: '居家办公专场',
    scopeNote: '样板间 · 办公椅 / 书桌 / 沙发 / 保温杯与家居日用 · 实价在售货号直达',
    welcomeMessage:
      '已切到「居家办公专场」。告诉我房间大小、使用习惯和预算，我在店内在售家具与日用好物里直接帮你锁定合适的一款。',
    prompts: [
      { tag: '久坐工学', text: '久坐写代码的办公椅，预算 1500 以内' },
      { tag: '小户型', text: '小客厅双人沙发，布艺耐脏，预算 3000 以内' },
      { tag: '硬参数', text: '500ml 以上 304 不锈钢保温杯，冬天办公室用' },
    ],
  },
]

export function getShowcasePreset(id: ShowcaseId): ShowcasePreset {
  return SHOWCASE_PRESETS.find((item) => item.id === id) ?? SHOWCASE_PRESETS[0]
}
