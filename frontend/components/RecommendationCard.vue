<template>
  <div class="recommend-card overflow-hidden rounded-[24px] border border-white/50 shadow-[0_18px_46px_rgba(87,94,119,0.18)]">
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
      <div v-if="photoMode" class="absolute inset-0 bg-gradient-to-t from-slate-950/80 via-slate-900/30 to-transparent" />
      <div class="absolute left-5 top-5 flex flex-wrap gap-2">
        <span class="rounded-full bg-white/80 px-3 py-1 ui-label font-medium text-slate-700">{{ recommendation.category }}</span>
        <span
          class="rounded-full px-3 py-1 ui-label font-medium"
          :class="photoMode ? 'bg-black/20 text-white backdrop-blur' : 'bg-slate-900/5 text-slate-600'"
        >{{ recommendation.brand }}</span>
      </div>
      <div v-if="photoMode" class="absolute bottom-5 left-5 right-5">
        <p class="ui-label uppercase tracking-[0.22em] text-white/70">推荐单品</p>
        <h3 class="ui-display mt-2 font-semibold text-white">{{ recommendation.name }}</h3>
        <div class="mt-2 flex flex-wrap gap-2 ui-meta font-medium text-white/80">
          <span>{{ recommendation.price_range }}</span>
          <template v-if="recommendation.budget_tier">
            <span>·</span>
            <span>{{ recommendation.budget_tier }}</span>
          </template>
        </div>
        <!-- 参数徽章压在图上：最多 3 个，取自后端已核实参数 -->
        <div v-if="badges.length" class="mt-2 flex flex-wrap gap-1.5">
          <span
            v-for="badge in badges"
            :key="badge.key"
            class="rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium text-white/90 backdrop-blur"
          >{{ badge.value }}</span>
        </div>
      </div>
    </div>

    <div class="ui-body space-y-5 px-5 py-5 font-normal text-slate-600">
      <div class="summary-box rounded-2xl p-4">
        <p class="ui-label mb-2 uppercase tracking-[0.2em] text-emerald-800/60">为什么先看它</p>
        <p>{{ recommendation.consultant_summary }}</p>
      </div>

      <div class="grid gap-4 sm:grid-cols-2">
        <div>
          <p class="ui-label mb-1 uppercase tracking-[0.18em] text-slate-400">商品信息</p>
          <p v-if="recommendation.materials">{{ recommendation.materials }}</p>
          <p :class="recommendation.materials ? 'mt-2 text-slate-500' : ''">{{ recommendation.craftsmanship }}</p>
        </div>
        <div>
          <p class="ui-label mb-1 uppercase tracking-[0.18em] text-slate-400">购买前看什么</p>
          <p>{{ recommendation.pairing_note }}</p>
        </div>
      </div>

      <ChipSection title="适用场景" :items="recommendation.scenarios" tone="slate" />
      <ListSection title="商品细节" :items="recommendation.signature_specs" class-name="spec-chip rounded-2xl px-3 py-2" />
      <ChipSection title="你提到的点" :items="recommendation.matched_preferences" tone="emerald" />
      <ListSection title="为什么选这款" :items="recommendation.why_this" class-name="reason-chip rounded-2xl px-3 py-2" />

      <div class="grid gap-4 sm:grid-cols-2">
        <ListSection title="更适合哪些人" :items="recommendation.ideal_for" class-name="rounded-2xl bg-emerald-50/70 px-3 py-2" />
        <ListSection title="先别急着买的人" :items="recommendation.avoid_for" class-name="rounded-2xl bg-rose-50/70 px-3 py-2" />
      </div>

      <div>
        <p class="ui-label mb-1 uppercase tracking-[0.18em] text-slate-400">下一步怎么选</p>
        <p>{{ recommendation.why_not_others }}</p>
      </div>

      <div v-if="recommendation.source_url" class="pt-1">
        <a
          :href="recommendation.source_url"
          target="_blank"
          rel="noreferrer"
          class="inline-flex items-center rounded-full border border-emerald-200/90 bg-emerald-50 px-4 py-2 ui-meta font-medium tracking-[0.18em] text-emerald-700 transition hover:border-emerald-300 hover:bg-emerald-100"
        >
          查看官网
        </a>
      </div>
    </div>
  </div>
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
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.92), rgba(255, 252, 247, 0.82));
}

.recommend-cover {
  background: #dfe9e4;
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

.summary-box {
  background: linear-gradient(180deg, rgba(236, 253, 245, 0.78), rgba(255, 255, 255, 0.62));
  border: 1px solid rgba(167, 243, 208, 0.55);
}

.spec-chip {
  background: rgba(248, 250, 252, 0.8);
  border: 1px solid rgba(226, 232, 240, 0.82);
}

.reason-chip {
  background: rgba(255, 251, 235, 0.78);
  border: 1px solid rgba(253, 230, 138, 0.55);
}
</style>
