import type { ThinkingMode } from '@shared/types'

/** 一场对话及其成员共享手动选择；实例内的自动降级仍可保持局部。 */
export class ModelSelection {
  private controller = new AbortController()
  private revision = 0
  private selected?: string
  private selectedThinkingMode?: ThinkingMode

  get version(): number { return this.revision }
  get profileId(): string | undefined { return this.selected }
  get thinkingMode(): ThinkingMode | undefined { return this.selectedThinkingMode }
  get signal(): AbortSignal { return this.controller.signal }

  select(profileId: string): void {
    if (profileId === this.selected) return
    const previous = this.controller
    this.selected = profileId
    this.revision++
    this.controller = new AbortController()
    previous.abort()
  }

  setThinkingMode(mode: ThinkingMode | undefined): void {
    if (mode === this.selectedThinkingMode) return
    this.selectedThinkingMode = mode
    this.revision++
  }
}
