<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from 'lucide-vue-next'
import type { RelayedMessage } from '@shared/types'
import RelayedMessageLine from './RelayedMessageLine.vue'
import RelayedMessageTexts from './RelayedMessageTexts.vue'

/** 聊着的时候来的消息：一行来由，点开看原文 */
defineProps<{ messages: RelayedMessage[] }>()

const { t } = useI18n()
const open = ref(false)
</script>

<template>
  <div class="relayed-step">
    <button type="button" class="relayed-step__row" :aria-expanded="open" :title="t('ai.processFold.relayed.showOriginal')" @click="open = !open">
      <RelayedMessageLine :messages="messages" />
      <ChevronRight :size="13" class="relayed-step__chevron" :class="{ 'is-open': open }" />
    </button>
    <div v-if="open" class="relayed-step__body">
      <RelayedMessageTexts :messages="messages" :named="messages.length > 1" />
    </div>
  </div>
</template>

<style scoped>
.relayed-step {
  min-width: 0;
}

.relayed-step__row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: inherit;
  cursor: pointer;
}

.relayed-step__row:hover {
  color: var(--text-primary);
}

.relayed-step__row:focus-visible {
  outline: 1px solid var(--accent-primary);
  outline-offset: 2px;
  border-radius: 3px;
}

.relayed-step__chevron {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.relayed-step__chevron.is-open {
  transform: rotate(90deg);
}

.relayed-step__body {
  margin: 4px 0 2px 3px;
  padding-left: 11px;
  border-left: 1px solid rgba(127, 127, 127, 0.22);
}

@media (prefers-reduced-motion: reduce) {
  .relayed-step__chevron {
    transition: none;
  }
}
</style>
