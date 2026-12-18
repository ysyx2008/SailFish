/**
 * Canvas Artifact 面板类型定义
 *
 * Canvas 是独立助手右侧的产出物工作区：Agent 产出文件/文档时在面板注册 Artifact，
 * 用户可在多个产出物之间切换查看。
 */

/** Canvas 渲染器类型 */
export type CanvasRendererType =
  | 'document'      // Word HTML 预览
  | 'spreadsheet'   // Excel 表格预览
  | 'browser'       // 浏览器截图（预留）
  | 'image'         // 图片展示（预留）
  | 'html'          // 交互式 HTML 页面（iframe 启用脚本，如 dashboard / PPT 预览）
  | 'markdown'      // Markdown 渲染
  | 'pdf'           // PDF 预览（预留）

/** Canvas 打开事件 */
export interface CanvasOpenPayload {
  tabId: string
  renderer: CanvasRendererType
  title: string
}

/** 产出物 webview 预览协议 scheme（主进程 artifact-preview.service 注册） */
export const ARTIFACT_PREVIEW_SCHEME = 'sailfish-artifact'

/**
 * 构造内容型产出物的主文档预览 URL。
 * tabId/artifactId 各为一段 encodeURIComponent（artifactId 可能含斜杠如 file:/...）。
 */
export function buildArtifactPreviewUrl(tabId: string, artifactId: string): string {
  return `${ARTIFACT_PREVIEW_SCHEME}://preview/${encodeURIComponent(tabId)}/${encodeURIComponent(artifactId)}/`
}

/** Canvas 内容更新事件 */
export interface CanvasUpdatePayload {
  tabId: string
  data: string
  highlights?: CanvasHighlight[]
}

/** Canvas 关闭事件 */
export interface CanvasClosePayload {
  tabId: string
}

/** 文档变更高亮 */
export interface CanvasHighlight {
  range: string
  type: 'added' | 'modified' | 'deleted'
}

/** 产出物来源（Agent 写入 vs 用户操作） */
export type CanvasArtifactOrigin = 'agent' | 'user'

/** Word / WPS 文档中的单条原生修订（w:ins / w:del） */
export interface WordRevisionItem {
  id: string
  path: string
  type: 'ins' | 'del' | 'other'
  text: string
  author: string
  date: string
  nativePath?: string
}

/** 单个 Canvas 产出物 */
export interface CanvasArtifact {
  id: string
  renderer: CanvasRendererType
  title: string
  /** HTML / Markdown 源码等 */
  content: string
  /** 磁盘锚点（绝对路径） */
  filePath?: string | null
  /** 谁产生的（排序 / 来源区） */
  origin: CanvasArtifactOrigin
  /**
   * content 是否等于 `filePath` 磁盘文件的内容（如 md/html）。
   * 为真时历史持久化会剥离 content（可从磁盘重生），恢复时按 filePath 读回，
   * 避免大文件（如内联数据的 HTML dashboard）撑爆历史记录与 IPC。
   */
  contentFromFile?: boolean
  /** 是否可在面板内编辑回写（派生自 renderer，upsert 时填充） */
  editable: boolean
  /** 产生该产出物的 AgentStep.id（仅 UI 溯源，不复制 step 内容） */
  sourceStepId?: string
  /** URL 型产出物的目标地址（browser renderer；与 content/filePath 互斥） */
  url?: string
  /** 刚修改的节点 DOM 路径（Word 预览自动滚动定位与一次性淡出高亮） */
  highlightPaths?: string[]
  /** 刚修改的代表性短文本锚点（路径无法直配时的定位退路） */
  highlightTexts?: string[]
  createdAt: number
  updatedAt: number
  pinned?: boolean
}

/** 定位已有 artifact 的键（open 之外的 action 使用） */
export type CanvasArtifactTarget = Partial<Pick<CanvasData, 'artifactId' | 'filePath' | 'renderer' | 'url'>>

/**
 * AgentStep 中附带的 Canvas 数据
 * 搭 agent:step IPC 便车，由前端 canvas registry 消费
 */
export interface CanvasData {
  action: 'open' | 'update' | 'close'
  renderer: CanvasRendererType
  title?: string
  content?: string
  filePath?: string
  artifactId?: string
  /** content 等于 filePath 磁盘文件内容（md/html）；持久化时剥离、恢复时读盘回填 */
  contentFromFile?: boolean
  /** open 时是否切换到该 tab，默认 true */
  activate?: boolean
  origin?: CanvasArtifactOrigin
  /** 产生该产出物的 AgentStep.id（open 时由宿主注入） */
  sourceStepId?: string
  /** URL 型产出物目标地址（browser renderer；显式声明，不做内容嗅探） */
  url?: string
  /** 刚修改的节点 DOM 路径（如 /body/p[2]，预览刷新后自动滚动定位并短暂高亮） */
  highlightPaths?: string[]
  /** 刚修改的代表性短文本锚点（路径退路） */
  highlightTexts?: string[]
}

/** 由 CanvasData 推导稳定 Artifact ID（open / upsert 用） */
export function resolveCanvasArtifactId(
  data: Pick<CanvasData, 'artifactId' | 'filePath' | 'renderer' | 'title' | 'url'>
): string {
  if (data.artifactId) return data.artifactId
  if (data.filePath) return `file:${data.filePath}`
  if (data.url) return `url:${data.url}`
  const title = (data.title || 'untitled').trim()
  return `ephemeral:${data.renderer}:${title}`
}
