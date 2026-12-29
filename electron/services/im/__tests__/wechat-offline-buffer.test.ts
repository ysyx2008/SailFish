import { describe, it, expect } from 'vitest'
import {
  WechatOfflineBuffer,
  formatWechatOfflineDigest,
  WECHAT_OFFLINE_BUFFER_MAX_ITEMS,
  WECHAT_OFFLINE_BUFFER_TTL_MS,
} from '../wechat/offline-buffer'

const labels = {
  header: (count: number) => `微信断开期间有 ${count} 条消息未送达：`,
  headerWithDropped: (count: number, dropped: number) =>
    `微信断开期间有 ${count} 条消息未送达（更早还有 ${dropped} 条已略过）：`,
}

describe('WechatOfflineBuffer', () => {
  it('默认最多保留最新 5 条，超出时丢弃最老的并累计 droppedCount', () => {
    const buffer = new WechatOfflineBuffer()
    const base = new Date(2026, 11, 29, 10, 0, 0).getTime()

    for (let i = 1; i <= 7; i++) {
      buffer.enqueue(`消息 ${i}`, base + i * 60_000)
    }

    expect(WECHAT_OFFLINE_BUFFER_MAX_ITEMS).toBe(5)
    expect(buffer.size(base + 8 * 60_000)).toBe(5)

    const snapshot = buffer.take(base + 8 * 60_000)
    expect(snapshot).not.toBeNull()
    expect(snapshot!.entries.map((e) => e.text)).toEqual(['消息 3', '消息 4', '消息 5', '消息 6', '消息 7'])
    expect(snapshot!.droppedCount).toBe(2)
    expect(buffer.hasPending(base + 8 * 60_000)).toBe(false)
  })

  it('超过 24 小时的消息自动过期清理，全过期时重置 droppedCount', () => {
    const buffer = new WechatOfflineBuffer()
    const base = new Date(2026, 11, 29, 10, 0, 0).getTime()

    for (let i = 1; i <= 6; i++) {
      buffer.enqueue(`旧消息 ${i}`, base + i * 1000)
    }
    // 23 小时后仍保留
    expect(buffer.hasPending(base + 23 * 3600_000)).toBe(true)
    // 24 小时 + 10 秒后全部过期
    const afterTtl = base + WECHAT_OFFLINE_BUFFER_TTL_MS + 10_000
    expect(buffer.hasPending(afterTtl)).toBe(false)
    expect(buffer.take(afterTtl)).toBeNull()

    // 再入队新消息时，之前的 droppedCount 不应污染新批次
    buffer.enqueue('新消息', afterTtl + 1000)
    const snap = buffer.take(afterTtl + 2000)
    expect(snap!.entries.map((e) => e.text)).toEqual(['新消息'])
    expect(snap!.droppedCount).toBe(0)
  })

  it('忽略空白文本', () => {
    const buffer = new WechatOfflineBuffer()
    expect(buffer.enqueue('   \n\t  ', 1000)).toBe(false)
    expect(buffer.hasPending(1000)).toBe(false)
  })

  it('restore 将补发失败的快照放回队头，并与期间新入队消息合并按上限裁剪', () => {
    const buffer = new WechatOfflineBuffer({ maxItems: 5, ttlMs: WECHAT_OFFLINE_BUFFER_TTL_MS })
    const base = new Date(2026, 11, 29, 10, 0, 0).getTime()

    buffer.enqueue('A', base + 1000)
    buffer.enqueue('B', base + 2000)
    buffer.enqueue('C', base + 3000)
    const snapshot = buffer.take(base + 4000)!

    // 补发期间又来了 3 条新消息
    buffer.enqueue('D', base + 5000)
    buffer.enqueue('E', base + 6000)
    buffer.enqueue('F', base + 7000)

    // 补发失败放回：共 6 条，裁剪最老的 A，droppedCount=1
    buffer.restore(snapshot, base + 8000)
    const restored = buffer.take(base + 9000)!
    expect(restored.entries.map((e) => e.text)).toEqual(['B', 'C', 'D', 'E', 'F'])
    expect(restored.droppedCount).toBe(1)
  })

  it('clear() 后代际递增，阻止清空前取出的旧快照被 restore 写回', () => {
    const buffer = new WechatOfflineBuffer()
    const base = new Date(2026, 11, 29, 10, 0, 0).getTime()

    buffer.enqueue('清空前的消息', base + 1000)
    const snapshot = buffer.take(base + 2000)!
    buffer.clear()

    // 模拟 stopWeChat 之后，在途发送失败触发 restore
    buffer.restore(snapshot, base + 3000)
    expect(buffer.hasPending(base + 4000)).toBe(false)
    expect(buffer.take(base + 4000)).toBeNull()
  })

  it('formatWechatOfflineDigest：同日用 [HH:mm]，跨天用 [MM-DD HH:mm]，带略过数标题', () => {
    const now = new Date(2026, 11, 29, 15, 0, 0).getTime()
    const yesterday = new Date(2026, 11, 28, 22, 5, 0).getTime()
    const today = new Date(2026, 11, 29, 9, 30, 0).getTime()

    const digest = formatWechatOfflineDigest(
      {
        entries: [
          { text: '昨晚的提醒', timestamp: yesterday },
          { text: '今早的提醒', timestamp: today },
        ],
        droppedCount: 3,
        generation: 0,
      },
      labels,
      now,
    )

    expect(digest).toBe(
      '微信断开期间有 2 条消息未送达（更早还有 3 条已略过）：\n\n'
      + '[12-28 22:05] 昨晚的提醒\n\n'
      + '[09:30] 今早的提醒',
    )
  })
})
