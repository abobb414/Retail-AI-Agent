<template>
  <div v-if="cleanItems.length" :class="containerClass">
    <p class="section-heading ui-label mb-2 flex items-center gap-1.5">
      <span v-if="dotClass" class="h-1.5 w-1.5 shrink-0 rounded-full" :class="dotClass" aria-hidden="true" />
      <span>{{ title }}</span>
    </p>
    <ul class="space-y-1.5">
      <li v-for="item in cleanItems" :key="item" :class="[className, 'ui-meta leading-[1.6]']">
        {{ item }}
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
const props = withDefaults(defineProps<{
  title: string
  items?: string[]
  className?: string
  containerClass?: string
  dotClass?: string
}>(), {
  items: () => [],
  className: '',
  containerClass: '',
  dotClass: '',
})

const cleanItems = computed(() =>
  (props.items ?? []).map((item) => item?.trim()).filter(Boolean) as string[],
)
</script>

<style scoped>
.section-heading {
  color: rgba(100, 116, 139, 0.82);
  font-weight: 500;
  letter-spacing: 0.12em;
}
</style>
