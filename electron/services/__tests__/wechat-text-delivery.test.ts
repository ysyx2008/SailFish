import { describe, it, expect } from 'vitest'
import {
  WECHAT_TEXT_CHUNK_LIMIT,
  WECHAT_TEXT_MAX_CHUNKS,
  WECHAT_FILE_PREVIEW_MAX_LENGTH,
  formatWechatReplyFilename,
  planWechatTextDelivery,
  splitWechatText,
} from '../im/wechat/text-delivery'

const labels = {
  chunkLabel: (index: number, total: number) => `（${index}/${total}）`,
  fileNotice: (count: number) => `内容较长（共 ${count} 字），完整内容已作为 txt 文件发在下面：`,
}

describe('splitWechatText', () => {
  it('空字符串返回空数组，短文本原样返回', () => {
    expect(splitWechatText('')).toEqual([])
    expect(splitWechatText('你好，旗鱼', 100)).toEqual(['你好，旗鱼'])
    expect(splitWechatText('a'.repeat(100), 100)).toEqual(['a'.repeat(100)])
  })

  it('优先在空行段落边界切分', () => {
    const p1 = '甲'.repeat(60)
    const p2 = '乙'.repeat(60)
    const chunks = splitWechatText(`${p1}\n\n${p2}`, 100)
    expect(chunks).toEqual([p1, p2])
  })

  it('无空行时优先在换行符切分', () => {
    const l1 = '第一行内容'.repeat(12) // 60
    const l2 = '第二行内容'.repeat(12) // 60
    const chunks = splitWechatText(`${l1}\n${l2}`, 100)
    expect(chunks).toEqual([l1, l2])
  })

  it('无换行时优先在中文句号处切分且保留标点在上一句', () => {
    const s1 = '这是第一句'.repeat(12) + '。' // 61
    const s2 = '这是第二句'.repeat(12) + '。' // 61
    const chunks = splitWechatText(s1 + s2, 100)
    expect(chunks).toEqual([s1, s2])
  })

  it('切点落在单行行内代码中间时回退到开启反引号之前', () => {
    const prefix = '前缀文字'.repeat(20) // 80
    const code = '`AgentRecordStore`' // 18
    const suffix = '后续说明'.repeat(15) // 60
    // limit=90 会落在 `AgentRecordStore` 中间
    const chunks = splitWechatText(`${prefix} ${code} ${suffix}`, 90)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0]).not.toContain('`Agent')
    expect(chunks[1]).toContain('`AgentRecordStore`')
  })

  it('跨 fenced code block 时本段自动补闭合、下一段自动重开', () => {
    const head = '示例：\n```ts\n'
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`).join('\n')
    const tail = '\n```\n结束。'
    const full = head + lines + tail
    const chunks = splitWechatText(full, 120)

    expect(chunks.length).toBeGreaterThanOrEqual(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120)
    }
    expect(chunks[0].endsWith('\n```')).toBe(true)
    expect(chunks[1].startsWith('```ts\n')).toBe(true)
  })

  it('切点正好落在代码块闭合围栏后的空行时不误判为未闭合', () => {
    const block = '```ts\nconst a = 1\nconst b = 2\nconst c = 3\n```' // 45 chars
    const tail = '这里是代码块之后的普通说明文字。'.repeat(3)
    const full = `${block}\n\n${tail}`
    // limit=60：minSoft=24，优先选在闭合围栏后的 \n\n（index 45）
    const chunks = splitWechatText(full, 60)

    expect(chunks.length).toBe(2)
    expect(chunks[0]).toBe(block)
    expect(chunks[1]).toBe(tail)
    expect(chunks[1]).not.toContain('```ts')
  })

  it('跨代码块切分保留行内缩进与空行', () => {
    const full = '```py\n' + '    x = 1\n' + '    y = 2\n' + '\n' + '    z = 3\n' + '```'
    // 在第一段结束处切开，下一段应保留原本的空行和缩进
    const chunks = splitWechatText(full, 32)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0]).toContain('    x = 1')
    expect(chunks[1]).toContain('    z = 3')
    expect(chunks[1].startsWith('```py\n')).toBe(true)
  })

  it('不切断 emoji UTF-16 代理对', () => {
    const emojiText = '😀'.repeat(60) // 120 UTF-16 code units
    const chunks = splitWechatText(emojiText, 101) // 101 恰好落在代理对中间
    expect(chunks.length).toBe(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(101)
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = chunk.charCodeAt(i + 1)
          expect(next).toBeGreaterThanOrEqual(0xdc00)
          expect(next).toBeLessThanOrEqual(0xdfff)
          i++
        } else {
          expect(code < 0xdc00 || code > 0xdfff).toBe(true)
        }
      }
    }
  })

  it('连续无分隔长串硬切时仍保证每段长度不超过上限且不丢字符', () => {
    const raw = 'x'.repeat(250)
    const chunks = splitWechatText(raw, 100)
    expect(chunks.length).toBe(3)
    expect(chunks.every((c) => c.length <= 100)).toBe(true)
    expect(chunks.join('')).toBe(raw)
  })
})

describe('planWechatTextDelivery', () => {
  it('不超过 3500 字走单发模式', () => {
    const text = '字'.repeat(WECHAT_TEXT_CHUNK_LIMIT)
    const plan = planWechatTextDelivery(text, text, labels)
    expect(plan).toEqual({ kind: 'single', text })
  })

  it('3501~10500 字范围内拆分为 2~3 段并附序号，每段不超过上限', () => {
    const para = '段落内容测试。'.repeat(100) // 700
    const filtered = Array.from({ length: 12 }, () => para).join('\n\n') // ~8422
    const plan = planWechatTextDelivery(filtered, filtered, labels)
    expect(plan.kind).toBe('chunks')
    if (plan.kind !== 'chunks') return
    expect(plan.chunks.length).toBe(WECHAT_TEXT_MAX_CHUNKS)
    plan.chunks.forEach((chunk, i) => {
      expect(chunk.length).toBeLessThanOrEqual(WECHAT_TEXT_CHUNK_LIMIT)
      expect(chunk.endsWith(`（${i + 1}/${plan.chunks.length}）`)).toBe(true)
    })
  })

  it('超过 3 段转成预览 + 完整原文 .txt 文件方案，保留未经 markdown 过滤的原文', () => {
    const raw = '![图](https://example.com/a.png)\n\n' + '内容'.repeat(6000) // > 12000
    const filtered = '内容'.repeat(6000)
    const plan = planWechatTextDelivery(filtered, raw, labels)
    expect(plan.kind).toBe('file')
    if (plan.kind !== 'file') return
    expect(plan.fileContent).toBe(raw)
    expect(plan.totalChars).toBe(raw.length)
    expect(plan.previewText.length).toBeLessThanOrEqual(WECHAT_FILE_PREVIEW_MAX_LENGTH + 32)
    expect(plan.previewText).toContain(`共 ${raw.length} 字`)
  })
})

describe('formatWechatReplyFilename', () => {
  it('生成带时间戳且不含非法字符的 .txt 文件名', () => {
    const name = formatWechatReplyFilename('旗鱼/回复:测试', new Date(2026, 11, 23, 8, 5, 9))
    expect(name).toBe('旗鱼-回复-测试-20261223-080509.txt')
  })
})
