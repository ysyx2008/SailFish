/**
 * 微信长回复投递规划：三档阶梯（单发 / 有限分段 / 摘要 + .txt 文件）。
 *
 * 切分优先落在自然边界（空行段落 → 换行 → 句末标点 → 空白 → 硬切），
 * 避免切断 emoji 代理对、单行行内代码，以及跨 fenced code block 时自动闭合/重开。
 */

/** 微信单条文本安全字符上限 */
export const WECHAT_TEXT_CHUNK_LIMIT = 3500

/** 微信最多拆分的文本段数（超出则转为摘要 + .txt 附件） */
export const WECHAT_TEXT_MAX_CHUNKS = 3

/** 转文件模式下的开头预览字符上限 */
export const WECHAT_FILE_PREVIEW_MAX_LENGTH = 800

/** 为末尾分页序号（如 "\n\n（1/3）"）预留的字符数 */
const PART_LABEL_RESERVE = 16

const SENTENCE_END_CJK = new Set(['。', '！', '？', '；'])
const SENTENCE_END_ASCII = new Set(['.', '!', '?', ';'])

export interface WechatTextDeliveryLabels {
  chunkLabel: (index: number, total: number) => string
  fileNotice: (totalChars: number) => string
}

export type WechatTextDeliveryPlan =
  | { kind: 'single'; text: string }
  | { kind: 'chunks'; chunks: string[] }
  | { kind: 'file'; previewText: string; fileContent: string; totalChars: number }

export interface WechatTextDeliveryOptions {
  chunkLimit?: number
  maxChunks?: number
  previewMaxLength?: number
}

interface FenceState {
  char: '`' | '~'
  count: number
  openingLine: string
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function adjustSurrogateBoundary(text: string, index: number, minIndex: number): number {
  let i = index
  if (i > minIndex && i < text.length && isLowSurrogate(text.charCodeAt(i))) {
    i -= 1
  }
  return i
}

/** 扫描 [start, end) 后的 fenced code block 状态 */
function scanFenceState(text: string, start: number, end: number): FenceState | null {
  let state: FenceState | null = null
  let lineStart = start

  while (lineStart < end) {
    const nl = text.indexOf('\n', lineStart)
    // 如果这一行在 end 之后才结束，只当 lineStart < end 并且是完整的行前缀来判定
    const lineEnd = nl !== -1 && nl < end ? nl : end
    const line = text.slice(lineStart, lineEnd)

    if (!state) {
      const openMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/)
      if (openMatch) {
        const marker = openMatch[1]
        const info = openMatch[2]
        // 反引号 fence 的 info string 中不能再包含反引号（CommonMark）
        if (!(marker[0] === '`' && info.includes('`'))) {
          state = {
            char: marker[0] as '`' | '~',
            count: marker.length,
            openingLine: line.trimEnd(),
          }
        }
      }
    } else if (nl !== -1 && nl <= end) {
      // 只有完整出现的行才能闭合代码块（切点恰好落在闭合行末尾换行符时也算完整行）
      const closeMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch && closeMatch[1][0] === state.char && closeMatch[1].length >= state.count) {
        state = null
      }
    }

    if (nl === -1 || nl >= end) break
    lineStart = nl + 1
  }

  return state
}

/**
 * 若切点落在单行行内代码 `...` 中间，尝试回退到开启反引号之前。
 */
function avoidInlineCodeSplit(text: string, pos: number, cut: number, minBacktrack: number): number {
  const lineStart = Math.max(pos, text.lastIndexOf('\n', cut - 1) + 1)
  const nextNl = text.indexOf('\n', cut)
  const lineEnd = nextNl === -1 ? text.length : nextNl

  const before = text.slice(lineStart, cut)
  let inCode = false
  let openIdx = -1
  let i = 0
  while (i < before.length) {
    if (before[i] === '`') {
      let tickLen = 1
      while (i + tickLen < before.length && before[i + tickLen] === '`') tickLen++
      if (!inCode) {
        inCode = true
        openIdx = lineStart + i
      } else {
        inCode = false
        openIdx = -1
      }
      i += tickLen
      continue
    }
    i++
  }

  if (!inCode || openIdx < minBacktrack || openIdx <= pos) return cut
  // 确保该行后面确实有闭合反引号
  if (text.indexOf('`', cut) !== -1 && text.indexOf('`', cut) < lineEnd) {
    return openIdx
  }
  return cut
}

function findPreferredCut(text: string, pos: number, limit: number): { cut: number; skipLen: number } {
  const maxEnd = Math.min(text.length, pos + limit)
  const minSoft = pos + Math.floor(limit * 0.4)

  // 1. 空行段落（\n\n）
  const paraIdx = text.lastIndexOf('\n\n', maxEnd - 2)
  if (paraIdx >= minSoft) {
    return { cut: paraIdx, skipLen: 2 }
  }

  // 2. 换行（\n）
  const nlIdx = text.lastIndexOf('\n', maxEnd - 1)
  if (nlIdx >= minSoft) {
    return { cut: nlIdx, skipLen: 1 }
  }

  // 3. 句末标点
  for (let i = maxEnd - 1; i >= minSoft; i--) {
    const ch = text[i]
    if (SENTENCE_END_CJK.has(ch)) {
      return { cut: i + 1, skipLen: 0 }
    }
    if (SENTENCE_END_ASCII.has(ch) && i + 1 < text.length && /\s/.test(text[i + 1])) {
      return { cut: i + 1, skipLen: 1 }
    }
  }

  // 4. 空白字符
  for (let i = maxEnd - 1; i >= minSoft; i--) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t') {
      return { cut: i, skipLen: 1 }
    }
  }

  // 5. 硬切（保护代理对）
  return { cut: adjustSurrogateBoundary(text, maxEnd, pos + 1), skipLen: 0 }
}

/**
 * 按自然边界切分文本，保证每段长度不超过 maxLen，并尽量保持行内代码、代码块与 emoji 完整。
 */
export function splitWechatText(text: string, maxLen: number = WECHAT_TEXT_CHUNK_LIMIT): string[] {
  if (!text) return []
  if (maxLen <= 0 || text.length <= maxLen) return [text]

  const chunks: string[] = []
  let remaining = text

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining)
      break
    }

    let { cut, skipLen } = findPreferredCut(remaining, 0, maxLen)
    let fence = scanFenceState(remaining, 0, cut)

    if (!fence && remaining[cut] !== '\n') {
      const safeCut = avoidInlineCodeSplit(remaining, 0, cut, Math.floor(maxLen * 0.25))
      if (safeCut !== cut) {
        cut = safeCut
        skipLen = 0
      }
    }

    if (fence) {
      const closeMarker = fence.char.repeat(fence.count)
      const closeSuffix = `\n${closeMarker}`
      const reopenPrefix = `${fence.openingLine}\n`

      // 只有确保闭合后仍能装下至少一些正文、且重开前缀不过长时，才补闭合/重开
      if (closeSuffix.length < maxLen - 1 && reopenPrefix.length < Math.floor(maxLen * 0.5)) {
        const innerMax = maxLen - closeSuffix.length
        const inner = findPreferredCut(remaining, 0, innerMax)
        // 尽量不在代码块里按空格乱切；优先换行，其次硬切
        const innerNl = remaining.lastIndexOf('\n', innerMax - 1)
        const adjustedCut = innerNl >= Math.floor(innerMax * 0.4)
          ? innerNl
          : inner.cut <= innerMax
            ? inner.cut
            : adjustSurrogateBoundary(remaining, innerMax, 1)
        const adjustedSkip = adjustedCut === innerNl ? 1 : adjustedCut === inner.cut ? inner.skipLen : 0

        // 重新核对调整后的切点是否仍在同一个代码块内
        fence = scanFenceState(remaining, 0, adjustedCut)
        cut = adjustedCut
        skipLen = adjustedSkip

        if (fence && cut > 0) {
          const piece = remaining.slice(0, cut).replace(/\n+$/, '')
          const rest = remaining.slice(cut + skipLen)
          chunks.push(piece + closeSuffix)
          remaining = rest ? reopenPrefix + rest : ''
          continue
        }
      }
    }

    cut = adjustSurrogateBoundary(remaining, cut, 1)
    if (cut <= 0) {
      cut = adjustSurrogateBoundary(remaining, Math.min(remaining.length, maxLen), 1)
      skipLen = 0
    }

    const piece = remaining.slice(0, cut).replace(/\n+$/, '')
    const rest = remaining.slice(cut + skipLen).replace(/^\n+/, '')
    if (piece.length > 0) {
      chunks.push(piece)
    } else if (remaining.slice(0, cut).length > 0) {
      chunks.push(remaining.slice(0, cut))
    }
    remaining = rest
  }

  return chunks
}

/**
 * 生成安全的 .txt 回复附件文件名（无非法路径字符）。
 */
export function formatWechatReplyFilename(prefix: string, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const safePrefix = prefix.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'sailfish-reply'
  return `${safePrefix}-${stamp}.txt`
}

/**
 * 按三档阶梯规划微信文本投递：
 * 1) filteredText <= chunkLimit → 单条直发
 * 2) 分段后 <= maxChunks → 按段顺序发送（末尾附分段序号）
 * 3) 超出 maxChunks → 先发开头预览 + 说明，完整原文作为 .txt 文件发送
 */
export function planWechatTextDelivery(
  filteredText: string,
  rawText: string,
  labels: WechatTextDeliveryLabels,
  options?: WechatTextDeliveryOptions,
): WechatTextDeliveryPlan {
  const chunkLimit = options?.chunkLimit ?? WECHAT_TEXT_CHUNK_LIMIT
  const maxChunks = options?.maxChunks ?? WECHAT_TEXT_MAX_CHUNKS
  const previewMaxLength = options?.previewMaxLength ?? WECHAT_FILE_PREVIEW_MAX_LENGTH

  if (filteredText.length <= chunkLimit) {
    return { kind: 'single', text: filteredText }
  }

  const bodyLimit = Math.max(1, chunkLimit - PART_LABEL_RESERVE)
  const rawChunks = splitWechatText(filteredText, bodyLimit)

  if (rawChunks.length <= maxChunks) {
    const total = rawChunks.length
    const chunks = rawChunks.map((chunk, idx) => {
      const label = `\n\n${labels.chunkLabel(idx + 1, total)}`
      if (chunk.length + label.length <= chunkLimit) {
        return chunk + label
      }
      return chunk
    })
    return { kind: 'chunks', chunks }
  }

  const totalChars = rawText.length
  const notice = labels.fileNotice(totalChars)
  const previewBudget = Math.max(100, previewMaxLength - notice.length - 4)
  const previewExcerpt = splitWechatText(filteredText, previewBudget)[0]?.trim() || ''
  const previewText = previewExcerpt
    ? `${previewExcerpt}\n\n...\n\n${notice}`
    : notice

  return {
    kind: 'file',
    previewText,
    fileContent: rawText,
    totalChars,
  }
}
