/**
 * CUA 透明穿透浮层服务（屏幕指路 + 前台代操高亮与双击 Esc 急停）
 *
 * 特性：
 * - 无边框、全透明、鼠标完全穿透、不抢占焦点（showInactive + focusable: false）
 * - 开启 setContentProtection(true)，macOS/Windows 截屏时自动排除，不污染 AI 视觉输入
 * - 支持 circle / rect / arrow / label 四种图元与顶部轻提示胶囊
 * - 标注默认 8 秒自动淡出，仅在浮层活跃或前台代操时临时注册 Esc 监听，平时不占用系统 Esc 键
 */
import { app, BrowserWindow, globalShortcut, screen } from 'electron'
import { createLogger } from '../../utils/logger'

const log = createLogger('CuaOverlay')

export type CuaOverlayColor = 'accent' | 'blue' | 'green' | 'red'

export type CuaOverlayScrollDirection = 'up' | 'down' | 'left' | 'right'

export interface CuaOverlayCircleItem {
  type: 'circle'
  x: number
  y: number
  radius?: number
  label?: string
  color?: CuaOverlayColor
  /** 快速瞄准收束动效（用于点击前预瞄准） */
  aim?: boolean
  /** 滚动方向指示（用于 cua_scroll 在目标点渲染沿滚动轴向流动的方向动画） */
  scrollDirection?: CuaOverlayScrollDirection
}

export interface CuaOverlayRectItem {
  type: 'rect'
  x: number
  y: number
  width: number
  height: number
  label?: string
  color?: CuaOverlayColor
}

export interface CuaOverlayArrowItem {
  type: 'arrow'
  from_x: number
  from_y: number
  to_x: number
  to_y: number
  label?: string
  color?: CuaOverlayColor
}

export interface CuaOverlayLabelItem {
  type: 'label'
  x: number
  y: number
  text: string
  color?: CuaOverlayColor
}

export type CuaOverlayAnnotationItem =
  | CuaOverlayCircleItem
  | CuaOverlayRectItem
  | CuaOverlayArrowItem
  | CuaOverlayLabelItem

export interface CuaOverlayShowOptions {
  items: CuaOverlayAnnotationItem[]
  /** 停留毫秒数，默认 8000，范围 1000–30000 */
  durationMs?: number
  /** 可选基准偏移（例如窗口左上角坐标） */
  originX?: number
  originY?: number
  /** 顶部轻提示条文本 */
  banner?: string
}

export interface ForegroundGuardSession {
  signal: AbortSignal
  isEmergencyStopped: () => boolean
  release: () => void
}

export interface CuaOverlayActionHintOptions {
  banner: string
  tone?: CuaOverlayColor
  highlightItems?: CuaOverlayAnnotationItem[]
  /** 余晖停留毫秒数，默认 2200，范围 1000–30000 */
  durationMs?: number
}

export interface CuaOverlayPersistentStatusOptions {
  banner: string
  /** 浮在胶囊上方的轻量电影字幕（思考摘要或流式说话正文，不占胶囊空间） */
  caption?: string
  /** 字幕语义：thinking（较柔和的思考摘录）或 speaking（清晰的回复台词） */
  captionKind?: 'thinking' | 'speaking'
  /** 右侧单行轻量提示（非停止态使用，例如指路时的「Esc 清除」） */
  hint?: string
  tone?: CuaOverlayColor
  /** 状态圆点是否呼吸脉冲（进行中/思考中为 true，完成/出错为 false） */
  pulse?: boolean
  /** 是否显示右侧「■ 双击 Esc 停止」按钮（默认 true） */
  canStop?: boolean
  /** 临时释放全局 Esc 急停快捷键（等待用户回复/确认期间避免吞掉用户正常 Esc 按键） */
  suspendEscShortcut?: boolean
  /** 可选落点高亮图元（仅画布短时余晖淡出，字幕条保持常驻） */
  highlightItems?: CuaOverlayAnnotationItem[]
  highlightDurationMs?: number
  /** 可选：经过指定毫秒后若无新动作且仍在任务中，自动切到思考中文案 */
  transitionToThinkingAfterMs?: number
  thinkingBanner?: string
}

export interface CuaOverlayAskCardOptions {
  question: string
  options?: string[]
  allowMultiple?: boolean
  defaultValue?: string
}

export interface CuaOverlayServiceLike {
  showAnnotations(options: CuaOverlayShowOptions): Promise<{ count: number; durationMs: number }>
  showActionHint(options: CuaOverlayActionHintOptions): void
  setPersistentStatus(options: CuaOverlayPersistentStatusOptions): void
  /** 在胶囊上方展开 ask_user 提问卡片（支持直接点选选项或内联输入回复） */
  showAskCard?(options: CuaOverlayAskCardOptions): void
  /** 收起胶囊上方的提问卡片并恢复紧凑窗口高度 */
  hideAskCard?(): void
  /** 注册用户在提问卡片提交回复时的回调 */
  setAskReplyHandler?(handler: ((text: string) => void) | null): void
  /** 注册用户在提问卡片点击「去旗鱼」按钮时的回调 */
  setAskOpenHostHandler?(handler: (() => void) | null): void
  /** 仅轻量刷新常驻胶囊文案与上方悬浮字幕（用于流式思考/说话，不打断画布余晖） */
  updatePersistentCaption?(options: {
    banner: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    tone?: CuaOverlayColor
    pulse?: boolean
  }): void
  /** 仅轻量更新/隐藏胶囊上方的悬浮字幕，不改动胶囊文案与画布 */
  updatePersistentSubtitle?(caption: string, captionKind?: 'thinking' | 'speaking'): void
  endPersistentSession(options?: {
    banner?: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    hint?: string
    tone?: CuaOverlayColor
    lingerMs?: number
  }): void
  /** 点击/拖拽前在目标位置绘制快速瞄准圈并短暂停留（约 340ms） */
  previewTarget?(items: CuaOverlayAnnotationItem[], holdMs?: number): Promise<void>
  clear(): void
  setSessionStopHandler?(handler: (() => void) | null): void
  beginForegroundGuard(options?: {
    parentSignal?: AbortSignal
    highlightItems?: CuaOverlayAnnotationItem[]
    banner?: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    /** 动作完成后浮层余晖停留毫秒数，默认 2200 */
    lingerMs?: number
    /** 任务级常驻会话期间，释放护栏后保持字幕条常驻（仅让画布高亮余晖淡出） */
    keepBannerOnRelease?: boolean
  }): ForegroundGuardSession
  /** 任务结束后，若本轮曾将其他窗口切到前台，则把旗鱼主窗口拉回前台 */
  restoreHostWindow?(): void
  /** 设置状态胶囊窗口不透明度百分比（20–100，默认 90） */
  setBannerOpacity?(percent: number): void
  /** 设置骑跨在状态胶囊上沿的 HUD 目标铭牌（应用名 + 真实图标 Data URL；传 null 隐藏） */
  setCurrentAppTarget?(target: { name?: string; iconDataUrl?: string } | null): void
  dispose(): void
}

export const DEFAULT_ANNOTATION_DURATION_MS = 8_000
export const DEFAULT_ACTION_LINGER_MS = 2_200
const MIN_ANNOTATION_DURATION_MS = 1_000
const MAX_ANNOTATION_DURATION_MS = 30_000
const FADE_OUT_MS = 380
const DOUBLE_ESC_WINDOW_MS = 600

export function clampDurationMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_ANNOTATION_DURATION_MS
  return Math.min(MAX_ANNOTATION_DURATION_MS, Math.max(MIN_ANNOTATION_DURATION_MS, Math.round(raw)))
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function normalizeColor(c: unknown): CuaOverlayColor {
  return c === 'blue' || c === 'green' || c === 'red' ? c : 'accent'
}

function normalizeScrollDirection(d: unknown): CuaOverlayScrollDirection | undefined {
  return d === 'up' || d === 'down' || d === 'left' || d === 'right' ? d : undefined
}

export const BANNER_WIN_WIDTH = 720
export const BANNER_WIN_HEIGHT = 148
export const BANNER_ASK_WIN_HEIGHT = 460
export const BANNER_PILL_MAX_WIDTH = 368
export const BANNER_PILL_HORIZONTAL_MARGIN = 12
export const BANNER_PILL_HEIGHT = 44
export const BANNER_ASK_CARD_MAX_WIDTH = 460
export const BANNER_ASK_CARD_GAP = 14
// html 与 body 共用 padding-bottom: 10px，胶囊实际距窗口底边 20px
export const BANNER_PILL_BOTTOM_PADDING = 20

export type CuaBannerSignal = 'stop' | 'drag-start' | 'drag-end' | 'hit-enter' | 'hit-leave'

export type CuaBannerAction =
  | { type: CuaBannerSignal }
  | { type: 'ask-reply'; text: string }
  | { type: 'ask-open-host' }
  | { type: 'ask-focus' }
  | { type: 'ask-blur' }
  | { type: 'ask-height'; height: number }

const BANNER_SIGNAL_PREFIX = '__cua_sig__:'

export function parseBannerActionFromTitle(title: string): CuaBannerAction | null {
  if (typeof title !== 'string' || !title.startsWith(BANNER_SIGNAL_PREFIX)) return null
  const rest = title.slice(BANNER_SIGNAL_PREFIX.length)
  const sepIdx = rest.indexOf(':')
  const name = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest
  const payloadWithSeq = sepIdx >= 0 ? rest.slice(sepIdx + 1) : ''
  if (
    name === 'stop' ||
    name === 'drag-start' ||
    name === 'drag-end' ||
    name === 'hit-enter' ||
    name === 'hit-leave'
  ) {
    return { type: name }
  }
  if (name === 'ask-open-host' || name === 'ask-focus' || name === 'ask-blur') {
    return { type: name }
  }
  if (name === 'ask-reply') {
    // 格式：__cua_sig__:ask-reply:<encodeURIComponent(text)>:<seq>
    const lastColon = payloadWithSeq.lastIndexOf(':')
    const encoded = lastColon >= 0 ? payloadWithSeq.slice(0, lastColon) : payloadWithSeq
    try {
      const text = decodeURIComponent(encoded).trim()
      return text ? { type: 'ask-reply', text } : null
    } catch {
      return null
    }
  }
  if (name === 'ask-height') {
    // 格式：__cua_sig__:ask-height:<px>:<seq>
    const lastColon = payloadWithSeq.lastIndexOf(':')
    const rawHeight = lastColon >= 0 ? payloadWithSeq.slice(0, lastColon) : payloadWithSeq
    const parsed = Number(rawHeight)
    if (Number.isFinite(parsed) && parsed >= 0) {
      return { type: 'ask-height', height: Math.round(parsed) }
    }
    return null
  }
  return null
}

export function parseBannerSignalFromTitle(title: string): CuaBannerSignal | null {
  const action = parseBannerActionFromTitle(title)
  if (
    action &&
    (action.type === 'stop' ||
      action.type === 'drag-start' ||
      action.type === 'drag-end' ||
      action.type === 'hit-enter' ||
      action.type === 'hit-leave')
  ) {
    return action.type
  }
  return null
}

export function computeBannerPillScreenRect(winBounds: {
  x: number
  y: number
  width: number
  height: number
}): { x: number; y: number; width: number; height: number } {
  const width = Math.min(BANNER_PILL_MAX_WIDTH, Math.max(0, winBounds.width - BANNER_PILL_HORIZONTAL_MARGIN * 2))
  const height = BANNER_PILL_HEIGHT
  const x = winBounds.x + (winBounds.width - width) / 2
  const y = winBounds.y + winBounds.height - BANNER_PILL_BOTTOM_PADDING - height
  return { x, y, width, height }
}

export function computeBannerAskCardScreenRect(
  winBounds: { x: number; y: number; width: number; height: number },
  cardHeight: number
): { x: number; y: number; width: number; height: number } {
  const pill = computeBannerPillScreenRect(winBounds)
  const width = Math.min(BANNER_ASK_CARD_MAX_WIDTH, Math.max(0, winBounds.width - BANNER_PILL_HORIZONTAL_MARGIN * 2))
  const maxHeight = Math.max(0, pill.y - BANNER_ASK_CARD_GAP - winBounds.y)
  const height = Math.min(maxHeight, Math.max(0, cardHeight))
  const x = winBounds.x + (winBounds.width - width) / 2
  const y = pill.y - BANNER_ASK_CARD_GAP - height
  return { x, y, width, height }
}

export function isPointInRect(
  point: { x: number; y: number },
  rect: { x: number; y: number; width: number; height: number },
  padding = 0
): boolean {
  return (
    point.x >= rect.x - padding &&
    point.x <= rect.x + rect.width + padding &&
    point.y >= rect.y - padding &&
    point.y <= rect.y + rect.height + padding
  )
}

export function shouldBannerBeInteractive(state: {
  visible: boolean
  dragging: boolean
  foregroundActionActive: boolean
  cursorInPill: boolean
}): boolean {
  if (!state.visible) return false
  if (state.dragging) return true
  if (state.foregroundActionActive) return false
  return state.cursorInPill
}

export function computeBannerBottomPx(
  bounds: { y: number; height: number },
  workArea: { y: number; height: number }
): number {
  const dockInset = Math.max(0, bounds.y + bounds.height - (workArea.y + workArea.height))
  return Math.max(48, Math.round(dockInset) + 28)
}

export function computeBannerWindowBounds(
  workArea: { x: number; y: number; width: number; height: number },
  savedPosition?: { x: number; y: number } | null,
  windowHeight = BANNER_WIN_HEIGHT
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(BANNER_WIN_WIDTH, Math.max(320, Math.round(workArea.width - 32)))
  const height = Math.min(windowHeight, Math.max(BANNER_WIN_HEIGHT, Math.round(workArea.height - 20)))
  if (savedPosition && Number.isFinite(savedPosition.x) && Number.isFinite(savedPosition.y)) {
    const clampedX = Math.max(
      workArea.x,
      Math.min(workArea.x + workArea.width - width, Math.round(savedPosition.x))
    )
    const anchorBottom = Math.round(savedPosition.y) + BANNER_WIN_HEIGHT
    const clampedY = Math.max(
      workArea.y,
      Math.min(workArea.y + workArea.height - height, anchorBottom - height)
    )
    return { x: clampedX, y: clampedY, width, height }
  }
  const x = Math.round(workArea.x + (workArea.width - width) / 2)
  const y = Math.max(workArea.y, Math.round(workArea.y + workArea.height - height - 20))
  return { x, y, width, height }
}

export function normalizeAnnotations(
  rawItems: unknown[],
  originX = 0,
  originY = 0
): CuaOverlayAnnotationItem[] {
  const ox = isFiniteNum(originX) ? originX : 0
  const oy = isFiniteNum(originY) ? originY : 0
  const out: CuaOverlayAnnotationItem[] = []

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const color = normalizeColor(item.color)
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : undefined

    if (item.type === 'circle' && isFiniteNum(item.x) && isFiniteNum(item.y)) {
      const radius = isFiniteNum(item.radius) ? Math.min(240, Math.max(12, item.radius)) : 28
      const aim = item.aim === true ? true : undefined
      const scrollDirection = normalizeScrollDirection(item.scrollDirection)
      out.push({
        type: 'circle',
        x: item.x + ox,
        y: item.y + oy,
        radius,
        label,
        color,
        ...(aim ? { aim } : {}),
        ...(scrollDirection ? { scrollDirection } : {}),
      })
    } else if (
      item.type === 'rect' &&
      isFiniteNum(item.x) &&
      isFiniteNum(item.y) &&
      isFiniteNum(item.width) &&
      isFiniteNum(item.height) &&
      item.width > 0 &&
      item.height > 0
    ) {
      out.push({
        type: 'rect',
        x: item.x + ox,
        y: item.y + oy,
        width: item.width,
        height: item.height,
        label,
        color,
      })
    } else if (
      item.type === 'arrow' &&
      isFiniteNum(item.from_x) &&
      isFiniteNum(item.from_y) &&
      isFiniteNum(item.to_x) &&
      isFiniteNum(item.to_y)
    ) {
      out.push({
        type: 'arrow',
        from_x: item.from_x + ox,
        from_y: item.from_y + oy,
        to_x: item.to_x + ox,
        to_y: item.to_y + oy,
        label,
        color,
      })
    } else if (
      item.type === 'label' &&
      isFiniteNum(item.x) &&
      isFiniteNum(item.y) &&
      typeof item.text === 'string' &&
      item.text.trim()
    ) {
      out.push({
        type: 'label',
        x: item.x + ox,
        y: item.y + oy,
        text: item.text.trim().slice(0, 120),
        color,
      })
    }
  }

  return out
}

function pickAnchorPoint(items: CuaOverlayAnnotationItem[]): { x: number; y: number } | null {
  const first = items[0]
  if (!first) return null
  if (first.type === 'arrow') return { x: first.to_x, y: first.to_y }
  return { x: first.x, y: first.y }
}

function offsetItemsForDisplay(
  items: CuaOverlayAnnotationItem[],
  dx: number,
  dy: number
): CuaOverlayAnnotationItem[] {
  return items.map((item) => {
    if (item.type === 'arrow') {
      return {
        ...item,
        from_x: item.from_x - dx,
        from_y: item.from_y - dy,
        to_x: item.to_x - dx,
        to_y: item.to_y - dy,
      }
    }
    return { ...item, x: item.x - dx, y: item.y - dy }
  })
}

export function buildOverlayHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    user-select: none;
    pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  #root {
    position: fixed;
    inset: 0;
    opacity: 1;
    transition: opacity 360ms ease;
  }
  #root.fading {
    opacity: 0;
  }
  svg#canvas {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: visible;
  }
  #labels {
    position: fixed;
    inset: 0;
  }
  .label-chip {
    position: fixed;
    max-width: 300px;
    padding: 7px 13px;
    border-radius: 10px;
    background: rgba(15, 23, 42, 0.9);
    color: #f8fafc;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.4;
    border: 1.5px solid var(--chip-color, #ff5a36);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
    transform: translate(-50%, -100%);
    white-space: pre-wrap;
    word-break: break-word;
  }
  #banner {
    position: fixed;
    bottom: 92px;
    left: 50%;
    transform: translateX(-50%);
    max-width: min(76vw, 760px);
    padding: 12px 24px;
    border-radius: 16px;
    background: rgba(15, 23, 42, 0.88);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    color: #f8fafc;
    font-size: 18px;
    font-weight: 600;
    line-height: 1.4;
    letter-spacing: 0.015em;
    border: 1.5px solid rgba(255, 255, 255, 0.18);
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.38);
    display: none;
    align-items: center;
    gap: 12px;
    text-align: center;
  }
  #banner.visible {
    display: inline-flex;
  }
  #banner .dot {
    flex-shrink: 0;
    width: 11px;
    height: 11px;
    border-radius: 999px;
    background: var(--dot-color, #ff5a36);
    box-shadow: 0 0 0 5px var(--dot-glow, rgba(255, 90, 54, 0.28));
  }
  @keyframes pulseRing {
    0% { transform: scale(0.92); opacity: 0.85; }
    70% { transform: scale(1.22); opacity: 0.12; }
    100% { transform: scale(1.28); opacity: 0; }
  }
  @keyframes aimLock {
    0% { transform: scale(2.5); opacity: 0.22; }
    68% { transform: scale(0.94); opacity: 1; }
    100% { transform: scale(1); opacity: 0.96; }
  }
  @keyframes scrollFlow {
    0% { transform: translateY(-13px); opacity: 0; }
    24% { opacity: 0.96; }
    76% { opacity: 0.96; }
    100% { transform: translateY(13px); opacity: 0; }
  }
  .pulse {
    transform-box: fill-box;
    transform-origin: center;
    animation: pulseRing 1.6s ease-out infinite;
  }
  .aim-ring {
    transform-box: fill-box;
    transform-origin: center;
    animation: aimLock 460ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  .scroll-chevron {
    animation: scrollFlow 920ms cubic-bezier(0.35, 0, 0.25, 1) infinite;
  }
  .scroll-chevron-delay {
    animation-delay: -460ms;
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse, .aim-ring, .scroll-chevron {
      animation: none;
    }
    .scroll-chevron {
      transform: translateY(-5px);
      opacity: 0.92;
    }
    .scroll-chevron-delay {
      transform: translateY(6px);
      opacity: 0.68;
    }
  }
</style>
</head>
<body>
  <div id="root">
    <svg id="canvas" xmlns="http://www.w3.org/2000/svg"></svg>
    <div id="labels"></div>
    <div id="banner"><span class="dot"></span><span id="banner-text"></span></div>
  </div>
<script>
  const COLORS = {
    accent: { stroke: '#ff5a36', fill: 'rgba(255, 90, 54, 0.14)', glow: 'rgba(255, 90, 54, 0.28)' },
    blue:   { stroke: '#3b82f6', fill: 'rgba(59, 130, 246, 0.14)', glow: 'rgba(59, 130, 246, 0.28)' },
    green:  { stroke: '#22c55e', fill: 'rgba(34, 197, 94, 0.14)', glow: 'rgba(34, 197, 94, 0.28)' },
    red:    { stroke: '#ef4444', fill: 'rgba(239, 68, 68, 0.14)', glow: 'rgba(239, 68, 68, 0.28)' }
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const root = document.getElementById('root');
  const svg = document.getElementById('canvas');
  const labelsEl = document.getElementById('labels');
  const bannerEl = document.getElementById('banner');
  const bannerTextEl = document.getElementById('banner-text');
  const bannerDotEl = bannerEl.querySelector('.dot');

  function el(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function addChip(x, y, text, color) {
    if (!text) return;
    const chip = document.createElement('div');
    chip.className = 'label-chip';
    chip.style.left = Math.max(80, Math.min(window.innerWidth - 80, x)) + 'px';
    chip.style.top = Math.max(48, Math.min(window.innerHeight - 20, y)) + 'px';
    chip.style.setProperty('--chip-color', color.stroke);
    chip.textContent = text;
    labelsEl.appendChild(chip);
  }

  window.__cuaOverlayFade = function() {
    root.classList.add('fading');
  };

  window.__cuaOverlayRender = function(payload) {
    root.classList.remove('fading');
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    while (labelsEl.firstChild) labelsEl.removeChild(labelsEl.firstChild);

    if (payload && payload.banner) {
      const toneName = (payload.bannerTone && COLORS[payload.bannerTone]) ? payload.bannerTone : 'accent';
      const tone = COLORS[toneName];
      bannerDotEl.style.setProperty('--dot-color', tone.stroke);
      bannerDotEl.style.setProperty('--dot-glow', tone.glow);
      if (typeof payload.bannerBottomPx === 'number' && Number.isFinite(payload.bannerBottomPx)) {
        bannerEl.style.bottom = Math.max(24, Math.round(payload.bannerBottomPx)) + 'px';
      }
      bannerTextEl.textContent = payload.banner;
      bannerEl.classList.add('visible');
    } else {
      bannerEl.classList.remove('visible');
    }

    const items = (payload && Array.isArray(payload.items)) ? payload.items : [];
    const defs = el('defs');
    for (const [name, c] of Object.entries(COLORS)) {
      const marker = el('marker', {
        id: 'arrow-' + name,
        viewBox: '0 0 12 12',
        refX: '9',
        refY: '6',
        markerWidth: '8',
        markerHeight: '8',
        orient: 'auto-start-reverse'
      });
      marker.appendChild(el('path', { d: 'M 1 1 L 11 6 L 1 11 z', fill: c.stroke }));
      defs.appendChild(marker);
    }
    svg.appendChild(defs);

    for (const item of items) {
      const cName = (item.color && COLORS[item.color]) ? item.color : 'accent';
      const c = COLORS[cName];

      if (item.type === 'circle') {
        const r = item.radius || 28;
        const scrollDir = item.scrollDirection;
        if (scrollDir === 'up' || scrollDir === 'down' || scrollDir === 'left' || scrollDir === 'right') {
          const angleMap = { down: 0, up: 180, left: 90, right: -90 };
          const dirLabelMap = { down: '向下滚动', up: '向上滚动', left: '向左滚动', right: '向右滚动' };
          const angle = angleMap[scrollDir];
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: 'none', stroke: c.stroke, 'stroke-width': 2.2, class: 'pulse'
          }));
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 2.8
          }));
          const g = el('g', {
            transform: 'translate(' + item.x + ' ' + item.y + ') rotate(' + angle + ')'
          });
          const axisHalf = Math.max(10, Math.min(18, Math.round(r * 0.44)));
          g.appendChild(el('line', {
            x1: 0, y1: -axisHalf, x2: 0, y2: axisHalf,
            stroke: c.stroke, 'stroke-width': 1.8, 'stroke-linecap': 'round', opacity: 0.32
          }));
          const chevronW = Math.max(7, Math.min(11, Math.round(r * 0.27)));
          const chevronH = Math.max(5, Math.min(8, Math.round(r * 0.19)));
          const chevronPath = 'M ' + (-chevronW) + ' ' + (-chevronH / 2) + ' L 0 ' + (chevronH / 2) + ' L ' + chevronW + ' ' + (-chevronH / 2);
          for (const cls of ['scroll-chevron', 'scroll-chevron scroll-chevron-delay']) {
            const cg = el('g', { class: cls });
            cg.appendChild(el('path', {
              d: chevronPath, fill: 'none', stroke: 'rgba(15, 23, 42, 0.48)',
              'stroke-width': 5.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
            }));
            cg.appendChild(el('path', {
              d: chevronPath, fill: 'none', stroke: c.stroke,
              'stroke-width': 2.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
            }));
            g.appendChild(cg);
          }
          svg.appendChild(g);
          addChip(item.x, item.y - r - 10, item.label || dirLabelMap[scrollDir], c);
        } else if (item.aim) {
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3.5, class: 'aim-ring'
          }));
          const gap = 10;
          svg.appendChild(el('line', { x1: item.x - r - 6, y1: item.y, x2: item.x - gap, y2: item.y, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          svg.appendChild(el('line', { x1: item.x + gap, y1: item.y, x2: item.x + r + 6, y2: item.y, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          svg.appendChild(el('line', { x1: item.x, y1: item.y - r - 6, x2: item.x, y2: item.y - gap, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          svg.appendChild(el('line', { x1: item.x, y1: item.y + gap, x2: item.x, y2: item.y + r + 6, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: 6,
            fill: c.stroke, stroke: '#ffffff', 'stroke-width': 2
          }));
          if (item.label) addChip(item.x, item.y - r - 10, item.label, c);
        } else {
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: 'none', stroke: c.stroke, 'stroke-width': 2.5, class: 'pulse'
          }));
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3
          }));
          if (item.label) addChip(item.x, item.y - r - 10, item.label, c);
        }
      } else if (item.type === 'rect') {
        svg.appendChild(el('rect', {
          x: item.x, y: item.y, width: item.width, height: item.height, rx: 8, ry: 8,
          fill: c.fill, stroke: c.stroke, 'stroke-width': 3
        }));
        if (item.label) addChip(item.x + item.width / 2, item.y - 10, item.label, c);
      } else if (item.type === 'arrow') {
        svg.appendChild(el('line', {
          x1: item.from_x, y1: item.from_y, x2: item.to_x, y2: item.to_y,
          stroke: 'rgba(15, 23, 42, 0.55)', 'stroke-width': 6.5, 'stroke-linecap': 'round'
        }));
        svg.appendChild(el('line', {
          x1: item.from_x, y1: item.from_y, x2: item.to_x, y2: item.to_y,
          stroke: c.stroke, 'stroke-width': 3.5, 'stroke-linecap': 'round',
          'marker-end': 'url(#arrow-' + cName + ')'
        }));
        if (item.label) {
          addChip((item.from_x + item.to_x) / 2, Math.min(item.from_y, item.to_y) - 12, item.label, c);
        }
      } else if (item.type === 'label') {
        addChip(item.x, item.y, item.text, c);
      }
    }
  };
</script>
</body>
</html>`
}

export function buildBannerHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    user-select: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding-bottom: 10px;
    box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  #subtitle {
    display: none;
    pointer-events: none;
    max-width: calc(100vw - 36px);
    margin-bottom: 10px;
    padding: 6px 14px;
    border-radius: 12px;
    background: rgba(15, 23, 42, 0.76);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    color: #f8fafc;
    font-size: 14.5px;
    font-weight: 400;
    line-height: 1.45;
    text-align: center;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.26);
    overflow: hidden;
    display: none;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    word-break: break-word;
    opacity: 1;
    transition: opacity 280ms ease;
  }
  #subtitle.visible {
    display: -webkit-box;
  }
  #subtitle.thinking {
    background: rgba(15, 23, 42, 0.62);
    color: rgba(226, 232, 240, 0.88);
    font-size: 13px;
  }
  #subtitle.fading {
    opacity: 0;
  }
  #banner-shell {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-top: 18px;
    opacity: 1;
    transition: opacity 360ms ease;
  }
  #banner-shell.fading {
    opacity: 0;
  }
  #hud-badge {
    position: absolute;
    top: 0;
    left: 50%;
    transform: translate(-50%, -70%) scale(0.94);
    z-index: 2;
    pointer-events: none;
    height: 22px;
    max-width: 210px;
    box-sizing: border-box;
    padding: 0 10px 0 6px;
    border-radius: 999px;
    background: linear-gradient(180deg, rgba(36, 48, 70, 0.98) 0%, rgba(19, 28, 45, 0.98) 100%);
    border: 1px solid rgba(255, 255, 255, 0.22);
    box-shadow:
      0 3px 10px rgba(0, 0, 0, 0.45),
      0 0 0 2px rgba(10, 15, 26, 0.62),
      inset 0 1px 0 rgba(255, 255, 255, 0.16);
    display: inline-flex;
    align-items: center;
    gap: 5px;
    opacity: 0;
    visibility: hidden;
    transition: opacity 180ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1), visibility 180ms ease;
  }
  #hud-badge.visible {
    opacity: 1;
    visibility: visible;
    transform: translate(-50%, -78%) scale(1);
  }
  #hud-badge.no-icon {
    padding: 0 10px;
  }
  #hud-icon {
    display: none;
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    border-radius: 3.5px;
    object-fit: contain;
    filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.4));
  }
  #hud-icon.visible {
    display: block;
  }
  #hud-name {
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.02em;
    color: rgba(241, 245, 249, 0.96);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #banner {
    width: min(368px, calc(100vw - 24px));
    max-width: calc(100vw - 24px);
    height: 44px;
    box-sizing: border-box;
    padding: 0 10px 0 12px;
    border-radius: 999px;
    background: linear-gradient(180deg, rgba(22, 31, 48, 0.93) 0%, rgba(12, 18, 32, 0.96) 100%);
    backdrop-filter: blur(20px) saturate(1.25);
    -webkit-backdrop-filter: blur(20px) saturate(1.25);
    color: #f8fafc;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 10px 30px rgba(0, 0, 0, 0.44),
      inset 0 1px 0 rgba(255, 255, 255, 0.08),
      inset 0 -1px 0 rgba(0, 0, 0, 0.35);
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: grab;
  }
  #banner.no-hud {
    padding-top: 0;
  }
  #banner.dragging {
    cursor: grabbing;
  }
  #banner .grip {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    opacity: 0.35;
    transition: opacity 150ms ease;
  }
  #banner:hover .grip {
    opacity: 0.78;
  }
  @keyframes dotPulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(1.24); opacity: 0.58; }
  }
  #banner .dot {
    flex-shrink: 0;
    width: 9px;
    height: 9px;
    border-radius: 999px;
    background: var(--dot-color, #ff5a36);
    box-shadow: 0 0 0 4px var(--dot-glow, rgba(255, 90, 54, 0.26));
  }
  #banner .dot.pulsing {
    animation: dotPulse 1.4s ease-in-out infinite;
  }
  #banner-text {
    flex: 1;
    min-width: 0;
    font-size: 13.5px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0.015em;
    color: #f8fafc;
    text-align: left;
    white-space: nowrap;
    padding-right: 2px;
  }
  #banner-divider {
    display: none;
    flex-shrink: 0;
    width: 1px;
    height: 14px;
    background: rgba(255, 255, 255, 0.14);
  }
  #banner-divider.visible {
    display: inline-block;
  }
  #banner-hint {
    display: none;
    flex-shrink: 0;
    font-size: 12px;
    font-weight: 400;
    color: rgba(226, 232, 240, 0.65);
    white-space: nowrap;
    padding-right: 4px;
  }
  #banner-hint.visible {
    display: inline-block;
  }
  #banner-stop {
    flex-shrink: 0;
    display: none;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.07);
    color: #f1f5f9;
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }
  #banner-stop.visible {
    display: inline-flex;
  }
  #banner-stop:hover {
    background: rgba(239, 68, 68, 0.28);
    border-color: rgba(248, 113, 113, 0.65);
    color: #ffffff;
  }
  #banner-stop .sq {
    width: 7px;
    height: 7px;
    border-radius: 1.5px;
    background: #ef4444;
  }
  #banner-stop kbd {
    margin-left: 2px;
    padding: 1px 5px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.09);
    color: rgba(226, 232, 240, 0.72);
    font-family: -apple-system, BlinkMacSystemFont, "SF Mono", ui-monospace, monospace;
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.3;
  }
  #banner-stop:hover kbd {
    background: rgba(255, 255, 255, 0.18);
    color: #ffffff;
  }
  #ask-card {
    display: none;
    width: min(460px, calc(100vw - 24px));
    max-width: calc(100vw - 24px);
    box-sizing: border-box;
    margin-bottom: 6px;
    padding: 14px 16px 13px;
    border-radius: 12px;
    background: rgba(18, 22, 30, 0.94);
    backdrop-filter: blur(24px) saturate(1.2);
    -webkit-backdrop-filter: blur(24px) saturate(1.2);
    color: #f1f5f9;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow:
      0 16px 40px rgba(0, 0, 0, 0.48),
      inset 0 1px 0 rgba(255, 255, 255, 0.06);
    flex-direction: column;
    gap: 10px;
    user-select: text;
    -webkit-user-select: text;
  }
  #ask-card.visible {
    display: flex;
  }
  .ask-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    user-select: none;
  }
  .ask-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    font-weight: 500;
    color: rgba(226, 232, 240, 0.72);
    letter-spacing: 0.01em;
  }
  .ask-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #fb923c;
    flex-shrink: 0;
  }
  #ask-open-host {
    border: none;
    background: transparent;
    color: rgba(203, 213, 225, 0.7);
    font-size: 11.5px;
    font-weight: 500;
    font-family: inherit;
    height: 24px;
    padding: 0 7px;
    margin-right: -4px;
    border-radius: 6px;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease;
  }
  #ask-open-host:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #f8fafc;
  }
  #ask-question {
    font-size: 13.5px;
    line-height: 1.55;
    color: #f8fafc;
    max-height: 116px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-word;
    scrollbar-width: thin;
    scrollbar-color: rgba(148, 163, 184, 0.28) transparent;
  }
  #ask-options {
    display: none;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    max-height: 184px;
    overflow-y: auto;
    user-select: none;
    scrollbar-width: thin;
    scrollbar-color: rgba(148, 163, 184, 0.28) transparent;
  }
  #ask-options.visible {
    display: flex;
  }
  .ask-opt {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    width: 100%;
    box-sizing: border-box;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: rgba(255, 255, 255, 0.045);
    color: #e2e8f0;
    font-size: 12.5px;
    font-weight: 500;
    font-family: inherit;
    line-height: 1.45;
    padding: 8px 11px;
    border-radius: 8px;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
    text-align: left;
    word-break: break-word;
  }
  .ask-opt-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    min-width: 20px;
    height: 20px;
    padding: 0 4px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.08);
    color: rgba(203, 213, 225, 0.85);
    font-size: 11px;
    font-weight: 600;
    line-height: 1;
    transition: background 140ms ease, color 140ms ease;
  }
  .ask-opt-text {
    flex: 1;
    min-width: 0;
    padding-top: 1px;
  }
  .ask-opt-rec {
    flex-shrink: 0;
    margin-top: 1px;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 10.5px;
    font-weight: 500;
    color: rgba(147, 197, 253, 0.92);
    background: rgba(59, 130, 246, 0.16);
  }
  .ask-opt:hover {
    background: rgba(59, 130, 246, 0.14);
    border-color: rgba(96, 165, 250, 0.48);
    color: #ffffff;
  }
  .ask-opt:hover .ask-opt-label {
    background: rgba(59, 130, 246, 0.28);
    color: #ffffff;
  }
  .ask-opt:active {
    background: rgba(59, 130, 246, 0.22);
  }
  .ask-opt.recommended {
    border-color: rgba(96, 165, 250, 0.26);
  }
  .ask-opt.selected {
    background: rgba(34, 197, 94, 0.14);
    border-color: rgba(74, 222, 128, 0.46);
    color: #dcfce7;
  }
  .ask-opt.selected .ask-opt-label {
    background: rgba(34, 197, 94, 0.28);
    color: #86efac;
  }
  #ask-multi-submit {
    display: none;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 32px;
    border: none;
    background: #3b82f6;
    color: #ffffff;
    font-size: 12.5px;
    font-weight: 600;
    font-family: inherit;
    padding: 0 14px;
    border-radius: 8px;
    cursor: pointer;
    transition: background 140ms ease, opacity 140ms ease;
  }
  #ask-multi-submit.visible {
    display: flex;
  }
  #ask-multi-submit:hover:not(:disabled) {
    background: #2563eb;
  }
  #ask-multi-submit:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .ask-input-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  #ask-input {
    flex: 1;
    min-width: 0;
    height: 34px;
    box-sizing: border-box;
    padding: 0 11px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(9, 13, 20, 0.72);
    color: #f8fafc;
    font-size: 12.5px;
    font-family: inherit;
    outline: none;
    transition: border-color 140ms ease, background 140ms ease;
  }
  #ask-input::placeholder {
    color: rgba(148, 163, 184, 0.7);
  }
  #ask-input:focus {
    border-color: rgba(96, 165, 250, 0.65);
    background: rgba(9, 13, 20, 0.92);
  }
  #ask-send {
    flex-shrink: 0;
    height: 34px;
    padding: 0 14px;
    border-radius: 8px;
    border: none;
    background: #3b82f6;
    color: #ffffff;
    font-size: 12.5px;
    font-weight: 600;
    font-family: inherit;
    cursor: pointer;
    transition: background 140ms ease, opacity 140ms ease;
  }
  #ask-send:hover:not(:disabled) {
    background: #2563eb;
  }
  #ask-send:disabled {
    background: rgba(255, 255, 255, 0.07);
    color: rgba(203, 213, 225, 0.42);
    cursor: default;
  }
</style>
</head>
<body>
  <div id="ask-card" role="dialog" aria-label="智能体提问">
    <div class="ask-header">
      <span class="ask-title"><span class="ask-dot" aria-hidden="true"></span><span>等待你的回复</span></span>
      <button id="ask-open-host" type="button" title="切回旗鱼主窗口查看完整对话">去旗鱼 ↗</button>
    </div>
    <div id="ask-question"></div>
    <div id="ask-options"></div>
    <button id="ask-multi-submit" type="button" disabled>确认选择</button>
    <div class="ask-input-row">
      <input id="ask-input" type="text" placeholder="输入回复，回车发送…" autocomplete="off" />
      <button id="ask-send" type="button" disabled>发送</button>
    </div>
  </div>
  <div id="subtitle" aria-live="polite"></div>
  <div id="banner-shell">
    <div id="hud-badge" aria-hidden="true">
      <img id="hud-icon" alt="" />
      <span id="hud-name"></span>
    </div>
    <div id="banner" class="no-hud" title="按住拖动位置">
      <span class="grip" aria-hidden="true">
        <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
          <circle cx="2" cy="2.5" r="1.1"/><circle cx="6" cy="2.5" r="1.1"/>
          <circle cx="2" cy="7" r="1.1"/><circle cx="6" cy="7" r="1.1"/>
          <circle cx="2" cy="11.5" r="1.1"/><circle cx="6" cy="11.5" r="1.1"/>
        </svg>
      </span>
      <span class="dot"></span>
      <span id="banner-text"></span>
      <span id="banner-divider" aria-hidden="true"></span>
      <span id="banner-hint"></span>
      <button id="banner-stop" type="button" title="点击或双击 Esc 立即中止">
        <span class="sq"></span><span>双击 Esc 停止</span>
      </button>
    </div>
  </div>
<script>
  const COLORS = {
    accent: { stroke: '#ff5a36', glow: 'rgba(255, 90, 54, 0.26)' },
    blue:   { stroke: '#3b82f6', glow: 'rgba(59, 130, 246, 0.26)' },
    green:  { stroke: '#22c55e', glow: 'rgba(34, 197, 94, 0.26)' },
    red:    { stroke: '#ef4444', glow: 'rgba(239, 68, 68, 0.26)' }
  };
  const subtitleEl = document.getElementById('subtitle');
  const askCardEl = document.getElementById('ask-card');
  const askQuestionEl = document.getElementById('ask-question');
  const askOptionsEl = document.getElementById('ask-options');
  const askMultiSubmitEl = document.getElementById('ask-multi-submit');
  const askInputEl = document.getElementById('ask-input');
  const askSendEl = document.getElementById('ask-send');
  const askOpenHostEl = document.getElementById('ask-open-host');
  const bannerShellEl = document.getElementById('banner-shell');
  const hudBadgeEl = document.getElementById('hud-badge');
  const hudIconEl = document.getElementById('hud-icon');
  const hudNameEl = document.getElementById('hud-name');
  const bannerEl = document.getElementById('banner');
  const bannerTextEl = document.getElementById('banner-text');
  const bannerDividerEl = document.getElementById('banner-divider');
  const bannerHintEl = document.getElementById('banner-hint');
  const bannerStopEl = document.getElementById('banner-stop');
  const bannerDotEl = bannerEl.querySelector('.dot');

  let activePointerId = null;
  let pointerInsideBanner = false;
  let signalSeq = 0;
  let askAllowMultiple = false;
  let askSelected = new Set();

  function sendSignal(name, payload) {
    signalSeq += 1;
    if (payload !== undefined) {
      document.title = '__cua_sig__:' + name + ':' + payload + ':' + signalSeq;
    } else {
      document.title = '__cua_sig__:' + name + ':' + signalSeq;
    }
  }

  function isPointInsideRect(rect, clientX, clientY) {
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    );
  }

  function isPointInsideBanner(clientX, clientY) {
    if (bannerShellEl.classList.contains('fading')) return false;
    if (isPointInsideRect(bannerEl.getBoundingClientRect(), clientX, clientY)) return true;
    if (askCardEl.classList.contains('visible')) {
      return isPointInsideRect(askCardEl.getBoundingClientRect(), clientX, clientY);
    }
    return false;
  }

  function submitAskReplyText(raw) {
    const text = (typeof raw === 'string') ? raw.trim() : '';
    if (!text) return;
    askInputEl.value = '';
    askSendEl.disabled = true;
    sendSignal('ask-reply', encodeURIComponent(text));
  }

  askOpenHostEl.addEventListener('click', function(e) {
    e.stopPropagation();
    sendSignal('ask-open-host');
  });

  askInputEl.addEventListener('mousedown', function() {
    sendSignal('ask-focus');
  });
  askInputEl.addEventListener('focus', function() {
    sendSignal('ask-focus');
  });
  askInputEl.addEventListener('blur', function() {
    sendSignal('ask-blur');
  });
  askInputEl.addEventListener('input', function() {
    askSendEl.disabled = !askInputEl.value.trim();
  });
  askInputEl.addEventListener('keydown', function(e) {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submitAskReplyText(askInputEl.value);
    }
  });
  askSendEl.addEventListener('click', function(e) {
    e.stopPropagation();
    submitAskReplyText(askInputEl.value);
  });
  askMultiSubmitEl.addEventListener('click', function(e) {
    e.stopPropagation();
    if (askSelected.size === 0) return;
    submitAskReplyText(JSON.stringify(Array.from(askSelected)));
  });

  window.__cuaBannerAskFocusInput = function() {
    if (askCardEl.classList.contains('visible')) {
      try { askInputEl.focus(); } catch (_) {}
    }
  };

  window.__cuaBannerAsk = function(payload) {
    if (!payload || !payload.question) {
      askCardEl.classList.remove('visible');
      askQuestionEl.textContent = '';
      askOptionsEl.textContent = '';
      askOptionsEl.classList.remove('visible');
      askMultiSubmitEl.classList.remove('visible');
      askMultiSubmitEl.disabled = true;
      askInputEl.value = '';
      askSendEl.disabled = true;
      askSelected.clear();
      sendSignal('ask-height', '0');
      return;
    }
    subtitleEl.classList.remove('visible');
    askQuestionEl.textContent = String(payload.question);
    askOptionsEl.textContent = '';
    askSelected = new Set();
    askAllowMultiple = Boolean(payload.allowMultiple);
    const opts = Array.isArray(payload.options) ? payload.options : [];
    const defaultVal = typeof payload.defaultValue === 'string' ? payload.defaultValue : '';

    if (opts.length > 0) {
      askOptionsEl.classList.add('visible');
      askInputEl.placeholder = '或直接输入其他回复，回车发送…';
      for (let i = 0; i < opts.length; i++) {
        const opt = String(opts[i]);
        const isRecommended = Boolean(defaultVal && opt === defaultVal);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ask-opt' + (isRecommended ? ' recommended' : '');
        const labelEl = document.createElement('span');
        labelEl.className = 'ask-opt-label';
        labelEl.textContent = i < 26 ? String.fromCharCode(65 + i) : String(i + 1);
        const textEl = document.createElement('span');
        textEl.className = 'ask-opt-text';
        textEl.textContent = opt;
        btn.appendChild(labelEl);
        btn.appendChild(textEl);
        if (isRecommended) {
          const recEl = document.createElement('span');
          recEl.className = 'ask-opt-rec';
          recEl.textContent = '推荐';
          btn.appendChild(recEl);
        }
        btn.addEventListener('click', function(e) {
          e.stopPropagation();
          if (askAllowMultiple) {
            if (askSelected.has(opt)) {
              askSelected.delete(opt);
              btn.classList.remove('selected');
            } else {
              askSelected.add(opt);
              btn.classList.add('selected');
            }
            askMultiSubmitEl.disabled = askSelected.size === 0;
            askMultiSubmitEl.textContent = askSelected.size > 0
              ? ('确认选择 (' + askSelected.size + ')')
              : '确认选择';
          } else {
            submitAskReplyText(opt);
          }
        });
        askOptionsEl.appendChild(btn);
      }
      if (askAllowMultiple) {
        askMultiSubmitEl.classList.add('visible');
        askMultiSubmitEl.disabled = true;
        askMultiSubmitEl.textContent = '确认选择';
      } else {
        askMultiSubmitEl.classList.remove('visible');
      }
    } else {
      askOptionsEl.classList.remove('visible');
      askMultiSubmitEl.classList.remove('visible');
      askInputEl.placeholder = '输入回复，回车发送…';
    }

    askInputEl.value = '';
    askSendEl.disabled = true;
    askCardEl.classList.add('visible');
    requestAnimationFrame(function() {
      const h = Math.ceil(askCardEl.getBoundingClientRect().height);
      sendSignal('ask-height', String(h > 0 ? h : 180));
    });
  };

  function updateHitState(inside) {
    if (inside === pointerInsideBanner) return;
    pointerInsideBanner = inside;
    sendSignal(inside ? 'hit-enter' : 'hit-leave');
  }

  window.addEventListener('mousemove', function(e) {
    if (activePointerId !== null) return;
    updateHitState(isPointInsideBanner(e.clientX, e.clientY));
  }, true);

  document.addEventListener('mouseleave', function() {
    if (activePointerId !== null) return;
    updateHitState(false);
  });

  bannerStopEl.addEventListener('pointerdown', function(e) {
    e.stopPropagation();
  });
  bannerStopEl.addEventListener('click', function(e) {
    e.stopPropagation();
    sendSignal('stop');
  });

  bannerEl.addEventListener('pointerdown', function(e) {
    if (e.button !== 0) return;
    activePointerId = e.pointerId;
    try { bannerEl.setPointerCapture(e.pointerId); } catch (_) {}
    bannerEl.classList.add('dragging');
    updateHitState(true);
    sendSignal('drag-start');
  });

  function stopDrag(e) {
    if (activePointerId === null) return;
    if (e && e.pointerId !== undefined && e.pointerId !== activePointerId) return;
    activePointerId = null;
    bannerEl.classList.remove('dragging');
    sendSignal('drag-end');
    if (e && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      updateHitState(isPointInsideBanner(e.clientX, e.clientY));
    } else {
      updateHitState(false);
    }
  }

  window.addEventListener('pointermove', function(e) {
    if (activePointerId !== null && (e.buttons & 1) === 0) {
      stopDrag(e);
    }
  }, true);
  bannerEl.addEventListener('pointerup', stopDrag);
  bannerEl.addEventListener('pointercancel', stopDrag);
  window.addEventListener('pointerup', stopDrag);

  window.__cuaBannerFade = function() {
    bannerShellEl.classList.add('fading');
    subtitleEl.classList.add('fading');
    if (activePointerId === null) {
      updateHitState(false);
    }
  };

  window.__cuaBannerSubtitle = function(caption, captionKind) {
    subtitleEl.classList.remove('fading');
    const text = (typeof caption === 'string') ? caption.trim() : '';
    const kind = (captionKind === 'thinking') ? 'thinking' : 'speaking';
    if (text) {
      subtitleEl.textContent = text;
      subtitleEl.classList.toggle('thinking', kind === 'thinking');
      subtitleEl.classList.add('visible');
    } else {
      subtitleEl.textContent = '';
      subtitleEl.classList.remove('visible', 'thinking');
    }
  };

  window.__cuaBannerSetTarget = function(target) {
    const name = (target && typeof target.name === 'string') ? target.name.trim() : '';
    const iconUrl = (target && typeof target.iconDataUrl === 'string' && target.iconDataUrl.startsWith('data:image/'))
      ? target.iconDataUrl
      : '';
    if (iconUrl) {
      if (hudIconEl.getAttribute('src') !== iconUrl) {
        hudIconEl.setAttribute('src', iconUrl);
      }
      hudIconEl.classList.add('visible');
      hudBadgeEl.classList.remove('no-icon');
    } else {
      hudIconEl.removeAttribute('src');
      hudIconEl.classList.remove('visible');
      hudBadgeEl.classList.add('no-icon');
    }
    hudNameEl.textContent = name;
    const hasHud = Boolean(name || iconUrl);
    hudBadgeEl.classList.toggle('visible', hasHud);
    bannerEl.classList.toggle('no-hud', !hasHud);
  };

  window.__cuaBannerRender = function(payload) {
    bannerShellEl.classList.remove('fading');
    if (payload && payload.appTarget !== undefined) {
      window.__cuaBannerSetTarget(payload.appTarget);
    }
    if (!payload || !payload.preserveCaption) {
      window.__cuaBannerSubtitle(
        (payload && typeof payload.caption === 'string') ? payload.caption : '',
        (payload && payload.captionKind === 'thinking') ? 'thinking' : 'speaking'
      );
    }
    const toneName = (payload && payload.bannerTone && COLORS[payload.bannerTone]) ? payload.bannerTone : 'accent';
    const tone = COLORS[toneName];
    bannerDotEl.style.setProperty('--dot-color', tone.stroke);
    bannerDotEl.style.setProperty('--dot-glow', tone.glow);
    if (payload && payload.pulse) {
      bannerDotEl.classList.add('pulsing');
    } else {
      bannerDotEl.classList.remove('pulsing');
    }
    bannerTextEl.textContent = (payload && payload.banner) ? payload.banner : '';
    const canStop = Boolean(payload && payload.canStop);
    const hint = (!canStop && payload && payload.hint) ? String(payload.hint) : '';
    bannerHintEl.textContent = hint;
    if (hint) {
      bannerHintEl.classList.add('visible');
    } else {
      bannerHintEl.classList.remove('visible');
    }
    if (canStop) {
      bannerStopEl.classList.add('visible');
    } else {
      bannerStopEl.classList.remove('visible');
    }
    if (canStop || hint) {
      bannerDividerEl.classList.add('visible');
    } else {
      bannerDividerEl.classList.remove('visible');
    }
  };
</script>
</body>
</html>`
}

class CuaOverlayService implements CuaOverlayServiceLike {
  private win: BrowserWindow | null = null
  private readyPromise: Promise<BrowserWindow> | null = null
  private bannerWin: BrowserWindow | null = null
  private bannerReadyPromise: Promise<BrowserWindow> | null = null
  private customBannerPosition: { x: number; y: number } | null = null
  private programmaticBannerMove = false
  private bannerDragTimer: NodeJS.Timeout | null = null
  private bannerHitPollTimer: NodeJS.Timeout | null = null
  private bannerInteractive = false
  private onSessionStop: (() => void) | null = null
  private onAskReply: ((text: string) => void) | null = null
  private onAskOpenHost: (() => void) | null = null
  private activeAskCard: CuaOverlayAskCardOptions | null = null
  private activeAskCardHeight = 0
  private bannerInputFocused = false
  private canvasFadeTimer: NodeJS.Timeout | null = null
  private canvasHideTimer: NodeJS.Timeout | null = null
  private bannerFadeTimer: NodeJS.Timeout | null = null
  private bannerHideTimer: NodeJS.Timeout | null = null
  private bannerFollowUpTimer: NodeJS.Timeout | null = null
  private persistentSessionActive = false
  private escRegistered = false
  private lastEscAt = 0
  private annotationVisible = false
  private activeForegroundController: AbortController | null = null
  private activeForegroundStopped = false
  private renderEpoch = 0
  private bannerOpacity = 0.9
  private currentBannerAppTarget: { name?: string; iconDataUrl?: string } | null = null

  setCurrentAppTarget(target: { name?: string; iconDataUrl?: string } | null): void {
    const normalizedName = typeof target?.name === 'string' ? target.name.trim() : ''
    const normalizedIcon =
      typeof target?.iconDataUrl === 'string' && target.iconDataUrl.startsWith('data:image/')
        ? target.iconDataUrl
        : ''
    const next = normalizedName || normalizedIcon ? { name: normalizedName, iconDataUrl: normalizedIcon } : null
    const prev = this.currentBannerAppTarget
    if (
      (prev === null && next === null) ||
      (prev !== null && next !== null && prev.name === next.name && prev.iconDataUrl === next.iconDataUrl)
    ) {
      return
    }
    this.currentBannerAppTarget = next
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      const targetJson = JSON.stringify(next)
      void this.bannerWin.webContents
        .executeJavaScript(`window.__cuaBannerSetTarget && window.__cuaBannerSetTarget(${targetJson})`)
        .catch((err) => {
          log.debug('Failed to update banner app target HUD:', err)
        })
    }
  }

  setBannerOpacity(percent: number): void {
    const normalized =
      typeof percent === 'number' && Number.isFinite(percent)
        ? Math.min(100, Math.max(20, Math.round(percent)))
        : 90
    this.bannerOpacity = normalized / 100
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      try {
        this.bannerWin.setOpacity(this.bannerOpacity)
      } catch (err) {
        log.debug('Failed to update banner opacity:', err)
      }
    }
  }

  private clearCanvasTimers(): void {
    if (this.canvasFadeTimer) {
      clearTimeout(this.canvasFadeTimer)
      this.canvasFadeTimer = null
    }
    if (this.canvasHideTimer) {
      clearTimeout(this.canvasHideTimer)
      this.canvasHideTimer = null
    }
  }

  private clearBannerTimers(): void {
    if (this.bannerFadeTimer) {
      clearTimeout(this.bannerFadeTimer)
      this.bannerFadeTimer = null
    }
    if (this.bannerHideTimer) {
      clearTimeout(this.bannerHideTimer)
      this.bannerHideTimer = null
    }
    if (this.bannerFollowUpTimer) {
      clearTimeout(this.bannerFollowUpTimer)
      this.bannerFollowUpTimer = null
    }
  }

  private stopBannerHitPoll(): void {
    if (this.bannerHitPollTimer) {
      clearInterval(this.bannerHitPollTimer)
      this.bannerHitPollTimer = null
    }
  }

  private syncBannerInteractiveByCursor(win: BrowserWindow): void {
    if (win.isDestroyed() || !win.isVisible()) {
      this.setBannerInteractive(false, win)
      this.stopBannerHitPoll()
      return
    }
    const cursor = screen.getCursorScreenPoint()
    const winBounds = win.getBounds()
    const pillRect = computeBannerPillScreenRect(winBounds)
    let cursorInInteractive = isPointInRect(cursor, pillRect, 4)
    if (!cursorInInteractive && this.activeAskCard) {
      const cardHeight = this.activeAskCardHeight > 0 ? this.activeAskCardHeight : 220
      const askRect = computeBannerAskCardScreenRect(winBounds, cardHeight)
      cursorInInteractive = isPointInRect(cursor, askRect, 6)
    }
    const interactive = shouldBannerBeInteractive({
      visible: true,
      dragging: Boolean(this.bannerDragTimer) || this.bannerInputFocused,
      foregroundActionActive: Boolean(this.activeForegroundController),
      cursorInPill: cursorInInteractive,
    })
    this.setBannerInteractive(interactive, win)
  }

  private startBannerHitPoll(win: BrowserWindow): void {
    this.stopBannerHitPoll()
    if (win.isDestroyed()) return
    this.syncBannerInteractiveByCursor(win)
    this.bannerHitPollTimer = setInterval(() => {
      this.syncBannerInteractiveByCursor(win)
    }, 50)
  }

  private setBannerInteractive(interactive: boolean, win: BrowserWindow | null = this.bannerWin): void {
    const target = win && !win.isDestroyed() ? win : null
    const isSameWindow = target === this.bannerWin
    if (!interactive) {
      if (!this.bannerInteractive && isSameWindow && target) {
        return
      }
      this.bannerInteractive = false
      if (target) {
        try {
          target.setIgnoreMouseEvents(true, { forward: false })
        } catch (err) {
          log.debug('Failed to enable banner mouse pass-through:', err)
        }
      }
      return
    }
    if (this.bannerInteractive && isSameWindow && target) {
      return
    }
    this.bannerInteractive = true
    if (target) {
      try {
        target.setIgnoreMouseEvents(false)
      } catch (err) {
        log.debug('Failed to disable banner mouse pass-through:', err)
      }
    }
  }

  private setBannerFocusable(focusable: boolean, win: BrowserWindow | null = this.bannerWin): void {
    const target = win && !win.isDestroyed() ? win : null
    if (!focusable) {
      this.bannerInputFocused = false
    }
    if (!target) return
    try {
      target.setFocusable(focusable)
      if (focusable) {
        target.focus()
      }
    } catch (err) {
      log.debug('Failed to toggle banner focusable:', err)
    }
  }

  private saveBannerPositionFromWindow(win: BrowserWindow): void {
    const bounds = win.getBounds()
    const normalizedY = bounds.y + Math.max(0, bounds.height - BANNER_WIN_HEIGHT)
    this.customBannerPosition = { x: bounds.x, y: normalizedY }
  }

  private hideBannerWindow(): void {
    this.stopBannerDrag(false)
    this.stopBannerHitPoll()
    this.activeAskCard = null
    this.activeAskCardHeight = 0
    this.setBannerFocusable(false)
    this.setBannerInteractive(false)
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.bannerWin.hide()
    }
  }

  private stopBannerDrag(savePosition: boolean): void {
    if (this.bannerDragTimer) {
      clearInterval(this.bannerDragTimer)
      this.bannerDragTimer = null
    }
    if (savePosition && this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.saveBannerPositionFromWindow(this.bannerWin)
      if (this.bannerHideTimer && !this.activeForegroundController && !this.persistentSessionActive) {
        this.scheduleBannerAutoHide(this.renderEpoch, DEFAULT_ACTION_LINGER_MS)
      }
    }
    if (this.bannerWin && !this.bannerWin.isDestroyed() && this.bannerWin.isVisible()) {
      this.syncBannerInteractiveByCursor(this.bannerWin)
    } else {
      this.setBannerInteractive(false)
    }
  }

  private startBannerDrag(win: BrowserWindow): void {
    if (this.bannerDragTimer) {
      clearInterval(this.bannerDragTimer)
      this.bannerDragTimer = null
    }
    if (win.isDestroyed()) return
    this.setBannerInteractive(true, win)
    const startCursor = screen.getCursorScreenPoint()
    const [startX, startY] = win.getPosition()
    const offsetX = startCursor.x - startX
    const offsetY = startCursor.y - startY
    this.bannerDragTimer = setInterval(() => {
      if (win.isDestroyed()) {
        this.stopBannerDrag(false)
        return
      }
      const cur = screen.getCursorScreenPoint()
      const nextX = Math.round(cur.x - offsetX)
      const nextY = Math.round(cur.y - offsetY)
      const [prevX, prevY] = win.getPosition()
      if (nextX !== prevX || nextY !== prevY) {
        this.programmaticBannerMove = true
        try {
          win.setPosition(nextX, nextY, false)
        } finally {
          this.programmaticBannerMove = false
        }
        this.saveBannerPositionFromWindow(win)
      }
    }, 16)
  }

  setSessionStopHandler(handler: (() => void) | null): void {
    this.onSessionStop = handler
  }

  setAskReplyHandler(handler: ((text: string) => void) | null): void {
    this.onAskReply = handler
  }

  setAskOpenHostHandler(handler: (() => void) | null): void {
    this.onAskOpenHost = handler
  }

  private triggerEmergencyStop(source: 'esc' | 'button'): void {
    log.info(`Emergency stop triggered from ${source}`)
    this.lastEscAt = 0
    this.activeForegroundStopped = true
    const ctrl = this.activeForegroundController
    this.activeForegroundController = null
    this.persistentSessionActive = false
    this.clearTimers()
    if (ctrl) {
      ctrl.abort()
    }
    try {
      this.onSessionStop?.()
    } catch (err) {
      log.warn('Session stop handler failed:', err)
    }
    this.releaseEscShortcutIfIdle()
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }
    const epoch = ++this.renderEpoch
    void this.renderOnDisplay([], '旗鱼已中止操作', epoch, 'red', false, '', false)
      .then((shown) => {
        if (!shown || epoch !== this.renderEpoch) return
        this.scheduleBannerAutoHide(epoch, 1_800)
      })
      .catch(() => {})
  }

  private clearTimers(): void {
    this.clearCanvasTimers()
    this.clearBannerTimers()
  }

  private ensureEscShortcut(): void {
    if (this.escRegistered) return
    try {
      const ok = globalShortcut.register('Escape', () => {
        this.handleEscapePressed()
      })
      this.escRegistered = ok
      if (!ok) {
        log.warn('Failed to register temporary Escape shortcut for CUA overlay')
      }
    } catch (err) {
      log.warn('Error registering Escape shortcut:', err)
    }
  }

  private releaseEscShortcutForce(): void {
    if (!this.escRegistered) return
    try {
      globalShortcut.unregister('Escape')
    } catch {
      // ignore
    }
    this.escRegistered = false
    this.lastEscAt = 0
  }

  private releaseEscShortcutIfIdle(): void {
    if (this.annotationVisible || this.activeForegroundController || this.persistentSessionActive) return
    this.releaseEscShortcutForce()
  }

  private handleEscapePressed(): void {
    const now = Date.now()
    if (this.activeForegroundController || this.persistentSessionActive) {
      if (now - this.lastEscAt <= DOUBLE_ESC_WINDOW_MS) {
        this.triggerEmergencyStop('esc')
      } else {
        this.lastEscAt = now
      }
      return
    }
    if (this.annotationVisible) {
      this.clear()
    }
  }

  private async ensureWindow(displayBounds: Electron.Rectangle): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setBounds(displayBounds, false)
      return this.win
    }
    if (this.readyPromise) {
      const w = await this.readyPromise
      if (!w.isDestroyed()) {
        w.setBounds(displayBounds, false)
        return w
      }
    }

    this.readyPromise = (async () => {
      const win = new BrowserWindow({
        x: displayBounds.x,
        y: displayBounds.y,
        width: displayBounds.width,
        height: displayBounds.height,
        ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
        transparent: true,
        frame: false,
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })

      // 录屏/截屏自动排除，防止 AI 截屏拍到自己的浮层标注
      win.setContentProtection(true)
      // 鼠标事件完全穿透
      win.setIgnoreMouseEvents(true, { forward: false })
      // 置顶到 screen-saver 级别，跨全屏空间可见
      win.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      }
      // 置顶到 screen-saver 层后重新对齐全屏边界（macOS 下新建窗口可能先被钳制到菜单栏下方）
      win.setBounds(displayBounds, false)

      win.on('closed', () => {
        if (this.win === win) this.win = null
      })

      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(buildOverlayHtml())
      await win.loadURL(dataUrl)
      this.win = win
      return win
    })()

    try {
      return await this.readyPromise
    } finally {
      this.readyPromise = null
    }
  }

  private async ensureBannerWindow(bounds: Electron.Rectangle): Promise<BrowserWindow> {
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      if (!this.bannerDragTimer) {
        this.programmaticBannerMove = true
        try {
          this.bannerWin.setBounds(bounds, false)
        } finally {
          this.programmaticBannerMove = false
        }
      }
      return this.bannerWin
    }
    if (this.bannerReadyPromise) {
      const w = await this.bannerReadyPromise
      if (!w.isDestroyed()) {
        if (!this.bannerDragTimer) {
          this.programmaticBannerMove = true
          try {
            w.setBounds(bounds, false)
          } finally {
            this.programmaticBannerMove = false
          }
        }
        return w
      }
    }

    this.bannerReadyPromise = (async () => {
      const win = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
        transparent: true,
        frame: false,
        hasShadow: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })

      // 录屏/截屏自动排除，防止 AI 截屏拍到字幕条
      win.setContentProtection(true)
      // 默认全窗口鼠标穿透（含上方字幕区与左右留白），仅光标落入底部胶囊本体时由信号切换为可交互
      this.setBannerInteractive(false, win)
      // 同步用户设定的状态胶囊不透明度
      try {
        win.setOpacity(this.bannerOpacity)
      } catch (err) {
        log.debug('Failed to apply initial banner opacity:', err)
      }
      // 置顶到 screen-saver 级别，跨全屏空间可见
      win.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      }

      win.on('moved', () => {
        if (this.programmaticBannerMove || win.isDestroyed()) return
        this.saveBannerPositionFromWindow(win)
        // 用户刚拖完位置时，若正处于非持久余晖倒计时则顺延一下，避免松手瞬间消失
        if (this.bannerHideTimer && !this.activeForegroundController && !this.persistentSessionActive) {
          this.scheduleBannerAutoHide(this.renderEpoch, DEFAULT_ACTION_LINGER_MS)
        }
      })

      win.webContents.on('page-title-updated', (event, title) => {
        const action = parseBannerActionFromTitle(title)
        if (!action) return
        event.preventDefault()
        if (action.type === 'stop') {
          this.stopBannerDrag(false)
          this.triggerEmergencyStop('button')
        } else if (action.type === 'drag-start') {
          this.startBannerDrag(win)
        } else if (action.type === 'drag-end') {
          this.stopBannerDrag(true)
        } else if (action.type === 'hit-enter') {
          if (!this.activeForegroundController || this.bannerDragTimer) {
            this.setBannerInteractive(true, win)
          }
        } else if (action.type === 'hit-leave') {
          if (!this.bannerDragTimer && !this.bannerInputFocused) {
            this.setBannerInteractive(false, win)
          }
        } else if (action.type === 'ask-focus') {
          if (this.activeAskCard && !this.activeForegroundController && !this.bannerInputFocused) {
            this.bannerInputFocused = true
            this.setBannerInteractive(true, win)
            this.setBannerFocusable(true, win)
            void win.webContents
              .executeJavaScript('window.__cuaBannerAskFocusInput && window.__cuaBannerAskFocusInput()')
              .catch(() => {})
          }
        } else if (action.type === 'ask-blur') {
          this.setBannerFocusable(false, win)
          this.syncBannerInteractiveByCursor(win)
        } else if (action.type === 'ask-height') {
          this.activeAskCardHeight = action.height
          this.syncBannerInteractiveByCursor(win)
        } else if (action.type === 'ask-open-host') {
          this.setBannerFocusable(false, win)
          if (this.onAskOpenHost) {
            this.onAskOpenHost()
          } else {
            this.restoreHostWindow()
          }
        } else if (action.type === 'ask-reply') {
          this.setBannerFocusable(false, win)
          const replyText = action.text
          this.hideAskCard()
          try {
            this.onAskReply?.(replyText)
          } catch (err) {
            log.warn('Failed to dispatch ask-reply handler:', err)
          }
        }
      })

      win.on('blur', () => {
        if (this.bannerInputFocused) {
          this.setBannerFocusable(false, win)
          if (!win.isDestroyed() && win.isVisible()) {
            this.syncBannerInteractiveByCursor(win)
          }
        }
      })

      win.on('closed', () => {
        this.stopBannerDrag(false)
        this.stopBannerHitPoll()
        this.setBannerInteractive(false)
        if (this.bannerWin === win) this.bannerWin = null
      })

      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(buildBannerHtml())
      await win.loadURL(dataUrl)
      this.bannerWin = win
      return win
    })()

    try {
      return await this.bannerReadyPromise
    } finally {
      this.bannerReadyPromise = null
    }
  }

  private resolveTargetDisplay(items: CuaOverlayAnnotationItem[]): Electron.Display {
    const anchor = pickAnchorPoint(items)
    if (anchor) {
      return screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.y) })
    }
    if (this.customBannerPosition) {
      return screen.getDisplayNearestPoint(this.customBannerPosition)
    }
    const cursor = screen.getCursorScreenPoint()
    return screen.getDisplayNearestPoint(cursor)
  }

  private async renderOnDisplay(
    items: CuaOverlayAnnotationItem[],
    banner: string | undefined,
    epoch: number,
    bannerTone: CuaOverlayColor = 'accent',
    pulse = false,
    hint = '',
    canStop = false,
    caption = '',
    captionKind: 'thinking' | 'speaking' = 'speaking',
    preserveCaption = false
  ): Promise<boolean> {
    const display = this.resolveTargetDisplay(items)
    const tasks: Promise<void>[] = []

    if (items.length > 0) {
      tasks.push(
        (async () => {
          const win = await this.ensureWindow(display.bounds)
          if (win.isDestroyed() || epoch !== this.renderEpoch) return
          // 先 showInactive 触发 macOS 菜单栏位置钳制，再读取真实 actualBounds，避免首帧坐标偏下跳动
          win.showInactive()
          win.setAlwaysOnTop(true, 'screen-saver')
          win.moveTop()
          const actualBounds = win.getBounds()
          const relativeItems = offsetItemsForDisplay(items, actualBounds.x, actualBounds.y)
          const payload = JSON.stringify({ items: relativeItems, banner: '', bannerTone })
          await win.webContents.executeJavaScript(`window.__cuaOverlayRender && window.__cuaOverlayRender(${payload})`)
        })()
      )
    } else if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }

    if (banner) {
      tasks.push(
        (async () => {
          const targetHeight = this.activeAskCard ? BANNER_ASK_WIN_HEIGHT : BANNER_WIN_HEIGHT
          const bannerBounds = computeBannerWindowBounds(display.workArea, this.customBannerPosition, targetHeight)
          const bWin = await this.ensureBannerWindow(bannerBounds)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          const payload = JSON.stringify({
            banner,
            bannerTone,
            pulse,
            hint,
            canStop,
            caption,
            captionKind,
            preserveCaption,
            appTarget: this.currentBannerAppTarget,
          })
          await bWin.webContents.executeJavaScript(`window.__cuaBannerRender && window.__cuaBannerRender(${payload})`)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          if (this.activeAskCard) {
            const askPayload = JSON.stringify(this.activeAskCard)
            await bWin.webContents.executeJavaScript(`window.__cuaBannerAsk && window.__cuaBannerAsk(${askPayload})`)
            if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          }
          bWin.showInactive()
          this.startBannerHitPoll(bWin)
        })()
      )
    } else if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.hideBannerWindow()
    }

    await Promise.all(tasks)
    return epoch === this.renderEpoch
  }

  async previewTarget(rawItems: CuaOverlayAnnotationItem[], holdMs = 480): Promise<void> {
    const normalized = normalizeAnnotations(rawItems)
    if (normalized.length === 0) return
    this.clearCanvasTimers()
    const display = this.resolveTargetDisplay(normalized)
    try {
      const win = await this.ensureWindow(display.bounds)
      if (win.isDestroyed()) return
      // 先 showInactive 完成系统窗口落位（macOS 菜单栏钳制），再以真实 actualBounds 为原点绘制瞄准准星
      win.showInactive()
      win.setAlwaysOnTop(true, 'screen-saver')
      win.moveTop()
      const actualBounds = win.getBounds()
      const relativeItems = offsetItemsForDisplay(normalized, actualBounds.x, actualBounds.y)
      const payload = JSON.stringify({ items: relativeItems, banner: '', bannerTone: 'accent' })
      await win.webContents.executeJavaScript(`window.__cuaOverlayRender && window.__cuaOverlayRender(${payload})`)
      if (win.isDestroyed()) return
      const wait = Math.max(0, Math.min(600, Math.round(holdMs)))
      if (wait > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, wait))
      }
    } catch (err) {
      log.debug('Failed to preview target highlight:', err)
    }
  }

  private scheduleCanvasAutoHide(epoch: number, durationMs: number, clearAnnotationFlag: boolean): void {
    this.clearCanvasTimers()
    const fadeDelay = Math.max(200, durationMs - FADE_OUT_MS)
    this.canvasFadeTimer = setTimeout(() => {
      if (epoch !== this.renderEpoch) return
      if (this.win && !this.win.isDestroyed()) {
        void this.win.webContents
          .executeJavaScript('window.__cuaOverlayFade && window.__cuaOverlayFade()')
          .catch(() => {})
      }
    }, fadeDelay)

    this.canvasHideTimer = setTimeout(() => {
      if (epoch !== this.renderEpoch) return
      if (clearAnnotationFlag) {
        this.annotationVisible = false
      }
      if (!this.activeForegroundController) {
        if (this.win && !this.win.isDestroyed()) {
          this.win.hide()
        }
        this.releaseEscShortcutIfIdle()
      }
    }, durationMs)
  }

  private scheduleBannerAutoHide(epoch: number, durationMs: number): void {
    this.clearBannerTimers()
    const fadeDelay = Math.max(200, durationMs - FADE_OUT_MS)
    this.bannerFadeTimer = setTimeout(() => {
      if (epoch !== this.renderEpoch || this.persistentSessionActive) return
      if (this.bannerWin && !this.bannerWin.isDestroyed()) {
        void this.bannerWin.webContents
          .executeJavaScript('window.__cuaBannerFade && window.__cuaBannerFade()')
          .catch(() => {})
      }
    }, fadeDelay)

    this.bannerHideTimer = setTimeout(() => {
      if (epoch !== this.renderEpoch || this.persistentSessionActive) return
      if (!this.activeForegroundController) {
        this.hideBannerWindow()
        this.releaseEscShortcutIfIdle()
      }
    }, durationMs)
  }

  private scheduleAutoHide(epoch: number, durationMs: number, clearAnnotationFlag: boolean): void {
    this.scheduleCanvasAutoHide(epoch, durationMs, clearAnnotationFlag)
    this.scheduleBannerAutoHide(epoch, durationMs)
  }

  async showAnnotations(options: CuaOverlayShowOptions): Promise<{ count: number; durationMs: number }> {
    const normalized = normalizeAnnotations(options.items, options.originX, options.originY)
    if (normalized.length === 0) {
      throw new Error('没有有效的标注项，请提供 circle、rect、arrow 或 label 及其坐标。')
    }
    const durationMs = clampDurationMs(options.durationMs)
    this.clearTimers()
    const epoch = ++this.renderEpoch

    const banner = options.banner ?? '旗鱼指路'
    const shown = await this.renderOnDisplay(normalized, banner, epoch, 'accent', false, 'Esc 清除', false)
    if (!shown) {
      return { count: normalized.length, durationMs }
    }
    this.annotationVisible = true
    this.ensureEscShortcut()
    this.scheduleCanvasAutoHide(epoch, durationMs, true)
    if (!this.persistentSessionActive) {
      this.scheduleBannerAutoHide(epoch, durationMs)
    }

    return { count: normalized.length, durationMs }
  }

  showActionHint(options: CuaOverlayActionHintOptions): void {
    if (this.activeForegroundController) return
    const banner = options.banner.trim()
    if (!banner) return

    const durationMs = clampDurationMs(options.durationMs ?? DEFAULT_ACTION_LINGER_MS)
    const items = options.highlightItems?.length ? normalizeAnnotations(options.highlightItems) : []
    const tone: CuaOverlayColor = options.tone ?? 'blue'

    this.clearTimers()
    this.annotationVisible = false
    this.releaseEscShortcutIfIdle()
    const epoch = ++this.renderEpoch

    void this.renderOnDisplay(items, banner, epoch, tone, false, '', false)
      .then((shown) => {
        if (!shown || epoch !== this.renderEpoch || this.activeForegroundController) return
        this.scheduleAutoHide(epoch, durationMs, false)
      })
      .catch((err) => {
        log.debug('Failed to show action hint overlay:', err)
      })
  }

  setPersistentStatus(options: CuaOverlayPersistentStatusOptions): void {
    if (this.activeForegroundController) return
    const banner = options.banner.trim()
    if (!banner) return

    this.persistentSessionActive = true
    this.clearTimers()
    this.annotationVisible = false
    if (options.suspendEscShortcut) {
      this.releaseEscShortcutForce()
    } else {
      this.ensureEscShortcut()
    }

    const items = options.highlightItems?.length ? normalizeAnnotations(options.highlightItems) : []
    const highlightDurationMs = clampDurationMs(options.highlightDurationMs ?? DEFAULT_ACTION_LINGER_MS)
    const tone: CuaOverlayColor = options.tone ?? 'blue'
    const pulse = Boolean(options.pulse)
    const hint = options.hint ?? ''
    const canStop = options.canStop !== false
    const caption = options.caption ?? ''
    const captionKind = options.captionKind ?? 'speaking'
    const epoch = ++this.renderEpoch

    void this.renderOnDisplay(items, banner, epoch, tone, pulse, hint, canStop, caption, captionKind)
      .then((shown) => {
        if (!shown || epoch !== this.renderEpoch || this.activeForegroundController) return
        // 落点高亮圆圈仍走短时余晖淡出，字幕条保持常驻不消失
        if (items.length > 0) {
          this.scheduleCanvasAutoHide(epoch, highlightDurationMs, false)
        }
        // 可选：短暂停留结果文案后自动切到「思考下一步…」常驻态
        if (
          typeof options.transitionToThinkingAfterMs === 'number' &&
          options.transitionToThinkingAfterMs > 0 &&
          options.thinkingBanner
        ) {
          const nextBanner = options.thinkingBanner
          this.bannerFollowUpTimer = setTimeout(() => {
            if (
              !this.persistentSessionActive ||
              epoch !== this.renderEpoch ||
              this.activeForegroundController
            ) {
              return
            }
            const nextEpoch = ++this.renderEpoch
            void this.renderOnDisplay(
              [],
              nextBanner,
              nextEpoch,
              'blue',
              true,
              '',
              true,
              '',
              'speaking',
              true
            ).catch((err) => {
              log.debug('Failed to transition persistent banner to thinking state:', err)
            })
          }, options.transitionToThinkingAfterMs)
        }
      })
      .catch((err) => {
        log.debug('Failed to render persistent status overlay:', err)
      })
  }

  updatePersistentCaption(options: {
    banner: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    tone?: CuaOverlayColor
    pulse?: boolean
  }): void {
    if (!this.persistentSessionActive || this.activeForegroundController) return
    const banner = options.banner.trim()
    if (!banner) return
    if (this.bannerFollowUpTimer) {
      clearTimeout(this.bannerFollowUpTimer)
      this.bannerFollowUpTimer = null
    }
    const bWin = this.bannerWin
    if (!bWin || bWin.isDestroyed()) return
    const payload = JSON.stringify({
      banner,
      bannerTone: options.tone ?? 'blue',
      pulse: options.pulse ?? true,
      hint: '',
      canStop: true,
      caption: options.caption ?? '',
      captionKind: options.captionKind ?? 'speaking',
      appTarget: this.currentBannerAppTarget,
    })
    void bWin.webContents
      .executeJavaScript(`window.__cuaBannerRender && window.__cuaBannerRender(${payload})`)
      .catch((err) => {
        log.debug('Failed to update persistent banner caption:', err)
      })
  }

  updatePersistentSubtitle(caption: string, captionKind: 'thinking' | 'speaking' = 'speaking'): void {
    const bWin = this.bannerWin
    if (!bWin || bWin.isDestroyed()) return
    const cJson = JSON.stringify(caption)
    const kJson = JSON.stringify(captionKind)
    void bWin.webContents
      .executeJavaScript(`window.__cuaBannerSubtitle && window.__cuaBannerSubtitle(${cJson}, ${kJson})`)
      .catch((err) => {
        log.debug('Failed to update persistent subtitle:', err)
      })
  }

  showAskCard(options: CuaOverlayAskCardOptions): void {
    const question = typeof options?.question === 'string' ? options.question.trim() : ''
    if (!question) return
    const normalized: CuaOverlayAskCardOptions = {
      question,
      ...(Array.isArray(options.options) && options.options.length > 0 ? { options: options.options } : {}),
      ...(options.allowMultiple ? { allowMultiple: true } : {}),
      ...(options.defaultValue ? { defaultValue: options.defaultValue } : {}),
    }
    this.activeAskCard = normalized
    this.activeAskCardHeight = 200
    const display = this.resolveTargetDisplay([])
    const bannerBounds = computeBannerWindowBounds(display.workArea, this.customBannerPosition, BANNER_ASK_WIN_HEIGHT)
    void this.ensureBannerWindow(bannerBounds)
      .then(async (bWin) => {
        if (bWin.isDestroyed() || this.activeAskCard !== normalized) return
        const askPayload = JSON.stringify(normalized)
        await bWin.webContents.executeJavaScript(`window.__cuaBannerAsk && window.__cuaBannerAsk(${askPayload})`)
        if (bWin.isDestroyed() || this.activeAskCard !== normalized) return
        bWin.showInactive()
        this.startBannerHitPoll(bWin)
      })
      .catch((err) => {
        log.debug('Failed to show ask card overlay:', err)
      })
  }

  hideAskCard(): void {
    const hadCard = Boolean(this.activeAskCard)
    this.activeAskCard = null
    this.activeAskCardHeight = 0
    this.setBannerFocusable(false)
    if (!hadCard) return
    const bWin = this.bannerWin
    if (!bWin || bWin.isDestroyed()) return
    void bWin.webContents
      .executeJavaScript('window.__cuaBannerAsk && window.__cuaBannerAsk(null)')
      .catch(() => {})
    const display = this.resolveTargetDisplay([])
    const compactBounds = computeBannerWindowBounds(display.workArea, this.customBannerPosition, BANNER_WIN_HEIGHT)
    this.programmaticBannerMove = true
    try {
      bWin.setBounds(compactBounds, false)
    } catch (err) {
      log.debug('Failed to restore compact banner bounds after hiding ask card:', err)
    } finally {
      this.programmaticBannerMove = false
    }
    if (bWin.isVisible()) {
      this.syncBannerInteractiveByCursor(bWin)
    }
  }

  endPersistentSession(options?: {
    banner?: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    hint?: string
    tone?: CuaOverlayColor
    lingerMs?: number
  }): void {
    this.hideAskCard()
    if (!this.persistentSessionActive && !this.activeForegroundController) return
    this.persistentSessionActive = false
    this.clearBannerTimers()
    this.releaseEscShortcutIfIdle()
    if (this.activeForegroundController) return

    const banner = options?.banner?.trim()
    if (!banner) {
      this.hideBannerWindow()
      return
    }

    const lingerMs = clampDurationMs(options?.lingerMs ?? 3_000)
    const tone: CuaOverlayColor = options?.tone ?? 'green'
    const hint = options?.hint ?? ''
    const caption = options?.caption ?? ''
    const captionKind = options?.captionKind ?? 'speaking'
    const epoch = ++this.renderEpoch

    void this.renderOnDisplay([], banner, epoch, tone, false, hint, false, caption, captionKind)
      .then((shown) => {
        if (!shown || epoch !== this.renderEpoch || this.activeForegroundController || this.persistentSessionActive) {
          return
        }
        this.scheduleBannerAutoHide(epoch, lingerMs)
      })
      .catch((err) => {
        log.debug('Failed to render end persistent session banner:', err)
      })
  }

  clear(): void {
    this.renderEpoch++
    this.clearTimers()
    this.hideAskCard()
    this.persistentSessionActive = false
    this.annotationVisible = false
    this.currentBannerAppTarget = null
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }
    this.hideBannerWindow()
    this.releaseEscShortcutIfIdle()
  }

  beginForegroundGuard(options?: {
    parentSignal?: AbortSignal
    highlightItems?: CuaOverlayAnnotationItem[]
    banner?: string
    caption?: string
    captionKind?: 'thinking' | 'speaking'
    lingerMs?: number
    keepBannerOnRelease?: boolean
  }): ForegroundGuardSession {
    this.clearTimers()
    this.annotationVisible = false
    if (options?.keepBannerOnRelease) {
      this.persistentSessionActive = true
    }
    const epoch = ++this.renderEpoch
    const lingerMs = clampDurationMs(options?.lingerMs ?? DEFAULT_ACTION_LINGER_MS)

    const controller = new AbortController()
    this.activeForegroundController = controller
    this.activeForegroundStopped = false
    // AI 正在执行前台鼠标/键盘动作的瞬间，若用户未在手动拖动，强制整块胶囊硬穿透，确保绝不拦截落点在胶囊正下方的点击
    if (!this.bannerDragTimer) {
      this.setBannerInteractive(false)
    }

    const parent = options?.parentSignal
    const onParentAbort = () => controller.abort()
    if (parent) {
      if (parent.aborted) {
        controller.abort()
      } else {
        parent.addEventListener('abort', onParentAbort, { once: true })
      }
    }

    this.ensureEscShortcut()
    const items = options?.highlightItems?.length ? normalizeAnnotations(options.highlightItems) : []
    const banner = options?.banner ?? '旗鱼正在操作'
    const caption = options?.caption ?? ''
    const captionKind = options?.captionKind ?? 'speaking'
    let renderFinished = false
    let renderShown = false
    let pendingLinger = false

    const scheduleReleaseLinger = () => {
      if (options?.keepBannerOnRelease || this.persistentSessionActive) {
        if (items.length > 0) {
          this.scheduleCanvasAutoHide(epoch, lingerMs, false)
        }
      } else {
        this.scheduleAutoHide(epoch, lingerMs, false)
      }
    }

    void this.renderOnDisplay(items, banner, epoch, 'accent', true, '', true, caption, captionKind)
      .then((shown) => {
        renderFinished = true
        renderShown = shown
        if (pendingLinger && shown && epoch === this.renderEpoch && !this.activeForegroundController) {
          scheduleReleaseLinger()
        }
      })
      .catch((err) => {
        renderFinished = true
        log.debug('Failed to show foreground overlay hint:', err)
      })

    let released = false
    return {
      signal: controller.signal,
      isEmergencyStopped: () => this.activeForegroundStopped,
      release: () => {
        if (released) return
        released = true
        if (parent) parent.removeEventListener('abort', onParentAbort)
        if (this.activeForegroundController === controller) {
          this.activeForegroundController = null
          if (this.bannerWin && !this.bannerWin.isDestroyed() && this.bannerWin.isVisible()) {
            this.syncBannerInteractiveByCursor(this.bannerWin)
          }
        }
        this.releaseEscShortcutIfIdle()

        // 急停或已被新渲染接管时不留余晖
        if (this.activeForegroundStopped || this.annotationVisible || epoch !== this.renderEpoch) {
          return
        }
        if (renderFinished) {
          if (renderShown) {
            scheduleReleaseLinger()
          }
        } else {
          pendingLinger = true
        }
      },
    }
  }

  restoreHostWindow(): void {
    try {
      const hostWindows = BrowserWindow.getAllWindows().filter(
        (w) => !w.isDestroyed() && w !== this.win && w !== this.bannerWin
      )
      if (hostWindows.length === 0) return
      const target = hostWindows.find((w) => w.isVisible() && !w.isMinimized()) ?? hostWindows[0]
      if (process.platform === 'darwin') {
        app.focus({ steal: true })
      }
      if (target.isMinimized()) {
        target.restore()
      }
      target.show()
      target.focus()
    } catch (err) {
      log.debug('Failed to restore host window after CUA session:', err)
    }
  }

  dispose(): void {
    this.stopBannerDrag(false)
    this.stopBannerHitPoll()
    this.bannerInteractive = false
    this.clearTimers()
    this.annotationVisible = false
    this.activeForegroundController = null
    if (this.escRegistered) {
      try {
        globalShortcut.unregister('Escape')
      } catch {
        // ignore
      }
      this.escRegistered = false
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy()
    }
    this.win = null
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.bannerWin.destroy()
    }
    this.bannerWin = null
  }
}

export const cuaOverlayService = new CuaOverlayService()
