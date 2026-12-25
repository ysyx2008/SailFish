/**
 * PPTX OOXML 轻量只读检查辅助（基于 JSZip）
 * 补足 OfficeCLI view issues 漏检的 picture / table / connector 部分越界，
 * 以及 ppt_edit 删除元素前的 connector 悬空端点引用检测。
 */

import * as fs from 'fs'
import * as path from 'path'
import JSZip from 'jszip'
import type { OfficeCliIssue } from './officecli'

const EMU_PER_CM = 360_000
const DEFAULT_SLIDE_W_EMU = 12_192_000 // 33.867cm (16:9)
const DEFAULT_SLIDE_H_EMU = 6_858_000  // 19.05cm (16:9)

export interface PptSlideXmlEntry {
  slideIndex: number
  partPath: string
  xml: string
}

export interface DanglingConnectorRef {
  id: string
  name: string
  ends: Array<'start' | 'end'>
}

function getAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}="([^"]*)"`)
  const m = tag.match(re)
  return m ? m[1] : undefined
}

function resolveSlideTarget(target: string): string {
  const cleaned = target.replace(/^\/+/, '')
  if (cleaned.startsWith('ppt/')) return cleaned
  return path.posix.normalize(path.posix.join('ppt', cleaned))
}

/** 按 presentation.xml 中 sldIdLst 的真实播放顺序读取各页 XML 与画布尺寸 */
async function loadPptPresentationSlides(filePath: string): Promise<{
  slideWidthEmu: number
  slideHeightEmu: number
  slides: PptSlideXmlEntry[]
} | null> {
  if (!fs.existsSync(filePath)) return null
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(fs.readFileSync(filePath))
  } catch {
    return null
  }

  const presFile = zip.file('ppt/presentation.xml')
  if (!presFile) return null
  const presXml = await presFile.async('string')

  const sldSzMatch = presXml.match(/<p:sldSz\b[^>]*>/)
  const slideWidthEmu = Number(sldSzMatch ? getAttr(sldSzMatch[0], 'cx') : NaN) || DEFAULT_SLIDE_W_EMU
  const slideHeightEmu = Number(sldSzMatch ? getAttr(sldSzMatch[0], 'cy') : NaN) || DEFAULT_SLIDE_H_EMU

  const relsFile = zip.file('ppt/_rels/presentation.xml.rels')
  const relMap = new Map<string, string>()
  if (relsFile) {
    const relsXml = await relsFile.async('string')
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = getAttr(m[0], 'Id')
      const target = getAttr(m[0], 'Target')
      if (id && target) relMap.set(id, resolveSlideTarget(target))
    }
  }

  const sldIds: string[] = []
  const listMatch = presXml.match(/<p:sldIdLst\b[\s\S]*?<\/p:sldIdLst>/)
  if (listMatch) {
    for (const m of listMatch[0].matchAll(/<p:sldId\b[^>]*>/g)) {
      const rid = getAttr(m[0], 'r:id')
      if (rid) sldIds.push(rid)
    }
  }

  const slides: PptSlideXmlEntry[] = []
  if (sldIds.length > 0) {
    for (let i = 0; i < sldIds.length; i++) {
      const partPath = relMap.get(sldIds[i])
      if (!partPath) continue
      const f = zip.file(partPath)
      if (!f) continue
      slides.push({ slideIndex: i + 1, partPath, xml: await f.async('string') })
    }
  } else {
    const fallbackNames = Object.keys(zip.files)
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0))
    for (let i = 0; i < fallbackNames.length; i++) {
      const partPath = fallbackNames[i]
      const f = zip.file(partPath)
      if (!f) continue
      slides.push({ slideIndex: i + 1, partPath, xml: await f.async('string') })
    }
  }

  return { slideWidthEmu, slideHeightEmu, slides }
}

function parseTopLevelBlocks(xml: string, tagName: string): string[] {
  const blocks: string[] = []
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'g')
  const closeTag = `</${tagName}>`
  let m: RegExpExecArray | null
  while ((m = openRe.exec(xml)) !== null) {
    if (m[0].endsWith('/>')) continue
    const endIdx = xml.indexOf(closeTag, m.index + m[0].length)
    if (endIdx < 0) continue
    blocks.push(xml.slice(m.index, endIdx + closeTag.length))
    openRe.lastIndex = endIdx + closeTag.length
  }
  return blocks
}

function extractElementBox(block: string, isTable: boolean): {
  id?: string
  name?: string
  x: number
  y: number
  cx: number
  cy: number
} | null {
  const cNvPrMatch = block.match(/<p:cNvPr\b[^>]*>/)
  const id = cNvPrMatch ? getAttr(cNvPrMatch[0], 'id') : undefined
  const name = cNvPrMatch ? (getAttr(cNvPrMatch[0], 'name') || getAttr(cNvPrMatch[0], 'descr')) : undefined

  const xfrmMatch = block.match(/<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/) ?? block.match(/<p:xfrm\b[^>]*>[\s\S]*?<\/p:xfrm>/)
  if (!xfrmMatch) return null
  const offMatch = xfrmMatch[0].match(/<a:off\b[^>]*>/)
  const extMatch = xfrmMatch[0].match(/<a:ext\b[^>]*>/)
  if (!offMatch || !extMatch) return null

  const x = Number(getAttr(offMatch[0], 'x'))
  const y = Number(getAttr(offMatch[0], 'y'))
  let cx = Number(getAttr(extMatch[0], 'cx'))
  const cy = Number(getAttr(extMatch[0], 'cy'))
  if (![x, y, cx, cy].every(Number.isFinite)) return null

  // 表格额外核对 gridCol 宽度总和，防止外部工具只改 gridCol 未同步 a:ext cx
  if (isTable) {
    const gridWidths = [...block.matchAll(/<a:gridCol\b[^>]*>/g)]
      .map(gm => Number(getAttr(gm[0], 'w')))
      .filter(Number.isFinite)
    if (gridWidths.length > 0) {
      const sumGrid = gridWidths.reduce((sum, w) => sum + w, 0)
      if (sumGrid > cx) cx = sumGrid
    }
  }

  return { id, name, x, y, cx, cy }
}

/**
 * 检查 picture / table / connector 的部分越界（超出容差且非整块在外）。
 * 整块在外已由 OfficeCLI `view issues` 检出，此处跳过避免重复告警。
 */
export async function findPptPartialOutOfBounds(
  filePath: string,
  toleranceCm = 0.5
): Promise<OfficeCliIssue[]> {
  const loaded = await loadPptPresentationSlides(filePath)
  if (!loaded) return []

  const tolEmu = toleranceCm * EMU_PER_CM
  const { slideWidthEmu: W, slideHeightEmu: H, slides } = loaded
  const slideWCm = (W / EMU_PER_CM).toFixed(1)
  const slideHCm = (H / EMU_PER_CM).toFixed(1)
  const issues: OfficeCliIssue[] = []

  const checkBlock = (
    slideIndex: number,
    kind: 'picture' | 'table' | 'connector',
    label: string,
    block: string
  ) => {
    const box = extractElementBox(block, kind === 'table')
    if (!box) return
    const { id, name, x, y, cx, cy } = box

    // 整块在画布外交由 OfficeCLI 现有规则上报
    const entirelyOutside = x >= W || x + cx <= 0 || y >= H || y + cy <= 0
    if (entirelyOutside) return

    const edges: string[] = []
    if (x < -tolEmu) edges.push(`左边 ${(-x / EMU_PER_CM).toFixed(1)}cm`)
    if (y < -tolEmu) edges.push(`上边 ${(-y / EMU_PER_CM).toFixed(1)}cm`)
    if (x + cx > W + tolEmu) edges.push(`右边 ${((x + cx - W) / EMU_PER_CM).toFixed(1)}cm`)
    if (y + cy > H + tolEmu) edges.push(`下边 ${((y + cy - H) / EMU_PER_CM).toFixed(1)}cm`)
    if (edges.length === 0) return

    const elemPath = id ? `/slide[${slideIndex}]/${kind}[@id=${id}]` : `/slide[${slideIndex}]/${kind}`
    const displayName = name ? `「${name}」` : ''
    issues.push({
      id: `sf-oob-${slideIndex}-${kind}-${id ?? issues.length}`,
      type: 0,
      subtype: 'element_out_of_bounds',
      severity: 1,
      path: elemPath,
      message: `${label}${displayName}部分超出画布（${edges.join('、')}）`,
      suggestion: `请调整位置或尺寸，使元素落在画布范围 0–${slideWCm}cm × 0–${slideHCm}cm 内。`,
    })
  }

  for (const slide of slides) {
    for (const pic of parseTopLevelBlocks(slide.xml, 'p:pic')) {
      checkBlock(slide.slideIndex, 'picture', '图片', pic)
    }
    for (const gf of parseTopLevelBlocks(slide.xml, 'p:graphicFrame')) {
      if (gf.includes('<a:tbl')) {
        checkBlock(slide.slideIndex, 'table', '表格', gf)
      }
    }
    for (const cxn of parseTopLevelBlocks(slide.xml, 'p:cxnSp')) {
      checkBlock(slide.slideIndex, 'connector', '连接线', cxn)
    }
  }

  return issues
}

/** 查找指定页中 stCxn / endCxn 指向 targetId 的连接线（用于在删除形状后提示悬空引用） */
export async function findConnectorsReferencingId(
  filePath: string,
  slideIndex: number,
  targetId: string
): Promise<DanglingConnectorRef[]> {
  const loaded = await loadPptPresentationSlides(filePath)
  if (!loaded) return []
  const slide = loaded.slides.find(s => s.slideIndex === slideIndex)
  if (!slide) return []

  const results: DanglingConnectorRef[] = []
  for (const cxn of parseTopLevelBlocks(slide.xml, 'p:cxnSp')) {
    const ends: Array<'start' | 'end'> = []
    const stMatch = cxn.match(/<a:stCxn\b[^>]*>/)
    const endMatch = cxn.match(/<a:endCxn\b[^>]*>/)
    if (stMatch && getAttr(stMatch[0], 'id') === targetId) ends.push('start')
    if (endMatch && getAttr(endMatch[0], 'id') === targetId) ends.push('end')
    if (ends.length === 0) continue

    const cNvPrMatch = cxn.match(/<p:cNvPr\b[^>]*>/)
    results.push({
      id: (cNvPrMatch && getAttr(cNvPrMatch[0], 'id')) || '?',
      name: (cNvPrMatch && getAttr(cNvPrMatch[0], 'name')) || 'Connector',
      ends,
    })
  }
  return results
}

/** 提取 PPTX 所有 XML 中出现的 {{...}} 占位符表达式（剥离 XML 标签兼容跨 run 拆分） */
export async function collectPptTemplatePlaceholderExprs(templatePath: string): Promise<Set<string>> {
  const exprs = new Set<string>()
  if (!fs.existsSync(templatePath)) return exprs
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(fs.readFileSync(templatePath))
  } catch {
    return exprs
  }
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !name.startsWith('ppt/') || !name.endsWith('.xml')) continue
    const xml = await entry.async('string')
    if (!xml.includes('{{') && !xml.includes('{')) continue
    const plain = xml.replace(/<[^>]+>/g, '')
    for (const m of plain.matchAll(/\{\{([^{}]+)\}\}/g)) {
      const expr = m[1].trim()
      if (expr) exprs.add(expr)
    }
  }
  return exprs
}
