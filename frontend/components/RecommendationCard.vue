<template>
  <article class="rec-card">
    <!--
      封面三种版式，按「有没有图 / 图是什么」分：
      1. photo ：真实商品图，铺满 + 裁切 + 底部压深色渐变，白字标题压在图上；
      2. logo  ：品牌官方标兜底。**不能铺满裁切**，居中 contain + 下方深色文字；
      3. spec  ：image_status=missing / 加载失败 / 没图 → 「品牌规格卡」，目标是**零裂图**。
      价格不再压在图上，统一放到正文首行，三种版式的信息位置一致。
    -->
    <div
      class="rec-cover relative overflow-hidden"
      :class="[photoMode ? 'h-48 sm:h-52' : 'h-40', logoMode ? 'rec-cover--logo' : '', specMode ? 'rec-cover--spec' : '']"
    >
      <img
        v-if="photoMode"
        :src="displayImage"
        :alt="recommendation.name"
        class="h-full w-full object-cover"
        loading="lazy"
        @error="handleImageError"
      >
      <div v-else-if="logoMode" class="flex h-full w-full flex-col items-center justify-center gap-2 px-6 pt-6">
        <img
          :src="displayImage"
          :alt="`${recommendation.brand} 标识`"
          class="max-h-12 max-w-[50%] object-contain"
          loading="lazy"
          @error="handleImageError"
        >
        <h3 class="line-clamp-2 text-center text-[1rem] font-semibold leading-snug text-slate-800">{{ recommendation.name }}</h3>
      </div>
      <!-- 品牌规格卡：没有可用商品图时唯一正确的降级，绝不显示裂图 -->
      <div v-else class="flex h-full w-full flex-col justify-end px-5 pb-4 pt-12">
        <div class="flex items-center gap-3">
          <span class="brand-monogram">{{ brandMonogram(recommendation.brand) }}</span>
          <h3 class="line-clamp-2 min-w-0 text-[1rem] font-semibold leading-snug text-slate-800">{{ recommendation.name }}</h3>
        </div>
      </div>

      <div v-if="photoMode" class="cover-scrim absolute inset-0" />

      <!-- 左上：品类 · 品牌，单颗合并胶囊，避免两颗小胶囊挤在一起 -->
      <div class="absolute left-4 top-4">
        <span
          class="cover-chip"
          :class="photoMode ? 'cover-chip--glass' : 'cover-chip--plain'"
        >
          <span>{{ recommendation.category }}</span>
          <span class="cover-chip-sep" aria-hidden="true" />
          <span>{{ recommendation.brand }}</span>
        </span>
      </div>

      <div v-if="photoMode" class="absolute inset-x-4 bottom-3.5">
        <h3 class="cover-title line-clamp-2">{{ recommendation.name }}</h3>
      </div>
    </div>

    <div class="rec-body">
      <!-- 1. 价格行 + 主行动：最重要的「多少钱 / 去哪买」放在第一眼位置 -->
      <div class="flex items-center justify-between gap-3">
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span class="price-text">{{ recommendation.price_range }}</span>
          <span v-if="recommendation.budget_tier" class="meta-tag">{{ recommendation.budget_tier }}</span>
          <span v-if="recommendation.is_verified" class="meta-tag meta-tag--ok">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3 w-3" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
            已核实
          </span>
        </div>
        <a
          v-if="recommendation.source_url"
          :href="recommendation.source_url"
          target="_blank"
          rel="noreferrer"
          class="cta-pill ui-meta"
        >
          <span>查看官网</span>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="h-3.5 w-3.5" aria-hidden="true">
            <path d="M6 14L14 6" />
            <path d="M7.5 6H14V12.5" />
          </svg>
        </a>
      </div>

      <!-- 已核实参数：2–3 项均分铺排，仅 1 项时按内容自适应宽度不硬拉满行 -->
      <div
        v-if="specRows.length"
        class="spec-grid"
        :class="specRows.length >= 3 ? 'grid grid-cols-3' : specRows.length === 2 ? 'grid grid-cols-2' : 'flex flex-wrap'"
      >
        <div
          v-for="(spec, idx) in specRows"
          :key="`${spec.label}-${idx}`"
          class="spec-cell"
          :class="specRows.length === 1 ? 'spec-cell--single' : ''"
        >
          <p class="spec-label">{{ spec.label || '参数' }}</p>
          <p class="spec-value">{{ spec.value }}</p>
        </div>
      </div>

      <!-- 2. 买手点评：引用式排版，左侧细竖线，不再用大色块框住整段长文 -->
      <div v-if="summaryText" class="quote-block">
        <p class="section-title">买手点评</p>
        <p class="quote-text">{{ summaryText }}</p>
      </div>

      <!-- 3. 为什么选这款：编号列表 -->
      <div v-if="whyThis.length" class="space-y-2">
        <p class="section-title">为什么选这款</p>
        <ol class="space-y-1.5">
          <li v-for="(item, idx) in whyThis" :key="item" class="flex gap-2.5">
            <span class="reason-index">{{ String(idx + 1).padStart(2, '0') }}</span>
            <span class="body-text">{{ item }}</span>
          </li>
        </ol>
      </div>

      <!-- 4. 标签：场景 + 你提到的点，合并成一行标签流 -->
      <div v-if="scenarioTags.length || matchedTags.length" class="flex flex-wrap gap-1.5">
        <span v-for="tag in matchedTags" :key="`m-${tag}`" class="tag tag--match">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3 w-3" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
          {{ tag }}
        </span>
        <span v-for="tag in scenarioTags" :key="`s-${tag}`" class="tag">{{ tag }}</span>
      </div>

      <!-- 5. 适合 / 慎选：两侧都有才双栏，只有一侧铺满 -->
      <div
        v-if="idealFor.length || avoidFor.length"
        class="grid gap-2.5"
        :class="idealFor.length && avoidFor.length ? 'sm:grid-cols-2' : ''"
      >
        <div v-if="idealFor.length" class="fit-panel fit-panel--good">
          <p class="fit-title">
            <span class="fit-icon fit-icon--good">✓</span>
            更适合
          </p>
          <ul class="space-y-1">
            <li v-for="item in idealFor" :key="item" class="body-text">{{ item }}</li>
          </ul>
        </div>
        <div v-if="avoidFor.length" class="fit-panel fit-panel--caution">
          <p class="fit-title">
            <span class="fit-icon fit-icon--caution">!</span>
            先别急着买
          </p>
          <ul class="space-y-1">
            <li v-for="item in avoidFor" :key="item" class="body-text">{{ item }}</li>
          </ul>
        </div>
      </div>

      <!-- 6. 次要信息折叠：商品原文描述、购买须知、下一步建议，默认收起，卡片不再一屏装不下 -->
      <details v-if="hasMore" class="more-block group">
        <summary class="more-summary">
          <span>商品信息与购买须知</span>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" class="h-3.5 w-3.5 transition-transform duration-200 group-open:rotate-180" aria-hidden="true">
            <path d="M5 8l5 5 5-5" />
          </svg>
        </summary>
        <div class="space-y-3 pt-3">
          <div v-if="materialsText || craftsmanshipText">
            <p class="section-title mb-1">商品信息</p>
            <p v-if="materialsText" class="body-text">{{ materialsText }}</p>
            <p v-if="craftsmanshipText" class="body-text text-slate-500" :class="materialsText ? 'mt-1' : ''">{{ craftsmanshipText }}</p>
          </div>
          <div v-if="pairingNoteText">
            <p class="section-title mb-1">购买前看什么</p>
            <p class="body-text">{{ pairingNoteText }}</p>
          </div>
          <div v-if="whyNotOthersText">
            <p class="section-title mb-1">下一步怎么选</p>
            <p class="body-text">{{ whyNotOthersText }}</p>
          </div>
        </div>
      </details>
    </div>
  </article>
</template>

<script setup lang="ts">
import type { Recommendation } from '~/types/recommendation'
import { brandMonogram, normalizeBadges, resolveImageMode } from '~/utils/specBadges'

const props = defineProps<{
  recommendation: Recommendation
}>()

const imageFailed = ref(false)
const useProxyFallback = ref(false)

/**
 * 后端明确说「这款没有合格官图」时，**不再尝试加载**。
 * 已经知道是坏链还去请求，只会在控制台刷一串 404，并且用户会先看到一瞬裂图。
 */
const declaredMissing = computed(() => props.recommendation.image_status === 'missing')

/** 已核实参数徽章（最多 3 个，后端排序，前端只清洗）。 */
const badges = computed(() => normalizeBadges(props.recommendation.spec_badges))

function clean(list?: string[]) {
  return (list ?? []).map((item) => item?.trim()).filter(Boolean) as string[]
}

const summaryText = computed(() => props.recommendation.consultant_summary?.trim() || '')
const materialsText = computed(() => props.recommendation.materials?.trim() || '')
const craftsmanshipText = computed(() => props.recommendation.craftsmanship?.trim() || '')
const pairingNoteText = computed(() => props.recommendation.pairing_note?.trim() || '')
const whyNotOthersText = computed(() => props.recommendation.why_not_others?.trim() || '')

const whyThis = computed(() => clean(props.recommendation.why_this))
const idealFor = computed(() => clean(props.recommendation.ideal_for))
const avoidFor = computed(() => clean(props.recommendation.avoid_for))
const matchedTags = computed(() => clean(props.recommendation.matched_preferences).slice(0, 4))
const scenarioTags = computed(() => {
  const matched = new Set(matchedTags.value)
  return clean(props.recommendation.scenarios).filter((tag) => !matched.has(tag)).slice(0, 4)
})

const hasMore = computed(() => Boolean(
  materialsText.value || craftsmanshipText.value || pairingNoteText.value || whyNotOthersText.value,
))

/**
 * 参数格：优先用后端已核实徽章（有 label），没有再从 signature_specs 拆「键：值」。
 * 最多 3 格，一行排完。
 */
const specRows = computed(() => {
  const fromBadges = badges.value
    .filter((badge) => badge.value)
    .map((badge) => ({ label: badge.label?.trim() || '', value: badge.value.trim() }))
  if (fromBadges.length) {
    return fromBadges.slice(0, 3)
  }

  return clean(props.recommendation.signature_specs)
    .map((text) => {
      const match = text.match(/^([^：:]{1,8})[：:]\s*(.+)$/)
      return match ? { label: match[1].trim(), value: match[2].trim() } : { label: '', value: text }
    })
    .slice(0, 3)
})

function getProxyImage(image: string) {
  return `/api/image?url=${encodeURIComponent(image)}`
}

const displayImage = computed(() => {
  const image = props.recommendation.image
  if (!image || declaredMissing.value) {
    return ''
  }

  if (image.startsWith('/')) {
    return image
  }

  if (image.startsWith('https://') && !useProxyFallback.value) {
    return image
  }

  return getProxyImage(image)
})

/** 版式判定集中在纯函数里，便于单测与三端一致。 */
const imageMode = computed(() => resolveImageMode({
  image: props.recommendation.image,
  imageStatus: props.recommendation.image_status,
  imageKind: props.recommendation.image_kind,
  displaySrc: displayImage.value,
  failed: imageFailed.value,
}))
const photoMode = computed(() => imageMode.value === 'photo')
const logoMode = computed(() => imageMode.value === 'logo')
const specMode = computed(() => imageMode.value === 'spec')

function handleImageError() {
  if (props.recommendation.image?.startsWith('https://') && !useProxyFallback.value) {
    useProxyFallback.value = true
    return
  }

  imageFailed.value = true
}

watch(() => props.recommendation.image, () => {
  imageFailed.value = false
  useProxyFallback.value = false
})
</script>

<style scoped>
/* ── 卡片外壳：与气泡同一套「白釉」质感 ───────────────── */
.rec-card {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.97), rgba(252, 250, 246, 0.92));
  border: 1px solid rgba(255, 255, 255, 0.82);
  border-radius: 24px;
  box-shadow:
    0 18px 44px rgba(100, 116, 139, 0.13),
    0 2px 6px rgba(100, 116, 139, 0.05),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  overflow: hidden;
}

/* ── 封面 ─────────────────────────────────────────────── */
.rec-cover {
  background: #e3ebe7;
}

.rec-cover--logo {
  background: linear-gradient(135deg, #f8fbfa, #eef3f6);
}

.rec-cover--spec {
  background: linear-gradient(135deg, #fbfcfe 0%, #eef3f8 55%, #e9f1ee 100%);
}

.cover-scrim {
  background: linear-gradient(
    180deg,
    rgba(15, 23, 42, 0.1) 0%,
    rgba(15, 23, 42, 0) 30%,
    rgba(15, 23, 42, 0.18) 55%,
    rgba(15, 23, 42, 0.72) 100%
  );
}

.cover-chip {
  align-items: center;
  border-radius: 9999px;
  display: inline-flex;
  font-size: 0.6875rem;
  font-weight: 500;
  gap: 0.45rem;
  height: 1.5rem;
  letter-spacing: 0.02em;
  padding: 0 0.65rem;
}

.cover-chip--glass {
  backdrop-filter: blur(10px);
  background: rgba(255, 255, 255, 0.82);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.1);
  color: #334155;
}

.cover-chip--plain {
  background: rgba(255, 255, 255, 0.85);
  border: 1px solid rgba(226, 232, 240, 0.8);
  color: #475569;
}

.cover-chip-sep {
  background: currentColor;
  border-radius: 9999px;
  height: 3px;
  opacity: 0.45;
  width: 3px;
}

.cover-title {
  color: #fff;
  font-size: 1.0625rem;
  font-weight: 600;
  letter-spacing: -0.005em;
  line-height: 1.4;
  text-shadow: 0 1px 12px rgba(15, 23, 42, 0.35);
}

.brand-monogram {
  align-items: center;
  background: linear-gradient(150deg, #ffffff, #e7eef6);
  border: 1px solid rgba(203, 213, 225, 0.9);
  border-radius: 12px;
  color: #334155;
  display: inline-flex;
  flex: none;
  font-size: 1rem;
  font-weight: 600;
  height: 2.5rem;
  justify-content: center;
  width: 2.5rem;
}

/* ── 正文 ─────────────────────────────────────────────── */
.rec-body {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding: 1rem 1.125rem 1.125rem;
}

.price-text {
  color: #0f172a;
  font-size: 1.25rem;
  font-variant-numeric: tabular-nums;
  font-weight: 650;
  letter-spacing: -0.01em;
  line-height: 1.2;
}

.meta-tag {
  align-items: center;
  background: rgba(241, 245, 249, 0.9);
  border-radius: 9999px;
  color: #64748b;
  display: inline-flex;
  font-size: 0.6875rem;
  font-weight: 500;
  gap: 0.2rem;
  height: 1.375rem;
  padding: 0 0.5rem;
}

.meta-tag--ok {
  background: rgba(236, 253, 245, 0.95);
  color: #047857;
}

/* 主行动：与页面所有胶囊同高 36px，无外白边 */
.cta-pill {
  align-items: center;
  background: linear-gradient(180deg, rgba(242, 253, 247, 0.98), rgba(214, 242, 227, 0.92));
  border: 0;
  border-radius: 9999px;
  box-shadow:
    0 8px 18px rgba(126, 164, 148, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.72);
  color: #1f5140;
  display: inline-flex;
  flex: none;
  font-weight: 500;
  gap: 0.3rem;
  height: 2.25rem;
  padding: 0 0.95rem;
  transition: transform 0.18s ease, box-shadow 0.18s ease;
}

.cta-pill:hover {
  box-shadow:
    0 10px 22px rgba(126, 164, 148, 0.24),
    inset 0 1px 0 rgba(255, 255, 255, 0.82);
  transform: translateY(-1px);
}

/* 参数格：与气泡同款暖白釉面微立体小卡，去掉冷灰边框和表格竖线 */
.spec-grid {
  gap: 0.5rem;
}

.spec-cell {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.94), rgba(249, 246, 240, 0.72));
  border: 1px solid rgba(255, 255, 255, 0.85);
  border-radius: 14px;
  box-shadow:
    0 8px 18px rgba(130, 145, 160, 0.14),
    0 1px 3px rgba(130, 145, 160, 0.06),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  min-width: 0;
  padding: 0.55rem 0.8rem;
}

.spec-cell--single {
  max-width: 100%;
  min-width: 7.5rem;
}

.spec-label {
  color: rgba(115, 126, 140, 0.82);
  font-size: 0.6875rem;
  line-height: 1.4;
}

.spec-value {
  color: #1e293b;
  font-size: 0.8125rem;
  font-weight: 600;
  line-height: 1.45;
  margin-top: 0.1rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.section-title {
  color: #94a3b8;
  font-size: 0.6875rem;
  font-weight: 500;
  letter-spacing: 0.1em;
  line-height: 1.4;
}

.body-text {
  color: #475569;
  font-size: 0.8125rem;
  line-height: 1.7;
}

/* 买手点评：引用式 */
.quote-block {
  border-left: 2px solid rgba(16, 185, 129, 0.45);
  padding: 0.1rem 0 0.1rem 0.85rem;
}

.quote-block .section-title {
  color: rgba(4, 120, 87, 0.7);
  margin-bottom: 0.3rem;
}

.quote-text {
  color: #334155;
  font-size: 0.875rem;
  line-height: 1.75;
}

.reason-index {
  color: #10b981;
  flex: none;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  line-height: 1.85;
  width: 1.25rem;
}

/* 标签流 */
.tag {
  align-items: center;
  background: rgba(248, 250, 252, 0.95);
  border: 1px solid rgba(226, 232, 240, 0.75);
  border-radius: 9999px;
  color: #64748b;
  display: inline-flex;
  font-size: 0.75rem;
  font-weight: 500;
  gap: 0.25rem;
  height: 1.625rem;
  padding: 0 0.6rem;
}

.tag--match {
  background: rgba(236, 253, 245, 0.9);
  border-color: rgba(167, 243, 208, 0.6);
  color: #047857;
}

/* 适合 / 慎选 */
.fit-panel {
  border-radius: 14px;
  padding: 0.7rem 0.85rem 0.75rem;
}

.fit-panel--good {
  background: linear-gradient(180deg, rgba(240, 253, 246, 0.95), rgba(236, 252, 243, 0.6));
}

.fit-panel--caution {
  background: linear-gradient(180deg, rgba(255, 246, 247, 0.95), rgba(255, 243, 245, 0.6));
}

.fit-title {
  align-items: center;
  color: #475569;
  display: flex;
  font-size: 0.75rem;
  font-weight: 600;
  gap: 0.4rem;
  margin-bottom: 0.35rem;
}

.fit-icon {
  align-items: center;
  border-radius: 9999px;
  color: #fff;
  display: inline-flex;
  font-size: 0.625rem;
  font-weight: 700;
  height: 1rem;
  justify-content: center;
  width: 1rem;
}

.fit-icon--good {
  background: #34d399;
}

.fit-icon--caution {
  background: #fb7185;
}

/* 折叠区 */
.more-block {
  border-top: 1px solid rgba(226, 232, 240, 0.7);
  padding-top: 0.75rem;
}

.more-summary {
  align-items: center;
  color: #64748b;
  cursor: pointer;
  display: flex;
  font-size: 0.75rem;
  font-weight: 500;
  justify-content: space-between;
  list-style: none;
  user-select: none;
}

.more-summary::-webkit-details-marker {
  display: none;
}

.more-summary:hover {
  color: #334155;
}
</style>
