/**
 * CUA 透明穿透浮层服务（屏幕指路 + 前台代操高亮与双击 Esc 急停）
 *
 * 特性：
 * - 无边框、全透明、鼠标完全穿透、不抢占焦点（showInactive + focusable: false）
 * - 开启 setContentProtection(true)，macOS/Windows 截屏时自动排除，不污染 AI 视觉输入
 * - 支持 circle / rect / arrow / label 四种图元与顶部轻提示胶囊
 * - 标注默认 8 秒自动淡出，仅在浮层活跃或前台代操时临时注册 Esc 监听，平时不占用系统 Esc 键
 */
import { BrowserWindow, globalShortcut, screen } from 'electron'
import { createLogger } from '../../utils/logger'

const log = createLogger('CuaOverlay')

export type CuaOverlayColor = 'accent' | 'blue' | 'green' | 'red'

export interface CuaOverlayCircleItem {
  type: 'circle'
  x: number
  y: number
  radius?: number
  label?: string
  color?: CuaOverlayColor
  /** 快速瞄准收束动效（用于点击前预瞄准） */
  aim?: boolean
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
  /** 副行轻量提示（默认运行中显示「连按两次 Esc 急停 · 双击回旗鱼」） */
  subtitle?: string
  tone?: CuaOverlayColor
  /** 状态圆点是否呼吸脉冲（进行中/思考中为 true，完成/出错为 false） */
  pulse?: boolean
  /** 是否显示右侧「■ 停止」按钮（默认 true） */
  canStop?: boolean
  /** 可选落点高亮图元（仅画布短时余晖淡出，字幕条保持常驻） */
  highlightItems?: CuaOverlayAnnotationItem[]
  highlightDurationMs?: number
  /** 可选：经过指定毫秒后若无新动作且仍在任务中，自动切到思考中文案 */
  transitionToThinkingAfterMs?: number
  thinkingBanner?: string
}

export interface CuaOverlayServiceLike {
  showAnnotations(options: CuaOverlayShowOptions): Promise<{ count: number; durationMs: number }>
  showActionHint(options: CuaOverlayActionHintOptions): void
  setPersistentStatus(options: CuaOverlayPersistentStatusOptions): void
  endPersistentSession(options?: {
    banner?: string
    subtitle?: string
    tone?: CuaOverlayColor
    lingerMs?: number
  }): void
  /** 点击/拖拽前在目标位置绘制快速瞄准圈并短暂停留（约 180ms） */
  previewTarget?(items: CuaOverlayAnnotationItem[], holdMs?: number): Promise<void>
  clear(): void
  setActivateHandler?(handler: (() => void) | null): void
  setSessionStopHandler?(handler: (() => void) | null): void
  beginForegroundGuard(options?: {
    parentSignal?: AbortSignal
    highlightItems?: CuaOverlayAnnotationItem[]
    banner?: string
    subtitle?: string
    /** 动作完成后浮层余晖停留毫秒数，默认 2200 */
    lingerMs?: number
    /** 任务级常驻会话期间，释放护栏后保持字幕条常驻（仅让画布高亮余晖淡出） */
    keepBannerOnRelease?: boolean
  }): ForegroundGuardSession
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

export const BANNER_WIN_WIDTH = 680
export const BANNER_WIN_HEIGHT = 86

export function computeBannerBottomPx(
  bounds: { y: number; height: number },
  workArea: { y: number; height: number }
): number {
  const dockInset = Math.max(0, bounds.y + bounds.height - (workArea.y + workArea.height))
  return Math.max(48, Math.round(dockInset) + 28)
}

export function computeBannerWindowBounds(
  workArea: { x: number; y: number; width: number; height: number },
  savedPosition?: { x: number; y: number } | null
): { x: number; y: number; width: number; height: number } {
  const width = Math.min(BANNER_WIN_WIDTH, Math.max(320, Math.round(workArea.width - 32)))
  const height = BANNER_WIN_HEIGHT
  if (savedPosition && Number.isFinite(savedPosition.x) && Number.isFinite(savedPosition.y)) {
    const clampedX = Math.max(
      workArea.x,
      Math.min(workArea.x + workArea.width - width, Math.round(savedPosition.x))
    )
    const clampedY = Math.max(
      workArea.y,
      Math.min(workArea.y + workArea.height - height, Math.round(savedPosition.y))
    )
    return { x: clampedX, y: clampedY, width, height }
  }
  const x = Math.round(workArea.x + (workArea.width - width) / 2)
  const y = Math.round(workArea.y + workArea.height - height - 20)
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
      out.push({ type: 'circle', x: item.x + ox, y: item.y + oy, radius, label, color, ...(aim ? { aim } : {}) })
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
    0% { transform: scale(2.2); opacity: 0.25; }
    65% { transform: scale(0.94); opacity: 1; }
    100% { transform: scale(1); opacity: 0.95; }
  }
  .pulse {
    transform-box: fill-box;
    transform-origin: center;
    animation: pulseRing 1.6s ease-out infinite;
  }
  .aim-ring {
    transform-box: fill-box;
    transform-origin: center;
    animation: aimLock 220ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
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
        if (item.aim) {
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3.5, class: 'aim-ring'
          }));
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: 5,
            fill: c.stroke, stroke: '#ffffff', 'stroke-width': 1.8
          }));
        } else {
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: 'none', stroke: c.stroke, 'stroke-width': 2.5, class: 'pulse'
          }));
          svg.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3
          }));
        }
        if (item.label) addChip(item.x, item.y - r - 10, item.label, c);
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
    align-items: center;
    justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  #banner {
    max-width: calc(100vw - 24px);
    padding: 10px 14px 10px 14px;
    border-radius: 16px;
    background: rgba(15, 23, 42, 0.92);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    color: #f8fafc;
    border: 1.5px solid rgba(255, 255, 255, 0.2);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
    display: inline-flex;
    align-items: center;
    gap: 12px;
    opacity: 1;
    transition: opacity 360ms ease;
    cursor: grab;
  }
  #banner.dragging {
    cursor: grabbing;
  }
  #banner.fading {
    opacity: 0;
  }
  #banner .grip {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    opacity: 0.4;
    transition: opacity 150ms ease;
  }
  #banner:hover .grip {
    opacity: 0.85;
  }
  @keyframes dotPulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(1.22); opacity: 0.62; }
  }
  #banner .dot {
    flex-shrink: 0;
    width: 11px;
    height: 11px;
    border-radius: 999px;
    background: var(--dot-color, #ff5a36);
    box-shadow: 0 0 0 5px var(--dot-glow, rgba(255, 90, 54, 0.28));
  }
  #banner .dot.pulsing {
    animation: dotPulse 1.4s ease-in-out infinite;
  }
  .text-col {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding-right: 4px;
  }
  #banner-text {
    font-size: 16px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: 0.01em;
    color: #f8fafc;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #banner-sub {
    font-size: 11.5px;
    font-weight: 400;
    line-height: 1.25;
    color: rgba(226, 232, 240, 0.64);
    white-space: nowrap;
  }
  #banner-sub:empty {
    display: none;
  }
  #banner-stop {
    flex-shrink: 0;
    display: none;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.08);
    color: #f1f5f9;
    font-size: 12.5px;
    font-weight: 600;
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
    width: 8px;
    height: 8px;
    border-radius: 2px;
    background: #ef4444;
  }
</style>
</head>
<body>
  <div id="banner" title="按住拖动位置 · 双击唤起旗鱼主窗口">
    <span class="grip" aria-hidden="true">
      <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
        <circle cx="2.5" cy="3" r="1.3"/><circle cx="7.5" cy="3" r="1.3"/>
        <circle cx="2.5" cy="8" r="1.3"/><circle cx="7.5" cy="8" r="1.3"/>
        <circle cx="2.5" cy="13" r="1.3"/><circle cx="7.5" cy="13" r="1.3"/>
      </svg>
    </span>
    <span class="dot"></span>
    <div class="text-col">
      <span id="banner-text"></span>
      <span id="banner-sub"></span>
    </div>
    <button id="banner-stop" type="button" title="立即中止当前操作">
      <span class="sq"></span><span>停止</span>
    </button>
  </div>
<script>
  const COLORS = {
    accent: { stroke: '#ff5a36', glow: 'rgba(255, 90, 54, 0.28)' },
    blue:   { stroke: '#3b82f6', glow: 'rgba(59, 130, 246, 0.28)' },
    green:  { stroke: '#22c55e', glow: 'rgba(34, 197, 94, 0.28)' },
    red:    { stroke: '#ef4444', glow: 'rgba(239, 68, 68, 0.28)' }
  };
  const bannerEl = document.getElementById('banner');
  const bannerTextEl = document.getElementById('banner-text');
  const bannerSubEl = document.getElementById('banner-sub');
  const bannerStopEl = document.getElementById('banner-stop');
  const bannerDotEl = bannerEl.querySelector('.dot');

  let activePointerId = null;
  function sendSignal(name) {
    location.hash = '#' + name + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  }

  bannerStopEl.addEventListener('pointerdown', function(e) {
    e.stopPropagation();
  });
  bannerStopEl.addEventListener('dblclick', function(e) {
    e.stopPropagation();
  });
  bannerStopEl.addEventListener('click', function(e) {
    e.stopPropagation();
    sendSignal('stop');
  });

  bannerEl.addEventListener('pointerdown', function(e) {
    if (e.button !== 0) return;
    if (e.detail >= 2) {
      activePointerId = null;
      bannerEl.classList.remove('dragging');
      sendSignal('activate');
      return;
    }
    activePointerId = e.pointerId;
    try { bannerEl.setPointerCapture(e.pointerId); } catch (_) {}
    bannerEl.classList.add('dragging');
    sendSignal('drag-start');
  });

  function stopDrag(e) {
    if (activePointerId === null) return;
    if (e && e.pointerId !== undefined && e.pointerId !== activePointerId) return;
    activePointerId = null;
    bannerEl.classList.remove('dragging');
    sendSignal('drag-end');
  }

  bannerEl.addEventListener('pointerup', stopDrag);
  bannerEl.addEventListener('pointercancel', stopDrag);
  window.addEventListener('blur', function() { stopDrag(); });
  bannerEl.addEventListener('dblclick', function() {
    stopDrag();
    sendSignal('activate');
  });

  window.__cuaBannerFade = function() {
    bannerEl.classList.add('fading');
  };

  window.__cuaBannerRender = function(payload) {
    bannerEl.classList.remove('fading');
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
    bannerSubEl.textContent = (payload && payload.subtitle) ? payload.subtitle : '';
    if (payload && payload.canStop) {
      bannerStopEl.classList.add('visible');
    } else {
      bannerStopEl.classList.remove('visible');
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
  private onBannerActivate: (() => void) | null = null
  private onSessionStop: (() => void) | null = null
  private lastActivateAt = 0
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

  private stopBannerDrag(savePosition: boolean): void {
    if (this.bannerDragTimer) {
      clearInterval(this.bannerDragTimer)
      this.bannerDragTimer = null
    }
    if (savePosition && this.bannerWin && !this.bannerWin.isDestroyed()) {
      const [x, y] = this.bannerWin.getPosition()
      this.customBannerPosition = { x, y }
      if (this.bannerHideTimer && !this.activeForegroundController && !this.persistentSessionActive) {
        this.scheduleBannerAutoHide(this.renderEpoch, DEFAULT_ACTION_LINGER_MS)
      }
    }
  }

  private startBannerDrag(win: BrowserWindow): void {
    this.stopBannerDrag(false)
    if (win.isDestroyed()) return
    const startCursor = screen.getCursorScreenPoint()
    const [startX, startY] = win.getPosition()
    const offsetX = startCursor.x - startX
    const offsetY = startCursor.y - startY
    let moved = false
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
        moved = true
        this.programmaticBannerMove = true
        try {
          win.setPosition(nextX, nextY, false)
        } finally {
          this.programmaticBannerMove = false
        }
        this.customBannerPosition = { x: nextX, y: nextY }
      }
    }, 16)
    void moved
  }

  setActivateHandler(handler: (() => void) | null): void {
    this.onBannerActivate = handler
  }

  setSessionStopHandler(handler: (() => void) | null): void {
    this.onSessionStop = handler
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
    void this.renderOnDisplay([], '旗鱼已中止操作', epoch, 'red', false, '双击回旗鱼', false)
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

  private releaseEscShortcutIfIdle(): void {
    if (this.annotationVisible || this.activeForegroundController || this.persistentSessionActive) return
    if (!this.escRegistered) return
    try {
      globalShortcut.unregister('Escape')
    } catch {
      // ignore
    }
    this.escRegistered = false
    this.lastEscAt = 0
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
      this.programmaticBannerMove = true
      try {
        this.bannerWin.setBounds(bounds, false)
      } finally {
        this.programmaticBannerMove = false
      }
      return this.bannerWin
    }
    if (this.bannerReadyPromise) {
      const w = await this.bannerReadyPromise
      if (!w.isDestroyed()) {
        this.programmaticBannerMove = true
        try {
          w.setBounds(bounds, false)
        } finally {
          this.programmaticBannerMove = false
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
        transparent: true,
        frame: false,
        hasShadow: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: true,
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
      // 置顶到 screen-saver 级别，跨全屏空间可见
      win.setAlwaysOnTop(true, 'screen-saver')
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      }

      win.on('moved', () => {
        if (this.programmaticBannerMove || win.isDestroyed()) return
        const [x, y] = win.getPosition()
        this.customBannerPosition = { x, y }
        // 用户刚拖完位置时，若正处于非持久余晖倒计时则顺延一下，避免松手瞬间消失
        if (this.bannerHideTimer && !this.activeForegroundController && !this.persistentSessionActive) {
          this.scheduleBannerAutoHide(this.renderEpoch, DEFAULT_ACTION_LINGER_MS)
        }
      })

      win.webContents.on('did-navigate-in-page', (_event, url) => {
        const hashIdx = url.indexOf('#')
        if (hashIdx < 0) return
        const hash = url.slice(hashIdx + 1)
        if (hash.startsWith('activate-')) {
          this.stopBannerDrag(false)
          const now = Date.now()
          if (now - this.lastActivateAt < 250) return
          this.lastActivateAt = now
          try {
            this.onBannerActivate?.()
          } catch (err) {
            log.warn('Failed to activate main window from CUA banner:', err)
          }
        } else if (hash.startsWith('stop-')) {
          this.stopBannerDrag(false)
          this.triggerEmergencyStop('button')
        } else if (hash.startsWith('drag-start-')) {
          this.startBannerDrag(win)
        } else if (hash.startsWith('drag-end-')) {
          this.stopBannerDrag(true)
        }
      })

      win.on('blur', () => {
        this.stopBannerDrag(true)
      })

      win.on('closed', () => {
        this.stopBannerDrag(false)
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
    subtitle = '',
    canStop = false
  ): Promise<boolean> {
    const display = this.resolveTargetDisplay(items)
    const tasks: Promise<void>[] = []

    if (items.length > 0) {
      tasks.push(
        (async () => {
          const win = await this.ensureWindow(display.bounds)
          if (win.isDestroyed() || epoch !== this.renderEpoch) return
          const relativeItems = offsetItemsForDisplay(items, display.bounds.x, display.bounds.y)
          const payload = JSON.stringify({ items: relativeItems, banner: '', bannerTone })
          await win.webContents.executeJavaScript(`window.__cuaOverlayRender && window.__cuaOverlayRender(${payload})`)
          if (win.isDestroyed() || epoch !== this.renderEpoch) return
          win.showInactive()
        })()
      )
    } else if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }

    if (banner) {
      tasks.push(
        (async () => {
          const bannerBounds = computeBannerWindowBounds(display.workArea, this.customBannerPosition)
          const bWin = await this.ensureBannerWindow(bannerBounds)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          const payload = JSON.stringify({ banner, bannerTone, pulse, subtitle, canStop })
          await bWin.webContents.executeJavaScript(`window.__cuaBannerRender && window.__cuaBannerRender(${payload})`)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          bWin.showInactive()
        })()
      )
    } else if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.bannerWin.hide()
    }

    await Promise.all(tasks)
    return epoch === this.renderEpoch
  }

  async previewTarget(rawItems: CuaOverlayAnnotationItem[], holdMs = 180): Promise<void> {
    const normalized = normalizeAnnotations(rawItems)
    if (normalized.length === 0) return
    const display = this.resolveTargetDisplay(normalized)
    try {
      const win = await this.ensureWindow(display.bounds)
      if (win.isDestroyed()) return
      const relativeItems = offsetItemsForDisplay(normalized, display.bounds.x, display.bounds.y)
      const payload = JSON.stringify({ items: relativeItems, banner: '', bannerTone: 'accent' })
      await win.webContents.executeJavaScript(`window.__cuaOverlayRender && window.__cuaOverlayRender(${payload})`)
      if (win.isDestroyed()) return
      win.showInactive()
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
        if (this.bannerWin && !this.bannerWin.isDestroyed()) {
          this.bannerWin.hide()
        }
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
    const shown = await this.renderOnDisplay(normalized, banner, epoch, 'accent', false, '按 Esc 清除 · 双击回旗鱼', false)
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

    void this.renderOnDisplay(items, banner, epoch, tone, false, '双击回旗鱼', false)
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
    this.ensureEscShortcut()

    const items = options.highlightItems?.length ? normalizeAnnotations(options.highlightItems) : []
    const highlightDurationMs = clampDurationMs(options.highlightDurationMs ?? DEFAULT_ACTION_LINGER_MS)
    const tone: CuaOverlayColor = options.tone ?? 'blue'
    const pulse = Boolean(options.pulse)
    const subtitle = options.subtitle ?? '连按两次 Esc 急停 · 双击回旗鱼'
    const canStop = options.canStop !== false
    const epoch = ++this.renderEpoch

    void this.renderOnDisplay(items, banner, epoch, tone, pulse, subtitle, canStop)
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
              '连按两次 Esc 急停 · 双击回旗鱼',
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

  endPersistentSession(options?: {
    banner?: string
    subtitle?: string
    tone?: CuaOverlayColor
    lingerMs?: number
  }): void {
    if (!this.persistentSessionActive && !this.activeForegroundController) return
    this.persistentSessionActive = false
    this.clearBannerTimers()
    this.releaseEscShortcutIfIdle()
    if (this.activeForegroundController) return

    const banner = options?.banner?.trim()
    if (!banner) {
      if (this.bannerWin && !this.bannerWin.isDestroyed()) {
        this.bannerWin.hide()
      }
      return
    }

    const lingerMs = clampDurationMs(options?.lingerMs ?? 3_000)
    const tone: CuaOverlayColor = options?.tone ?? 'green'
    const subtitle = options?.subtitle ?? '双击回旗鱼'
    const epoch = ++this.renderEpoch

    void this.renderOnDisplay([], banner, epoch, tone, false, subtitle, false)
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
    this.persistentSessionActive = false
    this.annotationVisible = false
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.bannerWin.hide()
    }
    this.releaseEscShortcutIfIdle()
  }

  beginForegroundGuard(options?: {
    parentSignal?: AbortSignal
    highlightItems?: CuaOverlayAnnotationItem[]
    banner?: string
    subtitle?: string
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
    const subtitle = options?.subtitle ?? '连按两次 Esc 急停 · 双击回旗鱼'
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

    void this.renderOnDisplay(items, banner, epoch, 'accent', true, subtitle, true)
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

  dispose(): void {
    this.stopBannerDrag(false)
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
