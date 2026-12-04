<template>
  <article class="recommend-card overflow-hidden rounded-[26px]">
    <!--
      封面三种版式，按「有没有图 / 图是什么」分：
      1. photo ：真实商品图，铺满 + 裁切 + 底部压深色渐变，白字标题压在图上；
      2. logo  ：品牌官方标兜底。**不能铺满裁切** —— 方形标被 object-cover 裁掉两边很难看，
                也不能在浅色底上压白字。改成居中 contain + 下方深色文字；
      3. spec  ：后端标了 image_status=missing、或图加载失败、或压根没图时，
                走「品牌规格卡」：字标 + 品牌 + 品类 + 价格 + 最多 3 个已核实参数。
                这一档的目标是**零裂图**，而不是「找张图凑合」。
    -->
    <div
      class="recommend-cover relative overflow-hidden"
      :class="[photoMode ? 'h-56 sm:h-64' : 'h-44', logoMode ? 'recommend-cover--logo' : '', specMode ? 'recommend-cover--spec' : '']"
    >
      <img
        v-if="photoMode"
        :src="displayImage"
        :alt="recommendation.name"
        class="h-full w-full object-cover"
        loading="lazy"
        @error="handleImageError"
      >
      <div v-else-if="logoMode" class="flex h-full w-full flex-col items-center justify-center gap-2 px-6">
        <img
          :src="displayImage"
          :alt="`${recommendation.brand} 标识`"
          class="max-h-14 max-w-[55%] object-contain"
          loading="lazy"
          @error="handleImageError"
        >
        <p class="ui-label uppercase tracking-[0.22em] text-slate-400">{{ recommendation.category }}</p>
        <h3 class="line-clamp-2 text-center ui-title font-semibold text-slate-700">{{ recommendation.name }}</h3>
        <p class="ui-meta font-medium text-slate-500">{{ recommendation.price_range }}</p>
      </div>
      <!-- 品牌规格卡：没有可用商品图时唯一正确的降级，绝不显示裂图 -->
      <div v-else class="flex h-full w-full flex-col justify-between px-6 py-5">
        <div class="flex items-center gap-3">
          <span class="brand-monogram">{{ brandMonogram(recommendation.brand) }}</span>
          <div class="min-w-0">
            <p class="ui-label uppercase tracking-[0.22em] text-slate-400">品牌规格卡</p>
            <p class="truncate text-sm font-medium text-slate-600">{{ recommendation.brand }}</p>
          </div>
          <span
            v-if="recommendation.is_verified"
            class="ml-auto shrink-0 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-700"
          >参数已核实</span>
        </div>
        <div class="min-w-0">
          <h3 class="line-clamp-2 ui-title font-semibold text-slate-800">{{ recommendation.name }}</h3>
          <p class="mt-1 ui-meta font-medium text-slate-500">
            {{ recommendation.category }} · {{ recommendation.price_range }}
          </p>
          <div v-if="badges.length" class="mt-3 flex flex-wrap gap-1.5">
            <span v-for="badge in badges" :key="badge.key" class="spec-badge">{{ badge.value }}</span>
          </div>
        </div>
      </div>

      <div v-if="photoMode" class="cover-scrim absolute inset-0" />

      <div class="absolute left-5 top-4 flex flex-wrap gap-2">
        <span class="cover-tag-light ui-label rounded-full px-3 py-1 font-medium text-slate-700">{{ recommendation.category }}</span>
        <span
          class="ui-label rounded-full px-3 py-1 font-medium"
          :class="photoMode ? 'cover-tag-glass text-white/95' : 'bg-slate-900/5 text-slate-600'"
        >{{ recommendation.brand }}</span>
      </div>

      <div v-if="photoMode" class="absolute bottom-5 left-5 right-5">
        <p class="ui-label uppercase tracking-[0.22em] text-white/75">推荐单品</p>
        <h3 class="mt-1.5 text-[1.28rem] font-semibold leading-snug tracking-tight text-white sm:text-[1.4rem]">
          {{ recommendation.name }}
        </h3>
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <span class="text-[0.95rem] font-semibold tracking-wide text-white">{{ recommendation.price_range }}</span>
          <span
            v-if="recommendation.budget_tier"
            class="rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-medium text-white/85 backdrop-blur-sm"
          >{{ recommendation.budget_tier }}</span>
        </div>
        <!-- 参数徽章压在图上：最多 3 个，取自后端已核实参数 -->
        <div v-if="badges.length" class="mt-2.5 flex flex-wrap gap-1.5">
          <span
            v-for="badge in badges"
            :key="badge.key"
            class="cover-tag-glass rounded-full px-2.5 py-0.5 text-[11px] font-medium text-white/90"
          >{{ badge.value }}</span>
        </div>
      </div>
    </div>

    <div class="card-body space-y-4 px-5 py-5 text-slate-600">
      <!-- 1. 买手核心结论（主视觉锚点） -->
      <div v-if="summaryText" class="summary-box rounded-2xl px-4 py-3.5">
        <p class="section-heading ui-label mb-1.5 flex items-center gap-1.5 text-emerald-800/75">
          <span class="h-1.5 w-1.5 rounded-full bg-emerald-500/80" aria-hidden="true" />
          <span>为什么先看它</span>
        </p>
        <p class="ui-body text-slate-700">{{ summaryText }}</p>
      </div>

      <!-- 2. 规格细节 + 场景/偏好标签（紧凑胶囊流，有内容才渲染） -->
      <div v-if="parsedSpecs.length" class="space-y-2">
        <p class="section-heading ui-label">商品细节</p>
        <div class="flex flex-wrap gap-2">
          <div
            v-for="(spec, idx) in parsedSpecs"
            :key="`${spec.label}-${spec.value}-${idx}`"
            class="spec-pill ui-meta inline-flex items-baseline gap-1.5 rounded-xl px-3 py-1.5"
          >
            <span v-if="spec.label" class="text-slate-400">{{ spec.label }}</span>
            <span class="font-medium text-slate-700">{{ spec.value }}</span>
          </div>
        </div>
      </div>

      <ChipSection title="适用场景" :items="recommendation.scenarios" tone="slate" />
      <ChipSection title="你提到的点" :items="recommendation.matched_preferences" tone="emerald" />

      <!-- 3. 商品信息 & 购买前看什么（柔和内嵌分组面板，按内容动态一列/两列） -->
      <div
        v-if="hasProductInfo || hasPairingNote"
        class="info-panel grid rounded-2xl"
        :class="hasProductInfo && hasPairingNote ? 'divide-y divide-slate-200/60 sm:grid-cols-2 sm:divide-x sm:divide-y-0' : ''"
      >
        <div v-if="hasProductInfo" class="p-3.5 sm:p-4">
          <p class="section-heading ui-label mb-1.5">商品信息</p>
          <p v-if="materialsText" class="ui-meta leading-[1.65] text-slate-600">{{ materialsText }}</p>
          <p
            v-if="craftsmanshipText"
            class="ui-meta leading-[1.65]"
            :class="materialsText ? 'mt-1.5 text-slate-500' : 'text-slate-600'"
          >
            {{ craftsmanshipText }}
          </p>
        </div>
        <div v-if="hasPairingNote" class="p-3.5 sm:p-4">
          <p class="section-heading ui-label mb-1.5">购买前看什么</p>
          <p class="ui-meta leading-[1.65] text-slate-600">{{ pairingNoteText }}</p>
        </div>
      </div>

      <!-- 4. 为什么选这款 -->
      <ListSection
        title="为什么选这款"
        :items="recommendation.why_this"
        dot-class="bg-amber-400/85"
        class-name="reason-chip rounded-xl px-3 py-2 text-slate-700"
      />

      <!-- 5. 适合/慎选人群（两者都有时双栏对照，仅一项时铺满整行不留空洞） -->
      <div
        v-if="hasIdealFor || hasAvoidFor"
        class="grid gap-3"
        :class="hasIdealFor && hasAvoidFor ? 'sm:grid-cols-2' : ''"
      >
        <ListSection
          v-if="hasIdealFor"
          title="更适合哪些人"
          :items="recommendation.ideal_for"
          container-class="fit-panel fit-panel--good rounded-2xl p-3.5"
          dot-class="bg-emerald-500/80"
          class-name="fit-item fit-item--good"
        />
        <ListSection
          v-if="hasAvoidFor"
          title="先别急着买的人"
          :items="recommendation.avoid_for"
          container-class="fit-panel fit-panel--caution rounded-2xl p-3.5"
          dot-class="bg-rose-400/85"
          class-name="fit-item fit-item--caution"
        />
      </div>

      <!-- 6. 下一步怎么选（轻量化编辑注脚） -->
      <div v-if="whyNotOthersText" class="next-step-note pl-3">
        <p class="section-heading ui-label mb-1">下一步怎么选</p>
        <p class="ui-meta leading-[1.65] text-slate-500">{{ whyNotOthersText }}</p>
      </div>

      <!-- 7. 底部行动栏 -->
      <div v-if="recommendation.source_url" class="card-footer flex flex-wrap items-center justify-between gap-3 pt-3.5">
        <a
          :href="recommendation.source_url"
          target="_blank"
          rel="noreferrer"
          class="cta-button ui-meta inline-flex items-center gap-1.5 rounded-full px-4 py-2 font-medium text-emerald-800"
        >
          <span>查看官网</span>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
            aria-hidden="true"
          >
            <path d="M6 14L14 6" />
            <path d="M7.5 6H14V12.5" />
          </svg>
        </a>
        <span class="ui-label text-slate-400">
          {{ recommendation.is_verified ? `${recommendation.brand} · 官网信息已核实` : `${recommendation.brand} 官方页面` }}
        </span>
      </div>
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

const summaryText = computed(() => props.recommendation.consultant_summary?.trim() || '')
const materialsText = computed(() => props.recommendation.materials?.trim() || '')
const craftsmanshipText = computed(() => props.recommendation.craftsmanship?.trim() || '')
const pairingNoteText = computed(() => props.recommendation.pairing_note?.trim() || '')
const whyNotOthersText = computed(() => props.recommendation.why_not_others?.trim() || '')

const hasProductInfo = computed(() => Boolean(materialsText.value || craftsmanshipText.value))
const hasPairingNote = computed(() => Boolean(pairingNoteText.value))
const hasIdealFor = computed(() => (props.recommendation.ideal_for ?? []).some((item) => item?.trim()))
const hasAvoidFor = computed(() => (props.recommendation.avoid_for ?? []).some((item) => item?.trim()))

/** 把「尺寸：67×67×90cm」这类规格拆成键/值，渲染成精致参数胶囊；没有冒号则整段展示。 */
const parsedSpecs = computed(() => {
  return (props.recommendation.signature_specs ?? [])
    .map((raw) => raw?.trim())
    .filter(Boolean)
    .map((text) => {
      const match = (text as string).match(/^([^：:]{1,10})[：:]\s*(.+)$/)
      if (match) {
        return { label: match[1].trim(), value: match[2].trim() }
      }
      return { label: '', value: text as string }
    })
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
/** 版式一：真实商品图（铺满裁切）。 */
const photoMode = computed(() => imageMode.value === 'photo')
/** 版式二：品牌标兜底（居中等比）。 */
const logoMode = computed(() => imageMode.value === 'logo')
/** 版式三：品牌规格卡（零裂图）。 */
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
.recommend-card {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.96), rgba(252, 249, 244, 0.9));
  border: 1px solid rgba(255, 255, 255, 0.78);
  box-shadow:
    0 20px 48px rgba(100, 116, 139, 0.14),
    0 2px 8px rgba(100, 116, 139, 0.05),
    inset 0 1px 0 rgba(255, 255, 255, 0.9);
}

.recommend-cover {
  background: #dfe9e4;
}

.cover-scrim {
  background: linear-gradient(
    180deg,
    rgba(15, 23, 42, 0.06) 0%,
    rgba(15, 23, 42, 0.14) 38%,
    rgba(15, 23, 42, 0.62) 74%,
    rgba(15, 23, 42, 0.84) 100%
  );
}

.cover-tag-light {
  background: rgba(255, 255, 255, 0.86);
  backdrop-filter: blur(8px);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08);
}

.cover-tag-glass {
  background: rgba(15, 23, 42, 0.28);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(255, 255, 255, 0.18);
}

/*
 * 品牌标版式的底色：比商品图的 #dfe9e4 更浅更中性。
 * 官方标多为深色或彩色的方形图，压在偏绿的底上会显得脏，
 * 近白底更像「品牌铭牌」，也更接近我们自己品牌页的观感。
 */
.recommend-cover--logo {
  background: linear-gradient(135deg, #f7faf9, #eef3f6);
}

/*
 * 规格卡底色：极浅的中性渐变 + 一道细边框。
 * 目标观感是「参数铭牌」而不是「图加载失败的占位」——
 * 用户看到的应该是一张设计过的卡片，而不是一个缺图提示。
 */
.recommend-cover--spec {
  background: linear-gradient(135deg, #fbfcfe 0%, #eef3f8 55%, #e9f1ee 100%);
  border-bottom: 1px solid rgba(226, 232, 240, 0.7);
}

.brand-monogram {
  align-items: center;
  background: linear-gradient(150deg, #ffffff, #e7eef6);
  border: 1px solid rgba(203, 213, 225, 0.9);
  border-radius: 14px;
  color: #334155;
  display: inline-flex;
  font-size: 1.05rem;
  font-weight: 600;
  height: 2.6rem;
  justify-content: center;
  letter-spacing: 0.02em;
  width: 2.6rem;
}

.spec-badge {
  background: rgba(255, 255, 255, 0.85);
  border: 1px solid rgba(203, 213, 225, 0.75);
  border-radius: 9999px;
  color: #475569;
  font-size: 0.72rem;
  font-weight: 500;
  padding: 0.18rem 0.6rem;
}

.section-heading {
  color: rgba(100, 116, 139, 0.8);
  font-weight: 500;
  letter-spacing: 0.12em;
}

/* 买手核心结论：延续气泡的柔和薄荷圆润质感，去掉生硬绿框 */
.summary-box {
  background: linear-gradient(180deg, rgba(242, 253, 247, 0.92), rgba(229, 248, 238, 0.62));
  border: 1px solid rgba(255, 255, 255, 0.82);
  box-shadow:
    0 8px 20px rgba(126, 164, 148, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.88);
}

.spec-pill {
  background: rgba(255, 255, 255, 0.88);
  border: 1px solid rgba(226, 232, 240, 0.72);
  box-shadow: 0 2px 6px rgba(148, 163, 184, 0.06);
}

.info-panel {
  background: rgba(248, 250, 252, 0.72);
  border: 1px solid rgba(226, 232, 240, 0.58);
}

.reason-chip {
  background: rgba(255, 251, 235, 0.75);
  border: 1px solid rgba(253, 230, 138, 0.48);
}

.fit-panel {
  border: 1px solid rgba(255, 255, 255, 0.76);
}

.fit-panel--good {
  background: linear-gradient(180deg, rgba(238, 252, 244, 0.85), rgba(232, 249, 240, 0.55));
}

.fit-panel--caution {
  background: linear-gradient(180deg, rgba(255, 244, 246, 0.85), rgba(255, 241, 243, 0.55));
}

:deep(.fit-item) {
  padding-left: 0.85rem;
  position: relative;
}

:deep(.fit-item)::before {
  border-radius: 9999px;
  content: "";
  height: 5px;
  left: 0;
  position: absolute;
  top: 0.55em;
  width: 5px;
}

:deep(.fit-item--good) {
  color: #334155;
}

:deep(.fit-item--good)::before {
  background: rgba(16, 185, 129, 0.65);
}

:deep(.fit-item--caution) {
  color: #475569;
}

:deep(.fit-item--caution)::before {
  background: rgba(244, 63, 94, 0.55);
}

.next-step-note {
  border-left: 2px solid rgba(203, 213, 225, 0.7);
}

.card-footer {
  border-top: 1px solid rgba(226, 232, 240, 0.6);
}

.cta-button {
  background: linear-gradient(180deg, rgba(240, 252, 246, 0.96), rgba(217, 243, 229, 0.86));
  border: 1px solid rgba(255, 255, 255, 0.75);
  box-shadow:
    0 8px 20px rgba(126, 164, 148, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.88);
  letter-spacing: 0.08em;
  transition: transform 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}

.cta-button:hover {
  background: linear-gradient(180deg, rgba(232, 250, 241, 0.98), rgba(204, 238, 221, 0.92));
  box-shadow:
    0 10px 24px rgba(126, 164, 148, 0.2),
    inset 0 1px 0 rgba(255, 255, 255, 0.92);
  transform: translateY(-1px);
}

.cta-button:active {
  transform: translateY(0);
}
</style>
