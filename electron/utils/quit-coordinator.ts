/**
 * 退出与更新安装收尾协调器。
 *
 * Electron 的 `window-all-closed` 不会等待 async 监听器完成，`autoUpdater.quitAndInstall()`
 * 也会立即拉起 NSIS 安装器并触发 `app.quit()`。若不在 `before-quit` 和 `quitAndInstall`
 * 之前显式等待后端服务（尤其是知识库 LanceDB worker 的 compact + 优雅关闭），进程会在
 * 写入/压实半截被终止，增加 Windows 更新后向量库损坏的风险。
 *
 * 本协调器把「立即安装更新」「退出时安装更新」「普通退出」统一收口到同一份幂等清理与
 * 超时兜底逻辑上：
 * - 清理未完成时拦截 `before-quit`，等清理完成（或达到超时上限）后再继续安装或退出；
 * - 清理完成后放行下一次 `before-quit`，避免死循环；
 * - 多次重复进入 `before-quit` 共享同一次清理，不重复拉起安装器或 `quit()`。
 */

export interface QuitCoordinatorDeps {
  /** 开始清理前同步触发（如立即隐藏主窗口，避免退出时界面定住等待收尾） */
  onBeforeCleanup?: () => void
  /** 执行所有后端服务与知识库优雅清理（内部可幂等，协调器也会去重） */
  cleanup: () => Promise<void>
  /** 若用户已选择「退出时安装」且安装包就绪，拉起安装器并触发退出；已拉起返回 true */
  tryInstallPendingUpdate: () => boolean
  /** 触发应用退出 */
  quit: () => void
  /** 等待清理完成的超时上限（ms），防止单个服务卡死导致无法退出 */
  timeoutMs?: number
  /** 清理超时时的告警回调 */
  onTimeout?: (timeoutMs: number) => void
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 6000

export class QuitCoordinator {
  private readonly deps: QuitCoordinatorDeps
  private readonly timeoutMs: number
  private cleanedUp = false
  private beforeCleanupNotified = false
  private inFlight: Promise<void> | null = null
  private finishingAfterCleanup = false

  constructor(deps: QuitCoordinatorDeps) {
    this.deps = deps
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS
  }

  get isCleanedUp(): boolean {
    return this.cleanedUp
  }

  /** 标记清理已完成（供 SIGTERM 等外部先跑完清理的路径同步状态） */
  markCleanedUp(): void {
    this.cleanedUp = true
  }

  /** 等待清理完成（幂等、带超时兜底，绝不抛异常阻断退出） */
  waitForCleanup(): Promise<void> {
    if (this.cleanedUp) return Promise.resolve()
    if (this.inFlight) return this.inFlight

    if (!this.beforeCleanupNotified) {
      this.beforeCleanupNotified = true
      try {
        this.deps.onBeforeCleanup?.()
      } catch { /* UI 隐藏失败不得阻断清理 */ }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanupRun = (async () => {
      try {
        await this.deps.cleanup()
      } catch {
        /* 清理失败不得阻断应用退出 */
      }
    })()

    const timeoutRun = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        this.deps.onTimeout?.(this.timeoutMs)
        resolve()
      }, this.timeoutMs)
      timer.unref?.()
    })

    this.inFlight = Promise.race([cleanupRun, timeoutRun]).finally(() => {
      if (timer) clearTimeout(timer)
      this.cleanedUp = true
      this.inFlight = null
    })

    return this.inFlight
  }

  /**
   * 立即安装更新路径（`updater:quitAndInstall`）：
   * 先完成清理释放知识库 worker 句柄，再拉起安装器并触发退出。
   */
  async prepareQuitAndInstall(runQuitAndInstall: () => void): Promise<void> {
    await this.waitForCleanup()
    runQuitAndInstall()
  }

  /**
   * `before-quit` 在 `forceQuit === true` 时的统一收尾：
   * - 尚未清理完：拦截本次同步退出，等清理完毕后再拉起「退出时安装」或再次 `quit()`；
   * - 已清理完：直接放行。
   */
  handleBeforeQuitWhenForced(event: { preventDefault(): void }): void {
    if (this.cleanedUp) return

    event.preventDefault()
    if (this.finishingAfterCleanup) return
    this.finishingAfterCleanup = true

    void this.waitForCleanup().finally(() => {
      if (!this.deps.tryInstallPendingUpdate()) {
        this.deps.quit()
      }
    })
  }
}
