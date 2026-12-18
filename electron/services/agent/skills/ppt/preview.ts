/**
 * 历史 PPT HTML 预览兼容清理（服务 `ppt:sanitizePreview` IPC）：
 * 仅用于旧对话中已落盘的 HTML 预览去 CDN 外链与内联 echarts，新建/编辑 PPT 统一走 OfficeCLI 预览。
 */

import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('PptPreview')

let cachedEchartsInline: string | null = null
let cachedChinaMapBootstrap: string | null = null

function resolveEchartsBundlePath(): string | null {
  const candidates = [
    path.join(process.cwd(), 'node_modules/echarts/dist/echarts.min.js'),
  ]
  try {
    candidates.push(path.join(app.getAppPath(), 'node_modules/echarts/dist/echarts.min.js'))
    if (app.isPackaged) {
      candidates.push(
        path.join(process.resourcesPath, 'app.asar/node_modules/echarts/dist/echarts.min.js')
      )
    }
  } catch {
    // CLI / 单元测试
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function resolveChartMapsDir(): string {
  try {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'chart-maps')
    }
    return path.join(app.getAppPath(), 'resources', 'chart-maps')
  } catch {
    return path.join(process.cwd(), 'resources', 'chart-maps')
  }
}

function getInlineEchartsScript(): string {
  if (cachedEchartsInline) return cachedEchartsInline
  const bundlePath = resolveEchartsBundlePath()
  if (!bundlePath) {
    log.warn('echarts.min.js not found; PPT slides using CDN echarts will fail in preview')
    return ''
  }
  cachedEchartsInline = fs.readFileSync(bundlePath, 'utf8')
  return cachedEchartsInline
}

function slideUsesEcharts(html: string): boolean {
  return /echarts|registerMap|type\s*:\s*['"]map['"]/i.test(html)
}

function needsChinaMap(html: string): boolean {
  return /map\/js\/china|map\s*:\s*['"]china['"]|registerMap\s*\(\s*['"]china['"]/i.test(html)
}

function docHasEchartsBundle(html: string): boolean {
  const scripts = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi) || []
  return scripts.some(s => s.length > 80_000 && /echarts/i.test(s))
}

function stripExternalScriptTags(html: string): string {
  return html.replace(
    /<script\b[^>]*\bsrc\s*=\s*["'](?:https?:)?\/\/[^"']+["'][^>]*>\s*<\/script>/gi,
    ''
  )
}

function getChinaMapBootstrapScript(): string {
  if (cachedChinaMapBootstrap !== null) return cachedChinaMapBootstrap
  const chinaPath = path.join(resolveChartMapsDir(), 'china.json')
  if (!fs.existsSync(chinaPath)) {
    cachedChinaMapBootstrap = ''
    return ''
  }
  const geoJson = fs.readFileSync(chinaPath, 'utf8')
  cachedChinaMapBootstrap =
    `(function(){try{var g=${geoJson};` +
    `if(typeof echarts!=="undefined")` +
    `echarts.registerMap("china",g,{南海诸岛:{left:124,top:28,width:10}});` +
    `}catch(e){}})();`
  return cachedChinaMapBootstrap
}

function injectBeforeHeadClose(html: string, tags: string): string {
  if (!tags) return html
  return html.includes('</head>')
    ? html.replace('</head>', `${tags}\n</head>`)
    : `${tags}\n${html}`
}

/**
 * 修复已落盘 / 历史记录中的预览 HTML：去 CDN、内联 echarts、注册中国地图。
 */
export function sanitizePreviewHtml(html: string): string {
  if (!html?.trim()) return html
  const needsEchartsLib = slideUsesEcharts(html)
  const needsChina = needsChinaMap(html)
  let out = stripExternalScriptTags(html)

  const headInject: string[] = []
  if (needsEchartsLib && !docHasEchartsBundle(out)) {
    const echartsScript = getInlineEchartsScript()
    if (echartsScript) {
      headInject.push(`<script>${echartsScript}</script>`)
    }
  }
  if (needsChina) {
    const chinaBootstrap = getChinaMapBootstrapScript()
    if (chinaBootstrap) {
      headInject.push(`<script>${chinaBootstrap}</script>`)
    }
  }
  if (headInject.length) {
    out = injectBeforeHeadClose(out, headInject.join('\n'))
  }
  return out
}
