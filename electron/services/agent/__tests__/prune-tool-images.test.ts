import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0'),
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}))

import {
  pruneToolImagesInMessages,
  TOOL_IMAGE_PRUNE_HIGH_WATER,
  TOOL_IMAGE_PRUNE_LOW_WATER,
} from '../agent'
import type { AiMessage } from '../../ai.service'

function makeToolImageMsg(id: string | string[]): AiMessage {
  const list = Array.isArray(id) ? id : [id]
  return {
    role: 'user',
    content: '工具返回了截图',
    images: list.map((x) => `data:image/jpeg;base64,${x}`),
    _systemInjected: true,
  }
}

function makeUserImageMsg(id: string): AiMessage {
  return {
    role: 'user',
    content: '这是我发的原图',
    images: [`data:image/png;base64,USER_${id}`],
  }
}

describe('pruneToolImagesInMessages', () => {
  it('exports default high/low watermarks 8 and 3', () => {
    expect(TOOL_IMAGE_PRUNE_HIGH_WATER).toBe(8)
    expect(TOOL_IMAGE_PRUNE_LOW_WATER).toBe(3)
  })

  it('does not mutate messages while tool image count is within 1..8 (preserves prompt cache)', () => {
    const messages: AiMessage[] = []
    for (let i = 1; i <= 8; i++) {
      messages.push(makeToolImageMsg(`IMG_${i}`))
      const snapshot = JSON.stringify(messages)
      const pruned = pruneToolImagesInMessages(messages)
      expect(pruned).toBe(false)
      expect(JSON.stringify(messages)).toBe(snapshot)
    }
    expect(messages.filter((m) => m.images?.length)).toHaveLength(8)
  })

  it('batch-prunes down to latest 3 images on the 9th image, then stays untouched for images 4..8', () => {
    const messages: AiMessage[] = []
    for (let i = 1; i <= 8; i++) {
      messages.push(makeToolImageMsg(`IMG_${i}`))
      expect(pruneToolImagesInMessages(messages)).toBe(false)
    }

    // 第 9 张：越过水位 8，一次性批量卸载更早的 6 张，保留最新 3 张（IMG_7, IMG_8, IMG_9）
    messages.push(makeToolImageMsg('IMG_9'))
    expect(pruneToolImagesInMessages(messages)).toBe(true)

    for (let i = 0; i < 6; i++) {
      expect(messages[i].images).toBeUndefined()
      expect(messages[i].content).toBe('工具返回了截图 [更早的工具截图已省略]')
    }
    expect(messages[6].images).toEqual(['data:image/jpeg;base64,IMG_7'])
    expect(messages[7].images).toEqual(['data:image/jpeg;base64,IMG_8'])
    expect(messages[8].images).toEqual(['data:image/jpeg;base64,IMG_9'])

    // 后续追加到 4..8 张工具截图时，均应零变更直接返回
    for (let i = 10; i <= 14; i++) {
      messages.push(makeToolImageMsg(`IMG_${i}`))
      const snapshot = JSON.stringify(messages)
      expect(pruneToolImagesInMessages(messages)).toBe(false)
      expect(JSON.stringify(messages)).toBe(snapshot)
    }

    // 再加第 9 张（当前共 9 张活跃截图），再次批量卸载至最新 3 张，且旧消息不重复拼接占位说明
    messages.push(makeToolImageMsg('IMG_15'))
    expect(pruneToolImagesInMessages(messages)).toBe(true)
    expect(messages[0].content).toBe('工具返回了截图 [更早的工具截图已省略]')
    const activeImages = messages.flatMap((m) => m.images ?? [])
    expect(activeImages).toEqual([
      'data:image/jpeg;base64,IMG_13',
      'data:image/jpeg;base64,IMG_14',
      'data:image/jpeg;base64,IMG_15',
    ])
  })

  it('never counts or modifies user-sent images', () => {
    const userMsg1 = makeUserImageMsg('1')
    const userMsg2 = makeUserImageMsg('2')
    const messages: AiMessage[] = [userMsg1]
    for (let i = 1; i <= 8; i++) {
      messages.push(makeToolImageMsg(`T_${i}`))
    }
    messages.push(userMsg2)

    // 工具截图刚好 8 张，即使加上 2 张用户原图共 10 张，也不触发卸载
    expect(pruneToolImagesInMessages(messages)).toBe(false)
    expect(userMsg1.images).toEqual(['data:image/png;base64,USER_1'])
    expect(userMsg2.images).toEqual(['data:image/png;base64,USER_2'])

    // 再加第 9 张工具截图触发批量卸载，用户原图仍完好无损
    messages.push(makeToolImageMsg('T_9'))
    expect(pruneToolImagesInMessages(messages)).toBe(true)
    expect(userMsg1.images).toEqual(['data:image/png;base64,USER_1'])
    expect(userMsg1.content).toBe('这是我发的原图')
    expect(userMsg2.images).toEqual(['data:image/png;base64,USER_2'])
    expect(userMsg2.content).toBe('这是我发的原图')
    const toolImages = messages.filter((m) => m._systemInjected).flatMap((m) => m.images ?? [])
    expect(toolImages).toEqual([
      'data:image/jpeg;base64,T_7',
      'data:image/jpeg;base64,T_8',
      'data:image/jpeg;base64,T_9',
    ])
  })

  it('slices multi-image tool messages accurately when crossing high watermark', () => {
    const messages: AiMessage[] = [
      makeToolImageMsg(['A1', 'A2']),
      makeToolImageMsg(['B1', 'B2']),
      makeToolImageMsg(['C1', 'C2']),
      makeToolImageMsg(['D1', 'D2']),
    ]
    // 8 张，零变更
    expect(pruneToolImagesInMessages(messages)).toBe(false)

    // 追加 2 张（共 10 张）-> 保留最新 3 张：D2, E1, E2
    messages.push(makeToolImageMsg(['E1', 'E2']))
    expect(pruneToolImagesInMessages(messages)).toBe(true)
    expect(messages[0].images).toBeUndefined()
    expect(messages[1].images).toBeUndefined()
    expect(messages[2].images).toBeUndefined()
    expect(messages[3].images).toEqual(['data:image/jpeg;base64,D2'])
    expect(messages[4].images).toEqual(['data:image/jpeg;base64,E1', 'data:image/jpeg;base64,E2'])
  })
})
