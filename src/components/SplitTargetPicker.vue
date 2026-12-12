<script setup lang="ts">
/**
 * 分屏目标选择器
 *
 * 让用户在分屏前选择两件事：
 *   1. 方向：左右 / 上下
 *   2. 新窗格的连接目标：本地终端 / 已配置的某个 SSH 会话
 *
 * 默认值由调用方通过 props 控制（右键菜单的"水平分屏"/"垂直分屏"快捷项不会
 * 弹出此对话框，只有"分屏并连接到..."才会进来）。
 */
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useConfigStore, type SshSession } from '../stores/config'
import type { SplitTarget } from '../stores/terminal'
import {
  filterSessionsByQuery,
  rankSessionsByQuery,
  splitHighlightSegments
} from '../utils/host-search'

const { t } = useI18n()
const configStore = useConfigStore()

const props = defineProps<{
  visible: boolean
  defaultDirection?: 'horizontal' | 'vertical'
}>()

const emit = defineEmits<{
  cancel: []
  confirm: [direction: 'horizontal' | 'vertical', target: SplitTarget]
}>()

const direction = ref<'horizontal' | 'vertical'>(props.defaultDirection || 'horizontal')
const selectedKind = ref<'local' | 'ssh'>('local')
const selectedSessionId = ref<string>('')
const searchText = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)

// 每次打开都重置默认方向（从右键菜单携带），并清空上次的搜索词
watch(() => [props.visible, props.defaultDirection], ([visible, dir]) => {
  if (visible) {
    direction.value = (dir as 'horizontal' | 'vertical') || 'horizontal'
    searchText.value = ''
    // 默认选中第一个 SSH 会话（如果存在）让用户少点一次
    if (sessions.value.length > 0 && !selectedSessionId.value) {
      selectedSessionId.value = sessions.value[0].id
    }
    void nextTick(() => searchInputRef.value?.focus())
  }
})

const sessions = computed<SshSession[]>(() => configStore.sshSessions || [])

// 与远程连接窗口共用同一套匹配口径：名称/主机/用户名/端口子串匹配，
// 输入 IP 前缀（如 10.0.10.）即可过滤出同网段主机
const filteredSessions = computed<SshSession[]>(() =>
  filterSessionsByQuery(sessions.value, searchText.value)
)

const sessionsByGroup = computed(() => {
  const groups = new Map<string, SshSession[]>()
  for (const s of filteredSessions.value) {
    const groupKey = s.groupId || s.group || ''
    if (!groups.has(groupKey)) groups.set(groupKey, [])
    groups.get(groupKey)!.push(s)
  }
  // 分组只保留还有命中的；组内按命中程度排序（主机前缀命中优先）
  return Array.from(groups.entries()).map(
    ([groupKey, groupSessions]) =>
      [groupKey, rankSessionsByQuery(groupSessions, searchText.value)] as [string, SshSession[]]
  )
})

// 与界面实际渲染顺序一致的可见 SSH 会话列表（保留分组，组内已按命中程度排序）
const orderedVisibleSessions = computed<SshSession[]>(() =>
  sessionsByGroup.value.flatMap(([, groupSessions]) => groupSessions)
)

// 输入搜索词即表明用户在找 SSH 主机：切到 SSH 并选中排序第一项，
// 避免敲完 IP 按回车却误连到本地终端；无命中时由 canConfirm 拦截。
watch(searchText, (query) => {
  if (!query.trim()) return
  selectedKind.value = 'ssh'
  selectedSessionId.value = orderedVisibleSessions.value[0]?.id ?? ''
})

// 过滤结果变化且当前选中会话已不可见时，自动改选展示顺序里的第一条
watch(orderedVisibleSessions, (list) => {
  if (list.length > 0 && !list.some(s => s.id === selectedSessionId.value)) {
    selectedSessionId.value = list[0].id
  }
})

const canConfirm = computed(() => {
  if (selectedKind.value === 'local') return true
  // SSH 目标必须是当前过滤结果里可见的会话，避免确认一个已被过滤掉的会话
  return orderedVisibleSessions.value.some(s => s.id === selectedSessionId.value)
})

const highlightSegments = (text: string) => splitHighlightSegments(text, searchText.value)

function handleConfirm() {
  if (!canConfirm.value) return
  const target: SplitTarget = selectedKind.value === 'local'
    ? { kind: 'local' }
    : { kind: 'ssh', sessionId: selectedSessionId.value }
  emit('confirm', direction.value, target)
}

function handleCancel() {
  emit('cancel')
}

function handleKey(e: KeyboardEvent) {
  if (!props.visible) return
  // 输入法组词期间的回车/Esc 留给输入法，不误触发确认或关闭
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape') {
    e.preventDefault()
    handleCancel()
  } else if (e.key === 'Enter' && canConfirm.value) {
    e.preventDefault()
    handleConfirm()
  }
}

onMounted(() => window.addEventListener('keydown', handleKey))
onUnmounted(() => window.removeEventListener('keydown', handleKey))
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="picker-overlay" @click.self="handleCancel">
      <div class="picker-dialog">
        <div class="picker-header">{{ t('terminal.split.target.title') }}</div>

        <div class="picker-section">
          <div class="picker-label">{{ t('terminal.split.target.directionLabel') }}</div>
          <div class="picker-tabs">
            <button
              class="picker-tab"
              :class="{ active: direction === 'horizontal' }"
              @click="direction = 'horizontal'"
            >
              ▬ {{ t('terminal.split.target.directionHorizontal') }}
            </button>
            <button
              class="picker-tab"
              :class="{ active: direction === 'vertical' }"
              @click="direction = 'vertical'"
            >
              ▮ {{ t('terminal.split.target.directionVertical') }}
            </button>
          </div>
        </div>

        <div class="picker-section">
          <div class="picker-label">{{ t('terminal.split.target.targetLabel') }}</div>
          <input
            v-if="sessions.length > 0"
            ref="searchInputRef"
            v-model="searchText"
            type="text"
            class="picker-search-input"
            :placeholder="t('terminal.split.target.searchPlaceholder')"
          >
          <div class="picker-target-list">
            <button
              class="picker-target-item"
              :class="{ active: selectedKind === 'local' }"
              @click="selectedKind = 'local'"
              @dblclick="selectedKind = 'local'; handleConfirm()"
            >
              <span class="target-icon">💻</span>
              <span class="target-name">{{ t('terminal.split.target.local') }}</span>
            </button>

            <div v-if="filteredSessions.length > 0" class="picker-section-divider">
              {{ t('terminal.split.target.sshSection') }}
            </div>

            <template v-for="[groupKey, groupSessions] in sessionsByGroup" :key="groupKey || '__nogroup__'">
              <div v-if="groupKey" class="picker-group-label">{{ groupKey }}</div>
              <button
                v-for="session in groupSessions"
                :key="session.id"
                class="picker-target-item"
                :class="{ active: selectedKind === 'ssh' && selectedSessionId === session.id }"
                @click="selectedKind = 'ssh'; selectedSessionId = session.id"
                @dblclick="selectedKind = 'ssh'; selectedSessionId = session.id; handleConfirm()"
              >
                <span class="target-icon">🌐</span>
                <span class="target-name"><template v-for="(seg, i) in highlightSegments(session.name)" :key="i"><mark v-if="seg.matched" class="hl">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template></span>
                <span class="target-meta"><template v-for="(seg, i) in highlightSegments(session.username)" :key="`u${i}`"><mark v-if="seg.matched" class="hl">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template>@<template v-for="(seg, i) in highlightSegments(session.host)" :key="`h${i}`"><mark v-if="seg.matched" class="hl">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template><template v-if="session.port !== 22">:<template v-for="(seg, i) in highlightSegments(String(session.port))" :key="`p${i}`"><mark v-if="seg.matched" class="hl">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template></template></span>
              </button>
            </template>

            <div v-if="sessions.length === 0" class="picker-empty">
              {{ t('terminal.split.target.noSessions') }}
            </div>
            <div v-else-if="filteredSessions.length === 0" class="picker-empty">
              {{ t('terminal.split.target.noMatches') }}
            </div>
          </div>
        </div>

        <div class="picker-footer">
          <button class="picker-btn picker-btn-cancel" @click="handleCancel">{{ t('terminal.split.target.cancel') }}</button>
          <button class="picker-btn picker-btn-confirm" :disabled="!canConfirm" @click="handleConfirm">{{ t('terminal.split.target.confirm') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.picker-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.picker-dialog {
  background: var(--bg-secondary, #2a2a2a);
  color: var(--text-primary, #e0e0e0);
  border: 1px solid var(--border-color, #404040);
  border-radius: 8px;
  width: 420px;
  max-width: 90vw;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
}

.picker-header {
  font-size: 14px;
  font-weight: 600;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border-color, #404040);
}

.picker-section {
  padding: 12px 16px;
}

.picker-section + .picker-section {
  border-top: 1px solid var(--border-color, #404040);
}

.picker-label {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  margin-bottom: 6px;
}

.picker-tabs {
  display: flex;
  gap: 6px;
}

.picker-tab {
  flex: 1;
  padding: 8px 12px;
  background: var(--bg-tertiary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 4px;
  color: inherit;
  cursor: pointer;
  font-size: 13px;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.picker-tab:hover {
  background: var(--bg-hover, #333);
}

.picker-tab.active {
  background: var(--accent-primary, #4299e1);
  border-color: var(--accent-primary, #4299e1);
  color: #fff;
}

.picker-search-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  margin-bottom: 8px;
  background: var(--bg-tertiary, #1f1f1f);
  border: 1px solid var(--border-color, #404040);
  border-radius: 4px;
  color: inherit;
  font-size: 13px;
  outline: none;
}

.picker-search-input:focus {
  border-color: var(--accent-primary, #4299e1);
}

/* 命中片段高亮（与远程连接窗口共用同一视觉口径） */
.hl {
  background: transparent;
  color: var(--accent-primary);
  font-weight: 600;
}

.picker-target-item.active .hl {
  color: #fff;
  text-decoration: underline;
}

.picker-target-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 320px;
  overflow-y: auto;
}

.picker-target-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  background: var(--bg-tertiary, #1f1f1f);
  border: 1px solid transparent;
  border-radius: 4px;
  color: inherit;
  cursor: pointer;
  text-align: left;
  font-size: 13px;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.picker-target-item:hover {
  background: var(--bg-hover, #333);
}

.picker-target-item.active {
  background: var(--accent-primary, #4299e1);
  border-color: var(--accent-primary, #4299e1);
  color: #fff;
}

.target-icon {
  flex-shrink: 0;
  font-size: 14px;
}

.target-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.target-meta {
  flex-shrink: 0;
  font-size: 11px;
  opacity: 0.7;
  font-family: monospace;
}

.picker-section-divider {
  font-size: 11px;
  color: var(--text-secondary, #a0a0a0);
  margin: 8px 0 4px;
  padding-left: 4px;
}

.picker-group-label {
  font-size: 11px;
  color: var(--text-secondary, #a0a0a0);
  padding: 6px 4px 2px;
}

.picker-empty {
  font-size: 12px;
  color: var(--text-secondary, #a0a0a0);
  padding: 12px;
  text-align: center;
  font-style: italic;
}

.picker-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border-color, #404040);
}

.picker-btn {
  padding: 7px 16px;
  border-radius: 4px;
  border: 1px solid var(--border-color, #404040);
  background: var(--bg-tertiary, #1f1f1f);
  color: inherit;
  cursor: pointer;
  font-size: 13px;
  transition: background 0.15s ease;
}

.picker-btn:hover:not(:disabled) {
  background: var(--bg-hover, #333);
}

.picker-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.picker-btn-confirm {
  background: var(--accent-primary, #4299e1);
  border-color: var(--accent-primary, #4299e1);
  color: #fff;
}

.picker-btn-confirm:hover:not(:disabled) {
  background: var(--accent-primary-hover, #3182ce);
}
</style>
