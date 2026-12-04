<template>
  <div v-if="cleanItems.length">
    <p class="section-heading ui-label mb-2">{{ title }}</p>
    <div class="flex flex-wrap gap-1.5">
      <span
        v-for="item in cleanItems"
        :key="item"
        class="chip-pill ui-meta rounded-full px-3 py-1"
        :class="tone === 'emerald' ? 'chip-pill--emerald' : 'chip-pill--slate'"
      >
        {{ item }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
const props = withDefaults(defineProps<{
  title: string
  items?: string[]
  tone?: 'slate' | 'emerald'
}>(), {
  items: () => [],
  tone: 'slate',
})

const cleanItems = computed(() =>
  (props.items ?? []).map((item) => item?.trim()).filter(Boolean) as string[],
)
</script>

<style scoped>
.section-heading {
  color: rgba(100, 116, 139, 0.78);
  font-weight: 500;
  letter-spacing: 0.12em;
}

.chip-pill {
  border: 1px solid transparent;
  font-weight: 500;
  line-height: 1.4;
}

.chip-pill--slate {
  background: rgba(248, 250, 252, 0.9);
  border-color: rgba(226, 232, 240, 0.7);
  color: #475569;
}

.chip-pill--emerald {
  background: rgba(236, 253, 245, 0.85);
  border-color: rgba(167, 243, 208, 0.55);
  color: #047857;
}
</style>
