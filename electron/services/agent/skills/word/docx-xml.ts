/**
 * Docx XML 操作模块
 * 提供直接操作 .docx ZIP/XML 的核心函数
 * 用于编辑已有文档时保留原始格式
 */

import * as fs from 'fs'
import JSZip from 'jszip'

// ============ 文件读写 ============

/**
 * 读取 docx 文件，返回 JSZip 实例和 document.xml 内容
 */
export async function readDocx(filePath: string): Promise<{ zip: JSZip; documentXml: string }> {
  const data = fs.readFileSync(filePath)
  const zip = await JSZip.loadAsync(data)

  const docFile = zip.file('word/document.xml')
  if (!docFile) {
    throw new Error('无效的 docx 文件：找不到 word/document.xml')
  }

  const documentXml = await docFile.async('string')
  return { zip, documentXml }
}

/**
 * 写回文件
 * 覆盖已有文件前的备份由调用方在写入前处理
 */
export async function writeDocx(filePath: string, zip: JSZip, documentXml: string): Promise<void> {
  // 更新 document.xml
  zip.file('word/document.xml', documentXml)

  // 写回文件
  const buffer = await zip.generateAsync({ type: 'nodebuffer' })
  fs.writeFileSync(filePath, buffer)
}

const DEFAULT_PARAGRAPH_FONT_STYLE_XML =
  '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>'

/**
 * 补齐 docx@9 内置样式引用但未定义的 DefaultParagraphFont 字符样式，
 * 消除 Hyperlink/Footnote/Endnote 等 5 条悬空 basedOn 警告。
 */
export async function ensureDefaultParagraphFontStyle(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer)
  const stylesFile = zip.file('word/styles.xml')
  if (!stylesFile) return buffer

  const stylesXml = await stylesFile.async('string')
  if (
    /w:styleId="DefaultParagraphFont"/.test(stylesXml) ||
    !/<w:basedOn\s+w:val="DefaultParagraphFont"/.test(stylesXml)
  ) {
    return buffer
  }
  if (!stylesXml.includes('</w:styles>')) return buffer

  zip.file('word/styles.xml', stylesXml.replace('</w:styles>', `${DEFAULT_PARAGRAPH_FONT_STYLE_XML}</w:styles>`))
  return await zip.generateAsync({ type: 'nodebuffer' }) as Buffer
}

// ============ 段落操作 ============

/**
 * 提取所有段落的原始 XML 和文本
 * 返回数组，每个元素包含段落的起止位置和纯文本
 */
export interface ParagraphInfo {
  /** 段落在 document.xml 中的起始位置 */
  start: number
  /** 段落在 document.xml 中的结束位置（含 </w:p>） */
  end: number
  /** 段落纯文本（所有 run 的文本拼接） */
  text: string
  /** 段落的原始 XML */
  xml: string
}

/**
 * 从 document.xml 中提取所有段落信息
 */
export function getParagraphs(documentXml: string): ParagraphInfo[] {
  const paragraphs: ParagraphInfo[] = []

  // 匹配 <w:p ...>...</w:p> 和自闭合的 <w:p ... />
  const pRegex = /<w:p[\s>]/g
  let match: RegExpExecArray | null

  while ((match = pRegex.exec(documentXml)) !== null) {
    const startPos = match.index

    // 检查是否是自闭合标签
    const selfCloseCheck = documentXml.indexOf('/>', startPos)
    const openTagEnd = documentXml.indexOf('>', startPos)

    if (selfCloseCheck === openTagEnd - 1 && selfCloseCheck < documentXml.indexOf('<', startPos + 1)) {
      // 自闭合 <w:p ... />
      const endPos = openTagEnd + 1
      const xml = documentXml.substring(startPos, endPos)
      paragraphs.push({ start: startPos, end: endPos, text: '', xml })
      continue
    }

    // 找到对应的 </w:p>，需要处理嵌套
    let depth = 1
    let searchPos = openTagEnd + 1
    let endPos = -1

    while (depth > 0 && searchPos < documentXml.length) {
      const nextOpen = documentXml.indexOf('<w:p', searchPos)
      const nextClose = documentXml.indexOf('</w:p>', searchPos)

      if (nextClose === -1) break

      if (nextOpen !== -1 && nextOpen < nextClose) {
        // 检查是否是 <w:p 标签（不是 <w:pPr 等）
        const charAfter = documentXml[nextOpen + 4]
        if (charAfter === ' ' || charAfter === '>' || charAfter === '/') {
          depth++
        }
        searchPos = nextOpen + 4
      } else {
        depth--
        if (depth === 0) {
          endPos = nextClose + '</w:p>'.length
        }
        searchPos = nextClose + '</w:p>'.length
      }
    }

    if (endPos === -1) continue

    const xml = documentXml.substring(startPos, endPos)
    const text = extractTextFromParagraphXml(xml)
    paragraphs.push({ start: startPos, end: endPos, text, xml })
  }

  return paragraphs
}

/**
 * 从段落 XML 中提取纯文本
 * 收集所有 <w:t> 和 <w:t xml:space="preserve"> 中的文本
 */
export function extractTextFromParagraphXml(paragraphXml: string): string {
  const texts: string[] = []
  // 匹配 <w:t>text</w:t> 或 <w:t xml:space="preserve">text</w:t>
  const tRegex = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
  let tMatch: RegExpExecArray | null

  while ((tMatch = tRegex.exec(paragraphXml)) !== null) {
    texts.push(tMatch[1])
  }

  return texts.join('')
}

/**
 * 在段落 XML 中替换文本，保留所有格式
 *
 * 核心算法：
 * 1. 收集段落内所有 <w:t> 元素的文本和位置
 * 2. 拼接成完整段落文本
 * 3. 在拼接文本中查找匹配
 * 4. 根据匹配位置反推到各个 <w:t> 元素中进行替换
 * 5. 保持所有 <w:rPr> 等格式标签不变
 */
export interface TrackedRevisionOptions {
  author: string
  date?: string
  nextRevId?: () => number
}

/**
 * 扫描 document.xml 已有 w:id，返回不冲突的自增修订 ID 生成器
 */
export function createRevisionIdGenerator(documentXml: string): () => number {
  let maxId = 0
  for (const m of documentXml.matchAll(/\bw:id="(\d+)"/g)) {
    const n = parseInt(m[1], 10)
    if (n > maxId) maxId = n
  }
  return () => ++maxId
}

function buildTrackedRevisionXml(
  oldTextXml: string,
  newTextPlain: string,
  rPr: string,
  opts: TrackedRevisionOptions
): string {
  const nextId = opts.nextRevId ?? (() => 1)
  const author = escapeXml(opts.author || '审阅者')
  const date = escapeXml(opts.date || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
  let out = ''
  if (oldTextXml) {
    out += `<w:del w:id="${nextId()}" w:author="${author}" w:date="${date}"><w:r>${rPr}<w:delText xml:space="preserve">${oldTextXml}</w:delText></w:r></w:del>`
  }
  if (newTextPlain) {
    out += `<w:ins w:id="${nextId()}" w:author="${author}" w:date="${date}"><w:r>${rPr}<w:t xml:space="preserve">${escapeXml(newTextPlain)}</w:t></w:r></w:ins>`
  }
  return out
}

function replaceTextInParagraphXmlTracked(
  paragraphXml: string,
  findText: string,
  replaceText: string,
  caseSensitive: boolean,
  revisionOpts: TrackedRevisionOptions
): { xml: string; count: number } {
  interface RunSpan {
    start: number
    end: number
    rPr: string
    text: string
    textOffset: number
  }

  const runs: RunSpan[] = []
  const runRegex = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g
  let runMatch: RegExpExecArray | null
  let textOffset = 0

  while ((runMatch = runRegex.exec(paragraphXml)) !== null) {
    const inner = runMatch[1]
    const tParts: string[] = []
    const tRegex = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRegex.exec(inner)) !== null) {
      tParts.push(tm[1])
    }
    if (tParts.length === 0) continue
    const rPrMatch = inner.match(/<w:rPr>[\s\S]*?<\/w:rPr>/)
    const text = tParts.join('')
    runs.push({
      start: runMatch.index,
      end: runMatch.index + runMatch[0].length,
      rPr: rPrMatch ? rPrMatch[0] : '',
      text,
      textOffset,
    })
    textOffset += text.length
  }

  if (runs.length === 0) return { xml: paragraphXml, count: 0 }

  const fullText = runs.map(r => r.text).join('')
  const escapedFind = findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(escapedFind, caseSensitive ? 'g' : 'gi')
  const matches: { index: number; length: number }[] = []
  let regexMatch: RegExpExecArray | null
  while ((regexMatch = regex.exec(fullText)) !== null) {
    matches.push({ index: regexMatch.index, length: regexMatch[0].length })
  }
  if (matches.length === 0) return { xml: paragraphXml, count: 0 }

  // 把共享同一 run 的相邻命中聚合为组，避免同一 <w:r> 内多次命中相互覆盖
  interface MatchGroup {
    firstRunIdx: number
    lastRunIdx: number
    items: { index: number; length: number }[]
  }
  const groups: MatchGroup[] = []
  for (const m of matches) {
    const mStart = m.index
    const mEnd = m.index + m.length
    let firstRunIdx = -1
    let lastRunIdx = -1
    for (let ri = 0; ri < runs.length; ri++) {
      const rStart = runs[ri].textOffset
      const rEnd = rStart + runs[ri].text.length
      if (rEnd > mStart && rStart < mEnd) {
        if (firstRunIdx === -1) firstRunIdx = ri
        lastRunIdx = ri
      }
    }
    if (firstRunIdx === -1) continue
    const prev = groups[groups.length - 1]
    if (prev && firstRunIdx <= prev.lastRunIdx) {
      prev.lastRunIdx = Math.max(prev.lastRunIdx, lastRunIdx)
      prev.items.push(m)
    } else {
      groups.push({ firstRunIdx, lastRunIdx, items: [m] })
    }
  }

  // 从后往前替换每个 run 组
  let result = paragraphXml
  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const g = groups[gi]
    const firstRun = runs[g.firstRunIdx]
    const lastRun = runs[g.lastRunIdx]
    const groupTextStart = firstRun.textOffset
    const groupTextEnd = lastRun.textOffset + lastRun.text.length

    let replacement = ''
    let cursor = groupTextStart
    for (const m of g.items) {
      const mStart = m.index
      const mEnd = m.index + m.length
      if (mStart > cursor) {
        const keepSlice = fullText.slice(cursor, mStart)
        replacement += `<w:r>${firstRun.rPr}<w:t xml:space="preserve">${keepSlice}</w:t></w:r>`
      }
      const matchedXmlText = fullText.slice(mStart, mEnd)
      replacement += buildTrackedRevisionXml(matchedXmlText, replaceText, firstRun.rPr, revisionOpts)
      cursor = mEnd
    }
    if (cursor < groupTextEnd) {
      const tailSlice = fullText.slice(cursor, groupTextEnd)
      replacement += `<w:r>${lastRun.rPr}<w:t xml:space="preserve">${tailSlice}</w:t></w:r>`
    }

    result = result.substring(0, firstRun.start) + replacement + result.substring(lastRun.end)
  }

  return { xml: result, count: matches.length }
}

export function replaceTextInParagraphXml(
  paragraphXml: string,
  findText: string,
  replaceText: string,
  caseSensitive: boolean = false,
  revisionOpts?: TrackedRevisionOptions
): { xml: string; count: number } {
  if (revisionOpts) {
    return replaceTextInParagraphXmlTracked(paragraphXml, findText, replaceText, caseSensitive, revisionOpts)
  }
  // 收集所有 <w:t> 的信息
  interface TElement {
    fullMatch: string   // 完整匹配 <w:t ...>text</w:t>
    text: string        // 文本内容
    start: number       // 在 paragraphXml 中的起始位置
    end: number         // 在 paragraphXml 中的结束位置
    textOffset: number  // 在拼接文本中的起始偏移
  }

  const tElements: TElement[] = []
  const tRegex = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
  let tMatch: RegExpExecArray | null
  let textOffset = 0

  while ((tMatch = tRegex.exec(paragraphXml)) !== null) {
    tElements.push({
      fullMatch: tMatch[0],
      text: tMatch[1],
      start: tMatch.index,
      end: tMatch.index + tMatch[0].length,
      textOffset
    })
    textOffset += tMatch[1].length
  }

  if (tElements.length === 0) return { xml: paragraphXml, count: 0 }

  // 拼接完整文本
  const fullText = tElements.map(t => t.text).join('')

  // 查找所有匹配
  const escapedFind = findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(escapedFind, caseSensitive ? 'g' : 'gi')
  const matches: { index: number; length: number }[] = []
  let regexMatch: RegExpExecArray | null

  while ((regexMatch = regex.exec(fullText)) !== null) {
    matches.push({ index: regexMatch.index, length: regexMatch[0].length })
  }

  if (matches.length === 0) return { xml: paragraphXml, count: 0 }

  // 构建新的文本内容
  // 将匹配应用到各个 t 元素
  // 使用字符级映射：对于拼接文本中的每个字符，记录它属于哪个 t 元素的哪个位置
  let newFullText = fullText
  // 从后往前替换，避免偏移问题
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]
    newFullText = newFullText.substring(0, m.index) + replaceText + newFullText.substring(m.index + m.length)
  }

  // 按原始 run 边界回填：未改动的字留在原 run；跨 run 的替换按各 run
  // 原先占的字数切开，多出来的字进最后一个被命中的 run。
  // 这样「开头两字加粗、后文正常」替换整段后，不会整段变成加粗。
  const newTexts = distributeTextToRuns(fullText, newFullText, tElements.map(t => t.text), matches, replaceText)

  // 从后往前替换 XML 中的 t 元素
  let result = paragraphXml
  for (let i = tElements.length - 1; i >= 0; i--) {
    const te = tElements[i]
    const newText = escapeXml(newTexts[i])
    // 保留 <w:t> 的属性（如 xml:space="preserve"）
    const tagStart = te.fullMatch.indexOf('>') + 1
    const tagEnd = te.fullMatch.lastIndexOf('<')
    const prefix = te.fullMatch.substring(0, tagStart)
    const suffix = te.fullMatch.substring(tagEnd)

    // 如果新文本为空且原始有 space preserve，保留属性
    let newTag: string
    if (newText === '' && !prefix.includes('xml:space')) {
      // 用 lastIndexOf 找到标签结束的 >，避免替换属性值中的 >
      const lastGt = prefix.lastIndexOf('>')
      newTag = prefix.substring(0, lastGt) + ' xml:space="preserve">' + suffix
    } else if (newText !== '' && !prefix.includes('xml:space')) {
      newTag = prefix + newText + suffix
    } else {
      newTag = prefix + newText + suffix
    }

    result = result.substring(0, te.start) + newTag + result.substring(te.end)
  }

  return { xml: result, count: matches.length }
}

/**
 * 将替换后的新文本按照原始 run 分布重新分配。
 * 跨 run 的替换按各 run 原先占的字数切开，多出的字进最后一个被命中的 run。
 */
function distributeTextToRuns(
  oldFullText: string,
  newFullText: string,
  oldRunTexts: string[],
  matches: { index: number; length: number }[],
  replaceText: string
): string[] {
  if (oldRunTexts.length === 1) {
    return [newFullText]
  }

  // 创建字符映射：原始文本中每个字符对应的 run 索引
  const charToRun: number[] = []
  for (let runIdx = 0; runIdx < oldRunTexts.length; runIdx++) {
    for (let c = 0; c < oldRunTexts[runIdx].length; c++) {
      charToRun.push(runIdx)
    }
  }

  // 构建新的 run 文本
  const newRunTexts = oldRunTexts.map(() => '')

  // 构建 "段" 列表（未替换段 + 替换段 交替）
  interface Segment {
    type: 'keep' | 'replace'
    startInOld: number
    endInOld: number
    text: string
  }

  const segments: Segment[] = []
  let pos = 0
  for (const m of matches) {
    if (m.index > pos) {
      segments.push({
        type: 'keep',
        startInOld: pos,
        endInOld: m.index,
        text: oldFullText.substring(pos, m.index)
      })
    }
    segments.push({
      type: 'replace',
      startInOld: m.index,
      endInOld: m.index + m.length,
      text: replaceText
    })
    pos = m.index + m.length
  }
  if (pos < oldFullText.length) {
    segments.push({
      type: 'keep',
      startInOld: pos,
      endInOld: oldFullText.length,
      text: oldFullText.substring(pos)
    })
  }

  for (const seg of segments) {
    if (seg.type === 'keep') {
      for (let i = seg.startInOld; i < seg.endInOld; i++) {
        const runIdx = charToRun[i]
        if (runIdx !== undefined) {
          newRunTexts[runIdx] += oldFullText[i]
        }
      }
    } else {
      appendReplacementAcrossRuns(seg.text, seg.startInOld, seg.endInOld, charToRun, newRunTexts)
    }
  }

  return newRunTexts
}

/** 跨 run 替换：前面的 run 保持原占用字数，多出的字进最后一个被命中的 run。 */
function appendReplacementAcrossRuns(
  replaceText: string,
  startInOld: number,
  endInOld: number,
  charToRun: number[],
  newRunTexts: string[]
): void {
  const runOrder: number[] = []
  const runLens = new Map<number, number>()
  for (let i = startInOld; i < endInOld; i++) {
    const runIdx = charToRun[i]
    if (runIdx === undefined) continue
    if (!runLens.has(runIdx)) {
      runLens.set(runIdx, 0)
      runOrder.push(runIdx)
    }
    runLens.set(runIdx, (runLens.get(runIdx) ?? 0) + 1)
  }

  if (runOrder.length === 0) {
    newRunTexts[0] = (newRunTexts[0] ?? '') + replaceText
    return
  }
  if (runOrder.length === 1) {
    newRunTexts[runOrder[0]] += replaceText
    return
  }

  let offset = 0
  for (let i = 0; i < runOrder.length; i++) {
    const runIdx = runOrder[i]
    if (i === runOrder.length - 1) {
      newRunTexts[runIdx] += replaceText.slice(offset)
    } else {
      const take = Math.min(runLens.get(runIdx) ?? 0, Math.max(0, replaceText.length - offset))
      newRunTexts[runIdx] += replaceText.slice(offset, offset + take)
      offset += take
    }
  }
}

/**
 * 在段落属性 <w:pPr><w:rPr> 中写入段落标记修订（<w:ins/> 或 <w:del/>），遵循 CT_ParaRPr 顺序（ins/del 在最前）
 */
function markParagraphBreakRevision(
  pPr: string,
  tag: 'ins' | 'del',
  revId: number,
  author: string,
  date: string
): string {
  const revMark = `<w:${tag} w:id="${revId}" w:author="${author}" w:date="${date}"/>`
  const selfCloseRe = new RegExp(`<w:${tag}(?:\\s[^>]*)?\\/>`, 'g')
  if (!pPr) {
    return `<w:pPr><w:rPr>${revMark}</w:rPr></w:pPr>`
  }
  if (/<w:pPr(?:\s[^>]*)?\/>/.test(pPr)) {
    return pPr.replace(/<w:pPr(\s[^>]*)?\/>/, (_, attrs = '') => `<w:pPr${attrs}><w:rPr>${revMark}</w:rPr></w:pPr>`)
  }
  if (/<w:rPr\s*\/>/.test(pPr)) {
    return pPr.replace(/<w:rPr\s*\/>/, `<w:rPr>${revMark}</w:rPr>`)
  }
  if (/<w:rPr>[\s\S]*?<\/w:rPr>/.test(pPr)) {
    return pPr.replace(/<w:rPr>([\s\S]*?)<\/w:rPr>/, (_, inner) => {
      const cleaned = inner.replace(selfCloseRe, '')
      return `<w:rPr>${revMark}${cleaned}</w:rPr>`
    })
  }
  // 无 <w:rPr>：插入到 <w:pPrChange> 或 </w:pPr> 之前
  if (/<w:pPrChange\b/.test(pPr)) {
    return pPr.replace(/<w:pPrChange\b/, `<w:rPr>${revMark}</w:rPr>$&`)
  }
  return pPr.replace('</w:pPr>', `<w:rPr>${revMark}</w:rPr></w:pPr>`)
}

/**
 * 在段落 XML 的剩余内容（<w:pPr> 之后）里，原地把每个未包裹在 <w:del>/<w:ins> 中的 <w:r>
 * （包括 <w:hyperlink> 内的 <w:r>）包裹为 <w:ins> 或 <w:del>；
 * 删除时将 <w:t> 原地改为 <w:delText>，保留原始 XML 实体、多 run 格式、<w:br/>、<w:tab/> 与图片。
 */
function wrapRunsWithRevision(
  bodyXml: string,
  tag: 'ins' | 'del',
  author: string,
  date: string,
  nextId: () => number
): string {
  const wrapSingleRun = (runXml: string): string => {
    const inner = tag === 'del'
      ? runXml
        .replace(/<w:t(?=[\s>/])/g, '<w:delText')
        .replace(/<\/w:t>/g, '</w:delText>')
      : runXml
    return `<w:${tag} w:id="${nextId()}" w:author="${author}" w:date="${date}">${inner}</w:${tag}>`
  }

  // 只处理未在 <w:del> / <w:ins> 内的顶层 <w:r> 与 <w:hyperlink> 内的 <w:r>
  let out = ''
  let i = 0
  while (i < bodyXml.length) {
    const revMatch = bodyXml.slice(i).match(/<w:(ins|del)(?=[\s>])/)
    const runMatch = bodyXml.slice(i).match(/<w:r(?=[\s>])/)
    const hlMatch = bodyXml.slice(i).match(/<w:hyperlink(?=[\s>])/)

    const candidates = [
      revMatch ? { kind: 'rev' as const, offset: revMatch.index ?? 0, tagName: `w:${revMatch[1]}` } : null,
      runMatch ? { kind: 'run' as const, offset: runMatch.index ?? 0, tagName: 'w:r' } : null,
      hlMatch ? { kind: 'hl' as const, offset: hlMatch.index ?? 0, tagName: 'w:hyperlink' } : null,
    ].filter((c): c is NonNullable<typeof c> => c !== null)

    if (candidates.length === 0) {
      out += bodyXml.slice(i)
      break
    }

    candidates.sort((a, b) => a.offset - b.offset)
    const next = candidates[0]
    const start = i + next.offset
    out += bodyXml.slice(i, start)

    const end = findMatchingTagEnd(bodyXml, start, next.tagName)
    if (end < 0) {
      out += bodyXml.slice(start)
      break
    }

    const chunk = bodyXml.slice(start, end)
    if (next.kind === 'rev') {
      // 保留已有修订节点原样，不嵌套破坏结构
      out += chunk
    } else if (next.kind === 'run') {
      out += wrapSingleRun(chunk)
    } else {
      // <w:hyperlink> 内递归包裹 <w:r>，保持外层超链接结构合法
      const openEnd = chunk.indexOf('>')
      const closeStart = chunk.lastIndexOf('</w:hyperlink>')
      if (openEnd >= 0 && closeStart > openEnd) {
        const inner = chunk.slice(openEnd + 1, closeStart)
        out += chunk.slice(0, openEnd + 1) + wrapRunsWithRevision(inner, tag, author, date, nextId) + chunk.slice(closeStart)
      } else {
        out += chunk
      }
    }
    i = end
  }
  return out
}

/**
 * 找到从 start 处开始的同名 XML 元素的闭合结束位置（支持自闭合与嵌套同名元素）。
 */
function findMatchingTagEnd(xml: string, start: number, tagName: string): number {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`<(\\/?)${escaped}(?=[\\s>/])[^>]*?(\\/?)>`, 'g')
  re.lastIndex = start
  let depth = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const isClose = m[1] === '/'
    const isSelfClose = m[2] === '/'
    if (isSelfClose) {
      if (depth === 0) return m.index + m[0].length
      continue
    }
    if (isClose) {
      depth--
      if (depth === 0) return m.index + m[0].length
    } else {
      depth++
    }
  }
  return -1
}

/**
 * 在容器 XML 的直接子元素中，查找第 targetOrdinal 个（1-based）指定标签的起止范围。
 */
function findDirectChildByOrdinal(
  xml: string,
  containerStart: number,
  containerEnd: number,
  targetTag: string,
  targetOrdinal: number
): { start: number; end: number } | null {
  if (targetOrdinal < 1) return null
  const tokenRe = /<(\/?)([a-zA-Z0-9_:-]+)(?=[\s>/])[^>]*?(\/?)>/g
  tokenRe.lastIndex = containerStart
  let depth = 0
  let count = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(xml)) !== null && m.index < containerEnd) {
    const isClose = m[1] === '/'
    const tag = m[2]
    const isSelfClose = m[3] === '/'
    if (isClose) {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && tag === targetTag) {
      count++
      const elEnd = isSelfClose ? m.index + m[0].length : findMatchingTagEnd(xml, m.index, tag)
      if (elEnd < 0) return null
      if (count === targetOrdinal) {
        return { start: m.index, end: elEnd }
      }
      tokenRe.lastIndex = elEnd
      continue
    }
    if (!isSelfClose) {
      depth++
    }
  }
  return null
}

/**
 * 将 OfficeCLI 段落 DOM 路径（如 /body/p[2]、/body/tbl[1]/tr[1]/tc[1]/p[2]、/body/p[@paraId=00100004]）
 * 解析为 getParagraphs() 的 0-based 索引。仅匹配段落节点，非段落路径（如表格/行/图片）返回 -1。
 */
export function resolveParagraphIndexByDomPath(documentXml: string, domPath: string): number {
  const trimmed = domPath.trim()
  const paragraphs = getParagraphs(documentXml)

  const paraIdMatch = trimmed.match(/\/p\[@paraId=([0-9a-fA-F]+)\]$/)
  if (paraIdMatch) {
    const targetId = paraIdMatch[1].toLowerCase()
    return paragraphs.findIndex(p => {
      const m = p.xml.match(/^<w:p[^>]*\bw14:paraId="([^"]+)"/i)
      return m?.[1]?.toLowerCase() === targetId
    })
  }

  if (!trimmed.startsWith('/body/')) return -1
  const segments = trimmed.slice('/body/'.length).split('/').filter(Boolean)
  if (segments.length === 0) return -1

  const bodyStartMatch = documentXml.match(/<w:body(?:\s[^>]*)?>/)
  if (!bodyStartMatch || bodyStartMatch.index === undefined) return -1
  let rangeStart = bodyStartMatch.index + bodyStartMatch[0].length
  let rangeEnd = documentXml.lastIndexOf('</w:body>')
  if (rangeEnd <= rangeStart) return -1

  const tagMap: Record<string, string> = {
    p: 'w:p',
    tbl: 'w:tbl',
    tr: 'w:tr',
    tc: 'w:tc',
  }

  for (let i = 0; i < segments.length; i++) {
    const sm = segments[i].match(/^(p|tbl|tr|tc)\[(\d+)\]$/)
    if (!sm) return -1
    const tag = tagMap[sm[1]]
    const ordinal = parseInt(sm[2], 10)
    const isLast = i === segments.length - 1
    if (isLast && tag !== 'w:p') return -1

    const found = findDirectChildByOrdinal(documentXml, rangeStart, rangeEnd, tag, ordinal)
    if (!found) return -1
    if (isLast) {
      return paragraphs.findIndex(p => p.start === found.start)
    }
    const openEnd = documentXml.indexOf('>', found.start)
    const closeTag = `</${tag}>`
    const closeStart = documentXml.lastIndexOf(closeTag, found.end)
    if (openEnd < 0 || closeStart <= openEnd) return -1
    rangeStart = openEnd + 1
    rangeEnd = closeStart
  }
  return -1
}

/**
 * 原地为指定索引的段落写入插入或删除修订标记（<w:ins> / <w:del>）。
 * 保留原始 XML 实体、多 run 混排格式、<w:br/>、<w:tab/> 与图片。
 */
function markParagraphRevisionInXml(
  documentXml: string,
  index: number,
  tag: 'ins' | 'del',
  revisionOpts: TrackedRevisionOptions
): { xml: string; text: string } {
  const paragraphs = getParagraphs(documentXml)
  if (index < 0 || index >= paragraphs.length) {
    throw new Error(`段落索引 ${index} 超出范围（0-${paragraphs.length - 1}）`)
  }
  const para = paragraphs[index]
  const nextId = revisionOpts.nextRevId ?? (() => 1)
  const author = escapeXml(revisionOpts.author || '审阅者')
  const date = escapeXml(revisionOpts.date || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))
  const paraXml = para.xml
  const openTagMatch = paraXml.match(/^<w:p(?:\s[^>]*)?(?:\/>|>)/)
  const isSelfClosingPara = Boolean(openTagMatch?.[0].endsWith('/>'))
  const openTag = openTagMatch && !isSelfClosingPara ? openTagMatch[0] : '<w:p>'
  const pPrMatch = !isSelfClosingPara
    ? paraXml.match(/^<w:p(?:\s[^>]*)?>(<w:pPr(?:\s[^>]*)?>[\s\S]*?<\/w:pPr>|<w:pPr(?:\s[^>]*)?\/>)/)
    : null
  const rawPPr = pPrMatch ? pPrMatch[1] : ''
  const afterPPrStart = pPrMatch ? pPrMatch[0].length : openTag.length
  const closeStart = isSelfClosingPara ? paraXml.length : paraXml.lastIndexOf('</w:p>')
  const bodyAfterPPr = isSelfClosingPara || closeStart <= afterPPrStart
    ? ''
    : paraXml.slice(afterPPrStart, closeStart)

  const markedPPr = markParagraphBreakRevision(rawPPr, tag, nextId(), author, date)
  const wrappedBody = bodyAfterPPr
    ? wrapRunsWithRevision(bodyAfterPPr, tag, author, date, nextId)
    : ''
  const trackedParaXml = `${openTag}${markedPPr}${wrappedBody}</w:p>`
  const xml = documentXml.substring(0, para.start) + trackedParaXml + documentXml.substring(para.end)
  return { xml, text: para.text }
}

/**
 * 将指定索引的段落内容与段落标记包裹为 Word 原生插入修订（<w:ins>）。
 */
export function markParagraphInsertedInXml(
  documentXml: string,
  index: number,
  revisionOpts: TrackedRevisionOptions
): { xml: string; insertedText: string } {
  const { xml, text } = markParagraphRevisionInXml(documentXml, index, 'ins', revisionOpts)
  return { xml, insertedText: text }
}

/**
 * 删除段落：从 document.xml 中删除指定索引的段落。
 * 传入 revisionOpts 时保留段落节点并写入 Word 原生删除修订标记（<w:del> + <w:delText>）。
 */
export function deleteParagraphFromXml(
  documentXml: string,
  index: number,
  revisionOpts?: TrackedRevisionOptions
): { xml: string; deletedText: string } {
  const paragraphs = getParagraphs(documentXml)

  if (index < 0 || index >= paragraphs.length) {
    throw new Error(`段落索引 ${index} 超出范围（0-${paragraphs.length - 1}）`)
  }

  if (revisionOpts) {
    const { xml, text } = markParagraphRevisionInXml(documentXml, index, 'del', revisionOpts)
    return { xml, deletedText: text }
  }

  const para = paragraphs[index]
  const deletedText = para.text

  // 删除段落 XML（包含前后可能的空白）
  let removeStart = para.start
  const removeEnd = para.end

  // 尝试清理段落前后的空白换行
  while (removeStart > 0 && (documentXml[removeStart - 1] === '\n' || documentXml[removeStart - 1] === '\r')) {
    removeStart--
  }

  const xml = documentXml.substring(0, removeStart) + documentXml.substring(removeEnd)
  return { xml, deletedText }
}

/**
 * 修改段落文本：替换指定段落中所有 run 的文本为新内容
 */
export function modifyParagraphText(
  documentXml: string,
  index: number,
  newContent: string,
  revisionOpts?: TrackedRevisionOptions
): string {
  const paragraphs = getParagraphs(documentXml)

  if (index < 0 || index >= paragraphs.length) {
    throw new Error(`段落索引 ${index} 超出范围（0-${paragraphs.length - 1}）`)
  }

  const para = paragraphs[index]
  let paraXml = para.xml

  if (revisionOpts) {
    const openTagMatch = paraXml.match(/^<w:p(?:\s[^>]*)?>/)
    const openTag = openTagMatch ? openTagMatch[0] : '<w:p>'
    const pPrMatch = paraXml.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)
    const pPr = pPrMatch ? pPrMatch[0] : ''
    const rPrMatch = paraXml.match(/<w:rPr>[\s\S]*?<\/w:rPr>/)
    const rPr = rPrMatch ? rPrMatch[0] : ''
    const oldText = extractTextFromParagraphXml(paraXml)
    const revXml = buildTrackedRevisionXml(escapeXml(oldText), newContent, rPr, revisionOpts)
    paraXml = `${openTag}${pPr}${revXml}</w:p>`
    return documentXml.substring(0, para.start) + paraXml + documentXml.substring(para.end)
  }

  // 收集所有 <w:t> 元素
  const tRegex = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
  const tMatches: { fullMatch: string; start: number; end: number }[] = []
  let tMatch: RegExpExecArray | null

  while ((tMatch = tRegex.exec(paraXml)) !== null) {
    tMatches.push({
      fullMatch: tMatch[0],
      start: tMatch.index,
      end: tMatch.index + tMatch[0].length
    })
  }

  if (tMatches.length === 0) {
    // 没有文本 run，需要添加一个
    // 在 </w:p> 前插入一个 run
    const insertPos = paraXml.lastIndexOf('</w:p>')
    if (insertPos !== -1) {
      const newRun = `<w:r><w:t xml:space="preserve">${escapeXml(newContent)}</w:t></w:r>`
      paraXml = paraXml.substring(0, insertPos) + newRun + paraXml.substring(insertPos)
    }
  } else {
    // 将新内容放入第一个 t 元素，清空其余
    for (let i = tMatches.length - 1; i >= 0; i--) {
      const tm = tMatches[i]
      const tagStart = tm.fullMatch.indexOf('>') + 1
      const tagEnd = tm.fullMatch.lastIndexOf('<')
      const prefix = tm.fullMatch.substring(0, tagStart)
      const suffix = tm.fullMatch.substring(tagEnd)

      const text = i === 0 ? escapeXml(newContent) : ''
      let newTag: string
      if (!prefix.includes('xml:space')) {
        // 用 lastIndexOf 找到标签结束的 >，避免替换属性值中的 >
        const lastGt = prefix.lastIndexOf('>')
        newTag = prefix.substring(0, lastGt) + ' xml:space="preserve">' + text + suffix
      } else {
        newTag = prefix + text + suffix
      }

      paraXml = paraXml.substring(0, tm.start) + newTag + paraXml.substring(tm.end)
    }
  }

  // 替换原始 document.xml 中的段落
  return documentXml.substring(0, para.start) + paraXml + documentXml.substring(para.end)
}

/**
 * 修改段落样式：设置/更新段落内所有 run 的格式属性
 */
export function modifyParagraphStyle(
  documentXml: string,
  index: number,
  style: {
    font?: string
    size?: number
    bold?: boolean
    italic?: boolean
    underline?: boolean
    color?: string
    align?: 'left' | 'center' | 'right' | 'justify'
  }
): string {
  const paragraphs = getParagraphs(documentXml)

  if (index < 0 || index >= paragraphs.length) {
    throw new Error(`段落索引 ${index} 超出范围（0-${paragraphs.length - 1}）`)
  }

  const para = paragraphs[index]
  let paraXml = para.xml

  // 处理段落级别属性（对齐方式）
  if (style.align !== undefined) {
    paraXml = setParagraphAlignment(paraXml, style.align)
  }

  // 处理 run 级别属性（字体、字号、加粗等）
  const hasRunStyle = style.font !== undefined || style.size !== undefined ||
    style.bold !== undefined || style.italic !== undefined ||
    style.underline !== undefined || style.color !== undefined

  if (hasRunStyle) {
    paraXml = setRunProperties(paraXml, style)
  }

  return documentXml.substring(0, para.start) + paraXml + documentXml.substring(para.end)
}

/**
 * 设置段落对齐方式
 */
function setParagraphAlignment(paraXml: string, align: string): string {
  const alignMap: Record<string, string> = {
    'left': 'left',
    'center': 'center',
    'right': 'right',
    'justify': 'both'
  }
  const wAlign = alignMap[align] || 'left'

  // 检查是否已有 <w:pPr>
  const pPrMatch = paraXml.match(/<w:pPr>([\s\S]*?)<\/w:pPr>/)
  if (pPrMatch) {
    let pPrContent = pPrMatch[1]
    // 检查是否已有 <w:jc>
    if (/<w:jc\s/.test(pPrContent)) {
      pPrContent = pPrContent.replace(/<w:jc\s+w:val="[^"]*"\s*\/>/, `<w:jc w:val="${wAlign}"/>`)
    } else {
      pPrContent += `<w:jc w:val="${wAlign}"/>`
    }
    return paraXml.replace(/<w:pPr>[\s\S]*?<\/w:pPr>/, `<w:pPr>${pPrContent}</w:pPr>`)
  } else {
    // 在 <w:p...> 后插入 <w:pPr>
    const insertAfter = paraXml.indexOf('>') + 1
    const pPr = `<w:pPr><w:jc w:val="${wAlign}"/></w:pPr>`
    return paraXml.substring(0, insertAfter) + pPr + paraXml.substring(insertAfter)
  }
}

/**
 * 设置段落内所有 run 的格式属性
 */
function setRunProperties(
  paraXml: string,
  style: {
    font?: string
    size?: number
    bold?: boolean
    italic?: boolean
    underline?: boolean
    color?: string
  }
): string {
  // 构建要添加/更新的 rPr 内容
  const rPrParts: string[] = []
  if (style.font !== undefined) {
    rPrParts.push(`<w:rFonts w:eastAsia="${escapeXml(style.font)}" w:hAnsi="${escapeXml(style.font)}"/>`)
  }
  if (style.size !== undefined) {
    const halfPt = Math.round(style.size * 2)
    rPrParts.push(`<w:sz w:val="${halfPt}"/>`)
    rPrParts.push(`<w:szCs w:val="${halfPt}"/>`)
  }
  if (style.bold === true) {
    rPrParts.push('<w:b/>')
    rPrParts.push('<w:bCs/>')
  }
  if (style.italic === true) {
    rPrParts.push('<w:i/>')
    rPrParts.push('<w:iCs/>')
  }
  if (style.underline === true) {
    rPrParts.push('<w:u w:val="single"/>')
  }
  if (style.color !== undefined) {
    rPrParts.push(`<w:color w:val="${escapeXml(style.color)}"/>`)
  }

  if (rPrParts.length === 0) return paraXml

  // 对每个 <w:r> 更新/添加 <w:rPr>
  // 匹配 <w:r> 或 <w:r w:rsidR="xxx"> 等带属性的情况
  const result = paraXml.replace(/<w:r(\s[^>]*)?>(((?!<w:r[\s>])[\s\S])*?)<\/w:r>/g, (match, attrs, content) => {
    const rOpenTag = `<w:r${attrs || ''}>`

    // 检查是否已有 <w:rPr>
    const rPrMatch = content.match(/<w:rPr>([\s\S]*?)<\/w:rPr>/)
    if (rPrMatch) {
      let rPrContent = rPrMatch[1]

      // 逐个更新属性
      if (style.font !== undefined) {
        if (/<w:rFonts\s/.test(rPrContent)) {
          rPrContent = rPrContent.replace(/<w:rFonts[^/]*\/>/, `<w:rFonts w:eastAsia="${escapeXml(style.font)}" w:hAnsi="${escapeXml(style.font)}"/>`)
        } else {
          rPrContent += `<w:rFonts w:eastAsia="${escapeXml(style.font)}" w:hAnsi="${escapeXml(style.font)}"/>`
        }
      }
      if (style.size !== undefined) {
        const halfPt = Math.round(style.size * 2)
        if (/<w:sz\s/.test(rPrContent)) {
          rPrContent = rPrContent.replace(/<w:sz\s+w:val="[^"]*"\s*\/>/, `<w:sz w:val="${halfPt}"/>`)
        } else {
          rPrContent += `<w:sz w:val="${halfPt}"/>`
        }
        if (/<w:szCs\s/.test(rPrContent)) {
          rPrContent = rPrContent.replace(/<w:szCs\s+w:val="[^"]*"\s*\/>/, `<w:szCs w:val="${halfPt}"/>`)
        } else {
          rPrContent += `<w:szCs w:val="${halfPt}"/>`
        }
      }
      if (style.bold !== undefined) {
        if (style.bold) {
          if (!/<w:b[\s/>]/.test(rPrContent)) rPrContent += '<w:b/>'
          if (!/<w:bCs[\s/>]/.test(rPrContent)) rPrContent += '<w:bCs/>'
        } else {
          rPrContent = rPrContent.replace(/<w:b\s*\/>/g, '')
          rPrContent = rPrContent.replace(/<w:bCs\s*\/>/g, '')
        }
      }
      if (style.italic !== undefined) {
        if (style.italic) {
          if (!/<w:i[\s/>]/.test(rPrContent)) rPrContent += '<w:i/>'
          if (!/<w:iCs[\s/>]/.test(rPrContent)) rPrContent += '<w:iCs/>'
        } else {
          rPrContent = rPrContent.replace(/<w:i\s*\/>/g, '')
          rPrContent = rPrContent.replace(/<w:iCs\s*\/>/g, '')
        }
      }
      if (style.underline !== undefined) {
        if (style.underline) {
          if (!/<w:u[\s/>]/.test(rPrContent)) rPrContent += '<w:u w:val="single"/>'
        } else {
          rPrContent = rPrContent.replace(/<w:u[^/]*\/>/g, '')
        }
      }
      if (style.color !== undefined) {
        if (/<w:color\s/.test(rPrContent)) {
          rPrContent = rPrContent.replace(/<w:color\s+w:val="[^"]*"\s*\/>/, `<w:color w:val="${escapeXml(style.color)}"/>`)
        } else {
          rPrContent += `<w:color w:val="${escapeXml(style.color)}"/>`
        }
      }

      const newContent = content.replace(/<w:rPr>[\s\S]*?<\/w:rPr>/, `<w:rPr>${rPrContent}</w:rPr>`)
      return `${rOpenTag}${newContent}</w:r>`
    } else {
      // 没有 rPr，在开头添加
      return `${rOpenTag}<w:rPr>${rPrParts.join('')}</w:rPr>${content}</w:r>`
    }
  })

  return result
}

/**
 * XML 转义
 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}
