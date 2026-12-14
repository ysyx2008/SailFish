/**
 * 分屏反向 IPC 处理器（渲染进程侧）
 *
 * 监听主进程 Agent 工具发起的分屏操作请求，调用 terminalStore 中相应方法，
 * 把执行结果回报给主进程 bridge。
 *
 * Tab 解析：bridge 透传 ownerAgentKey（终端 Agent = tabId，稳定）时，handler
 * 用它反查 Agent 所在的 tab 再操作；缺省时（如 UI 用户操作）退回到 activeTab。
 * 兼容历史：若传入的是 pane ptyId，findTabIdByPtyId 仍能命中。
 * 这样避免「用户切到别的 tab 时 Agent 误改别人 tab」以及「重连换 ptyId 后
 * list_panes 找不到 tab」。
 */
import { useTerminalStore, type SplitPane, type SplitTarget, type TerminalTab } from '../stores/terminal'
import { createLogger } from '../utils/logger'

const log = createLogger('SplitPaneHandler')

type Op =
  | { type: 'split'; direction: 'horizontal' | 'vertical'; target?: SplitTarget }
  | { type: 'open'; target?: SplitTarget }
  | { type: 'close'; ptyId: string }
  | { type: 'focus'; ptyId: string }
  | { type: 'list' }
  | { type: 'reconnect'; ptyId?: string }

let unsubscribe: (() => void) | null = null

const DEFAULT_HANDLER_TIMEOUT_MS = 8000
/** 与主进程 bridge 的长超时同档：open / split / list / reconnect 都可能等 SSH 握手 */
const LONG_HANDLER_TIMEOUT_MS = 50000

export function handlerTimeoutMs(op: Op): number {
  switch (op.type) {
    case 'open':
    case 'split':
    case 'list':
    case 'reconnect':
      return LONG_HANDLER_TIMEOUT_MS
    default:
      return DEFAULT_HANDLER_TIMEOUT_MS
  }
}

export function initSplitPaneHandler(): void {
  if (unsubscribe) return
  if (!window.electronAPI?.splitPane?.onExec) {
    log.warn('electronAPI.splitPane unavailable, skip init')
    return
  }

  log.info('split-pane handler initialized')
  unsubscribe = window.electronAPI.splitPane.onExec(async (id, op, ownerAgentKey) => {
    log.info(`recv op id=${id} type=${op.type} ownerAgentKey=${ownerAgentKey || 'none'}`)
    let result: { ok: boolean; data?: unknown; error?: string }
    try {
      // 每次都重新拿最新 store 实例，避免 HMR 后闭包持有旧 store
      const store = useTerminalStore()
      // dispatch 整体加超时——任何路径下都要保证 sendResult 一定回到主进程，
      // 否则主进程 bridge 即使有自己的 timeout，工具调用层观察到的也是"无限挂起"。
      const timeoutMs = handlerTimeoutMs(op as Op)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        result = await Promise.race([
          dispatch(store, op as Op, ownerAgentKey),
          new Promise<{ ok: boolean; error: string }>((_, reject) => {
            timer = setTimeout(() => reject(new Error('split-pane handler dispatch timeout')), timeoutMs)
          })
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      log.info(`dispatch done id=${id} ok=${result.ok} err=${result.error || ''}`)
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) }
      log.warn(`dispatch threw id=${id}`, e)
    }
    try {
      window.electronAPI.splitPane.sendResult(id, result)
      log.info(`sendResult id=${id}`)
    } catch (e) {
      log.error(`sendResult failed id=${id}`, e)
    }
  })
}

// Vite HMR：模块热替换时清理旧 listener，避免重复注册
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    log.info('HMR dispose split-pane handler')
    disposeSplitPaneHandler()
  })
}

export function disposeSplitPaneHandler(): void {
  unsubscribe?.()
  unsubscribe = null
}

async function dispatch(
  store: ReturnType<typeof useTerminalStore>,
  op: Op,
  ownerAgentKey?: string
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  // 解析操作目标 tab：
  // - ownerAgentKey 提供（Agent 调用）：优先 tab.id / agentId（稳定），再兜底按 pane ptyId 查
  // - 缺省（UI 用户操作）：用当前 activeTab，与历史行为一致
  let tab: TerminalTab | undefined
  if (ownerAgentKey) {
    const tabId =
      store.findTabIdByPtyId(ownerAgentKey) // 含 tab.id === key（终端 agentKey）
      ?? store.findTabIdByAgentId(ownerAgentKey)
    if (tabId) {
      tab = store.tabs.find(t => t.id === tabId)
    }
    if (!tab) {
      log.warn(`dispatch ${op.type}: no tab owns agentKey/ptyId=${ownerAgentKey}`)
      return {
        ok: false,
        error: `No tab found for agentKey=${ownerAgentKey} (terminal may have been closed; if you recently reconnected, retry manage_pane(action=list))`
      }
    }
  } else {
    tab = store.activeTab
    if (!tab) {
      log.warn(`dispatch ${op.type}: no active tab`)
      return { ok: false, error: 'No active tab' }
    }
  }

  log.info(`dispatch ${op.type} tab=${tab.id} type=${tab.type}`)

  // 锁定到 tab.id 后续操作都用它，避免下面任何路径里再读到 activeTab 引发漂移
  const tabId = tab.id

  switch (op.type) {
    case 'open': {
      const t0 = Date.now()
      log.info(`open start target=${op.target?.kind || 'local'}`)
      const ptyId = await store.openTerminalOnTab(tabId, op.target ?? { kind: 'local' })
      const t1 = Date.now()
      log.info(`open done ptyId=${ptyId || 'null'} elapsed=${t1 - t0}ms`)
      if (!ptyId) {
        if (store.wasLastSplitCancelled()) {
          return { ok: false, error: 'SSH connection cancelled' }
        }
        const reason = store.getLastSplitError() || 'terminal creation failed, or invalid SSH sessionId'
        return { ok: false, error: `Open terminal failed: ${reason}` }
      }
      const latest = store.tabs.find(t => t.id === tabId)
      // 幂等打开命中已有窗格时 store 会留下命中信息，透传给工具层说明「没有新开」
      const existingPane = store.getLastOpenExistingPane()
      return {
        ok: true,
        data: {
          tabId,
          ptyId,
          ...(existingPane ? { existingPane } : {}),
          panes: collectPanes(store, latest?.splitLayout)
        }
      }
    }
    case 'split': {
      const t0 = Date.now()
      log.info(`split start direction=${op.direction} target=${op.target?.kind || 'inherit'}`)
      const ptyId = await store.splitTerminal(op.direction, op.target, tabId)
      const t1 = Date.now()
      log.info(`split done ptyId=${ptyId || 'null'} elapsed=${t1 - t0}ms`)
      if (!ptyId) {
        if (store.wasLastSplitCancelled()) {
          return { ok: false, error: 'SSH connection cancelled' }
        }
        const reason = store.getLastSplitError() || 'no active tab, terminal creation failed, or invalid SSH sessionId'
        return { ok: false, error: `Split failed: ${reason}` }
      }
      const latest = store.tabs.find(t => t.id === tabId)
      return {
        ok: true,
        data: {
          tabId,
          ptyId,
          newPaneId: ptyId, // 兼容旧字段名；值与 ptyId 相同，不是布局节点 id
          panes: collectPanes(store, latest?.splitLayout)
        }
      }
    }
    case 'close': {
      log.info(`close start ptyId=${op.ptyId}`)
      // 终端页：不允许关最后一扇（等于关页）。助手页：允许，关完滑回对话台。
      const allPanes = tab.splitLayout ? collectPanes(store, tab.splitLayout) : []
      if (allPanes.length <= 1 && tab.type !== 'assistant') {
        return {
          ok: false,
          error: '只剩最后一个窗格，不能通过 manage_pane(action=close) 关闭——这等于关闭整个 tab。如需关闭 tab，请让用户手动操作。'
        }
      }

      // Agent 关自己当前窗格是允许的：架构上 Agent 实例与 PTY 解耦不会自残；
      // 关闭后由工具侧根据返回的 panes.isActive 把 run.ptyId 切到新激活窗格。
      // store.closePane 第 2 参数命名为 paneId 是历史接口，实际按 ptyId 兜底查找。
      const removed = await store.closePane(tab.id, op.ptyId)
      log.info(`close done ptyId=${op.ptyId} removed=${removed}`)
      if (!removed) {
        return {
          ok: false,
          error: `Pane not found: "${op.ptyId}". No pane has this ptyId — use manage_pane(action=list) to refresh.`
        }
      }
      const latest = store.tabs.find(t => t.id === tabId)
      const remainingPanes = collectPanes(store, latest?.splitLayout)
      return {
        ok: true,
        data: {
          tabId: tab.id,
          closedPtyId: op.ptyId,
          panes: remainingPanes,
          // mode 按叶子数量判断而非 splitLayout 是否存在——root 永远是 split 容器，
          // 但只剩 1 个叶子时用户体验等同单屏，应该报 'single' 让 Agent 心智一致。
          // 助手关完最后一扇后 panes 为空，mode=none，工作台已滑回对话台。
          mode: remainingPanes.length === 0 ? 'none' : remainingPanes.length > 1 ? 'split' : 'single'
        }
      }
    }
    case 'focus': {
      if (!tab.splitLayout) {
        return { ok: false, error: 'Tab is not in split mode' }
      }
      const ok = store.setActivePaneInTab(tab.id, op.ptyId)
      if (!ok) {
        return {
          ok: false,
          error: `Pane not found: "${op.ptyId}". No pane has this ptyId — use manage_pane(action=list) to refresh.`
        }
      }
      return {
        ok: true,
        data: { tabId: tab.id, activePtyId: op.ptyId }
      }
    }
    case 'list': {
      if (tab.splitLayout) {
        const panes = collectPanes(store, tab.splitLayout)
        // mode 按叶子数量判断：root 永远是 split 容器（ensureRootSplitLayoutForTab 设计），
        // 但只有 1 个 terminal 叶子时用户体验等同单屏，应报 'single'。
        return {
          ok: true,
          data: {
            tabId: tab.id,
            mode: panes.length > 1 ? ('split' as const) : ('single' as const),
            panes
          }
        }
      }
      return {
        ok: true,
        data: {
          tabId: tab.id,
          mode: 'single' as const,
          panes: tab.ptyId
            ? [{
                ptyId: tab.ptyId,
                label: 'Main',
                connectionName: store.getPaneConnectionName({
                  terminalType: tab.type === 'ssh' ? 'ssh' : 'local',
                  sshSessionId: tab.sshSessionId,
                  sshConfig: tab.sshConfig
                }),
                isActive: true,
                terminalType: tab.type as 'local' | 'ssh',
                connecting: Boolean(tab.isLoading || store.isPtyReconnecting(tab.ptyId))
              }]
            : []
        }
      }
    }
    case 'reconnect': {
      const targetPtyId = op.ptyId || tab.ptyId
      if (!targetPtyId) {
        return { ok: false, error: 'reconnect requires ptyId (no default pane)' }
      }
      log.info(`reconnect start ptyId=${targetPtyId}`)
      try {
        const result = await store.reconnectSsh(tabId, targetPtyId)
        if (result.needsSession) {
          return {
            ok: false,
            error: result.error || 'Cannot reconnect: SSH session was not saved. Ask the user to reconnect from the UI or save the session.',
            data: { needsSession: true, ptyId: targetPtyId }
          }
        }
        if (result.cancelled) {
          return { ok: false, error: 'SSH connection cancelled', data: { ptyId: targetPtyId } }
        }
        if (!result.success) {
          return {
            ok: false,
            error: result.error || 'SSH reconnect failed',
            data: { ptyId: targetPtyId }
          }
        }
        return {
          ok: true,
          data: {
            tabId,
            ptyId: targetPtyId,
            reconnected: true,
            freshSession: true
          }
        }
      } catch (e) {
        return {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          data: { ptyId: targetPtyId }
        }
      }
    }
    default:
      return { ok: false, error: `Unknown split-pane op` }
  }
}

/** 给 Agent 看的窗格：方位（label）+ 此刻连着谁（connectionName）+ 稳定标识（ptyId） */
interface ListedPaneInfo {
  ptyId: string
  label: string
  connectionName: string
  isActive: boolean
  terminalType: string
  /** 这一扇还在握手（新开或重连）。connected 为 false 且 connecting 为 false 才是真的断了 */
  connecting: boolean
}

/**
 * 给 Agent 工具看的 pane 列表。
 *
 * 只暴露 ptyId 一种标识——同一窗格会话实例 id（SSH 重连 reuseId 保持不变）。
 * 不返回布局节点 id（"paneId"），因为它会在布局压缩（lift）后被替换，旧值失效，
 * Agent 拿着旧 paneId 调 close_pane / focus_pane 会报 not found。
 *
 * 内部仍保留布局节点 id（用于 Vue :key、树遍历主键、split 容器标识），但对外
 * 只承诺 ptyId 这一种引用方式，避免 Agent 在两个等价名字之间踩坑。
 */
function collectPanes(
  store: ReturnType<typeof useTerminalStore>,
  layout: SplitPane | undefined
): ListedPaneInfo[] {
  if (!layout) return []
  const out: ListedPaneInfo[] = []
  const walk = (node: SplitPane) => {
    if (node.type === 'terminal') {
      if (!node.ptyId) return
      out.push({
        ptyId: node.ptyId,
        label: node.label || '',
        connectionName: store.getPaneConnectionName(node),
        isActive: Boolean(node.isActive),
        terminalType: node.terminalType || 'local',
        connecting: Boolean(node.isConnecting || store.isPtyReconnecting(node.ptyId))
      })
      return
    }
    for (const c of node.children || []) walk(c)
  }
  walk(layout)
  return out
}

