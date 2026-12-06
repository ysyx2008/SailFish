/**
 * 任务组拍平结果缓存（长会话流式性能）
 *
 * 背景：流式期间后端每 ~100ms 推一个步骤事件，flattenedItems 就要把全部任务组
 * 重新拍平一遍（过程折叠分段 + 逐条高度估算都按步骤全量走）。会话越久、步骤
 * 越多，每次重算越贵，界面就越卡。
 *
 * 能缓存的依据：步骤是逐条不可变替换的（addAgentStep 只换被更新的那一条，
 * 其余步骤对象引用保持不变），所以历史任务组的拍平输入在流式期间根本不变。
 * 按「组 id + 输入指纹」缓存每组的拍平结果，未变的组直接复用，只有正在变化
 * 的组才真算。指纹由调用方组装（组字段标量 + 步骤对象引用序列 + 影响拍平的
 * 开关量），逐项 === 比较——任何一项变了就重算该组，保证缓存结果与无缓存的
 * 全量计算完全一致。
 */

export function flattenGroupKeysEqual(
  a: readonly unknown[],
  b: readonly unknown[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export class FlattenGroupCache<TItem> {
  private entries = new Map<string, { key: readonly unknown[]; items: TItem[] }>()

  /** 指纹完全一致才命中；命中返回的是同一份数组，调用方不得改动其中元素 */
  get(groupId: string, key: readonly unknown[]): TItem[] | undefined {
    const entry = this.entries.get(groupId)
    if (!entry || !flattenGroupKeysEqual(entry.key, key)) return undefined
    return entry.items
  }

  set(groupId: string, key: readonly unknown[], items: TItem[]): void {
    this.entries.set(groupId, { key, items })
  }

  /** 只保留本轮还在的组，防止已消失的组（切 tab、删会话）长期占内存 */
  prune(activeGroupIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!activeGroupIds.has(id)) this.entries.delete(id)
    }
  }

  get size(): number {
    return this.entries.size
  }
}
