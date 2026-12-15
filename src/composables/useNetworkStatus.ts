import { onMounted, onUnmounted, readonly, ref } from 'vue'

/**
 * 渲染进程网络连通状态（基于 navigator.onLine 与 online / offline 事件）。
 * 多处组件复用同一个响应源，按引用计数挂/摘全局监听器。
 */
const isOnline = ref(typeof navigator !== 'undefined' ? navigator.onLine : true)
let refCount = 0

function handleOnline() {
  isOnline.value = true
}

function handleOffline() {
  isOnline.value = false
}

export function attachNetworkStatusListeners(): () => void {
  if (typeof window === 'undefined') return () => {}
  if (refCount === 0) {
    isOnline.value = typeof navigator !== 'undefined' ? navigator.onLine : true
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
  }
  refCount++
  let released = false
  return () => {
    if (released) return
    released = true
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }
}

export function useNetworkStatus() {
  let release: (() => void) | null = null
  onMounted(() => {
    release = attachNetworkStatusListeners()
  })
  onUnmounted(() => {
    release?.()
    release = null
  })
  return {
    isOnline: readonly(isOnline),
  }
}

export function getNetworkOnlineRef() {
  return readonly(isOnline)
}
