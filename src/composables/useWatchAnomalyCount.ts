import { ref, onMounted, onUnmounted } from 'vue'
import type { WatchDefinition } from '@shared/types'

/** 内置心跳 Watch，不计入用户可见的异常数 */
const BUILTIN_WATCH_IDS = new Set(['__wakeup__', '__daily_patrol__'])

/** 统计用户可见的异常关切数（与总览异常区同口径：启用中且上次失败或超时） */
export function countWatchAnomalies(watches: WatchDefinition[]): number {
  return watches.filter(
    w =>
      !BUILTIN_WATCH_IDS.has(w.id) &&
      w.enabled &&
      (w.lastRun?.status === 'failed' || w.lastRun?.status === 'timeout'),
  ).length
}

/**
 * 轻量 composable：维护当前异常（failed / timeout）关切数量。
 *
 * - mount 时从后端拉取一次全量数据
 * - 监听 watch:changed / watch:task-started / watch:task-completed，确保暂停、删除、重试、完成等操作后徽章实时同步
 * - 忽略内置心跳（__wakeup__ / __daily_patrol__）
 */
export function useWatchAnomalyCount() {
  const anomalyCount = ref(0)
  const cleanups: Array<() => void> = []
  let refreshSeq = 0
  let disposed = false

  const refresh = async () => {
    const seq = ++refreshSeq
    try {
      const watches = await window.electronAPI.watch.getAll()
      if (disposed || seq !== refreshSeq) return
      anomalyCount.value = countWatchAnomalies(watches)
    } catch {
      // 静默忽略：侧边栏 / 首页角标不影响主功能
    }
  }

  onMounted(() => {
    const watchApi = window.electronAPI.watch
    const onUpdate = () => {
      void refresh()
    }
    const cChanged = watchApi.onChanged?.(onUpdate)
    if (cChanged) cleanups.push(cChanged)
    const cStarted = watchApi.onTaskStarted?.(onUpdate)
    if (cStarted) cleanups.push(cStarted)
    const cCompleted = watchApi.onTaskCompleted?.(onUpdate)
    if (cCompleted) cleanups.push(cCompleted)

    void refresh()
  })

  onUnmounted(() => {
    disposed = true
    for (const cleanup of cleanups.splice(0)) {
      cleanup()
    }
  })

  return { anomalyCount }
}
