<script setup lang="ts">
import type { RelayedMessage } from '@shared/types'
import RelayedMessageLine from './RelayedMessageLine.vue'

/** 关切或任务写的原文，用来核对联络有没有说漏。外面那行已经写明是谁时不再写一遍 */
defineProps<{ messages: RelayedMessage[]; named?: boolean }>()
</script>

<template>
  <div class="relayed-texts">
    <template v-for="message in messages" :key="message.id">
      <RelayedMessageLine v-if="named" :messages="[message]" />
      <div class="relayed-texts__text">{{ message.text }}</div>
    </template>
  </div>
</template>

<style scoped>
.relayed-texts {
  min-width: 0;
  font-size: 12px;
  line-height: 1.8;
  color: var(--text-secondary);
}

.relayed-texts__text {
  padding: 2px 0 6px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
</style>
