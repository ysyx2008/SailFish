/**
 * Word 技能执行器
 */

import * as fs from 'fs'
import * as path from 'path'
import { createLogger } from '../../../../utils/logger'
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  WidthType,
  BorderStyle,
  AlignmentType,
  ShadingType,
  convertInchesToTwip,
  ImageRun,
  PageBreak,
  TableOfContents,
  Header,
  Footer,
  PageNumber,
  NumberFormat,
  ExternalHyperlink,
  Bookmark,
  CommentRangeStart,
  CommentRangeEnd,
  CommentReference,
  FootnoteReferenceRun
} from 'docx'
import type { ToolResult, AgentConfig } from '../../types'
import type { CanvasData } from '@shared/types'
import type { ToolExecutorConfig } from '../../tool-executor'
import { t } from '../../i18n'
import { getTerminalStateService } from '../../../terminal-state.service'
import { isAutoApproveWorkspacePath } from '../../tools/file'
import { documentConversationId, officeFileCreatedInConversation, snapshotOfficeFileBeforeOverwrite } from '../office-file-backup'
import { riskNeedsConfirm } from '../../command-audit/confirm-policy'
import {
  isSessionOpen,
  isXmlSession,
  getSession,
  createSession,
  createXmlSession,
  updateDocumentXml,
  addContent,
  markSaved,
  closeSession,
  setPageSettings,
  setDocumentSettings,
  type SectionContent,
  type PageSettings,
  type DocumentSettings
} from './session'
import {
  markdownToDocx,
  PRESET_STYLES,
  extractStyleFromTemplate,
  summarizeExtractedConfig,
  getStyleExtractionPrompt,
  resolvePageConfig,
  type WordStyleConfig
} from './styles'
import {
  readDocx,
  writeDocx,
  getParagraphs,
  replaceTextInParagraphXml,
  deleteParagraphFromXml,
  modifyParagraphText,
  createRevisionIdGenerator,
  modifyParagraphStyle,
  ensureDefaultParagraphFontStyle
} from './docx-xml'
import { mergeDocxFile } from './template-merge'
import { enrichHtmlFonts, normalizeWordprocessingXml } from './preview-fonts'
import JSZip from 'jszip'
import { app } from 'electron'
import { getKnowledgeService } from '../../../knowledge'
import { exec } from 'child_process'
import { promisify } from 'util'
import {
  exportPdfWithLibreOffice,
  exportPdfWithMsWordMac,
  exportPdfWithMsWordWindows,
} from './pdf-export-launch'
import {
  OfficeCli,
  OfficeCliNotFoundError,
  renderWordPreviewHtml,
  type OfficeCliQueryNode,
  type OfficeCliViewMode,
  type WordEditOperation,
} from './officecli'
import { formatCriticalIssuesHint, formatOfficeCliBatchWarningsHint } from '../../../office/officecli'
import { inspectOfficeDocument } from '../../../office/inspect'
import {
  formatBatchMergeReport,
  mergeSingleWithOfficeCli,
  rollbackOutputOnMergeFailure,
  runBatchTemplateMerge,
  templateHasEachLoop,
} from '../../../office/batch-merge'

const execAsync = promisify(exec)

const log = createLogger('WordExecutor')

/**
 * mammoth 样式映射配置
 * docx 库生成的 Title 样式 ID 为 "Title"，需要显式映射为 h1
 */
const MAMMOTH_OPTIONS = {
  styleMap: [
    "p[style-name='Title'] => h1.document-title:fresh",
    "p.Title => h1.document-title:fresh",
    "p[style-name='Subtitle'] => h2.document-subtitle:fresh"
  ]
}

/**
 * 从 docx XML 中提取段落对齐信息，注入到 mammoth 生成的 HTML 中
 * mammoth 不保留对齐属性，需要后处理补回
 * 同时读取 styles.xml 中的样式对齐，作为段落无显式 jc 时的 fallback
 */
async function enrichHtmlAlignment(html: string, source: string | Buffer): Promise<string> {
  try {
    const buf = typeof source === 'string' ? fs.readFileSync(source) : source
    const zip = await JSZip.loadAsync(buf)
    const rawXml = await zip.file('word/document.xml')?.async('string')
    if (!rawXml) return html
    const xml = normalizeWordprocessingXml(rawXml)

    // 从 styles.xml 构建 styleId → alignment 映射
    const styleAlignMap = new Map<string, string>()
    const rawStyles = await zip.file('word/styles.xml')?.async('string')
    const stylesXml = rawStyles ? normalizeWordprocessingXml(rawStyles) : undefined
    if (stylesXml) {
      // \s 避免匹配 <w:styles>（根元素），只匹配 <w:style ...>（子元素）
      const styleBlocks = stylesXml.match(/<w:style\s[\s\S]*?<\/w:style>/g) || []
      for (const block of styleBlocks) {
        const idMatch = block.match(/w:styleId="([^"]+)"/)
        const jcMatch = block.match(/<w:jc\s+w:val="([^"]+)"/)
        if (idMatch && jcMatch) {
          styleAlignMap.set(idMatch[1], jcMatch[1])
        }
      }
    }

    const aligns: string[] = []
    for (const m of xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)) {
      const jc = m[0].match(/<w:jc\s+w:val="([^"]+)"/)
      if (jc) {
        aligns.push(jc[1])
      } else {
        // 段落无显式 jc → 从样式定义继承
        const pStyle = m[0].match(/<w:pStyle\s+w:val="([^"]+)"/)
        aligns.push(pStyle ? (styleAlignMap.get(pStyle[1]) || '') : '')
      }
    }

    let i = 0
    return html.replace(/<(p|h[1-6])([ >])/gi, (full, tag, after) => {
      const a = aligns[i++]
      if (!a || a === 'left' || a === 'start') return full
      const css = a === 'right' ? 'text-align:right;text-indent:0'
        : a === 'center' ? 'text-align:center;text-indent:0'
        : a === 'both' ? 'text-align:justify'
        : ''
      return css ? `<${tag} style="${css}"${after}` : full
    })
  } catch (e) {
    log.warn('enrichHtmlAlignment failed:', e)
    return html
  }
}

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']

function numberToChinese(n: number): string {
  if (n <= 0) return '零'
  if (n < 10) return CHINESE_DIGITS[n]
  if (n === 10) return '十'
  if (n < 20) return '十' + CHINESE_DIGITS[n - 10]
  if (n < 100) {
    const tens = Math.floor(n / 10)
    const ones = n % 10
    return CHINESE_DIGITS[tens] + '十' + (ones > 0 ? CHINESE_DIGITS[ones] : '')
  }
  const hundreds = Math.floor(n / 100)
  const remainder = n % 100
  let result = CHINESE_DIGITS[hundreds] + '百'
  if (remainder > 0) {
    if (remainder < 10) result += '零'
    result += numberToChinese(remainder)
  }
  return result
}

/**
 * mammoth 不识别 Word 原生多级编号，预览中标题丢失编号前缀。
 * 从 numbering.xml + styles.xml 读取编号定义，还原到 HTML heading 中。
 */
async function enrichHtmlNumbering(html: string, source: string | Buffer): Promise<string> {
  try {
    const buf = typeof source === 'string' ? fs.readFileSync(source) : source
    const zip = await JSZip.loadAsync(buf)

    const rawNum = await zip.file('word/numbering.xml')?.async('string')
    const rawStyles = await zip.file('word/styles.xml')?.async('string')
    if (!rawNum || !rawStyles) return html
    const numXml = normalizeWordprocessingXml(rawNum)
    const stylesXml = normalizeWordprocessingXml(rawStyles)

    // Heading 样式 → 编号层级映射 + 样式属性（用于 inline style 覆盖通用 CSS）
    interface HeadingInfo {
      ilvl: number; numId: string
      font?: string; fontSize?: string; fontWeight?: string
      textAlign?: string; textIndent?: string
    }
    const headingMap = new Map<number, HeadingInfo>()
    for (let h = 1; h <= 6; h++) {
      const styleBlock = stylesXml.match(
        new RegExp(`<w:style[^>]*w:styleId="Heading${h}"[\\s\\S]*?</w:style>`)
      )?.[0]
      if (!styleBlock) continue
      const ilvl = styleBlock.match(/<w:ilvl w:val="(\d+)"/)?.[1]
      const numId = styleBlock.match(/<w:numId w:val="(\d+)"/)?.[1]
      if (!ilvl || !numId || numId === '0') continue

      const info: HeadingInfo = { ilvl: parseInt(ilvl), numId }

      const eastAsia = styleBlock.match(/<w:rFonts[^>]*w:eastAsia="([^"]+)"/)
      if (eastAsia) info.font = `'${eastAsia[1]}', 'STFangsong', 'SimFang', serif`

      const sz = styleBlock.match(/<w:sz\s+w:val="(\d+)"/)
      if (sz) info.fontSize = `${parseInt(sz[1]) / 2}pt`

      const hasBoldOff = styleBlock.includes('<w:b w:val="false"') || styleBlock.includes('<w:b w:val="0"')
      if (hasBoldOff) info.fontWeight = 'normal'
      else if (styleBlock.includes('<w:b/>') || styleBlock.includes('<w:b w:val="true"')) info.fontWeight = 'bold'

      const jc = styleBlock.match(/<w:jc\s+w:val="([^"]+)"/)
      if (jc) {
        const val = jc[1]
        info.textAlign = val === 'center' ? 'center' : val === 'right' ? 'right' : val === 'both' ? 'justify' : undefined
      }

      const firstLine = styleBlock.match(/<w:ind[^>]*w:firstLine="(\d+)"/)
      if (firstLine) info.textIndent = `${parseInt(firstLine[1]) / 20}pt`

      headingMap.set(h, info)
    }
    if (headingMap.size === 0) return html

    // 定位 abstractNum 块
    const firstNumId = [...headingMap.values()][0].numId
    const absIdMatch = numXml.match(new RegExp(
      `<w:num w:numId="${firstNumId}"[^>]*>[\\s\\S]*?<w:abstractNumId w:val="(\\d+)"`
    ))
    if (!absIdMatch) return html

    const abstractBlocks = numXml.match(/<w:abstractNum[\s\S]*?<\/w:abstractNum>/g) || []
    let targetBlock: string | null = null
    for (const block of abstractBlocks) {
      if (block.includes(`w:abstractNumId="${absIdMatch[1]}"`)) { targetBlock = block; break }
    }
    if (!targetBlock) return html

    // 提取各级编号定义
    interface LevelDef { format: string; text: string; restart: number | null; bold: boolean }
    const levels = new Map<number, LevelDef>()
    const lvlBlocks = targetBlock.match(/<w:lvl[\s\S]*?<\/w:lvl>/g) || []
    for (const lvl of lvlBlocks) {
      const ilvlVal = parseInt(lvl.match(/w:ilvl="(\d+)"/)?.[1] || '-1')
      const format = lvl.match(/<w:numFmt w:val="([^"]+)"/)?.[1] || 'decimal'
      const text = lvl.match(/<w:lvlText w:val="([^"]*?)"/)?.[1] || ''
      const restartMatch = lvl.match(/<w:lvlRestart w:val="(\d+)"/)
      const restart = restartMatch ? parseInt(restartMatch[1]) : null
      const bold = lvl.includes('<w:b/>') || lvl.includes('<w:b w:val="true"') || lvl.includes('<w:b w:val="1"')
      levels.set(ilvlVal, { format, text, restart, bold })
    }

    // 遍历 HTML heading，注入编号前缀
    const maxIlvl = Math.max(...[...headingMap.values()].map(v => v.ilvl))
    const counters = new Array(maxIlvl + 1).fill(0)

    return html.replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/gi, (full, levelStr, attrs, content) => {
      const h = parseInt(levelStr)
      const info = headingMap.get(h)
      if (!info || attrs.includes('document-title')) return full

      const levelDef = levels.get(info.ilvl)
      if (!levelDef) return full

      counters[info.ilvl]++
      for (let i = info.ilvl + 1; i <= maxIlvl; i++) {
        const child = levels.get(i)
        if (child && child.restart === 0) continue
        counters[i] = 0
      }

      let numText = levelDef.text
      for (let i = 0; i <= maxIlvl; i++) {
        const ph = `%${i + 1}`
        if (numText.includes(ph)) {
          const fmt = levels.get(i)?.format || 'decimal'
          const formatted = (fmt === 'chineseCounting' || fmt === 'chineseCountingThousand')
            ? numberToChinese(counters[i])
            : String(counters[i])
          numText = numText.replace(ph, formatted)
        }
      }

      const prefix = levelDef.bold ? `<strong>${numText}</strong>` : numText

      // 合并 enrichHtmlAlignment 已有的 style 和 Heading 样式属性
      let existingStyle = ''
      const styleMatch = attrs.match(/style="([^"]*)"/)
      if (styleMatch) {
        existingStyle = styleMatch[1]
        attrs = attrs.replace(/\s*style="[^"]*"/, '')
      }
      const parts: string[] = existingStyle ? [existingStyle] : []
      if (info.font && !existingStyle.includes('font-family')) parts.push(`font-family:${info.font}`)
      if (info.fontSize && !existingStyle.includes('font-size')) parts.push(`font-size:${info.fontSize}`)
      if (info.fontWeight && !existingStyle.includes('font-weight')) parts.push(`font-weight:${info.fontWeight}`)
      if (info.textAlign && !existingStyle.includes('text-align')) parts.push(`text-align:${info.textAlign}`)
      if (info.textIndent) parts.push(`text-indent:${info.textIndent}`)
      else if (info.textAlign === 'center') parts.push('text-indent:0')
      const styleAttr = parts.length > 0 ? ` style="${parts.join(';')}"` : ''

      return `<h${levelStr}${attrs}${styleAttr}>${prefix}${content}</h${levelStr}>`
    })
  } catch (e) {
    log.warn('enrichHtmlNumbering failed:', e)
    return html
  }
}

/** 预览 HTML：对齐 + 文档字体 + 编号前缀 */
async function enrichPreviewHtml(html: string, source: string | Buffer): Promise<string> {
  let out = await enrichHtmlAlignment(html, source)
  out = await enrichHtmlFonts(out, source)
  out = await enrichHtmlNumbering(out, source)
  return out
}

/**
 * 生成磁盘上 Word / WPS 文档的预览 HTML：
 * 优先使用 OfficeCLI 高保真渲染，不可用或失败时回退到 mammoth。
 */
async function generateDiskPreviewHtml(filePath: string): Promise<string> {
  const highFidelity = await renderWordPreviewHtml(filePath)
  if (highFidelity) return highFidelity

  if (!fs.existsSync(filePath)) return ''
  try {
    const mammoth = await import('mammoth')
    const htmlResult = await mammoth.convertToHtml({ path: filePath }, MAMMOTH_OPTIONS)
    return await enrichPreviewHtml(htmlResult.value, filePath)
  } catch (e) {
    log.warn('Failed to generate disk preview HTML via mammoth:', e)
    return ''
  }
}

/**
 * 生成 Word 文档预览 HTML（供 Canvas 展示）
 * - 磁盘文件已是最新状态（无未保存脏会话）时，优先用 OfficeCLI 高保真渲染；
 * - 内存中有未保存的旧会话修改时，沿用会话内存预览。
 */
async function generatePreviewHtml(filePath: string): Promise<string> {
  const session = getSession(filePath)
  if (!session || !session.dirty) {
    const diskHtml = await generateDiskPreviewHtml(filePath)
    if (diskHtml) return diskHtml
  }
  if (!session) return ''

  if (session.zip && session.documentXml) {
    // 将修改后的 XML 写回 zip 副本，用 mammoth 转 HTML 保留格式
    try {
      const rawBuf = await session.zip.generateAsync({ type: 'nodebuffer' })
      const cloned = await JSZip.loadAsync(rawBuf)
      cloned.file('word/document.xml', session.documentXml)
      const outBuf = await cloned.generateAsync({ type: 'nodebuffer' })
      const mammoth = await import('mammoth')
      const result = await mammoth.convertToHtml({ buffer: outBuf }, MAMMOTH_OPTIONS)
      return enrichPreviewHtml(result.value, outBuf)
    } catch (e) {
      log.warn('Failed to generate mammoth preview, falling back to text:', e)
      try {
        const paragraphs = getParagraphs(session.documentXml)
        return paragraphs.map(p => {
          const text = p.text.trim()
          return text ? `<p>${escapeHtml(text)}</p>` : ''
        }).filter(Boolean).join('\n')
      } catch { return '' }
    }
  } else {
    return sectionsToHtml(session.sections)
  }
}

/**
 * 将 SectionContent 数组转为 HTML（用于 Canvas 预览）
 */
function sectionsToHtml(sections: SectionContent[]): string {
  const parts: string[] = []

  for (const section of sections) {
    switch (section.type) {
      case 'heading': {
        const level = Math.min(Math.max(section.level || 1, 1), 6)
        parts.push(`<h${level}>${escapeHtml(section.content)}</h${level}>`)
        break
      }
      case 'paragraph': {
        let text = escapeHtml(section.content)
        if (section.style?.bold) text = `<strong>${text}</strong>`
        if (section.style?.italic) text = `<em>${text}</em>`
        parts.push(`<p>${text}</p>`)
        break
      }
      case 'list': {
        if (section.items) {
          const items = section.items.map(item => `<li>${escapeHtml(item)}</li>`).join('')
          parts.push(`<ul>${items}</ul>`)
        }
        break
      }
      case 'table': {
        if (section.rows && section.rows.length > 0) {
          const headerCells = section.rows[0].map(c => `<th>${escapeHtml(c)}</th>`).join('')
          const header = `<tr>${headerCells}</tr>`
          const body = section.rows.slice(1).map(row =>
            `<tr>${row.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`
          ).join('')
          parts.push(`<table>${header}${body}</table>`)
        }
        break
      }
      case 'image':
        parts.push(`<p><em>[图片: ${escapeHtml(section.imagePath ? path.basename(section.imagePath) : '图片')}]</em></p>`)
        break
      case 'page_break':
        parts.push('<hr/>')
        break
      case 'toc':
        parts.push('<p><em>[目录]</em></p>')
        break
      case 'hyperlink':
        parts.push(`<p><a href="${escapeHtml(section.url || '')}">${escapeHtml(section.content)}</a></p>`)
        break
      case 'bookmark':
        parts.push(`<p><a name="${escapeHtml(section.bookmarkName || '')}">${escapeHtml(section.content)}</a></p>`)
        break
      case 'comment':
        parts.push(`<p>${escapeHtml(section.content)} <sup title="${escapeHtml(section.commentText || '')}">💬</sup></p>`)
        break
      case 'footnote':
        parts.push(`<p>${escapeHtml(section.content)}<sup>${escapeHtml(section.footnoteText || '')}</sup></p>`)
        break
      default:
        if (section.content) {
          parts.push(`<p>${escapeHtml(section.content)}</p>`)
        }
    }
  }

  return parts.join('\n')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 同步写入/移除 word/settings.xml 中的 <w:trackRevisions/>（遵循 OOXML CT_Settings 元素顺序）
 */
async function syncTrackRevisionsInSettingsXml(zip: JSZip, enabled: boolean): Promise<void> {
  const settingsPath = 'word/settings.xml'
  const settingsFile = zip.file(settingsPath)
  let settingsXml = settingsFile
    ? await settingsFile.async('string')
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:settings>`
  settingsXml = settingsXml.replace(/<w:trackRevisions(?:\s[^>]*)?\/>|<w:trackRevisions(?:\s[^>]*)?>[\s\S]*?<\/w:trackRevisions>/g, '')
  if (enabled) {
    if (/<w:settings\b[^>]*\/>/.test(settingsXml)) {
      settingsXml = settingsXml.replace(/<w:settings(\b[^>]*)\/>/, '<w:settings$1><w:trackRevisions/></w:settings>')
    } else {
      // OOXML CT_Settings 顺序：trackRevisions 位于 displayBackgroundShape 之后、evenAndOddHeaders/compat/rsids 等之前
      const afterTrackRe = /<w:(?:doNotTrackMoves|doNotTrackFormatting|documentProtection|autoFormatOverride|styleLockTheme|styleLockQFSet|defaultTabStop|autoHyphenation|consecutiveHyphenLimit|hyphenationZone|doNotHyphenateCaps|showEnvelope|summaryLength|clickAndTypeStyle|defaultTableStyle|evenAndOddHeaders|compat|docVars|rsids|mathPr|attachedSchema|themeFontLang|clrSchemeMapping|decimalSymbol|listSeparator|shapeDefaults)\b/
      if (afterTrackRe.test(settingsXml)) {
        settingsXml = settingsXml.replace(afterTrackRe, '<w:trackRevisions/>$&')
      } else {
        settingsXml = settingsXml.replace('</w:settings>', '<w:trackRevisions/></w:settings>')
      }
    }
  }
  zip.file(settingsPath, settingsXml)
}

/**
 * 获取或自动创建 XML 编辑会话
 * 编辑已有文档时，首次操作自动加载文件到内存，后续操作复用会话；
 * 从创建模式升级为 XML 模式时保留 documentSettings 并同步 settings.xml 的修订追踪开关。
 */
async function getOrCreateXmlSession(filePath: string): Promise<{ documentXml: string; zip: JSZip }> {
  const session = getSession(filePath)
  if (session?.zip && session?.documentXml) {
    return { documentXml: session.documentXml, zip: session.zip }
  }

  const previousSettings = session?.documentSettings
  // 首次操作：读取文件，创建 XML 编辑会话
  const { zip, documentXml } = await readDocx(filePath)
  createXmlSession(filePath, zip, documentXml)
  if (previousSettings) {
    setDocumentSettings(filePath, previousSettings)
    if (previousSettings.trackRevisions !== undefined) {
      await syncTrackRevisionsInSettingsXml(zip, previousSettings.trackRevisions)
    }
  }
  return { documentXml, zip }
}

// 备用存储路径（知识库未启用时使用）
function getStylesFilePath(): string {
  return path.join(app.getPath('userData'), 'word-styles.json')
}

// 样式文档标记 tag
const WORD_STYLE_TAG = 'word_style'

// 存储用户自定义样式（内存缓存）
const customStyles = new Map<string, WordStyleConfig>()
// 样式 ID 映射（样式名 -> 知识库文档 ID）
const styleDocIds = new Map<string, string>()
let defaultStyleName: string | null = null
let stylesLoaded = false

/**
 * 加载自定义样式
 * 优先从知识库加载，知识库不可用时从本地 JSON 加载
 */
function loadCustomStyles(): void {
  if (stylesLoaded) return
  
  try {
    const knowledgeService = getKnowledgeService()
    
    if (knowledgeService && knowledgeService.isEnabled()) {
      // 从知识库加载（通过 tag 标记）
      const docs = knowledgeService.getDocuments()
      const styleDocs = docs.filter(doc => doc.tags.includes(WORD_STYLE_TAG))
      
      for (const doc of styleDocs) {
        try {
          const styleData = JSON.parse(doc.content)
          customStyles.set(styleData.name, styleData as WordStyleConfig)
          styleDocIds.set(styleData.name, doc.id)
          
          // 检查是否为默认样式
          if (styleData.isDefault) {
            defaultStyleName = styleData.name
          }
        } catch (e) {
          log.error(`Failed to parse style doc ${doc.id}:`, e)
        }
      }
      
      log.info(`Loaded ${customStyles.size} custom styles from knowledge base`)
    } else {
      // 从本地 JSON 加载（备用）
      if (fs.existsSync(getStylesFilePath())) {
        const data = JSON.parse(fs.readFileSync(getStylesFilePath(), 'utf-8'))
        if (data.styles) {
          for (const [name, style] of Object.entries(data.styles)) {
            customStyles.set(name, style as WordStyleConfig)
          }
        }
        if (data.defaultStyle) {
          defaultStyleName = data.defaultStyle
        }
        log.info(`Loaded ${customStyles.size} custom styles from local file`)
      }
    }
  } catch (e) {
    log.error('Failed to load custom styles:', e)
  }
  
  stylesLoaded = true
}

/**
 * 保存自定义样式到知识库
 */
async function saveStyleToKnowledge(style: WordStyleConfig): Promise<string | null> {
  try {
    const knowledgeService = getKnowledgeService()
    
    if (!knowledgeService || !knowledgeService.isEnabled()) {
      return null
    }
    
    // 如果样式已存在，先删除旧的
    const existingDocId = styleDocIds.get(style.name)
    if (existingDocId) {
      await knowledgeService.removeDocument(existingDocId)
    }
    
    // 添加新样式文档
    const styleContent = JSON.stringify(style, null, 2)
    const docId = await knowledgeService.addDocument({
      filename: `word-style-${style.name}.json`,
      fileType: 'json',
      content: styleContent,
      fileSize: Buffer.from(styleContent).length,
      parseTime: 0
    }, {
      tags: [WORD_STYLE_TAG, style.name],
      addedBy: 'agent',
      folder: '样式',
    })
    
    styleDocIds.set(style.name, docId)
    log.info(`Saved style "${style.name}" to knowledge base (doc: ${docId})`)
    
    return docId
  } catch (e) {
    log.error('Failed to save style to knowledge:', e)
    return null
  }
}

/**
 * 保存默认样式设置
 */
async function saveDefaultStyleSetting(): Promise<void> {
  // 更新所有样式的 isDefault 标记
  const entries = Array.from(customStyles.entries())
  for (const [name, style] of entries) {
    const isDefault = name === defaultStyleName
    if (style.isDefault !== isDefault) {
      style.isDefault = isDefault
      await saveStyleToKnowledge(style)
    }
  }
}

/**
 * 保存自定义样式（备用：本地 JSON）
 */
function saveCustomStylesToFile(): void {
  try {
    const data = {
      styles: Object.fromEntries(customStyles),
      defaultStyle: defaultStyleName
    }
    
    const filePath = getStylesFilePath()
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2))
    log.info(`Saved ${customStyles.size} custom styles to local file`)
  } catch (e) {
    log.error('Failed to save custom styles to file:', e)
  }
}

// ==================== PDF 导出相关 ====================

type PdfEnginePreference = 'auto' | 'libreoffice' | 'word'

/**
 * 可用 Office 引擎列表缓存（避免反复起 PowerShell/命令探测）
 */
let availableOfficesCache: Array<'msword' | 'libreoffice'> | undefined = undefined

/**
 * 检测系统已安装的所有 PDF 导出引擎
 */
async function detectAvailableOffices(): Promise<Array<'msword' | 'libreoffice'>> {
  if (availableOfficesCache !== undefined) {
    return availableOfficesCache
  }

  const found: Array<'msword' | 'libreoffice'> = []
  const platform = process.platform

  if (platform === 'win32') {
    try {
      await execAsync('powershell -Command "New-Object -ComObject Word.Application | Out-Null"', { timeout: 5000 })
      found.push('msword')
      log.info('Detected MS Word on Windows')
    } catch {
      // Word 不可用
    }
    try {
      await execAsync('where libreoffice || where soffice', { timeout: 3000 })
      found.push('libreoffice')
      log.info('Detected LibreOffice on Windows')
    } catch {
      // LibreOffice 不可用
    }
  } else if (platform === 'darwin') {
    // macOS：同时检测 LibreOffice 与 Microsoft Word，默认优先 LibreOffice headless
    try {
      await execAsync('test -d "/Applications/LibreOffice.app"')
      found.push('libreoffice')
      log.info('Detected LibreOffice on macOS')
    } catch {
      // LibreOffice 不存在
    }
    try {
      await execAsync('test -d "/Applications/Microsoft Word.app"')
      found.push('msword')
      log.info('Detected MS Word on macOS')
    } catch {
      // Word 不存在
    }
  } else if (platform === 'linux') {
    try {
      await execAsync('which libreoffice')
      found.push('libreoffice')
      log.info('Detected LibreOffice on Linux')
    } catch {
      // LibreOffice 不存在
    }
  }

  availableOfficesCache = found
  if (found.length === 0) {
    log.info('No Office software detected')
  }
  return found
}

export function resolvePdfEngineOrder(
  available: Array<'msword' | 'libreoffice'>,
  preference: PdfEnginePreference,
  platform: NodeJS.Platform = process.platform
): Array<'msword' | 'libreoffice'> {
  if (preference === 'libreoffice') {
    return available.includes('libreoffice') ? ['libreoffice'] : []
  }
  if (preference === 'word') {
    return available.includes('msword') ? ['msword'] : []
  }
  const preferred: Array<'msword' | 'libreoffice'> =
    platform === 'darwin'
      ? ['libreoffice', 'msword']
      : ['msword', 'libreoffice']
  return preferred.filter(engine => available.includes(engine))
}

/**
 * 获取 Office 安装建议
 */
function getOfficeInstallHint(): string {
  const platform = process.platform
  if (platform === 'win32') {
    return t('word.install_hint_windows')
  } else if (platform === 'darwin') {
    return t('word.install_hint_macos')
  } else {
    return t('word.install_hint_linux')
  }
}

/**
 * 执行 Word 技能工具
 */
export async function executeWordTool(
  toolName: string,
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  switch (toolName) {
    case 'word_create':
      return await wordCreate(ptyId, args, executor)
    case 'word_open':
      return await wordOpen(ptyId, args, executor)
    case 'word_read':
      return await wordRead(ptyId, args, executor)
    case 'word_edit':
      return await wordEdit(ptyId, args, toolCallId, config, executor)
    case 'word_inspect':
      return await wordInspect(ptyId, args, executor)
    case 'word_add':
      return await wordAdd(ptyId, args, executor)
    case 'word_replace':
      return await wordReplace(ptyId, args, executor)
    case 'word_modify_paragraph':
      return await wordModifyParagraph(ptyId, args, executor)
    case 'word_delete_paragraph':
      return await wordDeleteParagraph(ptyId, args, executor)
    case 'word_save':
      return await wordSave(ptyId, args, toolCallId, config, executor)
    case 'word_close':
      return await wordClose(ptyId, args, executor)
    case 'word_set_page':
      return await wordSetPage(ptyId, args, executor)
    case 'word_track_changes':
      return await wordTrackChanges(ptyId, args, executor)
    // 快速模式工具
    case 'word_from_markdown':
      return await wordFromMarkdown(ptyId, args, toolCallId, config, executor)
    // 样式管理工具
    case 'word_create_style':
      return await wordCreateStyle(ptyId, args, executor)
    case 'word_edit_style':
      return await wordEditStyle(args, executor)
    case 'word_delete_style':
      return await wordDeleteStyle(args, executor)
    case 'word_list_styles':
      return await wordListStyles(executor)
    case 'word_set_default_style':
      return await wordSetDefaultStyle(args, executor)
    // 导出工具
    case 'word_export_pdf':
      return await wordExportPdf(ptyId, args, executor)
    // 模板填充
    case 'word_merge_template':
      return await wordMergeTemplate(ptyId, args, executor)
    default:
      return { success: false, output: '', error: t('error.unknown_tool', { name: toolName }) }
  }
}

/**
 * 解析文件路径
 */
function resolvePath(ptyId: string, filePath: string): string {
  if (path.isAbsolute(filePath)) {
    return filePath
  }
  const terminalStateService = getTerminalStateService()
  const cwd = terminalStateService.getCwd(ptyId)
  return path.resolve(cwd, filePath)
}

function isWordLikePath(filePath: string): boolean {
  return ['.docx', '.wps', '.wpt'].includes(path.extname(filePath).toLowerCase())
}

function isWpsWriterPath(filePath: string): boolean {
  return ['.wps', '.wpt'].includes(path.extname(filePath).toLowerCase())
}

function ensureWordPath(filePath: string): string {
  return isWordLikePath(filePath) ? filePath : `${filePath}.docx`
}

function isLegacyOleBinary(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(8)
      const bytesRead = fs.readSync(fd, buf, 0, 8, 0)
      return (
        bytesRead === 8 &&
        buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 &&
        buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1
      )
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

function isZipCorruptError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /end of central directory|corrupted zip|invalid zip|is this a zip file/i.test(msg)
}

function wpsWriterUnreadableError(): ToolResult {
  return { success: false, output: '', error: t('word.wps_unsupported') }
}

/**
 * 创建新 Word 文档
 */
async function wordCreate(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  let filePath = resolvePath(ptyId, args.path as string)
  
  filePath = ensureWordPath(filePath)

  // 检查是否已打开
  if (isSessionOpen(filePath)) {
    return { success: false, output: '', error: t('word.already_open', { path: filePath }) }
  }

  // 检查文件是否已存在
  if (fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('word.file_exists', { path: filePath }) }
  }

  try {
    // 创建空文档
    const doc = new Document({
      sections: []
    })

    createSession(filePath, doc, true)

    const output = t('word.created_new', { path: filePath })

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_create',
      toolResult: output,
      canvasData: {
        action: 'open',
        renderer: 'document',
        title: path.basename(filePath),
        content: '<p><em>(空文档)</em></p>',
        filePath,
        contentFromFile: true
      }
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('word.create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 打开 Word 文档
 * 使用 mammoth.convertToHtml() 提取更丰富的结构信息
 */
async function wordOpen(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)

  // 检查是否已打开
  if (isSessionOpen(filePath)) {
    return { success: false, output: '', error: t('word.already_open', { path: filePath }) }
  }

  // 检查文件是否存在
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  try {
    // 以 XML 模式打开，保留原始格式
    const fileBuffer = fs.readFileSync(filePath)
    const zip = await JSZip.loadAsync(fileBuffer)
    const documentXml = await zip.file('word/document.xml')?.async('string')
    if (!documentXml) {
      return isWpsWriterPath(filePath)
        ? wpsWriterUnreadableError()
        : { success: false, output: '', error: t('word.open_failed') }
    }

    const session = createXmlSession(filePath, zip, documentXml)

    // 使用 mammoth 生成 HTML 预览和结构化内容
    const mammoth = await import('mammoth')
    const htmlResult = await mammoth.convertToHtml({ path: filePath }, MAMMOTH_OPTIONS)
    const html = htmlResult.value

    // 从 HTML 解析出结构化内容（用于 word_read 等文本操作）
    parseHtmlToSections(html, session.sections)

    const enrichedHtml = (await renderWordPreviewHtml(filePath)) || await enrichPreviewHtml(html, filePath)

    // 生成内容预览
    const textResult = await mammoth.extractRawText({ path: filePath })
    const textContent = textResult.value
    const contentPreview = textContent.length > 500 
      ? textContent.substring(0, 500) + '...' 
      : textContent

    const output = t('word.opened', { path: filePath }) + 
      `\n\n**文档内容预览：**\n${contentPreview || '(空文档)'}`

    executor.addStep({
      type: 'tool_result',
      content: t('word.opened', { path: filePath }),
      toolName: 'word_open',
      toolResult: truncateFromEnd(output, 500),
      canvasData: {
        action: 'open',
        renderer: 'document',
        title: path.basename(filePath),
        content: enrichedHtml,
        filePath,
        contentFromFile: true
      }
    })

    return { success: true, output }
  } catch (error) {
    if (isWpsWriterPath(filePath)) {
      return wpsWriterUnreadableError()
    }
    const errorMsg = error instanceof Error ? error.message : t('word.open_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 从 mammoth 输出的 HTML 解析出结构化的 SectionContent 列表
 */
function parseHtmlToSections(html: string, sections: SectionContent[]): void {
  // 匹配块级元素
  const blockRegex = /<(h[1-6]|p|ul|ol|table)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi
  let match: RegExpExecArray | null

  while ((match = blockRegex.exec(html)) !== null) {
    const fullMatch = match[0]
    const tag = match[1].toLowerCase()
    const openTagEnd = fullMatch.indexOf('>') + 1
    const closeTagStart = fullMatch.lastIndexOf('</')
    const content = fullMatch.substring(openTagEnd, closeTagStart)

    if (tag.match(/^h[1-6]$/)) {
      const level = parseInt(tag[1])
      const text = stripHtmlTagsSimple(content).trim()
      if (text) {
        sections.push({ type: 'heading', content: text, level })
      }
    } else if (tag === 'p') {
      const text = stripHtmlTagsSimple(content).trim()
      if (text) {
        // 检测是否有内联格式
        const hasBold = /<strong|<b[\s>]/i.test(content) && 
          stripHtmlTagsSimple(content.replace(/<\/?(?:strong|b)(?:\s[^>]*)?>/, '')).trim() === ''
        const hasItalic = /<em|<i[\s>]/i.test(content) &&
          stripHtmlTagsSimple(content.replace(/<\/?(?:em|i)(?:\s[^>]*)?>/, '')).trim() === ''
        
        const style: SectionContent['style'] = {}
        if (hasBold) style.bold = true
        if (hasItalic) style.italic = true
        
        sections.push({ 
          type: 'paragraph', 
          content: text,
          style: Object.keys(style).length > 0 ? style : undefined
        })
      }
    } else if (tag === 'ul' || tag === 'ol') {
      const items: string[] = []
      const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi
      let liMatch: RegExpExecArray | null
      while ((liMatch = liRegex.exec(content)) !== null) {
        const text = stripHtmlTagsSimple(liMatch[1]).trim()
        if (text) items.push(text)
      }
      if (items.length > 0) {
        sections.push({ type: 'list', content: '', items })
      }
    } else if (tag === 'table') {
      const rows: string[][] = []
      const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi
      let trMatch: RegExpExecArray | null
      while ((trMatch = trRegex.exec(content)) !== null) {
        const cells: string[] = []
        const tdRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi
        let tdMatch: RegExpExecArray | null
        while ((tdMatch = tdRegex.exec(trMatch[1])) !== null) {
          cells.push(stripHtmlTagsSimple(tdMatch[1]).trim())
        }
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length > 0) {
        sections.push({ type: 'table', content: '', rows })
      }
    }
  }
}

/**
 * 去除 HTML 标签（用于 word_open 的 HTML 解析）
 * 先安全移除 script/style 等危险标签（循环兜底防嵌套绕过），再剥离所有标签
 */
function stripHtmlTagsSimple(html: string): string {
  if (!html) return ''
  let text = String(html)
  // 移除 HTML 注释
  text = text.replace(/<!--[\s\S]*?-->/g, '')
  // 循环移除危险标签块直到稳定（防嵌套绕过如 <<script>script>）
  const dangerous = ['script', 'style', 'noscript', 'iframe', 'svg', 'object', 'embed']
  for (let safety = 0; safety < 10; safety++) {
    const before = text
    for (const tag of dangerous) {
      text = text.replace(new RegExp(`<${tag}(\\s[^>]*)?>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ')
    }
    for (const tag of dangerous) {
      text = text.replace(new RegExp(`<${tag}(\\s[^>]*)?>`, 'gi'), ' ')
      text = text.replace(new RegExp(`<\\/${tag}\\s*>`, 'gi'), ' ')
    }
    if (text === before) break
  }
  // 剥离所有剩余标签
  text = text.replace(/<[^>]+>/g, '')
  // 解码常见实体
  text = text.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  return text
}

// eslint-disable-next-line no-control-regex
const SOFT_BREAK_OR_NEWLINE_RE = /\u000B|\r?\n/g

/**
 * 提取单元格可读文本：优先从子段落读取以保留软换行（\u000B / \r?\n），并拼入单元格内图片占位。
 */
function extractCellDisplayText(cell: OfficeCliQueryNode, cellPictures: string[]): string {
  const childTexts = Array.isArray(cell.children) && cell.children.length > 0
    ? cell.children
      .map(ch => (ch.text || '').replace(SOFT_BREAK_OR_NEWLINE_RE, ' ↵ ').trim())
      .filter(Boolean)
    : []
  const textPart = childTexts.length > 0
    ? childTexts.join(' ↵ ')
    : (cell.text || '').replace(SOFT_BREAK_OR_NEWLINE_RE, ' ↵ ').trim()
  const picPart = cellPictures.map(label => `[图片: ${label}]`).join(' ')
  if (textPart && picPart) return `${textPart} ${picPart}`
  return textPart || picPart || '(空)'
}

const CELL_PATH_PREFIX_RE = /^(\/body\/tbl\[\d+\](?:\/tr\[\d+\]\/tc\[\d+\]\/tbl\[\d+\])*\/tr\[\d+\]\/tc\[\d+\])/

/**
 * 将 OfficeCLI 查询到的单元格节点按表格与行号组织成可读文本
 * 可选传入 maxRowsPerTable 限制每张表输出的行数，避免大表格撑爆上下文
 */
function formatTableCellsForRead(
  cells: OfficeCliQueryNode[],
  maxRowsPerTable?: number,
  pictures: OfficeCliQueryNode[] = []
): string {
  if (cells.length === 0) return ''
  const picturesByCell = new Map<string, string[]>()
  for (const pic of pictures) {
    const pm = pic.path.match(CELL_PATH_PREFIX_RE)
    if (!pm) continue
    const cellPath = pm[1]
    const alt = typeof pic.format?.alt === 'string' ? pic.format.alt.trim() : ''
    const name = typeof pic.format?.name === 'string' ? pic.format.name.trim() : ''
    const label = alt || name || '内嵌图片'
    let list = picturesByCell.get(cellPath)
    if (!list) {
      list = []
      picturesByCell.set(cellPath, list)
    }
    list.push(label)
  }

  const tables = new Map<string, Map<number, Array<{
    col: number
    path: string
    text: string
    colspan: number
    rowspan: number
    vmerge?: string
  }>>>()
  for (const cell of cells) {
    const cellMatch = cell.path.match(CELL_PATH_PREFIX_RE)
    if (!cellMatch) continue
    const normalizedCellPath = cellMatch[1]
    const m = normalizedCellPath.match(/^(.*)\/tr\[(\d+)\]\/tc\[(\d+)\]$/)
    if (!m) continue
    const [, tblPath, rowStr, colStr] = m
    const row = parseInt(rowStr, 10)
    const col = parseInt(colStr, 10)
    let rowMap = tables.get(tblPath)
    if (!rowMap) {
      rowMap = new Map()
      tables.set(tblPath, rowMap)
    }
    let cols = rowMap.get(row)
    if (!cols) {
      cols = []
      rowMap.set(row, cols)
    }
    const rawColspan = Number(cell.format?.colspan)
    const colspan = Number.isFinite(rawColspan) && rawColspan > 1 ? rawColspan : 1
    const rawRowspan = Number(cell.format?.rowspan)
    const rowspan = Number.isFinite(rawRowspan) && rawRowspan > 1 ? rawRowspan : 1
    const vmerge = typeof cell.format?.vmerge === 'string'
      ? cell.format.vmerge.toLowerCase()
      : (typeof cell.format?.vMerge === 'string' ? cell.format.vMerge.toLowerCase() : undefined)
    const text = extractCellDisplayText(cell, picturesByCell.get(normalizedCellPath) ?? [])
    cols.push({ col, path: normalizedCellPath, text, colspan, rowspan, vmerge })
  }
  if (tables.size === 0) return ''

  const sections: string[] = ['### 表格内容']
  for (const [tblPath, rowMap] of tables.entries()) {
    sections.push(`\n**${tblPath}**`)
    const sortedRows = [...rowMap.entries()].sort((a, b) => a[0] - b[0])
    for (const [, cols] of sortedRows) {
      cols.sort((a, b) => a.col - b.col)
    }

    // 基于网格列位置计算 w:vMerge(restart + continue) 的实际跨行数
    const gridRows = sortedRows.map(([, cols]) => {
      const byGridCol = new Map<number, (typeof cols)[number]>()
      let cursor = 0
      for (const c of cols) {
        byGridCol.set(cursor, c)
        cursor += c.colspan
      }
      return byGridCol
    })
    const vmergeRowspan = new Map<string, number>()
    for (let r = 0; r < gridRows.length; r++) {
      for (const [gridCol, cell] of gridRows[r].entries()) {
        if (cell.vmerge !== 'restart') continue
        let span = 1
        for (let nr = r + 1; nr < gridRows.length; nr++) {
          const nextCell = gridRows[nr].get(gridCol)
          if (nextCell && nextCell.vmerge === 'continue' && nextCell.colspan === cell.colspan) {
            span++
          } else {
            break
          }
        }
        if (span > 1) vmergeRowspan.set(cell.path, span)
      }
    }

    const displayRows = maxRowsPerTable !== undefined && sortedRows.length > maxRowsPerTable
      ? sortedRows.slice(0, maxRowsPerTable)
      : sortedRows
    for (const [rowNum, cols] of displayRows) {
      const rowText = cols.map(c => {
        const spanTags: string[] = []
        if (c.colspan > 1) spanTags.push(`合并${c.colspan}列`)
        const effectiveRowspan = Math.max(c.rowspan, vmergeRowspan.get(c.path) ?? 1)
        if (effectiveRowspan > 1) {
          spanTags.push(`跨${effectiveRowspan}行`)
        } else if (c.vmerge === 'continue') {
          spanTags.push('续上行')
        }
        const spanLabel = spanTags.length > 0 ? `, ${spanTags.join(', ')}` : ''
        return `[tc[${c.col}]${spanLabel}] ${c.text}`
      }).join(' | ')
      sections.push(`- tr[${rowNum}]: ${rowText}`)
    }
    if (displayRows.length < sortedRows.length) {
      const omitted = sortedRows.length - displayRows.length
      sections.push(`- _（共 ${sortedRows.length} 行，已按 table_limit=${maxRowsPerTable} 省略其余 ${omitted} 行）_`)
    }
  }
  return sections.join('\n')
}

function formatCommentsForRead(comments: OfficeCliQueryNode[]): string {
  if (comments.length === 0) return ''
  const lines = ['### 批注']
  for (const c of comments) {
    const author = typeof c.format?.author === 'string' ? c.format.author : '未知'
    const anchor = typeof c.format?.anchoredTo === 'string' ? c.format.anchoredTo : ''
    lines.push(`- ${c.path}${anchor ? ` @ ${anchor}` : ''}（${author}）：${c.text || ''}`)
  }
  return lines.join('\n')
}

function formatRevisionsForRead(revisions: OfficeCliQueryNode[]): string {
  if (revisions.length === 0) return ''
  const lines = ['### 修订记录']
  for (const r of revisions) {
    const revType = typeof r.format?.['revision.type'] === 'string' ? r.format['revision.type'] : 'unknown'
    const author = typeof r.format?.['revision.author'] === 'string' ? r.format['revision.author'] : '未知'
    const nativePath = typeof r.format?.['revision.nativePath'] === 'string' ? r.format['revision.nativePath'] : ''
    lines.push(`- ${r.path} [${revType}]${nativePath ? ` @ ${nativePath}` : ''}（${author}）：${r.text || ''}`)
  }
  return lines.join('\n')
}

/**
 * 按 1-based start/end 与 max_lines 对会话态段落列表做分段切片
 */
function sliceReadLines(
  items: string[],
  start?: number,
  end?: number,
  maxLines?: number
): { items: string[]; rangeHint: string } {
  const total = items.length
  if (total === 0) return { items, rangeHint: '' }

  const hasRange = start !== undefined || end !== undefined || maxLines !== undefined
  if (!hasRange) return { items, rangeHint: '' }

  const fromIdx = start !== undefined ? start - 1 : 0
  const toIdx = end !== undefined ? Math.min(end, total) : total
  let sliced = fromIdx < toIdx ? items.slice(fromIdx, toIdx) : []
  const truncated = maxLines !== undefined && sliced.length > maxLines
  if (truncated) {
    sliced = sliced.slice(0, maxLines)
  }

  if (sliced.length === 0) {
    return { items: sliced, rangeHint: `（共 ${total} 段，指定范围无内容）` }
  }
  const shownFrom = fromIdx + 1
  const shownTo = fromIdx + sliced.length
  const truncateNote = truncated ? '，已按 max_lines 截断' : ''
  return {
    items: sliced,
    rangeHint: `（共 ${total} 段，当前显示第 ${shownFrom}-${shownTo} 段${truncateNote}）`,
  }
}

/**
 * 读取 Word 文档内容
 * 1. 若文件处于 word_open 会话中 → 读取会话内存内容（含未保存修改）
 * 2. 若未在会话中且内置 OfficeCLI 可用 → 返回带 DOM 路径、格式、表格、批注、修订的结构化视图
 * 3. 若 OfficeCLI 不可用 → 回退到内置 XML 段落读取
 */
async function wordRead(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const start = typeof args.start === 'number' && args.start >= 1 ? Math.floor(args.start) : undefined
  const end = typeof args.end === 'number' && args.end >= 1 ? Math.floor(args.end) : undefined
  const maxLines = typeof args.max_lines === 'number' && args.max_lines >= 1 ? Math.floor(args.max_lines) : undefined
  const tableLimit = typeof args.table_limit === 'number' && args.table_limit >= 0 ? Math.floor(args.table_limit) : undefined
  const hasRange = start !== undefined || end !== undefined || maxLines !== undefined

  // 模式1：已有创建模式会话（word_create 创建的新文档）
  const session = getSession(filePath)
  if (session && !session.zip) {
    const rawMarkdown = sectionsToMarkdown(session.sections)
    const blocks = rawMarkdown ? rawMarkdown.split(/\n\n(?=\[\d+\]\s)/) : []
    const { items: slicedBlocks, rangeHint } = sliceReadLines(blocks, start, end, maxLines)
    const body = slicedBlocks.join('\n\n')
    const headerSuffix = rangeHint ? ` ${rangeHint}` : ''
    const output = `## ${path.basename(filePath)}${headerSuffix}\n\n${body || (rangeHint ? '_(指定范围无内容)_' : '(空文档)')}`

    executor.addStep({
      type: 'tool_result',
      content: t('word.read_success'),
      toolName: 'word_read',
      toolResult: truncateFromEnd(output, 500)
    })

    return { success: true, output }
  }

  // 模式2：未打开或 XML 会话
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  // 老格式二进制 .wps/.wpt 直接给出友好提示，避免抛出底层 zip 报错
  if (isWpsWriterPath(filePath) && isLegacyOleBinary(filePath)) {
    return wpsWriterUnreadableError()
  }

  // 未在旧会话中编辑且 OfficeCLI 可用时，优先输出带 DOM 路径的结构化视图
  if (!session && OfficeCli.locate()) {
    try {
      const cli = OfficeCli.create()
      const rawMode = typeof args.mode === 'string' ? args.mode : 'annotated'
      const mode: OfficeCliViewMode =
        rawMode === 'outline' || rawMode === 'text' || rawMode === 'annotated'
          ? rawMode
          : 'annotated'
      const skipTableCells = mode === 'outline' || tableLimit === 0 || (hasRange && tableLimit === undefined)

      const [viewBody, outlineHeader, cells, pictures, tablesMeta, comments, revisions] = await Promise.all([
        cli.view(filePath, mode, { start, end, maxLines }),
        mode === 'outline' ? Promise.resolve('') : cli.view(filePath, 'outline', { maxLines: 12 }).catch(() => ''),
        skipTableCells ? Promise.resolve([] as OfficeCliQueryNode[]) : cli.query(filePath, 'cell').catch(() => [] as OfficeCliQueryNode[]),
        skipTableCells ? Promise.resolve([] as OfficeCliQueryNode[]) : cli.query(filePath, 'picture').catch(() => [] as OfficeCliQueryNode[]),
        skipTableCells && mode !== 'outline' ? cli.query(filePath, 'table').catch(() => [] as OfficeCliQueryNode[]) : Promise.resolve([] as OfficeCliQueryNode[]),
        cli.query(filePath, 'comment').catch(() => [] as OfficeCliQueryNode[]),
        cli.query(filePath, 'revision').catch(() => [] as OfficeCliQueryNode[]),
      ])

      const origFileName = path.basename(filePath)
      const parts: string[] = [`## ${origFileName}`]
      if (outlineHeader) {
        const metaLines = outlineHeader
          .split(/\r?\n/)
          .filter(line => /^(File:|Header:|Footer:)/.test(line.trim()))
          .map(line => /^File:/i.test(line.trim()) ? `File: ${origFileName}` : line)
        if (metaLines.length > 0) {
          parts.push(metaLines.join('\n'))
        }
      }
      parts.push(viewBody || '(空文档)')

      if (skipTableCells && tablesMeta.length > 0) {
        const omitReason = tableLimit === 0
          ? '已按 `table_limit=0` 省略表格明细'
          : '分段读取已省略表格明细'
        parts.push(`### 表格摘要\n文档含 ${tablesMeta.length} 张表格；${omitReason}，如需查看可传正整数 \`table_limit\`（例如 \`table_limit: 20\`）。`)
      } else {
        const tableSection = formatTableCellsForRead(cells, tableLimit, pictures)
        if (tableSection) parts.push(tableSection)
      }

      const commentSection = formatCommentsForRead(comments)
      if (commentSection) parts.push(commentSection)

      const revisionSection = formatRevisionsForRead(revisions)
      if (revisionSection) parts.push(revisionSection)

      const output = parts.join('\n\n')

      executor.addStep({
        type: 'tool_result',
        content: t('word.read_success'),
        toolName: 'word_read',
        toolResult: truncateFromEnd(output, 500)
      })

      return { success: true, output }
    } catch (err) {
      log.warn('OfficeCLI word_read 失败，回退到 XML 读取:', err)
    }
  }

  try {
    // 优先从会话读取（如果编辑操作已创建会话），否则从文件读取
    let documentXml: string
    if (session?.documentXml) {
      documentXml = session.documentXml
    } else {
      const result = await readDocx(filePath)
      documentXml = result.documentXml
    }

    const paragraphs = getParagraphs(documentXml)
    const dirtyHint = session?.dirty ? ' _(有未保存的修改)_' : ''

    const lines: string[] = []
    for (let i = 0; i < paragraphs.length; i++) {
      const text = paragraphs[i].text
      if (text.trim()) {
        lines.push(`[${i}] ${text.trim()}`)
      } else {
        lines.push(`[${i}] _(空段落)_`)
      }
    }

    const { items: slicedLines, rangeHint } = sliceReadLines(lines, start, end, maxLines)
    const markdown = slicedLines.join('\n\n')
    const countLine = rangeHint || `共 ${paragraphs.length} 个段落`
    const output = `## ${path.basename(filePath)}${dirtyHint}\n\n${countLine}\n\n${markdown || (rangeHint ? '_(指定范围无内容)_' : '(空文档)')}`

    executor.addStep({
      type: 'tool_result',
      content: t('word.read_success'),
      toolName: 'word_read',
      toolResult: truncateFromEnd(output, 500)
    })

    return { success: true, output }
  } catch (error) {
    if (isWpsWriterPath(filePath) && isZipCorruptError(error)) {
      return wpsWriterUnreadableError()
    }
    const errorMsg = error instanceof Error ? error.message : '读取文档失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 原位精确编辑已有 Word / WPS 文档（基于内置 OfficeCLI，无状态批量原子写入）
 */
async function wordEdit(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }

  const rawOps = args.operations
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return { success: false, output: '', error: t('word.edit_ops_required') }
  }

  const filePath = resolvePath(ptyId, args.path as string)
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  if (isWpsWriterPath(filePath) && isLegacyOleBinary(filePath)) {
    return wpsWriterUnreadableError()
  }

  // 若文件正被旧会话以未保存状态打开，阻止覆盖以防丢失会话内修改
  const existingSession = getSession(filePath)
  if (existingSession?.dirty) {
    return {
      success: false,
      output: '',
      error: t('word.unsaved_changes', { path: filePath }) + '\n请先 word_save 保存或 word_close 关闭（discard_changes=true）后再使用 word_edit。'
    }
  }

  let cli: OfficeCli
  try {
    cli = OfficeCli.create()
  } catch (err) {
    if (err instanceof OfficeCliNotFoundError) {
      return { success: false, output: '', error: t('word.officecli_not_found') }
    }
    throw err
  }

  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const isDangerousOverwrite = !inWorkspace && !createdHere
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: t('word.confirm_edit', { path: filePath }),
    toolName: 'word_edit',
    toolArgs: args,
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'word_edit',
      { path: filePath, operations: rawOps },
      riskLevel,
      t('word.edit_action')
    )
    if (!approved) {
      return { success: false, output: '', error: t('word.user_rejected') }
    }
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))

    const trackChanges = args.track_changes === true
    const author = typeof args.author === 'string' && args.author.trim() ? args.author.trim() : undefined

    const summary = await cli.applyEditOperations(
      filePath,
      rawOps as WordEditOperation[],
      { trackChanges, author }
    )

    // 清理干净的旧会话缓存，避免后续读到旧内存副本
    if (existingSession && !existingSession.dirty) {
      closeSession(filePath, true)
    }

    const header = t('word.edit_success', { path: filePath, count: summary.succeededOps })
    const detailLines = summary.details.length > 0
      ? '\n\n' + summary.details.map(line => `- ${line}`).join('\n')
      : ''
    const warningsHint = formatOfficeCliBatchWarningsHint(summary.warnings)
    const issueHint = await formatCriticalIssuesHint(filePath)
    const output = `${header}${detailLines}${warningsHint}${issueHint ?? ''}`

    let canvasData: CanvasData | undefined
    try {
      const html = await generatePreviewHtml(filePath)
      if (html) {
        canvasData = {
          action: 'open',
          renderer: 'document',
          title: path.basename(filePath),
          content: html,
          filePath,
          contentFromFile: true,
          ...(summary.affectedPaths.length > 0 ? { highlightPaths: summary.affectedPaths } : {}),
          ...(summary.anchorTexts.length > 0 ? { highlightTexts: summary.anchorTexts } : {}),
        }
      }
    } catch { /* ignore preview errors */ }

    executor.addStep({
      type: 'tool_result',
      content: header,
      toolName: 'word_edit',
      toolResult: truncateFromEnd(output, 500),
      canvasData
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('word.edit_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 体检 Word / WPS 文档的排版、内容与 OpenXML 结构问题，可选返回页面截图供视觉核验
 */
async function wordInspect(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  const filePath = resolvePath(ptyId, String(args.path))
  const typeArg = typeof args.type === 'string' && ['format', 'content', 'structure'].includes(args.type)
    ? args.type as 'format' | 'content' | 'structure'
    : undefined
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined
  const screenshot = args.screenshot === true
  const page = typeof args.page === 'string' && args.page.trim() ? args.page.trim() : undefined

  executor.addStep({
    type: 'tool_call',
    content: `检查 Word 文档：${filePath}`,
    toolName: 'word_inspect',
    toolArgs: args
  })

  try {
    const res = await inspectOfficeDocument(filePath, {
      type: typeArg,
      limit,
      screenshot,
      page,
    })
    if (!res.success) {
      return { success: false, output: '', error: res.error || '检查失败' }
    }
    executor.addStep({
      type: 'tool_result',
      content: `Word 检查完成：${res.issueCount} 项问题（错误 ${res.criticalCount}）`,
      toolName: 'word_inspect',
      toolResult: truncateFromEnd(res.output, 500)
    })
    return {
      success: true,
      output: res.output,
      ...(res.images ? { images: res.images } : {})
    }
  } catch (error) {
    return {
      success: false,
      output: '',
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 添加内容到 Word 文档
 */
async function wordAdd(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const contentType = args.type as string
  const content = args.content as string | undefined
  const level = args.level as number | undefined
  const items = args.items as string[] | undefined
  const rows = args.rows as string[][] | undefined
  // 样式参数（扁平化）
  const style = {
    font: args.font as string | undefined,
    size: args.size as number | undefined,
    bold: args.bold as boolean | undefined,
    italic: args.italic as boolean | undefined,
    underline: args.underline as boolean | undefined,
    color: args.color as string | undefined,
    highlight: args.highlight as string | undefined,
    align: args.align as 'left' | 'center' | 'right' | 'justify' | undefined,
    indent: args.indent as number | undefined
  }
  // 图片参数
  const imagePath = args.image_path as string | undefined
  const imageWidth = args.image_width as number | undefined
  const imageHeight = args.image_height as number | undefined
  // 超链接/书签/批注/脚注参数
  const url = args.url as string | undefined
  const bookmarkName = args.bookmark_name as string | undefined
  const commentText = args.comment_text as string | undefined
  const commentAuthor = args.comment_author as string | undefined
  const footnoteText = args.footnote_text as string | undefined

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('word.not_open', { path: filePath }) }
  }

  // 验证参数
  if (!contentType) {
    return { success: false, output: '', error: t('word.type_required') }
  }

  // XML 编辑模式（word_open 打开已有文档时建立）下，word_add 写入的内容会被 word_save 完全忽略
  // —— 因为 wordSave 在 XML 模式只写回 documentXml，不会读 sections。这是历史 bug。
  // 暂未支持向已有文档追加内容；引导用户用 word_from_markdown 重写整篇，或用 word_modify_paragraph 精修。
  if (isXmlSession(filePath)) {
    return {
      success: false,
      output: '',
      error: t('word.add_xml_mode_unsupported', { type: contentType })
    }
  }

  let sectionContent: SectionContent
  const ignoredWarnings: string[] = []

  switch (contentType) {
    case 'paragraph':
      if (!content) {
        return { success: false, output: '', error: t('word.content_required') }
      }
      if (footnoteText) {
        ignoredWarnings.push('footnote_text 在 type="paragraph" 下不会生效，如需插入脚注请改用 type="footnote"')
      }
      if (bookmarkName) {
        ignoredWarnings.push('bookmark_name 在 type="paragraph" 下不会生效，如需插入书签请改用 type="bookmark"')
      }
      sectionContent = { type: 'paragraph', content, style }
      break
      
    case 'heading':
      if (!content) {
        return { success: false, output: '', error: t('word.content_required') }
      }
      sectionContent = { 
        type: 'heading', 
        content, 
        level: Math.min(Math.max(level || 1, 1), 6),
        style 
      }
      break
      
    case 'list':
      if (!items || items.length === 0) {
        return { success: false, output: '', error: t('word.items_required') }
      }
      sectionContent = { type: 'list', content: '', items, style }
      break
      
    case 'table':
      if (!rows || rows.length === 0) {
        return { success: false, output: '', error: t('word.rows_required') }
      }
      sectionContent = { type: 'table', content: '', rows }
      break
      
    case 'image': {
      if (!imagePath) {
        return { success: false, output: '', error: '图片路径必填' }
      }
      const resolvedImagePath = resolvePath(ptyId, imagePath)
      if (!fs.existsSync(resolvedImagePath)) {
        return { success: false, output: '', error: t('error.file_not_found', { path: resolvedImagePath }) }
      }
      sectionContent = { 
        type: 'image', 
        content: '', 
        imagePath: resolvedImagePath,
        imageWidth,
        imageHeight,
        style 
      }
      break
    }
      
    case 'page_break':
      sectionContent = { type: 'page_break', content: '' }
      break
      
    case 'toc':
      sectionContent = { type: 'toc', content: '' }
      break
      
    case 'hyperlink':
      if (!content) {
        return { success: false, output: '', error: '链接文字必填' }
      }
      if (!url) {
        return { success: false, output: '', error: '链接URL必填' }
      }
      sectionContent = { 
        type: 'hyperlink', 
        content,
        url,
        style 
      }
      break
      
    case 'bookmark':
      if (!content) {
        return { success: false, output: '', error: '书签位置文字必填' }
      }
      if (!bookmarkName) {
        return { success: false, output: '', error: '书签名称必填' }
      }
      sectionContent = { 
        type: 'bookmark', 
        content,
        bookmarkName,
        style 
      }
      break
      
    case 'comment':
      if (!content) {
        return { success: false, output: '', error: '段落内容必填' }
      }
      if (!commentText) {
        return { success: false, output: '', error: '批注内容必填' }
      }
      sectionContent = { 
        type: 'comment', 
        content,
        commentText,
        commentAuthor: commentAuthor || '批注者',
        style 
      }
      break

    case 'footnote':
      if (!content) {
        return { success: false, output: '', error: '段落内容必填' }
      }
      if (!footnoteText) {
        return { success: false, output: '', error: '脚注内容必填' }
      }
      sectionContent = {
        type: 'footnote',
        content,
        footnoteText,
        style
      }
      break
      
    default:
      return { success: false, output: '', error: t('word.invalid_type', { type: contentType }) }
  }

  addContent(filePath, sectionContent)

  const previewHtml = await generatePreviewHtml(filePath)

  const warningSuffix = ignoredWarnings.length > 0
    ? `\n\n⚠️ 注意：${ignoredWarnings.join('；')}。`
    : ''
  const output = t('word.content_added', { type: contentType }) + warningSuffix + '\n\n💡 ' + t('word.save_reminder')

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_add',
    toolResult: output,
    canvasData: previewHtml ? {
      action: 'update',
      renderer: 'document',
      content: previewHtml,
      filePath,
      contentFromFile: true
    } : undefined
  })

  return { success: true, output }
}

/**
 * 查找替换文本
 * 直接操作 docx 文件的 XML，保留所有原始格式
 */
async function wordReplace(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  if (!args.find) {
    return { success: false, output: '', error: t('word.find_text_required') }
  }
  if (args.replace === undefined) {
    return { success: false, output: '', error: t('word.replace_text_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const findText = args.find as string
  const replaceText = args.replace as string
  const caseSensitive = args.case_sensitive as boolean || false

  // 检查文件是否存在
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  try {
    // 获取或创建 XML 编辑会话（内存操作，不落盘）
    const { documentXml } = await getOrCreateXmlSession(filePath)
    const session = getSession(filePath)
    const revisionOpts = session?.documentSettings?.trackRevisions
      ? {
          author: session.documentSettings.revisionAuthor || '审阅者',
          nextRevId: createRevisionIdGenerator(documentXml)
        }
      : undefined
    const paragraphs = getParagraphs(documentXml)
    
    let totalReplaceCount = 0
    let newDocumentXml = documentXml

    // 从后往前处理段落（避免位置偏移）
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const para = paragraphs[i]
      const { xml: newParaXml, count } = replaceTextInParagraphXml(
        para.xml, findText, replaceText, caseSensitive, revisionOpts
      )
      if (count > 0) {
        totalReplaceCount += count
        newDocumentXml = newDocumentXml.substring(0, para.start) + newParaXml + newDocumentXml.substring(para.end)
      }
    }

    if (totalReplaceCount > 0) {
      // 更新会话中的 XML（不写磁盘，等 word_save）
      updateDocumentXml(filePath, newDocumentXml)
    }

    const output = totalReplaceCount > 0
      ? t('word.replace_success', { count: totalReplaceCount, find: findText, replace: replaceText })
      : t('word.replace_not_found', { find: findText })

    const previewHtml = totalReplaceCount > 0 ? await generatePreviewHtml(filePath) : ''

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_replace',
      toolResult: output,
      canvasData: previewHtml ? {
        action: 'update',
        renderer: 'document',
        content: previewHtml,
        filePath,
        contentFromFile: true
      } : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : '替换操作失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 修改指定段落
 * 直接操作 docx 文件的 XML，保留所有原始格式
 */
async function wordModifyParagraph(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  if (args.index === undefined) {
    return { success: false, output: '', error: t('word.index_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const index = args.index as number

  // 检查文件是否存在
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  // 收集变更信息
  const changes: string[] = []
  const hasContent = args.content !== undefined
  const styleArgs: Record<string, unknown> = {}

  if (hasContent) changes.push(t('word.modified_content'))
  if (args.font !== undefined) { styleArgs.font = args.font; changes.push(t('word.modified_font', { font: String(args.font) })) }
  if (args.size !== undefined) { styleArgs.size = args.size; changes.push(t('word.modified_size', { size: Number(args.size) })) }
  if (args.bold !== undefined) { styleArgs.bold = args.bold; changes.push(args.bold ? t('word.set_bold') : t('word.unset_bold')) }
  if (args.italic !== undefined) { styleArgs.italic = args.italic; changes.push(args.italic ? t('word.set_italic') : t('word.unset_italic')) }
  if (args.underline !== undefined) { styleArgs.underline = args.underline; changes.push(args.underline ? t('word.set_underline') : t('word.unset_underline')) }
  if (args.color !== undefined) { styleArgs.color = args.color; changes.push(t('word.modified_color', { color: String(args.color) })) }
  if (args.align !== undefined) { styleArgs.align = args.align; changes.push(t('word.modified_align', { align: String(args.align) })) }

  if (changes.length === 0) {
    return { success: false, output: '', error: t('word.no_changes_specified') }
  }

  try {
    // 获取或创建 XML 编辑会话（内存操作，不落盘）
    const { documentXml } = await getOrCreateXmlSession(filePath)
    const session = getSession(filePath)
    const revisionOpts = session?.documentSettings?.trackRevisions
      ? {
          author: session.documentSettings.revisionAuthor || '审阅者',
          nextRevId: createRevisionIdGenerator(documentXml)
        }
      : undefined
    const paragraphs = getParagraphs(documentXml)

    // 检查索引是否有效
    if (index < 0 || index >= paragraphs.length) {
      return { 
        success: false, 
        output: '', 
        error: t('word.index_out_of_range', { index, max: paragraphs.length - 1 }) 
      }
    }

    let newDocumentXml = documentXml

    // 修改文本内容
    if (hasContent) {
      newDocumentXml = modifyParagraphText(newDocumentXml, index, args.content as string, revisionOpts)
    }

    // 修改样式
    if (Object.keys(styleArgs).length > 0) {
      newDocumentXml = modifyParagraphStyle(newDocumentXml, index, styleArgs as {
        font?: string; size?: number; bold?: boolean; italic?: boolean;
        underline?: boolean; color?: string; align?: 'left' | 'center' | 'right' | 'justify'
      })
    }

    // 更新会话中的 XML（不写磁盘，等 word_save）
    updateDocumentXml(filePath, newDocumentXml)

    const output = t('word.modify_paragraph_success', { 
      index, 
      humanIndex: index + 1,
      changes: changes.join('、') 
    })

    const previewHtml = await generatePreviewHtml(filePath)

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_modify_paragraph',
      toolResult: output,
      canvasData: previewHtml ? {
        action: 'update',
        renderer: 'document',
        content: previewHtml,
        filePath,
        contentFromFile: true
      } : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : '修改段落失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 删除指定段落
 * 直接操作 docx 文件的 XML
 */
async function wordDeleteParagraph(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  if (args.index === undefined) {
    return { success: false, output: '', error: t('word.index_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const index = args.index as number

  // 检查文件是否存在
  if (!fs.existsSync(filePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: filePath }) }
  }

  try {
    // 获取或创建 XML 编辑会话（内存操作，不落盘）
    const { documentXml } = await getOrCreateXmlSession(filePath)
    const session = getSession(filePath)
    const revisionOpts = session?.documentSettings?.trackRevisions
      ? {
          author: session.documentSettings.revisionAuthor || '审阅者',
          nextRevId: createRevisionIdGenerator(documentXml)
        }
      : undefined
    const paragraphs = getParagraphs(documentXml)

    // 检查索引是否有效
    if (index < 0 || index >= paragraphs.length) {
      return { 
        success: false, 
        output: '', 
        error: t('word.index_out_of_range', { index, max: paragraphs.length - 1 }) 
      }
    }

    // 获取被删除段落的预览
    const deletedText = paragraphs[index].text
    const preview = deletedText
      ? (deletedText.length > 30 ? deletedText.substring(0, 30) + '...' : deletedText)
      : '(空段落)'

    // 删除段落（启用修订追踪时写入原生 <w:del>）
    const { xml: newDocumentXml } = deleteParagraphFromXml(documentXml, index, revisionOpts)

    // 更新会话中的 XML（不写磁盘，等 word_save）
    updateDocumentXml(filePath, newDocumentXml)

    const remaining = paragraphs.length - 1
    const output = t('word.delete_paragraph_success', { 
      index, 
      preview,
      remaining
    })

    const previewHtml = await generatePreviewHtml(filePath)

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_delete_paragraph',
      toolResult: output,
      canvasData: previewHtml ? {
        action: 'update',
        renderer: 'document',
        content: previewHtml,
        filePath,
        contentFromFile: true
      } : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : '删除段落失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 保存 Word 文档
 */
async function wordSave(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('word.not_open', { path: filePath }) }
  }

  if (!session.dirty) {
    const output = t('word.no_changes')
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_save',
      toolResult: output
    })
    return { success: true, output }
  }

  const fileExists = fs.existsSync(filePath)
  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  // 工作区外覆盖已有文件为高风险；工作区、新建、本场自己建的再覆盖为低风险
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const isDangerousOverwrite = fileExists && !inWorkspace && !createdHere
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  executor.addStep({
    type: 'tool_call',
    content: t(fileExists ? 'word.confirm_overwrite_save' : 'word.confirm_save', { path: filePath }),
    toolName: 'word_save',
    toolArgs: args,
    riskLevel
  })

  // 工作区外覆盖：按 riskNeedsConfirm（dangerous × executionMode）决定是否弹窗
  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'word_save',
      { path: filePath },
      riskLevel,
      t('word.overwrite_save_action')
    )

    if (!approved) {
      return { success: false, output: '', error: t('word.user_rejected') }
    }
  }

  try {
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))

    if (session.zip && session.documentXml) {
      // XML 编辑模式：直接写回修改后的 XML
      await writeDocx(filePath, session.zip, session.documentXml)
    } else {
      // 创建模式：使用 docx 库构建文档
      const doc = buildDocument(session.sections, session.pageSettings, session.documentSettings)
      const buffer = await ensureDefaultParagraphFontStyle(await Packer.toBuffer(doc))
      fs.writeFileSync(filePath, buffer)
    }
    
    markSaved(filePath)

    const output = t('word.saved', { path: filePath })

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_save',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('word.save_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 关闭 Word 文档
 */
async function wordClose(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const discardChanges = args.discard_changes === true

  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('word.not_open', { path: filePath }) }
  }

  if (session.dirty && !discardChanges) {
    return { success: false, output: '', error: t('word.unsaved_changes', { path: filePath }) }
  }

  const wasDirty = closeSession(filePath, false)
  
  const output = wasDirty
    ? t('word.closed_discarded', { path: filePath })
    : t('word.closed', { path: filePath })

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_close',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 设置页面属性（页眉、页脚、页码）
 */
async function wordSetPage(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  
  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('word.not_open', { path: filePath }) }
  }
  
  const settings: PageSettings = {}
  
  if (args.header !== undefined) {
    settings.header = args.header as string
  }
  if (args.footer !== undefined) {
    settings.footer = args.footer as string
  }
  if (args.page_number !== undefined) {
    settings.pageNumber = args.page_number as boolean
  }
  if (args.page_number_format !== undefined) {
    settings.pageNumberFormat = args.page_number_format as 'numeric' | 'roman' | 'letter'
  }
  if (args.page_number_position !== undefined) {
    settings.pageNumberPosition = args.page_number_position as 'header' | 'footer'
  }
  
  // XML 模式：直接修改 zip 中的 XML 添加页眉页脚
  if (session.zip && session.documentXml) {
    try {
      await applyPageSettingsToXml(session as { zip: JSZip; documentXml: string; dirty: boolean }, settings)
    } catch (e) {
      log.warn('Failed to apply page settings to XML:', e)
    }
  } else {
    setPageSettings(filePath, settings)
  }
  
  const parts: string[] = []
  if (settings.header !== undefined) parts.push(`页眉: "${settings.header}"`)
  if (settings.footer !== undefined) parts.push(`页脚: "${settings.footer}"`)
  if (settings.pageNumber) parts.push(`页码: 已启用`)
  
  const output = `页面设置已更新：\n${parts.join('\n')}\n\n💡 ${t('word.save_reminder')}`

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_set_page',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 在 XML 模式下直接修改 zip 添加页眉页脚（保留原始文档格式）
 */
async function applyPageSettingsToXml(
  session: { zip: JSZip; documentXml: string; dirty: boolean },
  settings: PageSettings
): Promise<void> {
  const zip = session.zip
  let docXml = session.documentXml

  // 读取现有 relationships，找到最大 rId 避免冲突
  const relsPath = 'word/_rels/document.xml.rels'
  const relsFile = zip.file(relsPath)
  let relsXml = relsFile
    ? await relsFile.async('string')
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n</Relationships>`

  let maxRid = 0
  for (const m of relsXml.matchAll(/Id="rId(\d+)"/g)) {
    maxRid = Math.max(maxRid, parseInt(m[1]))
  }

  // 移除已有的 header/footer 引用（覆盖更新）
  relsXml = relsXml.replace(/<Relationship[^>]*Type="[^"]*\/(header|footer)"[^>]*\/>\s*/g, '')
  docXml = docXml.replace(/<w:(headerReference|footerReference)[^>]*\/>\s*/g, '')

  const newRels: string[] = []
  let headerRid = ''
  let footerRid = ''

  // 页眉页脚默认显式使用小五号（9pt），避免继承公文 docDefaults 的 16pt 大字
  const hfRprXml = `<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="宋体"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>`
  const pageNumberRuns = [
    `<w:r>${hfRprXml}<w:t xml:space="preserve">第 </w:t></w:r>`,
    `<w:r>${hfRprXml}<w:fldChar w:fldCharType="begin"/></w:r>`,
    `<w:r>${hfRprXml}<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>`,
    `<w:r>${hfRprXml}<w:fldChar w:fldCharType="separate"/></w:r>`,
    `<w:r>${hfRprXml}<w:t>1</w:t></w:r>`,
    `<w:r>${hfRprXml}<w:fldChar w:fldCharType="end"/></w:r>`,
    `<w:r>${hfRprXml}<w:t xml:space="preserve"> 页</w:t></w:r>`
  ]
  const pageNumInHeader = Boolean(settings.pageNumber && settings.pageNumberPosition === 'header')
  const pageNumInFooter = Boolean(settings.pageNumber && settings.pageNumberPosition !== 'header')

  // 生成页眉
  if ((settings.header !== undefined && settings.header) || pageNumInHeader) {
    headerRid = `rId${++maxRid}`
    const runs: string[] = []
    if (settings.header) {
      runs.push(`<w:r>${hfRprXml}<w:t>${escapeXml(settings.header)}</w:t></w:r>`)
    }
    if (pageNumInHeader) {
      if (runs.length > 0) runs.push(`<w:r>${hfRprXml}<w:t xml:space="preserve">    </w:t></w:r>`)
      runs.push(...pageNumberRuns)
    }
    zip.file('word/header1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:p><w:pPr><w:jc w:val="center"/></w:pPr>
    ${runs.join('\n    ')}
  </w:p>
</w:hdr>`)
    newRels.push(`<Relationship Id="${headerRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>`)
  }

  // 生成页脚
  if (settings.footer || pageNumInFooter) {
    footerRid = `rId${++maxRid}`
    const runs: string[] = []
    if (settings.footer) {
      runs.push(`<w:r>${hfRprXml}<w:t>${escapeXml(settings.footer)}</w:t></w:r>`)
    }
    if (pageNumInFooter) {
      if (runs.length > 0) runs.push(`<w:r>${hfRprXml}<w:t xml:space="preserve">    </w:t></w:r>`)
      runs.push(...pageNumberRuns)
    }
    zip.file('word/footer1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:p><w:pPr><w:jc w:val="center"/></w:pPr>
    ${runs.join('\n    ')}
  </w:p>
</w:ftr>`)
    newRels.push(`<Relationship Id="${footerRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>`)
  }

  // 更新 relationships
  if (newRels.length > 0) {
    relsXml = relsXml.replace('</Relationships>', newRels.join('\n') + '\n</Relationships>')
    zip.file(relsPath, relsXml)
  }

  // 更新 document.xml 的 sectPr 添加引用
  const refs = (headerRid ? `<w:headerReference w:type="default" r:id="${headerRid}"/>` : '')
    + (footerRid ? `<w:footerReference w:type="default" r:id="${footerRid}"/>` : '')

  if (refs) {
    if (docXml.includes('<w:sectPr')) {
      docXml = docXml.replace(/<w:sectPr([^>]*>)/, `<w:sectPr$1${refs}`)
    } else {
      docXml = docXml.replace('</w:body>', `<w:sectPr>${refs}</w:sectPr></w:body>`)
    }
  }

  // 写入页码格式（<w:pgNumType w:fmt="..."/>）
  if (settings.pageNumberFormat) {
    const fmtMap: Record<'numeric' | 'roman' | 'letter', string> = {
      numeric: 'decimal',
      roman: 'lowerRoman',
      letter: 'lowerLetter',
    }
    const fmtVal = fmtMap[settings.pageNumberFormat]
    const pgNumTag = `<w:pgNumType w:fmt="${fmtVal}"/>`
    if (/<w:pgNumType\b[^>]*\/>/.test(docXml)) {
      docXml = docXml.replace(/<w:pgNumType\b[^>]*\/>/, pgNumTag)
    } else if (docXml.includes('</w:sectPr>')) {
      docXml = docXml.replace('</w:sectPr>', `${pgNumTag}</w:sectPr>`)
    } else {
      docXml = docXml.replace('</w:body>', `<w:sectPr>${pgNumTag}</w:sectPr></w:body>`)
    }
  }

  // 清理不再引用的孤儿 header1.xml / footer1.xml 部件
  if (!headerRid && zip.file('word/header1.xml')) {
    zip.remove('word/header1.xml')
  }
  if (!footerRid && zip.file('word/footer1.xml')) {
    zip.remove('word/footer1.xml')
  }

  // 更新 [Content_Types].xml 注册/清理 header/footer 内容类型
  const ctFile = zip.file('[Content_Types].xml')
  if (ctFile) {
    let ctXml = await ctFile.async('string')
    if (headerRid) {
      if (!ctXml.includes('PartName="/word/header1.xml"')) {
        ctXml = ctXml.replace('</Types>',
          '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>\n</Types>')
      }
    } else {
      ctXml = ctXml.replace(/<Override[^>]*PartName="\/word\/header1\.xml"[^>]*\/>\s*/g, '')
    }
    if (footerRid) {
      if (!ctXml.includes('PartName="/word/footer1.xml"')) {
        ctXml = ctXml.replace('</Types>',
          '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>\n</Types>')
      }
    } else {
      ctXml = ctXml.replace(/<Override[^>]*PartName="\/word\/footer1\.xml"[^>]*\/>\s*/g, '')
    }
    zip.file('[Content_Types].xml', ctXml)
  }

  session.documentXml = docXml
  session.dirty = true
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * 设置修订追踪
 */
async function wordTrackChanges(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  
  const filePath = resolvePath(ptyId, args.path as string)
  const enabled = args.enabled as boolean
  const author = (args.author as string) || '审阅者'
  
  const session = getSession(filePath)
  if (!session) {
    return { success: false, output: '', error: t('word.not_open', { path: filePath }) }
  }
  
  setDocumentSettings(filePath, {
    trackRevisions: enabled,
    revisionAuthor: author
  })

  // XML 模式下同步写入/移除 word/settings.xml 中的 <w:trackRevisions/>
  if (session.zip) {
    await syncTrackRevisionsInSettingsXml(session.zip, enabled)
    session.dirty = true
  }
  
  const output = enabled 
    ? `修订追踪已启用，作者: ${author}\n\n💡 ${t('word.save_reminder')}`
    : `修订追踪已禁用\n\n💡 ${t('word.save_reminder')}`

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_track_changes',
    toolResult: output
  })

  return { success: true, output }
}

// ============ 辅助函数 ============

/**
 * 将 SectionContent 数组转为 Markdown
 * 包含段落索引，方便 modify/delete 操作定位
 */
function sectionsToMarkdown(sections: SectionContent[]): string {
  const parts: string[] = []
  let index = 0
  
  for (const section of sections) {
    switch (section.type) {
      case 'heading': {
        const hashes = '#'.repeat(section.level || 1)
        parts.push(`[${index}] ${hashes} ${section.content}`)
        index++
        break
      }
        
      case 'paragraph': {
        let text = section.content
        if (section.style?.bold) text = `**${text}**`
        if (section.style?.italic) text = `*${text}*`
        parts.push(`[${index}] ${text}`)
        index++
        break
      }
        
      case 'list':
        if (section.items) {
          for (const item of section.items) {
            parts.push(`[${index}] - ${item}`)
            index++
          }
        }
        break
        
      case 'table':
        if (section.rows && section.rows.length > 0) {
          const tableLines: string[] = []
          tableLines.push('| ' + section.rows[0].join(' | ') + ' |')
          tableLines.push('| ' + section.rows[0].map(() => '---').join(' | ') + ' |')
          for (let i = 1; i < section.rows.length; i++) {
            tableLines.push('| ' + section.rows[i].join(' | ') + ' |')
          }
          parts.push(`[${index}] ${tableLines.join('\n')}`)
          index++
        }
        break

      case 'image': {
        const imgName = section.imagePath ? path.basename(section.imagePath) : '图片'
        parts.push(`[${index}] [图片: ${imgName}]`)
        index++
        break
      }

      case 'page_break':
        parts.push(`[${index}] ---`)
        index++
        break

      case 'toc':
        parts.push(`[${index}] [目录]`)
        index++
        break

      case 'hyperlink':
        parts.push(`[${index}] [${section.content}](${section.url || ''})`)
        index++
        break

      case 'bookmark':
        parts.push(`[${index}] [书签: ${section.bookmarkName}] ${section.content}`)
        index++
        break

      case 'comment':
        parts.push(`[${index}] ${section.content} _(批注: ${section.commentText})_`)
        index++
        break

      case 'footnote':
        parts.push(`[${index}] ${section.content} [^脚注: ${section.footnoteText}]`)
        index++
        break

      default:
        if (section.content) {
          parts.push(`[${index}] ${section.content}`)
        }
        index++
        break
    }
  }
  
  return parts.join('\n\n')
}

/**
 * 构建 Document 对象
 */
function buildDocument(sections: SectionContent[], pageSettings?: PageSettings, documentSettings?: DocumentSettings): Document {
  const children: (Paragraph | Table | TableOfContents)[] = []
  let commentId = 1
  const commentChildren: Array<{ id: number; author: string; date: Date; children: Paragraph[] }> = []
  let footnoteId = 1
  const footnotes: Record<number, { children: Paragraph[] }> = {}
  
  for (const section of sections) {
    switch (section.type) {
      case 'heading':
        children.push(createHeading(section.content, section.level || 1, section.style))
        break
        
      case 'paragraph':
        children.push(createParagraph(section.content, section.style))
        break
        
      case 'list':
        if (section.items) {
          for (const item of section.items) {
            children.push(createBulletPoint(item, section.style))
          }
        }
        break
        
      case 'table':
        if (section.rows && section.rows.length > 0) {
          children.push(createTable(section.rows))
        }
        break
        
      case 'image':
        if (section.imagePath) {
          children.push(createImageParagraph(section.imagePath, section.imageWidth, section.imageHeight, section.style))
        }
        break
        
      case 'page_break':
        children.push(new Paragraph({
          children: [new PageBreak()]
        }))
        break
        
      case 'toc':
        children.push(new TableOfContents('目录', {
          hyperlink: true,
          headingStyleRange: '1-3'
        }))
        break
        
      case 'hyperlink':
        if (section.url) {
          children.push(createHyperlinkParagraph(section.content, section.url, section.style))
        }
        break
        
      case 'bookmark':
        if (section.bookmarkName) {
          children.push(createBookmarkParagraph(section.content, section.bookmarkName, section.style))
        }
        break
        
      case 'comment':
        if (section.commentText) {
          const currentCommentId = commentId++
          const author = section.commentAuthor || '批注者'
          commentChildren.push({
            id: currentCommentId,
            author,
            date: new Date(),
            children: [new Paragraph({ children: [new TextRun(section.commentText)] })]
          })
          children.push(createCommentParagraph(
            section.content,
            section.commentText,
            author,
            section.style,
            currentCommentId
          ))
        }
        break

      case 'footnote':
        if (section.footnoteText) {
          const currentId = footnoteId++
          footnotes[currentId] = {
            children: [new Paragraph({ children: [new TextRun(section.footnoteText)] })]
          }
          children.push(createFootnoteParagraph(section.content, currentId, section.style))
        }
        break
    }
  }

  const pageNumInHeader = Boolean(pageSettings?.pageNumber && pageSettings.pageNumberPosition === 'header')
  const pageNumInFooter = Boolean(pageSettings?.pageNumber && pageSettings.pageNumberPosition !== 'header')

  const hfRunStyle = {
    font: { ascii: 'Arial', eastAsia: '宋体', hAnsi: 'Arial' },
    size: 18,
  }

  // 构建页眉
  const headerChildren: TextRun[] = []
  if (pageSettings?.header) {
    headerChildren.push(new TextRun({ text: pageSettings.header, ...hfRunStyle }))
  }
  if (pageNumInHeader) {
    if (headerChildren.length > 0) {
      headerChildren.push(new TextRun({ text: '    ', ...hfRunStyle }))
    }
    headerChildren.push(new TextRun({
      ...hfRunStyle,
      children: ['第 ', PageNumber.CURRENT, ' 页']
    }))
  }
  const headers = headerChildren.length > 0 ? {
    default: new Header({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: headerChildren
      })]
    })
  } : undefined

  // 构建页脚
  const footerChildren: TextRun[] = []
  if (pageSettings?.footer) {
    footerChildren.push(new TextRun({ text: pageSettings.footer, ...hfRunStyle }))
  }
  if (pageNumInFooter) {
    if (footerChildren.length > 0) {
      footerChildren.push(new TextRun({ text: '    ', ...hfRunStyle }))  // 间隔
    }
    // 使用 children 数组形式添加页码字段
    footerChildren.push(new TextRun({
      ...hfRunStyle,
      children: ['第 ', PageNumber.CURRENT, ' 页']
    }))
  }

  const footers = footerChildren.length > 0 ? {
    default: new Footer({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: footerChildren
      })]
    })
  } : undefined

  const formatTypeMap: Record<'numeric' | 'roman' | 'letter', (typeof NumberFormat)[keyof typeof NumberFormat]> = {
    numeric: NumberFormat.DECIMAL,
    roman: NumberFormat.LOWER_ROMAN,
    letter: NumberFormat.LOWER_LETTER,
  }
  const sectionProperties = pageSettings?.pageNumberFormat
    ? {
        page: {
          pageNumbers: {
            formatType: formatTypeMap[pageSettings.pageNumberFormat]
          }
        }
      }
    : undefined

  // 文档配置
  const docConfig: any = {
    sections: [{
      properties: sectionProperties,
      headers,
      footers,
      children: children.length > 0 ? children : [new Paragraph({ children: [] })]
    }]
  }

  // 批注定义（生成 word/comments.xml 与关系项，避免 OpenXML 校验失败）
  if (commentChildren.length > 0) {
    docConfig.comments = { children: commentChildren }
  }

  // 脚注定义
  if (Object.keys(footnotes).length > 0) {
    docConfig.footnotes = footnotes
  }
  
  // 启用修订追踪
  if (documentSettings?.trackRevisions) {
    docConfig.features = {
      trackRevisions: true
    }
  }
  
  return new Document(docConfig)
}

/**
 * 从文件扩展名推断图片类型（Claude 最佳实践：ImageRun requires type）
 */
function detectImageType(filePath: string): 'png' | 'jpg' | 'jpeg' | 'gif' | 'bmp' | 'svg' {
  const ext = path.extname(filePath).toLowerCase().replace('.', '')
  const validTypes = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg'] as const
  return (validTypes.includes(ext as typeof validTypes[number]) ? ext : 'png') as typeof validTypes[number]
}

/**
 * 创建图片段落
 */
function createImageParagraph(
  imagePath: string, 
  width?: number, 
  height?: number,
  style?: ParagraphStyle
): Paragraph {
  const imageData = fs.readFileSync(imagePath)
  
  const imgWidth = width || 400
  const imgHeight = height || imgWidth * 0.75

  const rawImageType = detectImageType(imagePath)
  if (rawImageType === 'svg') {
    return new Paragraph({
      children: [new TextRun(`[图片(SVG): ${path.basename(imagePath)}]`)]
    })
  }
  const imageType = rawImageType === 'jpeg' ? 'jpg' : rawImageType
  return new Paragraph({
    alignment: getAlignment(style?.align),
    children: [
      new ImageRun({
        data: imageData,
        transformation: {
          width: imgWidth,
          height: imgHeight
        },
        type: imageType
      })
    ]
  })
}

/**
 * 创建超链接段落
 */
function createHyperlinkParagraph(text: string, url: string, style?: ParagraphStyle): Paragraph {
  return new Paragraph({
    alignment: getAlignment(style?.align),
    children: [
      new ExternalHyperlink({
        children: [
          new TextRun({
            text,
            font: style?.font,
            size: style?.size ? style.size * 2 : undefined,
            bold: style?.bold,
            italics: style?.italic,
            color: '0563C1',  // 标准链接蓝色
            underline: {}
          })
        ],
        link: url
      })
    ]
  })
}

/**
 * 创建书签段落
 */
function createBookmarkParagraph(text: string, bookmarkName: string, style?: ParagraphStyle): Paragraph {
  const indent = calcIndent(style?.indent)
  
  return new Paragraph({
    alignment: getAlignment(style?.align),
    indent: indent !== undefined ? { firstLine: indent } : undefined,
    children: [
      new Bookmark({
        id: bookmarkName,
        children: [
          new TextRun({
            text,
            font: style?.font,
            size: style?.size ? style.size * 2 : undefined,
            bold: style?.bold,
            italics: style?.italic,
            underline: style?.underline ? {} : undefined,
            color: style?.color,
            highlight: style?.highlight as any
          })
        ]
      })
    ]
  })
}

/**
 * 创建带批注的段落
 */
function createCommentParagraph(
  text: string, 
  commentText: string, 
  author: string,
  style?: ParagraphStyle,
  commentId: number = 1
): Paragraph {
  const indent = calcIndent(style?.indent)
  
  return new Paragraph({
    alignment: getAlignment(style?.align),
    indent: indent !== undefined ? { firstLine: indent } : undefined,
    children: [
      new CommentRangeStart(commentId),
      new TextRun({
        text,
        font: style?.font,
        size: style?.size ? style.size * 2 : undefined,
        bold: style?.bold,
        italics: style?.italic,
        underline: style?.underline ? {} : undefined,
        color: style?.color,
        highlight: style?.highlight as any
      }),
      new CommentRangeEnd(commentId),
      new TextRun({ children: [new CommentReference(commentId)] })
    ]
  })
}

/**
 * 创建带脚注的段落
 */
function createFootnoteParagraph(
  text: string,
  footnoteId: number,
  style?: ParagraphStyle
): Paragraph {
  const indent = calcIndent(style?.indent)
  
  return new Paragraph({
    alignment: getAlignment(style?.align),
    indent: indent !== undefined ? { firstLine: indent } : undefined,
    children: [
      new TextRun({
        text,
        font: style?.font,
        size: style?.size ? style.size * 2 : undefined,
        bold: style?.bold,
        italics: style?.italic,
        underline: style?.underline ? {} : undefined,
        color: style?.color,
        highlight: style?.highlight as any
      }),
      new FootnoteReferenceRun(footnoteId)
    ]
  })
}

/** 段落样式类型 */
type ParagraphStyle = {
  font?: string
  size?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  color?: string      // 十六进制颜色，如 "FF0000"
  highlight?: string  // 高亮色，如 "yellow"
  align?: 'left' | 'center' | 'right' | 'justify'  // 对齐方式
  indent?: number
}

/**
 * 将对齐字符串转换为 AlignmentType
 */
function getAlignment(align?: string): (typeof AlignmentType)[keyof typeof AlignmentType] {
  switch (align) {
    case 'center': return AlignmentType.CENTER
    case 'right': return AlignmentType.RIGHT
    case 'justify': return AlignmentType.JUSTIFIED
    default: return AlignmentType.LEFT
  }
}

/**
 * 计算首行缩进（字符数转 twip）
 */
function calcIndent(chars?: number): number | undefined {
  if (chars === undefined || chars === null) return undefined
  if (chars === 0) return 0
  // 一个中文字符约等于 0.35 英寸
  return convertInchesToTwip(chars * 0.35)
}

/**
 * 创建标题段落
 */
function createHeading(text: string, level: number, style?: ParagraphStyle): Paragraph {
  const headingMap: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
    1: HeadingLevel.HEADING_1,
    2: HeadingLevel.HEADING_2,
    3: HeadingLevel.HEADING_3,
    4: HeadingLevel.HEADING_4,
    5: HeadingLevel.HEADING_5,
    6: HeadingLevel.HEADING_6
  }
  
  const indent = calcIndent(style?.indent)
  
  return new Paragraph({
    heading: headingMap[level] || HeadingLevel.HEADING_1,
    alignment: getAlignment(style?.align),
    indent: indent !== undefined ? { firstLine: indent } : undefined,
    children: [
      new TextRun({
        text,
        font: style?.font,
        bold: style?.bold ?? true,
        italics: style?.italic,
        underline: style?.underline ? {} : undefined,
        color: style?.color,
        highlight: style?.highlight as any,
        size: style?.size ? style.size * 2 : undefined // docx 使用半点为单位
      })
    ]
  })
}

/**
 * 创建普通段落
 */
function createParagraph(text: string, style?: ParagraphStyle): Paragraph {
  const indent = calcIndent(style?.indent)
  
  return new Paragraph({
    alignment: getAlignment(style?.align),
    indent: indent !== undefined ? { firstLine: indent } : undefined,
    children: [
      new TextRun({
        text,
        font: style?.font,
        bold: style?.bold,
        italics: style?.italic,
        underline: style?.underline ? {} : undefined,
        color: style?.color,
        highlight: style?.highlight as any,
        size: style?.size ? style.size * 2 : undefined
      })
    ]
  })
}

/**
 * 创建列表项
 */
function createBulletPoint(text: string, style?: ParagraphStyle): Paragraph {
  return new Paragraph({
    bullet: { level: 0 },
    children: [
      new TextRun({
        text,
        font: style?.font,
        bold: style?.bold,
        italics: style?.italic,
        underline: style?.underline ? {} : undefined,
        color: style?.color,
        highlight: style?.highlight as any,
        size: style?.size ? style.size * 2 : undefined
      })
    ]
  })
}

/**
 * 创建表格
 * 使用 DXA 单位 + 双重宽度（columnWidths + cell width），兼容 WPS 和 Google Docs
 */
function createTable(rows: string[][]): Table {
  const pageResolved = resolvePageConfig()
  const tableWidthDxa = pageResolved.contentWidth
  const colCount = rows[0]?.length || 1
  const colWidthDxa = Math.floor(tableWidthDxa / colCount)
  const columnWidths = Array(colCount).fill(colWidthDxa)
  columnWidths[colCount - 1] = tableWidthDxa - colWidthDxa * (colCount - 1)

  const border = { style: BorderStyle.SINGLE, size: 4, color: 'D9D9D9' }
  const cellBorders = { top: border, bottom: border, left: border, right: border }
  const cellMargins = { top: 30, bottom: 30, left: 80, right: 80 }

  return new Table({
    width: { size: tableWidthDxa, type: WidthType.DXA },
    columnWidths,
    rows: rows.map((row, rowIndex) => 
      new TableRow({
        tableHeader: rowIndex === 0,
        children: row.map((cell, colIdx) => 
          new TableCell({
            width: { size: columnWidths[colIdx] ?? colWidthDxa, type: WidthType.DXA },
            children: [new Paragraph({ 
              children: [new TextRun({ 
                text: cell,
                bold: rowIndex === 0
              })],
              spacing: { before: 0, after: 0, line: 240 }
            })],
            borders: cellBorders,
            margins: cellMargins,
            shading: rowIndex === 0 ? { type: ShadingType.CLEAR, fill: 'F2F2F2', color: 'auto' } : undefined
          })
        )
      })
    )
  })
}

/**
 * 从末尾截断文本
 */
function truncateFromEnd(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return '...' + text.slice(-maxLength + 3)
}

// ============ 快速模式工具 ============

/**
 * 从 Markdown 生成 Word 文档
 */
async function wordFromMarkdown(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  if (!args.path) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }
  const markdownArg = typeof args.markdown === 'string' && args.markdown.trim()
    ? args.markdown
    : undefined
  const markdownPathArg = typeof args.markdown_path === 'string' && args.markdown_path.trim()
    ? args.markdown_path.trim()
    : undefined

  if (!markdownArg && !markdownPathArg) {
    return { success: false, output: '', error: t('word.markdown_input_required') }
  }
  if (markdownArg && markdownPathArg) {
    return { success: false, output: '', error: t('word.markdown_input_conflict') }
  }

  let filePath = resolvePath(ptyId, args.path as string)
  const styleName = args.style as string | undefined
  const pageSize = args.page_size as 'a4' | 'letter' | undefined
  
  filePath = ensureWordPath(filePath)

  // 加载自定义样式
  loadCustomStyles()
  
  // 获取样式配置
  let styleConfig: WordStyleConfig | string | undefined = styleName
  
  // 检查是否使用默认样式
  if (!styleName && defaultStyleName) {
    styleConfig = defaultStyleName
  }
  
  // 检查是否是自定义样式
  if (styleName && customStyles.has(styleName)) {
    styleConfig = customStyles.get(styleName)
  }

  // 如果指定了 page_size，将其注入到样式配置中
  if (pageSize && typeof styleConfig === 'object' && styleConfig?.config) {
    styleConfig = {
      ...styleConfig,
      config: {
        ...styleConfig.config,
        page: { size: pageSize, ...(styleConfig.config.page || {}) }
      }
    }
  }

  const fileExists = fs.existsSync(filePath)
  const inWorkspace = isAutoApproveWorkspacePath(filePath)
  // 工作区外覆盖已有文件为高风险；工作区、新建、本场自己建的再覆盖为低风险
  const createdHere = officeFileCreatedInConversation(filePath, documentConversationId(executor))
  const isDangerousOverwrite = fileExists && !inWorkspace && !createdHere
  const riskLevel = isDangerousOverwrite ? 'dangerous' : 'safe'

  // tool_call 卡片的 content 与 buildPreToolCallDisplay('word_from_markdown') 共享同一前缀
  // （t('word.generating_from_md')/t('word.overwriting_from_md') + ': ' + path），让流式预创建卡片
  // 接管到执行器接管的瞬间不出现视觉跳变；"是否需要确认"由 riskLevel 着色与确认弹窗承载，
  // 不再在标题上加"确认"前缀。
  const tcKey = fileExists ? 'word.overwriting_from_md' : 'word.generating_from_md'
  executor.addStep({
    type: 'tool_call',
    content: `${t(tcKey)}: ${filePath}`,
    toolName: 'word_from_markdown',
    toolArgs: { path: filePath, style: styleName },
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'word_from_markdown',
      { path: filePath },
      riskLevel,
      t('word.overwriting_from_md')
    )

    if (!approved) {
      return { success: false, output: '', error: t('word.user_rejected') }
    }
  }

  try {
    let markdown = markdownArg

    if (markdownPathArg) {
      const markdownPath = resolvePath(ptyId, markdownPathArg)
      if (!fs.existsSync(markdownPath)) {
        return { success: false, output: '', error: t('error.file_not_found', { path: markdownPath }) }
      }

      try {
        markdown = fs.readFileSync(markdownPath, 'utf-8')
        if (!markdown.trim()) {
          return { success: false, output: '', error: t('word.markdown_empty', { path: markdownPath }) }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : t('word.create_failed')
        return {
          success: false,
          output: '',
          error: t('word.markdown_read_failed', { path: markdownPath, detail })
        }
      }
    }

    // 如果文件正在会话中编辑，检查是否有未保存修改
    if (isSessionOpen(filePath)) {
      const session = getSession(filePath)
      if (session?.dirty) {
        return { success: false, output: '', error: t('word.unsaved_changes', { path: filePath }) + '\n请先 word_save 保存或 word_close 关闭（discard_changes=true）后再重写。' }
      }
      closeSession(filePath, false)
    }

    // 转换 Markdown 为 docx
    if (!markdown) {
      return { success: false, output: '', error: t('word.markdown_input_required') }
    }
    // 图片相对路径解析基准：markdown_path 模式下用源文件目录；inline markdown 用 cwd
    const mediaBaseDir = markdownPathArg
      ? path.dirname(resolvePath(ptyId, markdownPathArg))
      : getTerminalStateService().getCwd(ptyId)
    const buffer = await markdownToDocx(markdown, styleConfig, { mediaBaseDir })
    
    // 确保目录存在
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    
    snapshotOfficeFileBeforeOverwrite(filePath, documentConversationId(executor))
    fs.writeFileSync(filePath, buffer)

    const styleInfo = typeof styleConfig === 'string' 
      ? styleConfig 
      : (styleConfig?.name || 'simple')
    const output = t('word.created_from_md', { path: filePath, style: styleInfo })

    let canvasData: CanvasData | undefined
    try {
      const enrichedHtml = await generateDiskPreviewHtml(filePath)
      if (enrichedHtml) {
        canvasData = {
          action: 'open',
          renderer: 'document',
          title: path.basename(filePath),
          content: enrichedHtml,
          filePath,
          contentFromFile: true
        }
      }
    } catch { /* ignore preview errors */ }

    const issueHint = await formatCriticalIssuesHint(filePath)
    const finalOutput = `${output}${issueHint ?? ''}`

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_from_markdown',
      toolResult: truncateFromEnd(finalOutput, 500),
      canvasData
    })

    return { success: true, output: finalOutput }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('word.create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

// ============ 样式管理工具 ============

/**
 * 创建自定义样式
 */
async function wordCreateStyle(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const name = args.name as string
  const fromTemplate = args.from_template as string | undefined
  const fromDescription = args.from_description as string | undefined
  const configArg = args.config as Record<string, unknown> | undefined
  const baseStyle = args.base as string | undefined
  const setAsDefault = args.set_as_default === true

  if (!name) {
    return { success: false, output: '', error: t('word.style_name_required') }
  }

  try {
    let styleConfig: WordStyleConfig

    if (configArg) {
      // 直接从 JSON 配置创建样式
      // 如果指定了 base，先加载基础样式再合并
      let baseConfig: WordStyleConfig['config'] = PRESET_STYLES.simple.config
      if (baseStyle) {
        const basePreset = PRESET_STYLES[baseStyle]
        if (basePreset) {
          baseConfig = { ...basePreset.config }
        } else if (customStyles.has(baseStyle)) {
          baseConfig = { ...customStyles.get(baseStyle)!.config }
        }
      }

      // 合并 headings：先取 base 的 headings，再用 configArg 的 headings 覆盖
      const mergedHeadings = { ...baseConfig.headings }
      if (configArg.headings && typeof configArg.headings === 'object') {
        const headingsArg = configArg.headings as Record<string, unknown>
        for (const [level, hStyle] of Object.entries(headingsArg)) {
          const lvl = Number(level)
          if (!isNaN(lvl) && hStyle && typeof hStyle === 'object') {
            mergedHeadings[lvl] = { ...mergedHeadings[lvl], ...(hStyle as Record<string, unknown>) } as typeof mergedHeadings[number]
          }
        }
      }

      // 合并 numberingRules
      const mergedNumberingRules = configArg.numberingRules !== undefined
        ? configArg.numberingRules as WordStyleConfig['config']['numberingRules']
        : baseConfig.numberingRules

      // 调用方显式传了 firstLineIndentChars 但未传 firstLineIndent 时，覆盖 base（如 simple）的 firstLineIndent: false
      const normalizedFirstLineIndent =
        configArg.firstLineIndent !== undefined
          ? configArg.firstLineIndent
          : typeof configArg.firstLineIndentChars === 'number'
            ? configArg.firstLineIndentChars > 0
            : baseConfig.firstLineIndent

      styleConfig = {
        name,
        sourceType: 'description',
        config: {
          ...baseConfig,
          ...configArg,
          firstLineIndent: normalizedFirstLineIndent,
          headings: mergedHeadings,
          numberingRules: mergedNumberingRules
        } as WordStyleConfig['config']
      }
    } else if (fromTemplate) {
      // 从样板文档提取样式
      const templatePath = resolvePath(ptyId, fromTemplate)
      if (!fs.existsSync(templatePath)) {
        return { success: false, output: '', error: t('error.file_not_found', { path: templatePath }) }
      }
      
      styleConfig = await extractStyleFromTemplate(templatePath)
      styleConfig.name = name
      styleConfig.source = fromTemplate
      styleConfig.sourceType = 'template'
    } else if (fromDescription) {
      // 从格式说明文件解析（需要 AI 辅助）
      const descPath = resolvePath(ptyId, fromDescription)
      if (!fs.existsSync(descPath)) {
        return { success: false, output: '', error: t('error.file_not_found', { path: descPath }) }
      }
      
      // 读取文件内容
      const mammoth = await import('mammoth')
      let description: string
      
      if (isWordLikePath(descPath)) {
        const result = await mammoth.extractRawText({ path: descPath })
        description = result.value
      } else if (descPath.toLowerCase().endsWith('.pdf')) {
        // PDF 需要特殊处理，暂时返回提示
        const prompt = getStyleExtractionPrompt('（请使用 read_file 工具读取 PDF 内容后再试）')
        return { 
          success: false, 
          output: '', 
          error: t('word.pdf_style_hint', { prompt }) 
        }
      } else {
        // 文本文件
        description = fs.readFileSync(descPath, 'utf-8')
      }
      
      // 返回提示让 AI 解析
      const prompt = getStyleExtractionPrompt(description)
      const output = t('word.style_extraction_prompt', { name, prompt })
      
      executor.addStep({
        type: 'tool_result',
        content: output,
        toolName: 'word_create_style',
        toolResult: truncateFromEnd(output, 500)
      })
      
      return { 
        success: true, 
        output: output + '\n\n' + t('word.style_extraction_hint')
      }
    } else {
      // 创建空样式（基于 base 或 simple）
      const base = baseStyle && PRESET_STYLES[baseStyle]
        ? PRESET_STYLES[baseStyle]
        : (baseStyle && customStyles.has(baseStyle)
          ? customStyles.get(baseStyle)!
          : PRESET_STYLES.simple)
      styleConfig = {
        name,
        sourceType: 'description',
        config: { ...base.config }
      }
    }

    // 保存样式
    if (setAsDefault) {
      styleConfig.isDefault = true
      defaultStyleName = name
    }
    
    customStyles.set(name, styleConfig)
    
    // 持久化保存到知识库
    const docId = await saveStyleToKnowledge(styleConfig)
    if (!docId) {
      // 知识库不可用，保存到本地文件
      saveCustomStylesToFile()
    }

    let output = t('word.style_created', { name }) +
      (setAsDefault ? '\n' + t('word.style_set_as_default', { name }) : '')
    if (fromTemplate) {
      output += '\n\n' + t('word.style_extracted_summary', {
        summary: summarizeExtractedConfig(styleConfig.config)
      })
    } else if (configArg) {
      output += '\n\n' + formatStyleSummary(styleConfig.config)
    }

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_create_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('word.style_create_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 格式化样式配置摘要
 */
function formatStyleSummary(config: WordStyleConfig['config']): string {
  const parts: string[] = []
  if (config.font) parts.push(`字体: ${config.font}`)
  if (config.fontAscii) parts.push(`西文: ${config.fontAscii}`)
  if (config.fontSize) parts.push(`${config.fontSize}pt`)
  if (config.lineSpacingFixed) {
    parts.push(`固定行距 ${config.lineSpacingFixed}磅`)
  } else if (config.lineSpacing) {
    parts.push(`${config.lineSpacing}倍行距`)
  }
  if (config.firstLineIndent || (config.firstLineIndent !== false && (config.firstLineIndentChars ?? 0) > 0)) {
    parts.push(`首行缩进${config.firstLineIndentChars || 2}字符`)
  }
  if (config.table) {
    const t = config.table
    const tableParts: string[] = []
    if (t.headerBackground) tableParts.push(`表头#${t.headerBackground}`)
    if (t.alternatingColors) tableParts.push('交替行色')
    if (tableParts.length > 0) parts.push(`表格(${tableParts.join(',')})`)
  }
  return parts.join('，')
}

/**
 * 列出所有可用样式
 */
async function wordListStyles(
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  // 加载自定义样式
  loadCustomStyles()
  
  const lines: string[] = []
  
  // 预设样式
  lines.push('## 预设样式\n')
  for (const [id, style] of Object.entries(PRESET_STYLES)) {
    const isDefault = defaultStyleName === id
    const summary = formatStyleSummary(style.config)
    lines.push(`- **${id}**：${style.name}${isDefault ? ' ⭐ (默认)' : ''}`)
    if (summary) lines.push(`  ${summary}`)
  }
  
  // 自定义样式
  if (customStyles.size > 0) {
    lines.push('\n## 自定义样式\n')
    const entries = Array.from(customStyles.entries())
    for (const [name, style] of entries) {
      const isDefault = defaultStyleName === name
      const source = style.source ? ` (来源: ${style.source})` : ''
      const summary = formatStyleSummary(style.config)
      lines.push(`- **${name}**${source}${isDefault ? ' ⭐ (默认)' : ''}`)
      if (summary) lines.push(`  ${summary}`)
    }
  }
  
  if (!defaultStyleName) {
    lines.push('\n💡 提示：使用 word_set_default_style 设置默认样式')
  }
  lines.push('\n📝 使用 word_create_style 创建新样式，word_edit_style 修改已有样式，word_delete_style 删除自定义样式')

  const output = lines.join('\n')

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_list_styles',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 设置默认样式
 */
async function wordSetDefaultStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  // 加载自定义样式
  loadCustomStyles()
  
  const name = args.name as string

  if (!name) {
    return { success: false, output: '', error: t('word.style_name_required') }
  }

  // 检查样式是否存在
  if (!PRESET_STYLES[name] && !customStyles.has(name)) {
    return { success: false, output: '', error: t('word.style_not_found', { name }) }
  }

  defaultStyleName = name
  
  // 持久化保存
  const knowledgeService = getKnowledgeService()
  if (knowledgeService && knowledgeService.isEnabled()) {
    await saveDefaultStyleSetting()
  } else {
    saveCustomStylesToFile()
  }
  
  const output = t('word.style_set_as_default', { name })

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_set_default_style',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 编辑已有样式的属性
 * 支持修改预设样式（会另存为自定义副本）和自定义样式
 */
async function wordEditStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = args.name as string
  const configPatch = args.config as Record<string, unknown> | undefined
  const newName = args.new_name as string | undefined

  if (!name) {
    return { success: false, output: '', error: t('word.style_name_required') }
  }
  if (!configPatch && !newName) {
    return { success: false, output: '', error: '请提供要修改的 config 属性或 new_name' }
  }

  try {
    // 获取现有样式配置
    let existing: WordStyleConfig | undefined = customStyles.get(name)
    let isPreset = false

    if (!existing) {
      // 检查预设样式
      const preset = PRESET_STYLES[name]
      if (!preset) {
        return { success: false, output: '', error: t('word.style_not_found', { name }) }
      }
      // 预设样式需要复制为自定义样式
      existing = {
        name: newName || name,
        sourceType: 'preset' as const,
        source: name,
        config: { ...preset.config }
      }
      isPreset = true
    }

    // 应用配置补丁
    if (configPatch) {
      // 合并 headings
      if (configPatch.headings && typeof configPatch.headings === 'object') {
        const currentHeadings = { ...existing.config.headings }
        const patchHeadings = configPatch.headings as Record<string, unknown>
        for (const [level, hStyle] of Object.entries(patchHeadings)) {
          const lvl = Number(level)
          if (!isNaN(lvl) && hStyle && typeof hStyle === 'object') {
            currentHeadings[lvl] = { ...currentHeadings[lvl], ...(hStyle as Record<string, unknown>) } as typeof currentHeadings[number]
          }
        }
        existing.config.headings = currentHeadings
      }

      // 合并 numberingRules（整体替换）
      if (configPatch.numberingRules !== undefined) {
        existing.config.numberingRules = configPatch.numberingRules as WordStyleConfig['config']['numberingRules']
      }

      // 合并其他顶层配置项
      const skipKeys = new Set(['headings', 'numberingRules'])
      for (const [key, value] of Object.entries(configPatch)) {
        if (!skipKeys.has(key)) {
          ;(existing.config as Record<string, unknown>)[key] = value
        }
      }
    }

    // 处理重命名
    const finalName = newName || name
    if (newName && newName !== name) {
      // 删除旧名称
      if (!isPreset) {
        customStyles.delete(name)
        const oldDocId = styleDocIds.get(name)
        if (oldDocId) {
          try {
            const knowledgeService = getKnowledgeService()
            if (knowledgeService && knowledgeService.isEnabled()) {
              await knowledgeService.removeDocument(oldDocId)
            }
          } catch { /* ignore */ }
          styleDocIds.delete(name)
        }
      }
      existing.name = newName
      if (defaultStyleName === name) {
        defaultStyleName = newName
      }
    }

    customStyles.set(finalName, existing)

    // 持久化
    const docId = await saveStyleToKnowledge(existing)
    if (!docId) {
      saveCustomStylesToFile()
    }

    const details: string[] = []
    if (isPreset) {
      if (finalName === name) {
        details.push(`基于预设样式 "${name}" 创建了同名自定义副本，后续引用 "${name}" 将使用此自定义配置并覆盖原预设；如需恢复预设，可调用 word_delete_style("${name}")。`)
      } else {
        details.push(`基于预设样式 "${name}" 创建了自定义副本 "${finalName}"，原预设保持不变。`)
      }
    }
    if (newName && newName !== name) {
      details.push(`重命名: ${name} → ${newName}`)
    }
    if (configPatch) {
      details.push(`已更新配置: ${Object.keys(configPatch).join(', ')}`)
    }
    const output = `样式 "${finalName}" 已更新。\n${details.join('\n')}`

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_edit_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : '样式编辑失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 删除自定义样式
 */
async function wordDeleteStyle(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  loadCustomStyles()

  const name = args.name as string
  if (!name) {
    return { success: false, output: '', error: t('word.style_name_required') }
  }

  // 不允许删除预设样式
  if (PRESET_STYLES[name] && !customStyles.has(name)) {
    return { success: false, output: '', error: `"${name}" 是预设样式，不能删除` }
  }

  if (!customStyles.has(name)) {
    return { success: false, output: '', error: t('word.style_not_found', { name }) }
  }

  try {
    // 从内存中删除
    customStyles.delete(name)

    // 从知识库中删除
    const docId = styleDocIds.get(name)
    if (docId) {
      try {
        const knowledgeService = getKnowledgeService()
        if (knowledgeService && knowledgeService.isEnabled()) {
          await knowledgeService.removeDocument(docId)
        }
      } catch { /* ignore */ }
      styleDocIds.delete(name)
    }

    // 如果删除的是默认样式，清除默认设置
    if (defaultStyleName === name) {
      defaultStyleName = null
      await saveDefaultStyleSetting()
    }

    // 更新本地文件备份
    saveCustomStylesToFile()

    const output = `自定义样式 "${name}" 已删除。`

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_delete_style',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : '样式删除失败'
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 导出 Word 文档为 PDF
 */
async function wordExportPdf(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const docxPath = args.path as string
  const outputPath = args.output_path as string | undefined

  if (!docxPath) {
    return { success: false, output: '', error: t('error.file_path_required') }
  }

  // 解析路径
  const resolvedDocxPath = resolvePath(ptyId, docxPath)
  
  // 检查源文件是否存在
  if (!fs.existsSync(resolvedDocxPath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: resolvedDocxPath }) }
  }

  // 确保是 docx 文件
  if (!resolvedDocxPath.toLowerCase().endsWith('.docx')) {
    return { success: false, output: '', error: t('word.export_pdf_docx_only') }
  }

  // 如果文档已打开且有修改，先保存
  if (isSessionOpen(resolvedDocxPath)) {
    const session = getSession(resolvedDocxPath)
    if (session && session.dirty) {
      // 自动保存
      const doc = session.document
      const buffer = await Packer.toBuffer(doc)
      snapshotOfficeFileBeforeOverwrite(resolvedDocxPath, documentConversationId(executor))
      fs.writeFileSync(resolvedDocxPath, buffer)
      markSaved(resolvedDocxPath)
    }
  }

  // 检测可用的 PDF 导出引擎，支持用户显式指定 engine（auto / libreoffice / word）
  let enginePref: PdfEnginePreference = 'auto'
  if (args.engine !== undefined) {
    const rawEngine = typeof args.engine === 'string' ? args.engine.trim().toLowerCase() : ''
    if (rawEngine !== 'auto' && rawEngine !== 'libreoffice' && rawEngine !== 'word') {
      return {
        success: false,
        output: '',
        error: `不支持的 PDF 导出引擎 "${String(args.engine)}"，可选值：auto、libreoffice、word。`
      }
    }
    enginePref = rawEngine
  }

  const available = await detectAvailableOffices()
  if (available.length === 0) {
    const hint = getOfficeInstallHint()
    return {
      success: false,
      output: '',
      error: t('word.no_office_detected') + '\n\n' + hint
    }
  }

  const engineOrder = resolvePdfEngineOrder(available, enginePref)
  if (engineOrder.length === 0) {
    const label = enginePref === 'libreoffice' ? 'LibreOffice' : 'Microsoft Word'
    return {
      success: false,
      output: '',
      error: `本机未检测到指定的 PDF 导出引擎（${label}）。当前可用引擎：${available.map(e => e === 'libreoffice' ? 'libreoffice' : 'word').join('、')}。`
    }
  }

  // 确定输出路径
  const pdfPath = outputPath
    ? resolvePath(ptyId, outputPath)
    : resolvedDocxPath.replace(/\.docx$/i, '.pdf')

  // 确保输出目录存在
  const pdfDir = path.dirname(pdfPath)
  if (!fs.existsSync(pdfDir)) {
    fs.mkdirSync(pdfDir, { recursive: true })
  }

  const platform = process.platform
  const engineErrors: string[] = []
  let usedEngine: 'msword' | 'libreoffice' | null = null
  const prevPdfStat = fs.existsSync(pdfPath) ? fs.statSync(pdfPath) : null

  for (const office of engineOrder) {
    try {
      if (office === 'msword') {
        if (platform === 'win32') {
          await exportPdfWithMsWordWindows(resolvedDocxPath, pdfPath)
        } else if (platform === 'darwin') {
          await exportPdfWithMsWordMac(resolvedDocxPath, pdfPath)
        } else {
          throw new Error('当前平台不支持通过 Microsoft Word 导出 PDF')
        }
      } else if (office === 'libreoffice') {
        await exportPdfWithLibreOffice(resolvedDocxPath, pdfDir)
        // LibreOffice 输出文件名固定为源文件同名，如需不同名则重命名
        const libreOutputPath = path.join(pdfDir, path.basename(resolvedDocxPath).replace(/\.docx$/i, '.pdf'))
        if (libreOutputPath !== pdfPath && fs.existsSync(libreOutputPath)) {
          fs.renameSync(libreOutputPath, pdfPath)
        }
      }

      if (fs.existsSync(pdfPath)) {
        const nextStat = fs.statSync(pdfPath)
        const updated = !prevPdfStat
          || nextStat.mtimeMs !== prevPdfStat.mtimeMs
          || nextStat.size !== prevPdfStat.size
        if (updated && nextStat.size > 0) {
          usedEngine = office
          break
        }
      }
      engineErrors.push(`${office}: 未生成新的有效输出文件 ${pdfPath}`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      engineErrors.push(`${office}: ${msg}`)
      log.warn(`PDF export failed via ${office}:`, msg)
    }
  }

  if (!usedEngine) {
    const errorMsg = engineErrors.length > 0 ? engineErrors.join('；') : t('word.export_pdf_failed')
    return { success: false, output: '', error: t('word.export_pdf_error', { error: errorMsg }) }
  }

  const output = t('word.export_pdf_success', { path: pdfPath })

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'word_export_pdf',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 用 JSON 数据填充 Word 模板
 */
async function wordMergeTemplate(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const templateRaw = args.template as string | undefined
  const outputRaw = args.output as string | undefined
  const data = args.data as Record<string, unknown> | undefined
  const records = Array.isArray(args.records) ? args.records as Record<string, unknown>[] : null
  const outputPattern = typeof args.output_pattern === 'string' ? args.output_pattern.trim() : ''
  const onMissing = (args.on_missing as 'error' | 'keep' | 'empty' | undefined) ?? 'error'

  if (!templateRaw) {
    return { success: false, output: '', error: t('word.merge_template_required') }
  }

  const templatePath = resolvePath(ptyId, templateRaw)
  if (!fs.existsSync(templatePath)) {
    return { success: false, output: '', error: t('error.file_not_found', { path: templatePath }) }
  }
  if (!isWordLikePath(templatePath)) {
    return { success: false, output: '', error: t('word.merge_not_docx', { path: templatePath }) }
  }

  // 模板文件不能正在被某个 word session 占用（避免读到旧内容）
  if (isSessionOpen(templatePath)) {
    return { success: false, output: '', error: t('word.merge_template_in_session', { path: templatePath }) }
  }

  // 检测模板是否包含 {{#each}} 循环；不含循环且非 empty 策略时优先用 OfficeCLI（额外支持页眉/页脚/文本框）
  const hasEach = await templateHasEachLoop(templatePath)
  const useOfficeCli = !hasEach && onMissing !== 'empty' && Boolean(OfficeCli.locate())

  const mergeOneWord = async (record: Record<string, unknown>, outPath: string) => {
    const originalBytes = fs.existsSync(outPath) ? fs.readFileSync(outPath) : null
    if (useOfficeCli) {
      const res = await mergeSingleWithOfficeCli(templatePath, outPath, record)
      if (onMissing === 'error' && res.unresolvedPlaceholders.length > 0) {
        rollbackOutputOnMergeFailure(outPath, originalBytes)
        throw new Error(t('word.merge_missing_fields', { fields: res.unresolvedPlaceholders.join(', ') }))
      }
      return {
        replacedKeys: res.replacedKeys,
        unresolvedPlaceholders: res.unresolvedPlaceholders,
        loopSummary: '',
      }
    }
    const result = await mergeDocxFile(templatePath, outPath, record, { onMissing })
    if (onMissing === 'error' && result.missing.length > 0) {
      rollbackOutputOnMergeFailure(outPath, originalBytes)
      throw new Error(t('word.merge_missing_fields', { fields: result.missing.join(', ') }))
    }
    const loopSummary = result.loopExpansions.length > 0
      ? '\n' + result.loopExpansions
        .map(l => t('word.merge_loop_summary', { kind: l.kind, field: l.field, count: l.count }))
        .join('\n')
      : ''
    return {
      replacedKeys: result.replaced.length,
      unresolvedPlaceholders: result.missing,
      loopSummary,
    }
  }

  // 批量模式：records + output_pattern
  if (records) {
    if (records.length === 0) {
      return { success: false, output: '', error: '批量模式的 records 不能为空数组，请至少提供一条记录。' }
    }
    if (!outputPattern) {
      return { success: false, output: '', error: '批量模式需要提供 output_pattern（如 "output/通知-{{name}}.docx"）。' }
    }
    executor.addStep({
      type: 'tool_call',
      content: `批量填充 Word 模板（${records.length} 份）：${templatePath}`,
      toolName: 'word_merge_template',
      toolArgs: { template: templatePath, count: records.length, output_pattern: outputPattern },
    })

    const summary = await runBatchTemplateMerge({
      templatePath,
      records,
      outputPattern,
      defaultExt: path.extname(templatePath) || '.docx',
      resolvePath: p => resolvePath(ptyId, p),
      beforeWrite: outPath => snapshotOfficeFileBeforeOverwrite(outPath, documentConversationId(executor)),
      mergeOne: async (record, outPath) => {
        const r = await mergeOneWord(record, outPath)
        return { replacedKeys: r.replacedKeys, unresolvedPlaceholders: r.unresolvedPlaceholders }
      },
    })

    let previewHtml = ''
    if (summary.firstSuccessPath) {
      try {
        previewHtml = await generateDiskPreviewHtml(summary.firstSuccessPath)
      } catch (e) {
        log.warn('Failed to generate batch merge preview HTML:', e)
      }
    }

    const report = formatBatchMergeReport(summary)
    executor.addStep({
      type: 'tool_result',
      content: `Word 批量生成完成：${summary.succeeded}/${summary.total} 份`,
      toolName: 'word_merge_template',
      toolResult: truncateFromEnd(report, 500),
      canvasData: previewHtml && summary.firstSuccessPath
        ? {
            action: 'open',
            renderer: 'document',
            title: path.basename(summary.firstSuccessPath),
            content: previewHtml,
            filePath: summary.firstSuccessPath,
            contentFromFile: true,
          }
        : undefined,
    })

    return {
      success: summary.succeeded > 0,
      output: report,
      ...(summary.succeeded === 0 ? { error: report } : {}),
    }
  }

  // 单份模式
  if (!outputRaw) {
    return { success: false, output: '', error: t('word.merge_output_required') }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { success: false, output: '', error: t('word.merge_data_required') }
  }

  const outputPath = resolvePath(ptyId, outputRaw)
  if (templatePath === outputPath) {
    return { success: false, output: '', error: t('word.merge_same_path') }
  }

  const outDir = path.dirname(outputPath)
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true })
  }

  try {
    snapshotOfficeFileBeforeOverwrite(outputPath, documentConversationId(executor))
    const merged = await mergeOneWord(data, outputPath)

    let previewHtml = ''
    try {
      previewHtml = await generateDiskPreviewHtml(outputPath)
    } catch (e) {
      log.warn('Failed to generate merge preview HTML:', e)
    }

    const missingNote = merged.unresolvedPlaceholders.length > 0
      ? '\n' + t('word.merge_missing_fields_warning', { fields: merged.unresolvedPlaceholders.join(', ') })
      : ''

    const output = t('word.merge_success', {
      output: outputPath,
      replaced: merged.replacedKeys
    }) + merged.loopSummary + missingNote

    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'word_merge_template',
      toolResult: output,
      canvasData: previewHtml ? {
        action: 'open',
        renderer: 'document',
        title: path.basename(outputPath),
        content: previewHtml,
        filePath: outputPath,
        contentFromFile: true
      } : undefined
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    const missingPrefix = t('word.merge_missing_fields', { fields: '' }).slice(0, 6)
    return {
      success: false,
      output: '',
      error: errorMsg.startsWith(missingPrefix) ? errorMsg : t('word.merge_failed', { error: errorMsg }),
    }
  }
}

