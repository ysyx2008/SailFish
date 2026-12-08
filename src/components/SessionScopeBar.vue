<script setup lang="ts">
/**
 * 这场对话的操作范围条（@ 锁定）：列出锁定的机器、目录与本机状态。
 * 条目可单个移除，本机可移出/放回，整场可一键解除锁定。
 * 只做展示与增删，真正的拦截在主进程工具层。
 */
import { X, Lock, LockOpen } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { normalizeSessionScope, type SessionScope, type SessionScopeHost } from '@sailfish/shared-types'

const props = defineProps<{
  scope: SessionScope
}>()

const emit = defineEmits<{
  (e: 'update', scope: SessionScope | undefined): void
}>()

const { t } = useI18n()

/**
 * 主机 chip 文案：名称 + 地址（user@host:port，与 @ 锁定时核对的地址同口径），
 * 让用户一眼看清锁的到底是哪台。名称缺省时 normalize 已回填为地址本身，
 * 那种情况只显示地址一份，不重复。
 */
function hostLabel(h: SessionScopeHost): string {
  return h.name === h.address ? h.address : `${h.name} · ${h.address}`
}

function removeHost(id: string): void {
  emit('update', normalizeSessionScope({
    ...props.scope,
    hosts: props.scope.hosts.filter(h => h.id !== id)
  }))
}

function removeDir(dir: string): void {
  emit('update', normalizeSessionScope({
    ...props.scope,
    directories: props.scope.directories.filter(d => d !== dir)
  }))
}

function toggleLocal(): void {
  emit('update', normalizeSessionScope({
    ...props.scope,
    localAllowed: props.scope.localAllowed === false ? true : false
  }))
}

function clearAll(): void {
  emit('update', undefined)
}
</script>

<template>
  <div class="session-scope-bar" :aria-label="t('ai.scopeTitle')">
    <Lock :size="12" :stroke-width="1.75" class="session-scope-lock" />
    <span class="session-scope-title">{{ t('ai.scopeTitle') }}</span>
    <span
      v-for="h in scope.hosts"
      :key="`host:${h.id}`"
      class="session-scope-chip"
      :title="hostLabel(h)"
    >
      <span class="session-scope-chip-label">🖥️ {{ hostLabel(h) }}</span>
      <button
        type="button"
        class="session-scope-chip-remove"
        :title="t('ai.scopeRemoveHost')"
        @click="removeHost(h.id)"
      >
        <X :size="11" />
      </button>
    </span>
    <span
      v-for="d in scope.directories"
      :key="`dir:${d}`"
      class="session-scope-chip"
      :title="d"
    >
      <span class="session-scope-chip-label">📁 {{ d }}</span>
      <button
        type="button"
        class="session-scope-chip-remove"
        :title="t('ai.scopeRemoveDir')"
        @click="removeDir(d)"
      >
        <X :size="11" />
      </button>
    </span>
    <span
      class="session-scope-chip"
      :class="{ 'is-out': scope.localAllowed === false }"
    >
      <span class="session-scope-chip-label">
        💻 {{ scope.localAllowed === false ? t('ai.scopeLocalOut') : t('ai.scopeLocal') }}
      </span>
      <button
        type="button"
        class="session-scope-chip-remove"
        :title="scope.localAllowed === false ? t('ai.scopeRestoreLocal') : t('ai.scopeRemoveLocal')"
        @click="toggleLocal"
      >
        <X v-if="scope.localAllowed !== false" :size="11" />
        <span v-else class="session-scope-restore">+</span>
      </button>
    </span>
    <button type="button" class="session-scope-clear" :title="t('ai.scopeClear')" @click="clearAll">
      <LockOpen :size="11" />
      {{ t('ai.scopeClear') }}
    </button>
  </div>
</template>

<style scoped>
.session-scope-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  padding: 1px 2px 7px;
}

.session-scope-lock {
  color: var(--text-secondary);
  flex-shrink: 0;
}

.session-scope-title {
  font-size: var(--fs-meta);
  color: var(--text-secondary);
  flex-shrink: 0;
}

.session-scope-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 4px;
  max-width: 16rem;
  padding: 2px 7px 2px 5px;
  border-radius: var(--radius-sm);
  background: var(--bg-hover);
  font-size: var(--fs-meta);
  color: var(--text-secondary);
}

.session-scope-chip.is-out {
  opacity: 0.65;
  text-decoration: line-through;
}

.session-scope-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-scope-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}

.session-scope-chip-remove:hover {
  color: var(--text-primary);
}

.session-scope-restore {
  font-size: 13px;
  line-height: 1;
  padding: 0 1px;
}

.session-scope-clear {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-meta);
  cursor: pointer;
  padding: 2px 4px;
  flex-shrink: 0;
}

.session-scope-clear:hover {
  color: var(--text-primary);
}
</style>
