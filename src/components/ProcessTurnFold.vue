<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from 'lucide-vue-next'
import type { TaskReceiptEvent } from '@shared/types'
import { type ProcessFoldView } from '../utils/process-fold'
import { processFoldActionLine, processFoldLiveCaption, type ProcessFoldSay } from '../utils/process-fold-label'
import TaskReceiptLine from './TaskReceiptLine.vue'
import RelayedMessageLine from './RelayedMessageLine.vue'
import RelayedMessageTexts from './RelayedMessageTexts.vue'

const props = defineProps<{
  fold: ProcessFoldView
  expanded?: boolean
}>()

const emit = defineEmits<{
  toggle: []
  /** 点了回执里的任务名 */
  'open-task': [event: TaskReceiptEvent]
}>()

const { t } = useI18n()

// 跑着的时候秒数要走。只在这一行还活着时才计时，静止的历史行不占定时器。
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined

const stopTicking = () => {
  if (timer === undefined) return
  clearInterval(timer)
  timer = undefined
}

// 思考写得比人读得快。一句话至少停留这么久再换下一句，否则整行字只是在闪。
const MIN_LABEL_DWELL_MS = 2000

const shownLiveText = ref(props.fold.liveText)
const shownWaitingHint = ref(props.fold.waitingHint === true)
let swapTimer: ReturnType<typeof setTimeout> | undefined
let lastSwapAt = 0

const stopSwapping = () => {
  if (swapTimer === undefined) return
  clearTimeout(swapTimer)
  swapTimer = undefined
}

const showLiveText = (text: string | undefined, waitingHint: boolean) => {
  shownLiveText.value = text
  shownWaitingHint.value = waitingHint
  lastSwapAt = Date.now()
}

watch(
  () => [props.fold.liveText, props.fold.waitingHint === true] as const,
  ([next, nextHint]) => {
    stopSwapping()
    if (next === shownLiveText.value && nextHint === shownWaitingHint.value) return
    // 等待提示和思考正文互换时立刻跟上，别让「灵感加载中」先灰两秒
    const hintChanged = nextHint !== shownWaitingHint.value
    const wait = hintChanged ? 0 : MIN_LABEL_DWELL_MS - (Date.now() - lastSwapAt)
    if (wait <= 0) {
      showLiveText(next, nextHint)
      return
    }
    // 等够了再换，且换的是那一刻最新的一句，中间刷过去的不补播
    swapTimer = setTimeout(() => {
      swapTimer = undefined
      showLiveText(props.fold.liveText, props.fold.waitingHint === true)
    }, wait)
  },
)

watch(
  () => props.fold.live,
  live => {
    stopTicking()
    if (live) {
      now.value = Date.now()
      timer = setInterval(() => { now.value = Date.now() }, 1000)
      shownWaitingHint.value = props.fold.waitingHint === true
      return
    }
    // 做完了立刻定格成结论，不让排队中的那句盖回去
    stopSwapping()
    shownLiveText.value = props.fold.liveText
    shownWaitingHint.value = false
  },
  { immediate: true },
)

onUnmounted(() => {
  stopTicking()
  stopSwapping()
})

const foldSay = computed<ProcessFoldSay>(() => ({
  working: t('ai.processFold.working'),
  thinking: t('ai.processFold.thinking'),
  thought: t('ai.processFold.thought'),
  colleagues: n => t('ai.processFold.colleagues', { n }),
  doing: kind => t(`ai.processFold.doing.${kind}`),
  counted: (kind, n) => t(`ai.processFold.${kind}`, { n }),
  sep: t('ai.processFold.sep'),
}))

const actionLine = computed(() => processFoldActionLine(props.fold.counts, foldSay.value))

/** 后台哪些任务有了结果；旧记录没存就没有 */
const receiptEvents = computed(() => props.fold.receiptEvents?.length ? props.fold.receiptEvents : undefined)
/** 几件一起到时，行里只写得下第一个任务，其余的点开后逐条列出 */
const receiptList = computed(() => (receiptEvents.value?.length ?? 0) > 1 ? receiptEvents.value! : [])

/** 关切或任务要告诉用户的话 */
const relayed = computed(() => props.fold.relayedMessages ?? [])

/** 回执/转述头：单条正常结果不挂展开箭头和耗时，只在需要看更多明细（多条、混排、失败、旧记录）时才允许展开 */
const isDeskHeader = computed(() => Boolean(props.fold.desk && !props.fold.deskContinue))
/** 与任务回执同轮到达且已说完的关切消息不再在头行刷「另有 N 条新消息」 */
const visibleRelayed = computed(() => {
  if (!isDeskHeader.value || props.fold.live || !receiptEvents.value) return relayed.value
  return relayed.value.filter(m => m.source !== 'watch')
})
const canExpand = computed(() => {
  if (!isDeskHeader.value) return true
  if (receiptList.value.length > 0) return true
  if (visibleRelayed.value.length > 1) return true
  if (receiptEvents.value && visibleRelayed.value.length > 0) return true
  if (receiptEvents.value?.some(e => e.status === 'failed')) return true
  if (!receiptEvents.value && visibleRelayed.value.length === 0) return true
  return false
})

/** 跑着时说它在忙什么，做完说做了什么；没动手只想了想就照实说 */
const caption = computed(() => {
  // 处理回执时用户没在对话，不播报它心里在想什么
  if (props.fold.desk) {
    if (relayed.value.length) return { label: '', trailing: props.fold.live ? t('ai.processFold.relayed.handling') : '' }
    if (receiptEvents.value) return { label: '', trailing: props.fold.live ? t('ai.processFold.receiptEvent.handling') : '' }
    if (props.fold.deskContinue) {
      if (props.fold.live && props.fold.waitingHint) {
        return { label: props.fold.liveText || t('ai.processFold.continuing'), trailing: '' }
      }
      return props.fold.live
        ? { label: t('ai.processFold.continuingLive'), trailing: '' }
        : { label: t('ai.processFold.continuingDone'), trailing: actionLine.value }
    }
    return props.fold.live
      ? { label: t('ai.processFold.receiptLive'), trailing: '' }
      : { label: t('ai.processFold.receipt'), trailing: actionLine.value }
  }
  if (!props.fold.live) {
    const idle = props.fold.thinkingOnly ? foldSay.value.thought : foldSay.value.working
    return { label: actionLine.value || idle, trailing: '' }
  }
  return processFoldLiveCaption(props.fold, foldSay.value, shownLiveText.value)
})

const label = computed(() => caption.value.label)
const trailing = computed(() => caption.value.trailing)

const elapsedMs = computed(() => {
  if (!props.fold.live) return props.fold.durationMs || 0
  if (props.fold.startedAt === undefined) return 0
  return Math.max(0, now.value - props.fold.startedAt)
})

const elapsed = computed(() => {
  const ms = elapsedMs.value
  if (ms < 1000) return ''
  const total = Math.floor(ms / 1000)
  if (total < 60) return t('ai.processFold.seconds', { n: total })
  const min = Math.floor(total / 60)
  const sec = total % 60
  if (!sec) return t('ai.processFold.minutes', { n: min })
  return t('ai.processFold.minutesSeconds', { m: min, s: sec })
})

const showElapsed = computed(() => Boolean(elapsed.value && (props.fold.live || canExpand.value)))

// 收起时不绘制里面的步骤。展开仍先放进 0 高度再撑开；收起立即卸掉，不做收起动画。
// 已经展开着被重新挂上（滚出再滚回）时直接开着，不再重播撑开。
const contentMounted = ref(props.expanded === true)
const drawerOpen = ref(props.expanded === true)
const drawerInstant = ref(false)
let openGen = 0
let openFrame = 0

onUnmounted(() => {
  if (openFrame) cancelAnimationFrame(openFrame)
})

watch(() => props.expanded === true, (open) => {
  const gen = ++openGen
  if (openFrame) {
    cancelAnimationFrame(openFrame)
    openFrame = 0
  }
  if (!open) {
    drawerInstant.value = true
    drawerOpen.value = false
    contentMounted.value = false
    void nextTick(() => {
      if (gen === openGen) drawerInstant.value = false
    })
    return
  }
  drawerInstant.value = false
  contentMounted.value = true
  drawerOpen.value = false
  void nextTick(() => {
    if (gen !== openGen || props.expanded !== true) return
    openFrame = requestAnimationFrame(() => {
      openFrame = 0
      if (gen !== openGen || props.expanded !== true) return
      drawerOpen.value = true
    })
  })
})
</script>

<template>
  <div class="process-fold" :class="{ 'is-live': fold.live, 'is-expanded': canExpand && expanded }">
    <div
      class="process-fold__row"
      :class="{ 'is-static': !canExpand }"
      :role="canExpand ? 'button' : undefined"
      :aria-expanded="canExpand ? expanded : undefined"
      :tabindex="canExpand ? 0 : undefined"
      @click="canExpand && emit('toggle')"
      @keydown.enter.prevent="canExpand && emit('toggle')"
      @keydown.space.prevent="canExpand && emit('toggle')"
    >
      <TaskReceiptLine v-if="receiptEvents" :events="receiptEvents" @open-task="emit('open-task', $event)" />
      <span v-if="receiptEvents && visibleRelayed.length" class="process-fold__meta">{{ t('ai.processFold.relayed.besides', { n: visibleRelayed.length }) }}</span>
      <RelayedMessageLine v-else-if="visibleRelayed.length" :messages="visibleRelayed" />
      <span v-else-if="!receiptEvents" class="process-fold__label" :class="{ 'is-waiting-hint': fold.live && fold.waitingHint && (!fold.desk || fold.deskContinue) }">{{ label }}</span>
      <span v-if="trailing" class="process-fold__meta">{{ trailing }}</span>
      <span v-if="showElapsed" class="process-fold__time">{{ elapsed }}</span>
      <span v-if="fold.live || canExpand" class="process-fold__marker">
        <span v-if="fold.live" class="process-fold__spinner" aria-hidden="true"></span>
        <ChevronRight v-else :size="13" class="process-fold__chevron" />
      </span>
    </div>

    <!-- 收起不挂步骤。点开后先以 0 高度挂上，下一帧再撑到内容高 -->
    <div v-if="canExpand" class="process-fold__drawer" :class="{ open: drawerOpen, instant: drawerInstant }">
      <div class="process-fold__drawer-inner">
        <div v-if="contentMounted" class="process-fold__steps">
          <div v-if="receiptList.length" class="process-fold__events">
            <div v-for="event in receiptList" :key="event.taskId" class="process-fold__event">
              <TaskReceiptLine :events="[event]" @open-task="emit('open-task', $event)" />
            </div>
          </div>
          <RelayedMessageTexts v-if="visibleRelayed.length" :messages="visibleRelayed" :named="visibleRelayed.length > 1 || !!receiptEvents" />
          <slot />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.process-fold__row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 6px 6px;
  margin: 0 -6px;
  border-radius: 5px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.process-fold__row.is-static {
  cursor: default;
}

.process-fold__row:not(.is-static):hover {
  background: rgba(127, 127, 127, 0.1);
  color: var(--text-primary);
}

.process-fold__row:focus-visible {
  outline: 1px solid var(--accent-primary);
  outline-offset: -1px;
}

.process-fold__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.process-fold__events {
  padding: 2px 0 4px;
}

.process-fold__event {
  display: flex;
  font-size: 12px;
  line-height: 1.8;
  color: var(--text-secondary);
}

/* 只有启动等待提示跟原来 ThinkingBlock 一样流光；思考正文出来就回到次要色 */
.process-fold__label.is-waiting-hint {
  background: linear-gradient(
    90deg,
    rgba(var(--brand-vital-rgb), 0.55) 0%,
    rgba(var(--brand-vital-rgb), 1) 50%,
    rgba(var(--brand-vital-rgb), 0.55) 100%
  );
  background-size: 200% 100%;
  animation: process-fold-gradient 2.4s linear infinite;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
}

.process-fold__meta,
.process-fold__time {
  flex-shrink: 0;
  opacity: 0.6;
}

.process-fold__meta::before,
.process-fold__time::before {
  content: '· ';
}

.process-fold__time {
  font-variant-numeric: tabular-nums;
}

/* 转环与箭头共用同一格：做完时原地换掉，文字一个像素都不动 */
.process-fold__marker {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  align-self: center;
}

.process-fold__chevron {
  opacity: 0.5;
  transition: transform 0.18s ease, opacity 0.12s ease;
}

.process-fold__row:hover .process-fold__chevron {
  opacity: 0.9;
}

.is-expanded .process-fold__chevron {
  transform: rotate(90deg);
}

.process-fold__spinner {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 1.5px solid rgba(127, 127, 127, 0.3);
  border-top-color: var(--accent-primary);
  animation: process-fold-spin 0.7s linear infinite;
}

@keyframes process-fold-spin {
  to { transform: rotate(360deg); }
}

@keyframes process-fold-gradient {
  to { background-position: -200% 0; }
}

.process-fold__drawer {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.22s ease;
}

.process-fold__drawer.instant {
  transition: none;
}

.process-fold__drawer.open {
  grid-template-rows: 1fr;
}

.process-fold__drawer-inner {
  overflow: hidden;
  min-height: 0;
}

/* 左竖线把展开的内容归到刚才那一行名下 */
.process-fold__steps {
  margin-left: 3px;
  padding-left: 11px;
  border-left: 1px solid rgba(127, 127, 127, 0.22);
}

.process-fold__drawer.open .process-fold__steps {
  animation: process-fold-fade 0.22s ease;
}

@keyframes process-fold-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .process-fold__drawer,
  .process-fold__chevron {
    transition: none;
  }
  .process-fold__spinner {
    animation-duration: 2s;
  }
  .process-fold__label.is-waiting-hint {
    animation: none;
    background: none;
    -webkit-text-fill-color: var(--brand-vital);
    color: var(--brand-vital);
  }
  .process-fold__drawer.open .process-fold__steps {
    animation: none;
  }
}
</style>
