<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RelayedMessage } from '@shared/types'

/** 关切或任务有话要说的一行来由。几条一起到时只写第一条的名字 */
const props = defineProps<{ messages: RelayedMessage[] }>()

const { t } = useI18n()

const label = computed(() => {
  const { source, name } = props.messages[0]
  const n = props.messages.length
  if (n > 1) return name ? t('ai.processFold.relayed.many', { name, n }) : t('ai.processFold.relayed.manyUnnamed', { n })
  return name ? t(`ai.processFold.relayed.${source}`, { name }) : t('ai.processFold.relayed.unnamed')
})
</script>

<template>
  <span class="relayed-line">
    <span class="relayed-line__dot" aria-hidden="true"></span>
    <span class="relayed-line__label" :title="label">{{ label }}</span>
  </span>
</template>

<style scoped>
.relayed-line {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.relayed-line__dot {
  flex-shrink: 0;
  align-self: center;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--brand-vital);
}

.relayed-line__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
