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

export type CuaScreenBorderTone = 'cobalt' | 'accent' | 'green' | 'red'

export type CuaScreenBorderIntensity = 'primary' | 'subtle'

export interface CuaDisplayInfo {
  id: number
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
}

export interface CuaSavedBannerPosition {
  x: number
  y: number
  displayId?: number
}

export interface CuaBorderAssignment {
  displayId: number
  active: boolean
  intensity: CuaScreenBorderIntensity
  tone: CuaScreenBorderTone
}

export type CuaOverlayScrollDirection = 'up' | 'down' | 'left' | 'right'

export type CuaCursorAction =
  | 'idle'
  | 'move'
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'drag'
  | 'scroll'
  | 'hover'

export interface CuaCursorPoint {
  x: number
  y: number
}

export interface CuaCursorState {
  x: number
  y: number
  displayId?: number
  displayBounds?: { x: number; y: number; width: number; height: number }
  updatedAt: number
}

export interface CuaCursorMoveOptions {
  /** 目标屏幕全局 X 坐标 */
  x: number
  /** 目标屏幕全局 Y 坐标 */
  y: number
  /** 动作类型：默认 'move' */
  action?: CuaCursorAction
  /** 显式起点屏幕全局 X 坐标（如拖拽动作起点） */
  fromX?: number
  /** 显式起点屏幕全局 Y 坐标（如拖拽动作起点） */
  fromY?: number
  /** 强调色，默认 'accent' */
  color?: CuaOverlayColor
  /** 滚动方向（action === 'scroll' 时用于避让中心滚动箭头波流） */
  scrollDirection?: CuaOverlayScrollDirection
  /** 可选覆盖补间时长（毫秒，范围 0–600） */
  durationMs?: number
  /** 是否属于持续操作会话（为 true 时光标常驻直到会话结束/急停/显式清除） */
  persistent?: boolean
  /** 是否等待补间动画完成（默认 true） */
  waitForCompletion?: boolean
  /** 可选取消信号 */
  signal?: AbortSignal
}

export interface CuaCursorMotionPlan {
  from: CuaCursorPoint
  control: CuaCursorPoint
  to: CuaCursorPoint
  action: CuaCursorAction
  color: CuaOverlayColor
  durationMs: number
  pressSyncMs: number
  dragHoldMs: number
  scrollRevealMs?: number
  distancePx: number
  entryMode: 'continuous' | 'appear' | 'cross_display'
  isDrag: boolean
  scrollDirection?: CuaOverlayScrollDirection
}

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
  /** 胶囊正下方的独立身份说明小字（默认「旗鱼正在操作计算机」，传空串隐藏） */
  identityText?: string
  /** 屏幕四周特效色调（默认 cobalt；等待用户操作时可用 accent） */
  borderTone?: CuaScreenBorderTone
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
  /** 移动独立 AI 虚拟鼠标光标并绘制渐隐运动轨迹与抵达反馈 */
  moveCursor?(options: CuaCursorMoveOptions): Promise<void>
  /** 若虚拟光标因滚动波流暂隐，立即在原位柔和浮现 */
  revealCursor?(): void
  /** 立即收起虚拟鼠标光标与轨迹 */
  clearCursor?(): void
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
  /** 同步当前正在操作的目标窗口屏幕全局 bounds，用于多屏精确锁定主特效屏与胶囊落屏 */
  setActiveTargetBounds?(bounds: { x: number; y: number; width: number; height: number } | null): void
  /**
   * 临时将自身浮层窗口设为透明（opacity=0）以绕过 macOS 同进程遮挡检测
   * （目标窗口与旗鱼同属 process.pid 时避免 cua-driver 将全屏透明浮层误判为遮挡弹窗），
   * 执行完 fn 后立即恢复原不透明度。
   */
  withOcclusionBypassed?<T>(fn: () => Promise<T>): Promise<T>
  dispose(): void
}

export const DEFAULT_ANNOTATION_DURATION_MS = 8_000
export const DEFAULT_ACTION_LINGER_MS = 2_200
const MIN_ANNOTATION_DURATION_MS = 1_000
const MAX_ANNOTATION_DURATION_MS = 30_000
const FADE_OUT_MS = 380
const DOUBLE_ESC_WINDOW_MS = 600

export const CURSOR_MIN_MOVE_DURATION_MS = 160
export const CURSOR_MAX_MOVE_DURATION_MS = 660
export const CURSOR_MIN_DRAG_DURATION_MS = 160
export const CURSOR_MAX_DRAG_DURATION_MS = 660
export const CURSOR_DRAG_HOLD_MS = 190
export const CURSOR_DRAG_REDUCED_TETHER_MS = 260
export const CURSOR_PRESS_DOWN_MS = 75
export const CURSOR_PRESS_SCALE = 0.84
export const CURSOR_PRESS_OFFSET_PX = 1.2
export const CURSOR_PRESS_RELEASE_MS = 170
export const CURSOR_DOUBLE_LIFT_MS = 60
export const CURSOR_DOUBLE_LIFT_SCALE = 0.952
export const CURSOR_DOUBLE_SECOND_DOWN_MS = 58.5
export const CURSOR_RIPPLE_DURATION_MS = 680
export const CURSOR_AURA_BREATH_MS = 2_700
export const CURSOR_IDLE_HIDE_MS = 30_000
export const CURSOR_IDLE_FADE_MS = 1_000
export const CURSOR_SCROLL_AVOID_OFFSET_PX = 0
export const CURSOR_SCROLL_HIDE_FADE_MS = 180
export const CURSOR_SCROLL_REVEAL_FADE_MS = 240
export const CURSOR_SCROLL_REVEAL_FALLBACK_MS = DEFAULT_ACTION_LINGER_MS

const CURSOR_ACTIONS = new Set<CuaCursorAction>([
  'idle',
  'move',
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'hover',
])

export function normalizeCursorAction(raw: unknown): CuaCursorAction {
  return typeof raw === 'string' && CURSOR_ACTIONS.has(raw as CuaCursorAction)
    ? (raw as CuaCursorAction)
    : 'move'
}

export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return 1 - Math.pow(1 - clamped, 3)
}

export interface CubicBezierSample {
  progress: number
  velocity: number
  acceleration: number
}

/**
 * 精确求解 cubic-bezier(x1, y1, x2, y2) 在归一化时间 t ∈ [0, 1] 处的位移进度、
 * 一阶导数（归一化速度）与二阶导数（归一化加速度）。
 * 默认采用 DSH 标志性曲线 cubic-bezier(0.2, 0, 0.2, 1)。
 */
export function sampleCubicBezier(
  t: number,
  x1 = 0.2,
  y1 = 0,
  x2 = 0.2,
  y2 = 1
): CubicBezierSample {
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by

  const evalX = (s: number) => ((ax * s + bx) * s + cx) * s
  const evalY = (s: number) => ((ay * s + by) * s + cy) * s
  const evalDX = (s: number) => (3 * ax * s + 2 * bx) * s + cx
  const evalDY = (s: number) => (3 * ay * s + 2 * by) * s + cy
  const evalD2X = (s: number) => 6 * ax * s + 2 * bx
  const evalD2Y = (s: number) => 6 * ay * s + 2 * by

  if (t <= 0) {
    const dx0 = Math.max(1e-4, evalDX(0))
    const dy0 = evalDY(0)
    const d2x0 = evalD2X(0)
    const d2y0 = evalD2Y(0)
    return {
      progress: 0,
      velocity: dy0 / dx0,
      acceleration: (d2y0 * dx0 - dy0 * d2x0) / (dx0 * dx0 * dx0),
    }
  }
  if (t >= 1) {
    const dx1 = Math.max(1e-4, evalDX(1))
    const dy1 = evalDY(1)
    const d2x1 = evalD2X(1)
    const d2y1 = evalD2Y(1)
    return {
      progress: 1,
      velocity: dy1 / dx1,
      acceleration: (d2y1 * dx1 - dy1 * d2x1) / (dx1 * dx1 * dx1),
    }
  }

  let lo = 0
  let hi = 1
  let s = t
  for (let i = 0; i < 8; i++) {
    const xErr = evalX(s) - t
    if (Math.abs(xErr) < 1e-7) break
    if (xErr < 0) lo = s
    else hi = s
    const dx = evalDX(s)
    if (Math.abs(dx) > 1e-6) {
      const next = s - xErr / dx
      s = next > lo && next < hi ? next : (lo + hi) * 0.5
    } else {
      s = (lo + hi) * 0.5
    }
  }

  const dx = Math.max(1e-4, evalDX(s))
  const dy = evalDY(s)
  const d2x = evalD2X(s)
  const d2y = evalD2Y(s)
  return {
    progress: Math.max(0, Math.min(1, evalY(s))),
    velocity: dy / dx,
    acceleration: (d2y * dx - dy * d2x) / (dx * dx * dx),
  }
}

/** DSH 移动缓动：精确 cubic-bezier(0.2, 0, 0.2, 1) */
export function easeDshMove(t: number): number {
  return sampleCubicBezier(t).progress
}

export interface CursorPhysicsState {
  /** 摆尾偏角（度，软限幅 ±16°） */
  angle: number
  /** 角速度（度/秒） */
  spin: number
  /** 沿 45° 对称轴的微拉伸比例（约 ±0.065） */
  axial: number
}

/**
 * 单步物理积分：根据垂直于 45° 对称轴的速度/加速度驱动非线性回正摆尾，
 * 并沿 45° 轴根据速度做轻微 tanh 挤压/拉伸。
 */
export function stepCursorPhysics(
  state: CursorPhysicsState,
  vx: number,
  vy: number,
  ax: number,
  ay: number,
  dtSec: number
): CursorPhysicsState {
  const dt = Math.max(0.001, Math.min(0.05, Number.isFinite(dtSec) ? dtSec : 0.016))
  const invSqrt2 = Math.SQRT1_2
  const vParallel = (vx + vy) * invSqrt2
  const vPerp = (-vx + vy) * invSqrt2
  const aPerp = (-ax + ay) * invSqrt2

  const stiffness = 220
  const nonlinear = 0.008
  const damping = 26
  const driveTorque = -(vPerp * 1.15 + aPerp * 0.045)
  const restoreTorque = -stiffness * state.angle * (1 + nonlinear * state.angle * state.angle)
  const angularAcc = driveTorque + restoreTorque - damping * state.spin

  let nextSpin = state.spin + angularAcc * dt
  let nextAngle = state.angle + nextSpin * dt
  if (nextAngle > 16) {
    nextAngle = 16
    if (nextSpin > 0) nextSpin = 0
  } else if (nextAngle < -16) {
    nextAngle = -16
    if (nextSpin < 0) nextSpin = 0
  }

  const targetAxial = 0.065 * Math.tanh(vParallel / 1400)
  const nextAxial = state.axial + (targetAxial - state.axial) * Math.min(1, dt * 22)

  return {
    angle: Math.abs(nextAngle) < 1e-4 && Math.abs(nextSpin) < 1e-3 ? 0 : nextAngle,
    spin: Math.abs(nextSpin) < 1e-3 && Math.abs(nextAngle) < 1e-4 ? 0 : nextSpin,
    axial: Math.abs(nextAxial) < 1e-4 ? 0 : nextAxial,
  }
}

export function evalQuadraticBezier(
  p0: CuaCursorPoint,
  p1: CuaCursorPoint,
  p2: CuaCursorPoint,
  t: number
): CuaCursorPoint {
  const u = 1 - t
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  }
}

/**
 * DSH 开方距离时长公式：
 * - 距离 < 0.5px 或 idle 动作瞬移（0ms）
 * - 普通移动：Math.round(400 * Math.min(1.65, Math.max(0.4, 0.45 + 0.55 * Math.sqrt(d / 320)))) → 160ms–660ms
 */
export function computeCursorDurationMs(
  distancePx: number,
  action: CuaCursorAction,
  overrideMs?: number
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return Math.max(0, Math.min(800, Math.round(overrideMs)))
  }
  if (action === 'idle') return 0
  const safeDist = Math.max(0, Number.isFinite(distancePx) ? distancePx : 0)
  if (safeDist < 0.5) return 0
  return Math.round(400 * Math.min(1.65, Math.max(0.4, 0.45 + 0.55 * Math.sqrt(safeDist / 320))))
}

export function computeCursorPressSyncMs(action: CuaCursorAction): number {
  if (action === 'click' || action === 'right_click') {
    return CURSOR_PRESS_DOWN_MS
  }
  if (action === 'double_click') {
    return CURSOR_PRESS_DOWN_MS + CURSOR_DOUBLE_LIFT_MS + CURSOR_DOUBLE_SECOND_DOWN_MS
  }
  return 0
}

export function computeCursorSyncWaitMs(
  plan: Pick<CuaCursorMotionPlan, 'action' | 'durationMs' | 'pressSyncMs' | 'dragHoldMs'>
): number {
  const moveMs = Math.max(0, plan.durationMs)
  if (plan.action === 'drag') {
    return Math.ceil(moveMs + Math.max(0, plan.dragHoldMs))
  }
  return Math.ceil(moveMs + Math.max(0, plan.pressSyncMs))
}

export function computeQuadraticControlPoint(
  from: CuaCursorPoint,
  to: CuaCursorPoint,
  _isDrag = false
): CuaCursorPoint {
  return {
    x: (from.x + to.x) / 2,
    y: (from.y + to.y) / 2,
  }
}

export function computeCursorScrollOffset(
  _scrollDirection?: CuaOverlayScrollDirection
): CuaCursorPoint {
  // 滚动不再向右下角偏移，光标始终直达真实目标点（波流显示期间暂隐避让）
  return { x: 0, y: 0 }
}

export function planCursorMotion(
  options: CuaCursorMoveOptions,
  prevState: CuaCursorState | null | undefined,
  targetDisplay?: { id?: number; bounds?: { x: number; y: number; width: number; height: number } },
  now = Date.now(),
  keepAlive = false
): CuaCursorMotionPlan | null {
  if (!isFiniteNum(options.x) || !isFiniteNum(options.y)) return null
  const to: CuaCursorPoint = { x: Math.round(options.x), y: Math.round(options.y) }
  const action = normalizeCursorAction(options.action)
  const color = normalizeColor(options.color)
  const isDrag = action === 'drag'
  const scrollDirection = normalizeScrollDirection(options.scrollDirection)

  const hasExplicitFrom = isFiniteNum(options.fromX) && isFiniteNum(options.fromY)
  let from: CuaCursorPoint
  let entryMode: CuaCursorMotionPlan['entryMode'] = 'appear'

  if (hasExplicitFrom) {
    from = { x: Math.round(options.fromX!), y: Math.round(options.fromY!) }
    entryMode = 'continuous'
  } else if (prevState && isFiniteNum(prevState.x) && isFiniteNum(prevState.y)) {
    const isCrossDisplay =
      targetDisplay?.id !== undefined &&
      prevState.displayId !== undefined &&
      prevState.displayId !== targetDisplay.id
    // 非持续动作常驻 30s + 1.0s 淡出，淡出中途仍视为存活可无缝续接
    const isStale = !keepAlive && now - prevState.updatedAt > CURSOR_IDLE_HIDE_MS + CURSOR_IDLE_FADE_MS
    if (isCrossDisplay) {
      from = { x: to.x, y: to.y }
      entryMode = 'cross_display'
    } else if (isStale) {
      from = { x: to.x, y: to.y }
      entryMode = 'appear'
    } else {
      from = { x: Math.round(prevState.x), y: Math.round(prevState.y) }
      entryMode = 'continuous'
    }
  } else {
    from = { x: to.x, y: to.y }
    entryMode = 'appear'
  }

  const distancePx = Math.hypot(to.x - from.x, to.y - from.y)
  const durationMs =
    entryMode === 'continuous'
      ? computeCursorDurationMs(distancePx, action, options.durationMs)
      : typeof options.durationMs === 'number' && Number.isFinite(options.durationMs)
        ? Math.max(0, Math.min(800, Math.round(options.durationMs)))
        : 0
  const pressSyncMs = computeCursorPressSyncMs(action)
  const dragHoldMs = isDrag ? CURSOR_DRAG_HOLD_MS : 0
  const scrollRevealMs = action === 'scroll' ? CURSOR_SCROLL_REVEAL_FALLBACK_MS : undefined
  const control = computeQuadraticControlPoint(from, to, isDrag)

  return {
    from,
    control,
    to,
    action,
    color,
    durationMs,
    pressSyncMs,
    dragHoldMs,
    ...(scrollRevealMs !== undefined ? { scrollRevealMs } : {}),
    distancePx,
    entryMode,
    isDrag,
    ...(scrollDirection ? { scrollDirection } : {}),
  }
}

export function offsetCursorPlanForDisplay(
  plan: CuaCursorMotionPlan,
  originX: number,
  originY: number
): CuaCursorMotionPlan {
  const dx = isFiniteNum(originX) ? originX : 0
  const dy = isFiniteNum(originY) ? originY : 0
  return {
    ...plan,
    from: { x: plan.from.x - dx, y: plan.from.y - dy },
    control: { x: plan.control.x - dx, y: plan.control.y - dy },
    to: { x: plan.to.x - dx, y: plan.to.y - dy },
  }
}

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

export const DEFAULT_OPERATING_IDENTITY_TEXT = '旗鱼正在操作计算机'
export const DEFAULT_WAITING_IDENTITY_TEXT = '旗鱼等待你的操作'
export const DEFAULT_STOPPED_IDENTITY_TEXT = '旗鱼已停止操作'
export const DEFAULT_FINISHED_IDENTITY_TEXT = '旗鱼操作已完成'

export const BANNER_WIN_WIDTH = 720
export const BANNER_IDENTITY_HEIGHT = 20
export const BANNER_IDENTITY_GAP = 8
export const BANNER_WIN_HEIGHT = 176
export const BANNER_ASK_WIN_HEIGHT = 488
export const BANNER_TOP_EDGE_MARGIN = 6
export const BANNER_PILL_MAX_WIDTH = 460
export const BANNER_PILL_HORIZONTAL_MARGIN = 12
export const BANNER_PILL_HEIGHT = 48
export const BANNER_PILL_TOP_PADDING = 16
export const BANNER_ASK_CARD_MAX_WIDTH = 460
export const BANNER_ASK_CARD_GAP = 10
// 保留旧常量导出以防外部引用（顶部定位模式下实际使用 BANNER_PILL_TOP_PADDING）
export const BANNER_PILL_BOTTOM_PADDING = BANNER_PILL_TOP_PADDING

/**
 * Windows 下对 transparent: true 窗口调用 BrowserWindow.setOpacity() 会触发
 * Win32 SetLayeredWindowAttributes(LWA_ALPHA)，在禁用硬件加速/软件渲染（如开发态 review
 * 或软件 GPU 回退）时与 Chromium UpdateLayeredWindow 冲突，导致整个透明窗口渲染为 0 像素。
 * 因此在 Windows 上改为窗内 CSS opacity + hide/showInactive，绝不触碰原生 setOpacity。
 */
export function shouldAvoidNativeWindowOpacity(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

export function resolveDisplayForBounds<T extends CuaDisplayInfo>(
  bounds: { x: number; y: number; width: number; height: number } | null | undefined,
  displays: T[],
  fallback?: T
): T | null {
  if (!displays.length) return fallback ?? null
  if (!bounds) return fallback ?? displays[0]
  const bx1 = bounds.x
  const by1 = bounds.y
  const bx2 = bounds.x + Math.max(0, bounds.width)
  const by2 = bounds.y + Math.max(0, bounds.height)
  const cx = bounds.x + bounds.width / 2
  const cy = bounds.y + bounds.height / 2

  let bestOverlap = 0
  let bestOverlapDisplay: T | null = null
  let nearestDistSq = Number.POSITIVE_INFINITY
  let nearestDisplay: T = displays[0]

  for (const d of displays) {
    const dx1 = d.bounds.x
    const dy1 = d.bounds.y
    const dx2 = d.bounds.x + d.bounds.width
    const dy2 = d.bounds.y + d.bounds.height
    const ow = Math.max(0, Math.min(bx2, dx2) - Math.max(bx1, dx1))
    const oh = Math.max(0, Math.min(by2, dy2) - Math.max(by1, dy1))
    const area = ow * oh
    if (area > bestOverlap) {
      bestOverlap = area
      bestOverlapDisplay = d
    }
    const clampedX = Math.max(dx1, Math.min(dx2, cx))
    const clampedY = Math.max(dy1, Math.min(dy2, cy))
    const distSq = (cx - clampedX) * (cx - clampedX) + (cy - clampedY) * (cy - clampedY)
    if (distSq < nearestDistSq) {
      nearestDistSq = distSq
      nearestDisplay = d
    }
  }

  return bestOverlapDisplay ?? nearestDisplay
}

export function resolveDisplayForPoint<T extends CuaDisplayInfo>(
  point: { x: number; y: number } | null | undefined,
  displays: T[],
  fallback?: T
): T | null {
  if (!point) return fallback ?? displays[0] ?? null
  return resolveDisplayForBounds({ x: point.x, y: point.y, width: 1, height: 1 }, displays, fallback)
}

export function resolveBannerDisplayAndPosition<T extends CuaDisplayInfo>(params: {
  displays: T[]
  activeTargetDisplayId: number | null
  anchorPoint: { x: number; y: number } | null
  customBannerPosition: CuaSavedBannerPosition | null
  cursorPoint?: { x: number; y: number } | null
  fallbackDisplay: T
}): { display: T; savedPosition: CuaSavedBannerPosition | null; clearedStaleCustomPosition: boolean } {
  const { displays, activeTargetDisplayId, anchorPoint, customBannerPosition, cursorPoint, fallbackDisplay } = params
  const pool = displays.length > 0 ? displays : [fallbackDisplay]

  // 1. 用户手动拖放过胶囊：只要该屏仍在连接中，本次会话锁定在用户拖放的屏幕和位置
  if (customBannerPosition) {
    if (customBannerPosition.displayId !== undefined) {
      const matched = pool.find((d) => d.id === customBannerPosition.displayId)
      if (matched) {
        return { display: matched, savedPosition: customBannerPosition, clearedStaleCustomPosition: false }
      }
      // 原拖放屏已拔出，自动清除旧坐标并回退到当前操作屏底部居中
      const fallbackTarget =
        (activeTargetDisplayId !== null ? pool.find((d) => d.id === activeTargetDisplayId) : undefined) ??
        (anchorPoint ? resolveDisplayForPoint(anchorPoint, pool, fallbackDisplay) : null) ??
        (cursorPoint ? resolveDisplayForPoint(cursorPoint, pool, fallbackDisplay) : null) ??
        fallbackDisplay
      return { display: fallbackTarget, savedPosition: null, clearedStaleCustomPosition: true }
    }
    const matchedByPoint = resolveDisplayForPoint(customBannerPosition, pool, fallbackDisplay) ?? fallbackDisplay
    return { display: matchedByPoint, savedPosition: customBannerPosition, clearedStaleCustomPosition: false }
  }

  // 2. 未手动拖放：优先跟随当前操作目标窗口所在屏，其次坐标锚点屏，最后光标屏
  if (activeTargetDisplayId !== null) {
    const targetDisplay = pool.find((d) => d.id === activeTargetDisplayId)
    if (targetDisplay) {
      return { display: targetDisplay, savedPosition: null, clearedStaleCustomPosition: false }
    }
  }
  if (anchorPoint) {
    const anchorDisplay = resolveDisplayForPoint(anchorPoint, pool, fallbackDisplay) ?? fallbackDisplay
    return { display: anchorDisplay, savedPosition: null, clearedStaleCustomPosition: false }
  }
  if (cursorPoint) {
    const cursorDisplay = resolveDisplayForPoint(cursorPoint, pool, fallbackDisplay) ?? fallbackDisplay
    return { display: cursorDisplay, savedPosition: null, clearedStaleCustomPosition: false }
  }
  return { display: fallbackDisplay, savedPosition: null, clearedStaleCustomPosition: false }
}

export function computeBorderAssignments(
  displays: CuaDisplayInfo[],
  primaryDisplayId: number | null,
  active: boolean,
  tone: CuaScreenBorderTone = 'cobalt'
): CuaBorderAssignment[] {
  if (!displays.length) return []
  const resolvedPrimaryId =
    primaryDisplayId !== null && displays.some((d) => d.id === primaryDisplayId)
      ? primaryDisplayId
      : displays[0].id
  return displays.map((d) => ({
    displayId: d.id,
    active,
    intensity: d.id === resolvedPrimaryId ? 'primary' : 'subtle',
    tone,
  }))
}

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
  const y = winBounds.y + BANNER_PILL_TOP_PADDING
  return { x, y, width, height }
}

export function computeBannerAskCardScreenRect(
  winBounds: { x: number; y: number; width: number; height: number },
  cardHeight: number
): { x: number; y: number; width: number; height: number } {
  const pill = computeBannerPillScreenRect(winBounds)
  const width = Math.min(BANNER_ASK_CARD_MAX_WIDTH, Math.max(0, winBounds.width - BANNER_PILL_HORIZONTAL_MARGIN * 2))
  const top = pill.y + pill.height + BANNER_ASK_CARD_GAP
  const maxHeight = Math.max(0, winBounds.y + winBounds.height - top)
  const height = Math.min(maxHeight, Math.max(0, cardHeight))
  const x = winBounds.x + (winBounds.width - width) / 2
  return { x, y: top, width, height }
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
  const maxY = workArea.y + Math.max(0, workArea.height - height)
  if (savedPosition && Number.isFinite(savedPosition.x) && Number.isFinite(savedPosition.y)) {
    const clampedX = Math.max(
      workArea.x,
      Math.min(workArea.x + workArea.width - width, Math.round(savedPosition.x))
    )
    // 顶部锚定：展开 ask_user 卡片时保持胶囊顶边不动、向下扩展（仅在贴近屏幕底边时自动向上钳制保底）
    const clampedY = Math.max(workArea.y, Math.min(maxY, Math.round(savedPosition.y)))
    return { x: clampedX, y: clampedY, width, height }
  }
  const x = Math.round(workArea.x + (workArea.width - width) / 2)
  const y = Math.max(workArea.y, Math.min(maxY, Math.round(workArea.y + BANNER_TOP_EDGE_MARGIN)))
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
  #screen-border {
    position: fixed;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
    opacity: 0;
    transition: opacity 1000ms ease-out;
    --fx-base-a: rgba(42, 102, 217, 0.34);
    --fx-mid-a: rgba(64, 130, 237, 0.50);
    --fx-accent-a: rgba(107, 169, 250, 0.72);
    --fx-sheen-tl: rgba(107, 169, 250, 0.24);
    --fx-sheen-br: rgba(64, 130, 237, 0.20);
  }
  #screen-border.active {
    opacity: 1;
    transition: opacity 140ms ease-out;
  }
  #screen-border[data-tone="accent"] {
    --fx-base-a: rgba(217, 95, 20, 0.34);
    --fx-mid-a: rgba(249, 115, 22, 0.50);
    --fx-accent-a: rgba(253, 186, 116, 0.74);
    --fx-sheen-tl: rgba(253, 186, 116, 0.24);
    --fx-sheen-br: rgba(249, 115, 22, 0.20);
  }
  #screen-border[data-tone="green"] {
    --fx-base-a: rgba(22, 163, 74, 0.32);
    --fx-mid-a: rgba(34, 197, 94, 0.48);
    --fx-accent-a: rgba(134, 239, 172, 0.72);
    --fx-sheen-tl: rgba(134, 239, 172, 0.22);
    --fx-sheen-br: rgba(34, 197, 94, 0.18);
  }
  #screen-border[data-tone="red"] {
    --fx-base-a: rgba(220, 38, 38, 0.36);
    --fx-mid-a: rgba(239, 68, 68, 0.52);
    --fx-accent-a: rgba(252, 165, 165, 0.76);
    --fx-sheen-tl: rgba(252, 165, 165, 0.24);
    --fx-sheen-br: rgba(239, 68, 68, 0.20);
  }
  #screen-border-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    pointer-events: none;
  }
  #screen-border.css-fallback #screen-border-canvas {
    display: none;
  }
  .border-fallback-bloom,
  .border-fallback-sheen,
  .border-fallback-rim {
    display: none;
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  #screen-border.css-fallback .border-fallback-bloom,
  #screen-border.css-fallback .border-fallback-sheen,
  #screen-border.css-fallback .border-fallback-rim {
    display: block;
  }
  .border-fallback-bloom {
    box-shadow:
      inset 0 0 18px 2px var(--fx-mid-a),
      inset 0 0 48px 6px var(--fx-base-a),
      inset 0 0 92px 8px var(--fx-base-a);
  }
  .border-fallback-sheen {
    background:
      radial-gradient(ellipse 46% 32% at 14% 0%, var(--fx-sheen-tl) 0%, transparent 70%),
      radial-gradient(ellipse 46% 32% at 86% 100%, var(--fx-sheen-br) 0%, transparent 70%);
  }
  .border-fallback-rim {
    box-shadow: inset 0 0 6px 1px var(--fx-accent-a);
  }
  #screen-border.css-fallback[data-intensity="subtle"] .border-fallback-bloom {
    opacity: 0.35;
  }
  #screen-border.css-fallback[data-intensity="subtle"] .border-fallback-sheen {
    display: none;
  }
  #screen-border.css-fallback[data-intensity="subtle"] .border-fallback-rim {
    opacity: 0.3;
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
  #annotations-layer, #labels {
    opacity: 1;
    transition: opacity 360ms ease;
  }
  #annotations-layer.fading, #labels.fading {
    opacity: 0;
  }
  #cursor-layer {
    opacity: 1;
    transition: none;
  }
  #cursor-layer.cursor-fading {
    opacity: 0;
    transition: opacity ${CURSOR_IDLE_FADE_MS}ms ease;
  }
  #cursor-pointer {
    opacity: 1;
    transition: opacity ${CURSOR_SCROLL_REVEAL_FADE_MS}ms ease;
  }
  #cursor-pointer.scroll-hidden {
    opacity: 0;
    transition: opacity ${CURSOR_SCROLL_HIDE_FADE_MS}ms ease;
  }
  @keyframes cursorAuraBreath {
    0%, 100% { transform: scale(0.965); opacity: 0.38; }
    50% { transform: scale(1.035); opacity: 0.42; }
  }
  @keyframes cursorHoverBreath {
    0%, 100% { transform: scale(0.92); opacity: 0.62; }
    50% { transform: scale(1.14); opacity: 0.26; }
  }
  .cursor-aura {
    transform-box: fill-box;
    transform-origin: center;
    opacity: 0.4;
    animation: cursorAuraBreath ${CURSOR_AURA_BREATH_MS}ms ease-in-out infinite;
  }
  .cursor-hover-ring {
    transform-box: fill-box;
    transform-origin: center;
    animation: cursorHoverBreath 1.5s ease-in-out infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse, .aim-ring, .scroll-chevron, .cursor-hover-ring, .cursor-aura {
      animation: none;
    }
    #screen-border, #screen-border.active, #cursor-pointer, #cursor-pointer.scroll-hidden, #cursor-layer.cursor-fading {
      transition: none;
    }
    .cursor-aura {
      opacity: 0.38;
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
    <div id="screen-border" data-intensity="primary" data-tone="cobalt" aria-hidden="true">
      <canvas id="screen-border-canvas"></canvas>
      <div class="border-fallback-bloom"></div>
      <div class="border-fallback-sheen"></div>
      <div class="border-fallback-rim"></div>
    </div>
    <svg id="canvas" xmlns="http://www.w3.org/2000/svg">
      <defs id="cursor-defs">
        <filter id="cursor-drop-shadow" x="-60%" y="-60%" width="240%" height="240%">
          <feDropShadow dx="0" dy="0.6" stdDeviation="1.5" flood-color="rgb(5, 14, 35)" flood-opacity="0.16" />
        </filter>
        <linearGradient id="cursor-cobalt-grad" x1="0" y1="0" x2="19.5" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#2855a1" />
          <stop offset="60%" stop-color="#3972cb" />
          <stop offset="100%" stop-color="#6096e4" />
        </linearGradient>
        <radialGradient id="cursor-aura-grad" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#6096e4" stop-opacity="0.42" />
          <stop offset="52%" stop-color="#3972cb" stop-opacity="0.18" />
          <stop offset="100%" stop-color="#2855a1" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="cursor-ripple-fill-grad" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#6096e4" stop-opacity="0.22" />
          <stop offset="68%" stop-color="#3972cb" stop-opacity="0.10" />
          <stop offset="100%" stop-color="#2855a1" stop-opacity="0" />
        </radialGradient>
        <linearGradient id="cursor-sheen-grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
          <stop offset="44%" stop-color="#ffffff" stop-opacity="0.5" />
          <stop offset="56%" stop-color="#f0f6ff" stop-opacity="0.62" />
          <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
        </linearGradient>
        <clipPath id="cursor-body-clip">
          <path d="M 0 0 C 2.2 5.2, 5.0 12.0, 7.6 18.2 C 8.2 19.5, 9.8 19.6, 10.5 18.3 C 11.1 17.1, 11.3 13.1, 12.2 12.2 C 13.1 11.3, 17.1 11.1, 18.3 10.5 C 19.6 9.8, 19.5 8.2, 18.2 7.6 C 12.0 5.0, 5.2 2.2, 0 0 Z" />
        </clipPath>
      </defs>
      <defs id="canvas-defs"></defs>
      <g id="annotations-layer"></g>
      <g id="cursor-layer" aria-hidden="true"></g>
    </svg>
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
  const screenBorderEl = document.getElementById('screen-border');
  const svg = document.getElementById('canvas');
  const canvasDefs = document.getElementById('canvas-defs');
  const annotationsLayer = document.getElementById('annotations-layer');
  const cursorLayer = document.getElementById('cursor-layer');
  const labelsEl = document.getElementById('labels');
  const bannerEl = document.getElementById('banner');
  const bannerTextEl = document.getElementById('banner-text');
  const bannerDotEl = bannerEl.querySelector('.dot');

  // DSH 45° 对称圆角水滴箭头（无尾柄、热点严格在 (0, 0)、视觉尺寸约 21–22px）
  const CURSOR_ARROW_PATH = 'M 0 0 C 2.2 5.2, 5.0 12.0, 7.6 18.2 C 8.2 19.5, 9.8 19.6, 10.5 18.3 C 11.1 17.1, 11.3 13.1, 12.2 12.2 C 13.1 11.3, 17.1 11.1, 18.3 10.5 C 19.6 9.8, 19.5 8.2, 18.2 7.6 C 12.0 5.0, 5.2 2.2, 0 0 Z';
  const INV_SQRT2 = Math.SQRT1_2;
  let cursorAnimRaf = null;
  let cursorSettleRaf = null;
  let cursorPressRaf = null;
  let cursorSheenRaf = null;
  let cursorRippleRaf = null;
  let cursorReducedTetherTimer = null;
  let cursorScrollRevealTimer = null;
  let cursorCurrentPos = null;
  let cursorPhysics = { angle: 0, spin: 0, axial: 0 };
  let cursorActiveRipples = [];
  let cursorElements = null;
  let cursorSeq = 0;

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

  function clearCursorTimers() {
    if (cursorReducedTetherTimer) { clearTimeout(cursorReducedTetherTimer); cursorReducedTetherTimer = null; }
    if (cursorScrollRevealTimer) { clearTimeout(cursorScrollRevealTimer); cursorScrollRevealTimer = null; }
  }

  function stopCursorMotionLoops() {
    if (cursorAnimRaf !== null) { cancelAnimationFrame(cursorAnimRaf); cursorAnimRaf = null; }
    if (cursorSettleRaf !== null) { cancelAnimationFrame(cursorSettleRaf); cursorSettleRaf = null; }
    if (cursorPressRaf !== null) { cancelAnimationFrame(cursorPressRaf); cursorPressRaf = null; }
  }

  function stopAllCursorLoops() {
    stopCursorMotionLoops();
    if (cursorSheenRaf !== null) { cancelAnimationFrame(cursorSheenRaf); cursorSheenRaf = null; }
    if (cursorRippleRaf !== null) { cancelAnimationFrame(cursorRippleRaf); cursorRippleRaf = null; }
    cursorActiveRipples = [];
  }

  function ensureCursorElements() {
    if (cursorElements) return cursorElements;
    while (cursorLayer.firstChild) cursorLayer.removeChild(cursorLayer.firstChild);
    const tetherGroup = el('g', { id: 'cursor-tether-group' });
    const rippleGroup = el('g', { id: 'cursor-ripple-group' });
    const hoverGroup = el('g', { id: 'cursor-hover-group' });
    const pointerGroup = el('g', { id: 'cursor-pointer' });
    const aura = el('circle', {
      cx: 9.6, cy: 9.6, r: 17.5,
      fill: 'url(#cursor-aura-grad)',
      class: 'cursor-aura'
    });
    const pointerPress = el('g', { id: 'cursor-pointer-press' });
    const pointerPhysics = el('g', {
      id: 'cursor-pointer-physics',
      filter: 'url(#cursor-drop-shadow)'
    });
    const arrowBody = el('path', {
      id: 'cursor-body',
      d: CURSOR_ARROW_PATH,
      fill: 'url(#cursor-cobalt-grad)',
      stroke: '#f0f6ff',
      'stroke-width': 2.8,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      style: 'paint-order: stroke;'
    });
    const sheenWrap = el('g', { 'clip-path': 'url(#cursor-body-clip)' });
    const sheenRect = el('rect', {
      id: 'cursor-sheen',
      x: -24, y: -24, width: 18, height: 54,
      fill: 'url(#cursor-sheen-grad)',
      opacity: 0,
      transform: 'rotate(-45 0 0)'
    });
    sheenWrap.appendChild(sheenRect);

    pointerPhysics.appendChild(arrowBody);
    pointerPhysics.appendChild(sheenWrap);
    pointerPress.appendChild(pointerPhysics);
    pointerGroup.appendChild(aura);
    pointerGroup.appendChild(pointerPress);

    cursorLayer.appendChild(tetherGroup);
    cursorLayer.appendChild(rippleGroup);
    cursorLayer.appendChild(hoverGroup);
    cursorLayer.appendChild(pointerGroup);

    cursorElements = {
      tetherGroup,
      rippleGroup,
      hoverGroup,
      pointerGroup,
      pointerPress,
      pointerPhysics,
      aura,
      arrowBody,
      sheenRect
    };
    return cursorElements;
  }

  function applyCursorPressTransform(els, scale, offsetPx) {
    const d = offsetPx * INV_SQRT2;
    if (Math.abs(scale - 1) < 1e-4 && Math.abs(d) < 1e-4) {
      els.pointerPress.removeAttribute('transform');
    } else {
      els.pointerPress.setAttribute(
        'transform',
        'translate(' + d.toFixed(2) + ' ' + d.toFixed(2) + ') scale(' + scale.toFixed(4) + ')'
      );
    }
  }

  function applyCursorPhysicsTransform(els, phys) {
    const hasAngle = Math.abs(phys.angle) > 0.01;
    const hasAxial = Math.abs(phys.axial) > 0.0005;
    if (!hasAngle && !hasAxial) {
      els.pointerPhysics.removeAttribute('transform');
      return;
    }
    const sx = 1 + phys.axial;
    const sy = 1 - phys.axial * 0.45;
    els.pointerPhysics.setAttribute(
      'transform',
      'rotate(' + phys.angle.toFixed(2) + ') rotate(45) scale(' + sx.toFixed(4) + ' ' + sy.toFixed(4) + ') rotate(-45)'
    );
  }

  function sampleCubicBezier(t) {
    const x1 = 0.2, y1 = 0, x2 = 0.2, y2 = 1;
    const cx = 3 * x1;
    const bx = 3 * (x2 - x1) - cx;
    const ax = 1 - cx - bx;
    const cy = 3 * y1;
    const by = 3 * (y2 - y1) - cy;
    const ay = 1 - cy - by;
    const evalX = (s) => ((ax * s + bx) * s + cx) * s;
    const evalY = (s) => ((ay * s + by) * s + cy) * s;
    const evalDX = (s) => (3 * ax * s + 2 * bx) * s + cx;
    const evalDY = (s) => (3 * ay * s + 2 * by) * s + cy;
    const evalD2X = (s) => 6 * ax * s + 2 * bx;
    const evalD2Y = (s) => 6 * ay * s + 2 * by;

    if (t <= 0) {
      const dx0 = Math.max(1e-4, evalDX(0));
      const dy0 = evalDY(0);
      return { progress: 0, velocity: dy0 / dx0, acceleration: (evalD2Y(0) * dx0 - dy0 * evalD2X(0)) / (dx0 * dx0 * dx0) };
    }
    if (t >= 1) {
      const dx1 = Math.max(1e-4, evalDX(1));
      const dy1 = evalDY(1);
      return { progress: 1, velocity: dy1 / dx1, acceleration: (evalD2Y(1) * dx1 - dy1 * evalD2X(1)) / (dx1 * dx1 * dx1) };
    }
    let lo = 0, hi = 1, s = t;
    for (let i = 0; i < 8; i++) {
      const err = evalX(s) - t;
      if (Math.abs(err) < 1e-7) break;
      if (err < 0) lo = s; else hi = s;
      const dx = evalDX(s);
      if (Math.abs(dx) > 1e-6) {
        const next = s - err / dx;
        s = (next > lo && next < hi) ? next : (lo + hi) * 0.5;
      } else {
        s = (lo + hi) * 0.5;
      }
    }
    const dx = Math.max(1e-4, evalDX(s));
    const dy = evalDY(s);
    const d2x = evalD2X(s);
    const d2y = evalD2Y(s);
    return {
      progress: Math.max(0, Math.min(1, evalY(s))),
      velocity: dy / dx,
      acceleration: (d2y * dx - dy * d2x) / (dx * dx * dx)
    };
  }

  function stepPhysics(vx, vy, ax, ay, dtSec) {
    const dt = Math.max(0.001, Math.min(0.05, dtSec));
    const vParallel = (vx + vy) * INV_SQRT2;
    const vPerp = (-vx + vy) * INV_SQRT2;
    const aPerp = (-ax + ay) * INV_SQRT2;

    const stiffness = 220;
    const nonlinear = 0.008;
    const damping = 26;
    const driveTorque = -(vPerp * 1.15 + aPerp * 0.045);
    const restoreTorque = -stiffness * cursorPhysics.angle * (1 + nonlinear * cursorPhysics.angle * cursorPhysics.angle);
    const angularAcc = driveTorque + restoreTorque - damping * cursorPhysics.spin;

    let nextSpin = cursorPhysics.spin + angularAcc * dt;
    let nextAngle = cursorPhysics.angle + nextSpin * dt;
    if (nextAngle > 16) { nextAngle = 16; if (nextSpin > 0) nextSpin = 0; }
    else if (nextAngle < -16) { nextAngle = -16; if (nextSpin < 0) nextSpin = 0; }

    const targetAxial = 0.065 * Math.tanh(vParallel / 1400);
    const nextAxial = cursorPhysics.axial + (targetAxial - cursorPhysics.axial) * Math.min(1, dt * 22);
    cursorPhysics = {
      angle: (Math.abs(nextAngle) < 1e-4 && Math.abs(nextSpin) < 1e-3) ? 0 : nextAngle,
      spin: (Math.abs(nextSpin) < 1e-3 && Math.abs(nextAngle) < 1e-4) ? 0 : nextSpin,
      axial: Math.abs(nextAxial) < 1e-4 ? 0 : nextAxial
    };
  }

  function startPhysicsSettle(els, seq) {
    if (cursorSettleRaf !== null) { cancelAnimationFrame(cursorSettleRaf); cursorSettleRaf = null; }
    if (Math.abs(cursorPhysics.angle) < 0.04 && Math.abs(cursorPhysics.spin) < 0.4 && Math.abs(cursorPhysics.axial) < 0.001) {
      cursorPhysics = { angle: 0, spin: 0, axial: 0 };
      applyCursorPhysicsTransform(els, cursorPhysics);
      return;
    }
    let lastTs = performance.now();
    const tick = (now) => {
      if (seq !== cursorSeq) { cursorSettleRaf = null; return; }
      const dt = (now - lastTs) / 1000;
      lastTs = now;
      stepPhysics(0, 0, 0, 0, dt);
      applyCursorPhysicsTransform(els, cursorPhysics);
      if (Math.abs(cursorPhysics.angle) < 0.04 && Math.abs(cursorPhysics.spin) < 0.4 && Math.abs(cursorPhysics.axial) < 0.001) {
        cursorPhysics = { angle: 0, spin: 0, axial: 0 };
        applyCursorPhysicsTransform(els, cursorPhysics);
        cursorSettleRaf = null;
        return;
      }
      cursorSettleRaf = requestAnimationFrame(tick);
    };
    cursorSettleRaf = requestAnimationFrame(tick);
  }

  function runRippleLoop(now) {
    const remaining = [];
    for (const item of cursorActiveRipples) {
      const u = Math.min(1, (now - item.startTs) / item.durationMs);
      if (item.kind === 'drag_halo') {
        const ease = 1 - Math.pow(1 - u, 2.4);
        const r = 4 + 13 * ease;
        const op = Math.sin(Math.PI * Math.min(1, u * 1.05)) * 0.72 * (1 - u * 0.45);
        item.ring.setAttribute('r', r.toFixed(2));
        item.ring.setAttribute('opacity', Math.max(0, op).toFixed(3));
      } else {
        const exp = 1 - Math.pow(1 - u, 3.2);
        const r = (3 + 18 * exp) * item.scale;
        const fade = Math.max(0, 1 - u);
        item.fillCircle.setAttribute('r', r.toFixed(2));
        item.fillCircle.setAttribute('opacity', (fade * fade * 0.88).toFixed(3));
        item.outerRing.setAttribute('r', r.toFixed(2));
        item.outerRing.setAttribute('stroke-width', (3.4 - 1.8 * u).toFixed(2));
        item.outerRing.setAttribute('opacity', (Math.pow(fade, 1.45) * 0.72).toFixed(3));
        item.innerRing.setAttribute('r', (r * 0.86).toFixed(2));
        item.innerRing.setAttribute('stroke-width', (1.5 - 0.8 * u).toFixed(2));
        item.innerRing.setAttribute('opacity', (Math.pow(fade, 1.25) * 0.95).toFixed(3));
      }
      if (u < 1) {
        remaining.push(item);
      } else if (item.group.parentNode) {
        item.group.parentNode.removeChild(item.group);
      }
    }
    cursorActiveRipples = remaining;
    if (cursorActiveRipples.length > 0) {
      cursorRippleRaf = requestAnimationFrame(runRippleLoop);
    } else {
      cursorRippleRaf = null;
    }
  }

  function spawnThreeLayerRipple(els, x, y, scaleFactor, isRightClick) {
    const scale = typeof scaleFactor === 'number' ? scaleFactor : 1;
    const g = el('g', {});
    const fillCircle = el('circle', {
      cx: x, cy: y, r: (3 * scale).toFixed(2),
      fill: 'url(#cursor-ripple-fill-grad)',
      opacity: 0.88
    });
    const outerRing = el('circle', {
      cx: x, cy: y, r: (3 * scale).toFixed(2),
      fill: 'none',
      stroke: 'rgba(96, 150, 228, 0.56)',
      'stroke-width': 3.4,
      opacity: 0.72
    });
    const innerRing = el('circle', {
      cx: x, cy: y, r: (2.6 * scale).toFixed(2),
      fill: 'none',
      stroke: 'rgba(57, 114, 203, 0.92)',
      'stroke-width': 1.5,
      ...(isRightClick ? { 'stroke-dasharray': '4 3' } : {}),
      opacity: 0.95
    });
    g.appendChild(fillCircle);
    g.appendChild(outerRing);
    g.appendChild(innerRing);
    els.rippleGroup.appendChild(g);
    cursorActiveRipples.push({
      kind: 'ripple',
      group: g,
      fillCircle,
      outerRing,
      innerRing,
      scale,
      startTs: performance.now(),
      durationMs: ${CURSOR_RIPPLE_DURATION_MS}
    });
    if (cursorRippleRaf === null) {
      cursorRippleRaf = requestAnimationFrame(runRippleLoop);
    }
  }

  function spawnDragHoldHalo(els, x, y, durationMs) {
    const g = el('g', {});
    const ring = el('circle', {
      cx: x, cy: y, r: 4,
      fill: 'none',
      stroke: 'rgba(106, 163, 233, 0.78)',
      'stroke-width': 1.8,
      opacity: 0.72
    });
    g.appendChild(ring);
    els.rippleGroup.appendChild(g);
    cursorActiveRipples.push({
      kind: 'drag_halo',
      group: g,
      ring,
      startTs: performance.now(),
      durationMs: Math.max(120, durationMs)
    });
    if (cursorRippleRaf === null) {
      cursorRippleRaf = requestAnimationFrame(runRippleLoop);
    }
  }

  function triggerCursorSheen(els) {
    if (cursorSheenRaf !== null) { cancelAnimationFrame(cursorSheenRaf); cursorSheenRaf = null; }
    const startTs = performance.now();
    const durationMs = 340;
    const tick = (now) => {
      const u = Math.min(1, (now - startTs) / durationMs);
      const pos = -20 + 42 * u;
      els.sheenRect.setAttribute('x', pos.toFixed(1));
      els.sheenRect.setAttribute('opacity', (Math.sin(Math.PI * u) * 0.85).toFixed(3));
      if (u < 1) {
        cursorSheenRaf = requestAnimationFrame(tick);
      } else {
        els.sheenRect.setAttribute('opacity', '0');
        cursorSheenRaf = null;
      }
    };
    cursorSheenRaf = requestAnimationFrame(tick);
  }

  function easeOutBackOvershoot(u) {
    const c1 = 2.95;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2);
  }

  function runClickPressSequence(els, x, y, action, seq, reducedMotion) {
    if (cursorPressRaf !== null) { cancelAnimationFrame(cursorPressRaf); cursorPressRaf = null; }
    if (reducedMotion) {
      applyCursorPressTransform(els, 1, 0);
      spawnThreeLayerRipple(els, x, y, action === 'double_click' ? 1.25 : 1.0, action === 'right_click');
      return;
    }
    const isDouble = action === 'double_click';
    const isRight = action === 'right_click';
    const tDown1 = ${CURSOR_PRESS_DOWN_MS};
    const tLift = ${CURSOR_DOUBLE_LIFT_MS};
    const tDown2 = ${CURSOR_DOUBLE_SECOND_DOWN_MS};
    const tRel = ${CURSOR_PRESS_RELEASE_MS};
    const pressScale = ${CURSOR_PRESS_SCALE};
    const pressOff = ${CURSOR_PRESS_OFFSET_PX};
    const liftScale = ${CURSOR_DOUBLE_LIFT_SCALE};
    const liftOff = pressOff * ((1 - liftScale) / (1 - pressScale));
    const startTs = performance.now();
    let fired1 = false;
    let fired2 = false;

    const tick = (now) => {
      if (seq !== cursorSeq) { cursorPressRaf = null; return; }
      const elapsed = now - startTs;
      if (!isDouble) {
        if (elapsed < tDown1) {
          const u = elapsed / tDown1;
          const e = 1 - (1 - u) * (1 - u);
          applyCursorPressTransform(els, 1 - (1 - pressScale) * e, pressOff * e);
          cursorPressRaf = requestAnimationFrame(tick);
          return;
        }
        if (!fired1) {
          fired1 = true;
          spawnThreeLayerRipple(els, x, y, 1.0, isRight);
          triggerCursorSheen(els);
        }
        const relElapsed = elapsed - tDown1;
        if (relElapsed < tRel) {
          const u = relElapsed / tRel;
          const eb = easeOutBackOvershoot(u);
          const sc = pressScale + (1 - pressScale) * eb;
          const off = pressOff * Math.max(0, 1 - Math.min(1, u * 1.15));
          applyCursorPressTransform(els, sc, off);
          cursorPressRaf = requestAnimationFrame(tick);
          return;
        }
        applyCursorPressTransform(els, 1, 0);
        cursorPressRaf = null;
        return;
      }

      // double_click: 75ms 下压(1.0x波纹) -> 60ms 半抬起(0.952) -> 58.5ms 二次下压(1.25x波纹) -> 170ms 超调弹回
      if (elapsed < tDown1) {
        const u = elapsed / tDown1;
        const e = 1 - (1 - u) * (1 - u);
        applyCursorPressTransform(els, 1 - (1 - pressScale) * e, pressOff * e);
        cursorPressRaf = requestAnimationFrame(tick);
        return;
      }
      if (!fired1) {
        fired1 = true;
        spawnThreeLayerRipple(els, x, y, 1.0, false);
        triggerCursorSheen(els);
      }
      if (elapsed < tDown1 + tLift) {
        const u = (elapsed - tDown1) / tLift;
        const e = 1 - (1 - u) * (1 - u);
        applyCursorPressTransform(
          els,
          pressScale + (liftScale - pressScale) * e,
          pressOff + (liftOff - pressOff) * e
        );
        cursorPressRaf = requestAnimationFrame(tick);
        return;
      }
      if (elapsed < tDown1 + tLift + tDown2) {
        const u = (elapsed - tDown1 - tLift) / tDown2;
        const e = 1 - (1 - u) * (1 - u);
        applyCursorPressTransform(
          els,
          liftScale + (pressScale - liftScale) * e,
          liftOff + (pressOff - liftOff) * e
        );
        cursorPressRaf = requestAnimationFrame(tick);
        return;
      }
      if (!fired2) {
        fired2 = true;
        spawnThreeLayerRipple(els, x, y, 1.25, false);
        triggerCursorSheen(els);
      }
      const relElapsed = elapsed - (tDown1 + tLift + tDown2);
      if (relElapsed < tRel) {
        const u = relElapsed / tRel;
        const eb = easeOutBackOvershoot(u);
        const sc = pressScale + (1 - pressScale) * eb;
        const off = pressOff * Math.max(0, 1 - Math.min(1, u * 1.15));
        applyCursorPressTransform(els, sc, off);
        cursorPressRaf = requestAnimationFrame(tick);
        return;
      }
      applyCursorPressTransform(els, 1, 0);
      cursorPressRaf = null;
    };
    cursorPressRaf = requestAnimationFrame(tick);
  }

  function runDragReleaseBounce(els, seq, reducedMotion) {
    if (cursorPressRaf !== null) { cancelAnimationFrame(cursorPressRaf); cursorPressRaf = null; }
    if (reducedMotion) {
      applyCursorPressTransform(els, 1, 0);
      return;
    }
    const startTs = performance.now();
    const tRel = ${CURSOR_PRESS_RELEASE_MS};
    const startScale = 0.9;
    const startOff = 0.7;
    const tick = (now) => {
      if (seq !== cursorSeq) { cursorPressRaf = null; return; }
      const u = Math.min(1, (now - startTs) / tRel);
      const eb = easeOutBackOvershoot(u);
      applyCursorPressTransform(
        els,
        startScale + (1 - startScale) * eb,
        startOff * Math.max(0, 1 - Math.min(1, u * 1.15))
      );
      if (u < 1) {
        cursorPressRaf = requestAnimationFrame(tick);
      } else {
        applyCursorPressTransform(els, 1, 0);
        cursorPressRaf = null;
      }
    };
    cursorPressRaf = requestAnimationFrame(tick);
  }

  function clearTether(els) {
    while (els.tetherGroup.firstChild) els.tetherGroup.removeChild(els.tetherGroup.firstChild);
  }

  function clearHoverRing(els) {
    while (els.hoverGroup.firstChild) els.hoverGroup.removeChild(els.hoverGroup.firstChild);
  }

  function scheduleScrollTempHide(els, scrollRevealMs, seq) {
    if (cursorScrollRevealTimer) { clearTimeout(cursorScrollRevealTimer); cursorScrollRevealTimer = null; }
    els.pointerGroup.removeAttribute('opacity');
    els.pointerGroup.classList.add('scroll-hidden');
    const waitMs = Math.max(400, typeof scrollRevealMs === 'number' ? scrollRevealMs : ${CURSOR_SCROLL_REVEAL_FALLBACK_MS});
    cursorScrollRevealTimer = setTimeout(() => {
      if (seq !== cursorSeq) return;
      cursorScrollRevealTimer = null;
      els.pointerGroup.removeAttribute('opacity');
      els.pointerGroup.classList.remove('scroll-hidden');
    }, waitMs);
  }

  window.__cuaCursorReveal = function() {
    if (cursorScrollRevealTimer) { clearTimeout(cursorScrollRevealTimer); cursorScrollRevealTimer = null; }
    if (!cursorElements) return;
    cursorElements.pointerGroup.removeAttribute('opacity');
    cursorElements.pointerGroup.classList.remove('scroll-hidden');
  };

  window.__cuaCursorFade = function() {
    cursorLayer.classList.add('cursor-fading');
  };

  window.__cuaCursorClear = function() {
    cursorSeq += 1;
    stopAllCursorLoops();
    clearCursorTimers();
    cursorCurrentPos = null;
    cursorPhysics = { angle: 0, spin: 0, axial: 0 };
    cursorElements = null;
    cursorLayer.classList.remove('cursor-fading');
    while (cursorLayer.firstChild) cursorLayer.removeChild(cursorLayer.firstChild);
  };

  window.__cuaCursorMove = function(plan) {
    if (!plan || !plan.to || typeof plan.to.x !== 'number' || typeof plan.to.y !== 'number') return;
    cursorSeq += 1;
    const seq = cursorSeq;
    const hadActiveAnim = cursorAnimRaf !== null;
    stopCursorMotionLoops();
    clearCursorTimers();
    // 淡出中途若有新动作，立刻取消淡出、恢复不透明并从当前位置连续滑出
    cursorLayer.classList.remove('cursor-fading');

    const els = ensureCursorElements();
    clearTether(els);
    clearHoverRing(els);
    applyCursorPressTransform(els, 1, 0);

    const action = plan.action || 'move';
    const isDrag = Boolean(plan.isDrag || action === 'drag');
    const isScroll = action === 'scroll';
    const isClick = action === 'click' || action === 'double_click' || action === 'right_click';
    const wasScrollHidden = els.pointerGroup.classList.contains('scroll-hidden');
    const scrollRevealMs = typeof plan.scrollRevealMs === 'number'
      ? plan.scrollRevealMs
      : ${CURSOR_SCROLL_REVEAL_FALLBACK_MS};

    const targetPos = { x: plan.to.x, y: plan.to.y };
    let startPos = (plan.from && typeof plan.from.x === 'number' && typeof plan.from.y === 'number')
      ? { x: plan.from.x, y: plan.from.y }
      : { x: targetPos.x, y: targetPos.y };

    // 快速连续移动时直接从当前插值位置无缝衔接，物理状态 (angle, spin, axial) 自然继承
    if (hadActiveAnim && cursorCurrentPos && plan.entryMode === 'continuous' && !isDrag) {
      startPos = { x: cursorCurrentPos.x, y: cursorCurrentPos.y };
    }

    const dx = targetPos.x - startPos.x;
    const dy = targetPos.y - startPos.y;
    const dist = Math.hypot(dx, dy);

    if (!isScroll || dist >= 0.5) {
      els.pointerGroup.removeAttribute('opacity');
      els.pointerGroup.classList.remove('scroll-hidden');
    }

    const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const durationMs = reducedMotion ? 0 : (typeof plan.durationMs === 'number' ? Math.max(0, plan.durationMs) : 0);
    const dragHoldMs = isDrag && !reducedMotion
      ? (typeof plan.dragHoldMs === 'number' ? Math.max(0, plan.dragHoldMs) : ${CURSOR_DRAG_HOLD_MS})
      : 0;

    const setCursorPos = (pt) => {
      cursorCurrentPos = pt;
      els.pointerGroup.setAttribute('transform', 'translate(' + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1) + ')');
    };

    const onArrival = () => {
      els.pointerGroup.removeAttribute('opacity');
      setCursorPos(targetPos);
      if (isDrag) {
        if (reducedMotion && dist >= 0.5) {
          const staticLine = el('line', {
            x1: startPos.x, y1: startPos.y, x2: targetPos.x, y2: targetPos.y,
            stroke: 'rgba(106, 163, 233, 0.68)',
            'stroke-width': 1.6,
            'stroke-dasharray': '5 4',
            'stroke-linecap': 'round'
          });
          els.tetherGroup.appendChild(staticLine);
          cursorReducedTetherTimer = setTimeout(() => {
            if (seq !== cursorSeq) return;
            clearTether(els);
            cursorReducedTetherTimer = null;
          }, ${CURSOR_DRAG_REDUCED_TETHER_MS});
        } else {
          clearTether(els);
        }
        runDragReleaseBounce(els, seq, reducedMotion);
      } else if (isClick) {
        runClickPressSequence(els, plan.to.x, plan.to.y, action, seq, reducedMotion);
      } else if (action === 'hover') {
        els.hoverGroup.appendChild(el('circle', {
          cx: plan.to.x, cy: plan.to.y, r: 13,
          fill: 'rgba(96, 150, 228, 0.12)',
          stroke: 'rgba(57, 114, 203, 0.65)',
          'stroke-width': 1.5,
          class: 'cursor-hover-ring'
        }));
      } else if (isScroll) {
        scheduleScrollTempHide(els, scrollRevealMs, seq);
      } else if (wasScrollHidden) {
        els.pointerGroup.classList.remove('scroll-hidden');
      }
      if (!reducedMotion) {
        startPhysicsSettle(els, seq);
      } else {
        cursorPhysics = { angle: 0, spin: 0, axial: 0 };
        applyCursorPhysicsTransform(els, cursorPhysics);
      }
    };

    if ((durationMs <= 0 && dragHoldMs <= 0) || (dist < 0.5 && !isDrag)) {
      onArrival();
      return;
    }

    let tetherLine = null;
    if (isDrag) {
      tetherLine = el('line', {
        x1: startPos.x, y1: startPos.y, x2: startPos.x, y2: startPos.y,
        stroke: 'rgba(106, 163, 233, 0.68)',
        'stroke-width': 1.6,
        'stroke-dasharray': '5 4',
        'stroke-linecap': 'round'
      });
      els.tetherGroup.appendChild(tetherLine);
      if (dragHoldMs > 0) {
        spawnDragHoldHalo(els, startPos.x, startPos.y, dragHoldMs + 140);
      }
    }

    const startTime = performance.now();
    let lastFrameTime = startTime;
    const durSec = Math.max(0.016, durationMs / 1000);

    const step = (now) => {
      if (seq !== cursorSeq) return;
      const elapsed = now - startTime;
      const dt = (now - lastFrameTime) / 1000;
      lastFrameTime = now;

      if (isDrag && elapsed < dragHoldMs) {
        const hu = Math.min(1, elapsed / Math.max(1, dragHoldMs));
        const pressE = 1 - Math.pow(1 - hu, 2);
        setCursorPos(startPos);
        applyCursorPressTransform(els, 1 - 0.1 * pressE, 0.7 * pressE);
        stepPhysics(0, 0, 0, 0, dt);
        applyCursorPhysicsTransform(els, cursorPhysics);
        cursorAnimRaf = requestAnimationFrame(step);
        return;
      }

      if (isDrag) {
        applyCursorPressTransform(els, 0.9, 0.7);
      }

      const moveElapsed = elapsed - dragHoldMs;
      const rawT = durationMs > 0 ? Math.min(1, moveElapsed / durationMs) : 1;
      const sample = sampleCubicBezier(rawT);
      const pt = {
        x: startPos.x + dx * sample.progress,
        y: startPos.y + dy * sample.progress
      };
      setCursorPos(pt);

      if (tetherLine) {
        tetherLine.setAttribute('x2', pt.x.toFixed(1));
        tetherLine.setAttribute('y2', pt.y.toFixed(1));
      }

      const vx = (dx * sample.velocity) / durSec;
      const vy = (dy * sample.velocity) / durSec;
      const ax = (dx * sample.acceleration) / (durSec * durSec);
      const ay = (dy * sample.acceleration) / (durSec * durSec);
      stepPhysics(vx, vy, ax, ay, dt);
      applyCursorPhysicsTransform(els, cursorPhysics);

      if (rawT < 1) {
        cursorAnimRaf = requestAnimationFrame(step);
      } else {
        cursorAnimRaf = null;
        onArrival();
      }
    };

    setCursorPos(startPos);
    cursorAnimRaf = requestAnimationFrame(step);
  };

  // 全屏操作边框 WebGL2 Shader 引擎：连续高斯广域羽化（无硬切边界）+ 四象限缓慢游走柔光 + 柔和呼吸感 + 入场脉冲
  const BORDER_TONES = {
    cobalt: {
      base:   [37 / 255, 99 / 255, 235 / 255],
      mid:    [59 / 255, 130 / 255, 246 / 255],
      accent: [125 / 255, 211 / 255, 252 / 255]
    },
    accent: {
      base:   [234 / 255, 88 / 255, 12 / 255],
      mid:    [249 / 255, 115 / 255, 22 / 255],
      accent: [253 / 255, 186 / 255, 116 / 255]
    },
    green: {
      base:   [22 / 255, 163 / 255, 74 / 255],
      mid:    [34 / 255, 197 / 255, 94 / 255],
      accent: [134 / 255, 239 / 255, 172 / 255]
    },
    red: {
      base:   [220 / 255, 38 / 255, 38 / 255],
      mid:    [239 / 255, 68 / 255, 68 / 255],
      accent: [252 / 255, 165 / 255, 165 / 255]
    }
  };

  const BORDER_VERT_SRC = [
    '#version 300 es',
    'void main() {',
    '  float x = gl_VertexID == 1 ? 3.0 : -1.0;',
    '  float y = gl_VertexID == 2 ? 3.0 : -1.0;',
    '  gl_Position = vec4(x, y, 0.0, 1.0);',
    '}'
  ].join('\\n');

  const BORDER_FRAG_SRC = [
    '#version 300 es',
    'precision highp float;',
    'uniform vec4 uWindow;',       // (w, h, r, scale)
    'uniform vec4 uMetrics0;',     // (progress, 1/(.42*diag), 1/(.44*diag), 1/(.36*diag))
    'uniform vec4 uMetrics1;',     // (1/(w*w+h*h), turn, quarter, outline)
    'uniform float uSeconds;',
    'uniform vec3 uBase;',
    'uniform vec3 uMid;',
    'uniform vec3 uAccent;',
    'uniform vec4 uParams;',       // (blurScale, bloomGain, sheenGain, rimGain)
    'uniform vec2 uMotion;',       // (overallAlpha, animateFlag: 1=主屏呼吸游走, 0=静态)
    'out vec4 fragColor;',
    '',
    'float border_length(float x, float y) {',
    '  return sqrt(x * x + y * y);',
    '}',
    'vec4 border_over(vec4 front, vec4 back) {',
    '  return front + (1.0 - front.a) * back;',
    '}',
    'vec4 border_mix(vec4 a, vec4 b, float u) {',
    '  return a + (b - a) * u;',
    '}',
    'float border_clip(float value) {',
    '  return clamp(value, 0.0, 1.0);',
    '}',
    'float border_shadow(float depth, float blur) {',
    '  float x = max(0.0, depth) * 1.41421356 / max(blur, 1.0);',
    '  float t = 1.0 / (1.0 + 0.3275911 * x);',
    '  float polynomial =',
    '    t * (0.254829592 +',
    '         t * (-0.284496736 +',
    '              t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));',
    '  return 0.5 * polynomial * exp(-x * x);',
    '}',
    'float border_glow(vec2 edge, float depth, float blur) {',
    '  float farther = max(edge.x, edge.y);',
    '  if (farther >= 3.2 * blur) return border_shadow(depth, blur);',
    '  return 1.0 - (1.0 - border_shadow(depth, blur)) * (1.0 - border_shadow(farther, blur));',
    '}',
    'vec4 border_light(float distance, float strength, vec4 peak, vec4 middle, vec4 base) {',
    '  if (distance >= 1.0) return vec4(0.0);',
    '  float d = clamp(distance, 0.0, 1.0);',
    '  float w = 1.0 - smoothstep(0.0, 1.0, d);',
    '  vec4 col = d < 0.42 ? border_mix(peak * 0.78, middle * 0.44, d / 0.42) : border_mix(middle * 0.44, base * 0.14, (d - 0.42) / 0.58);',
    '  return col * (strength * w);',
    '}',
    'float border_arrival(float arc) {',
    '  float arg = clamp(1.0 - 2.0 * border_clip(0.5 + 2.0 * arc), -1.0, 1.0);',
    '  float t = 0.5 - sin(asin(arg) / 3.0);',
    '  return 1.2 * t * (0.84 + t * (1.42 * t - 1.26));',
    '}',
    'vec4 border_pixel(float x, float y) {',
    '  float w = uWindow.x;',
    '  float h = uWindow.y;',
    '  float blurScale = uParams.x;',
    '  float bloomGain = uParams.y;',
    '  float sheenGain = uParams.z;',
    '  float rimGain = uParams.w;',
    '  float overallAlpha = uMotion.x;',
    '  float animateFlag = uMotion.y;',
    '  vec2 edge = vec2(min(x, w - x), min(y, h - y));',
    '  float depth = min(edge.x, edge.y);',
    '  // 屏幕中心 85%+ 区域直接早退，极大降低 30fps 呼吸期间的 GPU 开销',
    '  if (depth > 210.0 * blurScale) return vec4(0.0);',
    '',
    '  vec4 base = vec4(uBase, 1.0);',
    '  vec4 mid = vec4(uMid, 1.0);',
    '  vec4 accent = vec4(uAccent, 1.0);',
    '',
    '  // 柔和呼吸（约 3.6s 周期）：仅在主屏且允许动态时生效，光带宽度与明度同步轻微起伏',
    '  float breathPhase = animateFlag > 0.5 ? sin(max(0.0, uSeconds - 1.6) * 1.745329) : 0.0;',
    '  float breathBlend = animateFlag > 0.5 ? smoothstep(1.2, 2.2, uSeconds) : 0.0;',
    '  float breathRadius = 1.0 + 0.14 * breathPhase * breathBlend;',
    '  float breathEnergy = 1.0 + 0.22 * breathPhase * breathBlend;',
    '  float bs = blurScale * breathRadius;',
    '',
    '  // 1. 底层广域连续高斯内发光（完全无硬边，自然羽化至屏幕内部）',
    '  vec4 bloom = border_over(',
    '    mid * (0.68 * border_glow(edge, depth, 16.0 * bs)),',
    '    border_over(',
    '      mid * (0.44 * border_glow(edge, depth, 34.0 * bs)),',
    '      base * (0.58 * border_glow(edge, depth, 68.0 * bs))',
    '    )',
    '  ) * (bloomGain * breathEnergy);',
    '',
    '  // 2. 中层四象限非对称柔光（沿屏幕边缘极缓慢游走，营造液态呼吸光感）',
    '  float drift = animateFlag > 0.5 ? uSeconds * 0.55 : 0.0;',
    '  vec2 p1 = vec2((0.16 + 0.14 * sin(drift * 0.9)) * w, (0.05 + 0.08 * cos(drift * 0.7)) * h);',
    '  vec2 p2 = vec2((0.84 - 0.14 * cos(drift * 0.85)) * w, (0.95 - 0.08 * sin(drift * 0.75)) * h);',
    '  vec2 p3 = vec2((0.92 - 0.10 * sin(drift * 0.65)) * w, (0.20 + 0.14 * cos(drift * 0.8)) * h);',
    '  vec2 p4 = vec2((0.08 + 0.10 * cos(drift * 0.7)) * w, (0.80 - 0.14 * sin(drift * 0.65)) * h);',
    '  vec4 sheen = border_light(border_length(x - p1.x, y - p1.y) * uMetrics0.y, 0.92, accent, mid, base);',
    '  sheen = border_over(border_light(border_length(x - p2.x, y - p2.y) * uMetrics0.z, 0.86, accent, mid, base), sheen);',
    '  sheen = border_over(border_light(border_length(x - p3.x, y - p3.y) * uMetrics0.w, 0.58, accent, mid, base), sheen);',
    '  sheen = border_over(border_light(border_length(x - p4.x, y - p4.y) * uMetrics0.w, 0.52, mid, mid, base), sheen);',
    '  sheen *= sheenGain * breathEnergy;',
    '',
    '  // 纯连续高斯边缘遮罩（无 2.5px 硬阶跃），把柔光平滑约束在屏幕外缘光带内',
    '  float mask = 1.0 - (1.0 - border_glow(edge, depth, 72.0 * bs)) * (1.0 - 0.92 * border_glow(edge, depth, 26.0 * bs));',
    '',
    '  // 3. 顶层柔和亮核（用连续高斯核代替 3px 硬切线条，彻底消除生硬边界）',
    '  float u = (x * w + y * h) * uMetrics1.x;',
    '  float rimWave = animateFlag > 0.5 ? (0.08 * sin(u * 6.283185 - drift * 1.4)) : 0.0;',
    '  vec4 rimColor;',
    '  if (u < 0.30) rimColor = border_mix(accent * 0.92, mid * 0.72, u / 0.30);',
    '  else if (u < 0.52) rimColor = border_mix(mid * 0.72, base * 0.58, (u - 0.30) / 0.22);',
    '  else if (u < 0.76) rimColor = border_mix(base * 0.58, mid * 0.74, (u - 0.52) / 0.24);',
    '  else rimColor = border_mix(mid * 0.74, accent * 0.90, (u - 0.76) / 0.24);',
    '  float softCore = border_glow(edge, depth, 7.5 * bs) * 0.92 + border_glow(edge, depth, 3.2 * blurScale) * 0.55;',
    '  vec4 softRim = rimColor * (clamp(softCore, 0.0, 1.0) * (rimGain * (1.0 + rimWave)));',
    '',
    '  vec4 glow = border_over(sheen * mask, bloom);',
    '  vec4 steady = border_over(softRim, glow);',
    '  if (uSeconds >= 1.8) {',
    '    return overallAlpha * steady;',
    '  }',
    '',
    '  // 入场 1.8s：柔和边缘光核从左右中点向上下合拢，随后广域光晕伴随宽能量脉冲涌入',
    '  float progress = uMetrics0.x;',
    '  float outline = uMetrics1.w;',
    '  float cx = abs(x - 0.5 * w);',
    '  float cy = abs(y - 0.5 * h);',
    '  float along = cx;',
    '  if (edge.x + 1e-4 < edge.y) {',
    '    along = 0.5 * w + max(0.0, 0.5 * h - cy);',
    '  }',
    '  float arc = min(0.25, along / outline);',
    '  float rimMask = smoothstep(0.0, 0.08, uSeconds);',
    '  if (progress < 0.25) {',
    '    rimMask *= smoothstep(-48.0, 48.0, (progress - 0.25 + arc) * outline + 36.0);',
    '  }',
    '  float edgeSum = max(edge.x + edge.y, 1e-5);',
    '  float front = min(0.25, (cx + (edge.x + edge.y) * smoothstep(-0.5, 0.5, (edge.y - edge.x) / edgeSum)) / outline);',
    '  float spread = max(0.0, progress - 0.25);',
    '  float glowMask = 0.0;',
    '  if (spread > 0.0) {',
    '    glowMask = smoothstep(-64.0, 64.0, (spread - front) * outline + 56.0);',
    '    glowMask += (1.0 - glowMask) * smoothstep(0.235, 0.25, spread);',
    '  }',
    '  float age = (uSeconds - border_arrival(front)) / 0.72;',
    '  float pulse = smoothstep(0.0, 0.18, age) * (1.0 - smoothstep(0.30, 1.0, age));',
    '  vec4 surge = border_over(',
    '    accent * (0.42 * border_glow(edge, depth, 26.0 * blurScale)),',
    '    border_over(',
    '      mid * (0.54 * border_glow(edge, depth, 52.0 * blurScale)),',
    '      base * (0.66 * border_glow(edge, depth, 92.0 * blurScale))',
    '    )',
    '  );',
    '  return overallAlpha * border_over(softRim * rimMask, border_over(glow * glowMask, surge * (0.95 * pulse)));',
    '}',
    'void main() {',
    '  float scale = uWindow.w;',
    '  float x = gl_FragCoord.x / scale;',
    '  float y = uWindow.y - gl_FragCoord.y / scale;',
    '  vec4 col = clamp(border_pixel(x, y), 0.0, 1.0);',
    '  fragColor = round(255.0 * col) / 255.0;',
    '}'
  ].join('\\n');

  const borderCanvas = document.getElementById('screen-border-canvas');
  let borderGl = null;
  let borderProgram = null;
  let borderVao = null;
  let borderUniforms = null;
  let borderGlFailed = false;
  let borderActive = false;
  let borderVisible = false;
  let borderIntensity = 'primary';
  let borderTone = 'cobalt';
  let borderRaf = null;
  let borderFadeTimer = null;
  let borderStartMs = 0;
  let borderLastSeconds = 2.0;
  let borderLogicalW = 0;
  let borderLogicalH = 0;
  let borderScale = 1;

  function isBorderReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function computeBorderProgress(seconds) {
    if (seconds >= 1.3) return 0.5;
    if (seconds <= 0) return 0.0;
    let low = 0.0;
    let high = 1.0;
    const target = seconds / 1.3;
    for (let i = 0; i < 20; i++) {
      const t = 0.5 * (low + high);
      if (t * (0.84 + t * (1.42 * t - 1.26)) < target) low = t;
      else high = t;
    }
    const eased = 0.5 * (low + high);
    return 0.5 * eased * eased * (3.0 - 2.0 * eased);
  }

  function enableBorderCssFallback() {
    borderGlFailed = true;
    borderGl = null;
    borderProgram = null;
    borderVao = null;
    borderUniforms = null;
    if (screenBorderEl) screenBorderEl.classList.add('css-fallback');
  }

  function initBorderWebGL() {
    if (borderGlFailed) return false;
    if (borderGl && borderProgram) return true;
    if (!borderCanvas) {
      enableBorderCssFallback();
      return false;
    }
    try {
      const gl = borderCanvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: 'low-power'
      });
      if (!gl) {
        enableBorderCssFallback();
        return false;
      }
      const compile = (type, src) => {
        const sh = gl.createShader(type);
        if (!sh) return null;
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          gl.deleteShader(sh);
          return null;
        }
        return sh;
      };
      const vs = compile(gl.VERTEX_SHADER, BORDER_VERT_SRC);
      const fs = compile(gl.FRAGMENT_SHADER, BORDER_FRAG_SRC);
      if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        enableBorderCssFallback();
        return false;
      }
      const prog = gl.createProgram();
      if (!prog) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        enableBorderCssFallback();
        return false;
      }
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        enableBorderCssFallback();
        return false;
      }
      const vao = gl.createVertexArray();
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.clearColor(0, 0, 0, 0);
      borderGl = gl;
      borderProgram = prog;
      borderVao = vao;
      borderUniforms = {
        uWindow: gl.getUniformLocation(prog, 'uWindow'),
        uMetrics0: gl.getUniformLocation(prog, 'uMetrics0'),
        uMetrics1: gl.getUniformLocation(prog, 'uMetrics1'),
        uSeconds: gl.getUniformLocation(prog, 'uSeconds'),
        uBase: gl.getUniformLocation(prog, 'uBase'),
        uMid: gl.getUniformLocation(prog, 'uMid'),
        uAccent: gl.getUniformLocation(prog, 'uAccent'),
        uParams: gl.getUniformLocation(prog, 'uParams'),
        uMotion: gl.getUniformLocation(prog, 'uMotion')
      };
      if (screenBorderEl) screenBorderEl.classList.remove('css-fallback');
      return true;
    } catch (_err) {
      enableBorderCssFallback();
      return false;
    }
  }

  function syncBorderCanvasSize() {
    if (!borderCanvas || !borderGl) return false;
    const scale = Math.max(1, window.devicePixelRatio || 1);
    const cssW = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    const cssH = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    const physW = Math.max(1, Math.round(cssW * scale));
    const physH = Math.max(1, Math.round(cssH * scale));
    if (borderCanvas.width !== physW || borderCanvas.height !== physH || borderScale !== scale) {
      borderCanvas.width = physW;
      borderCanvas.height = physH;
      borderScale = scale;
      borderLogicalW = physW / scale;
      borderLogicalH = physH / scale;
      borderGl.viewport(0, 0, physW, physH);
      return true;
    }
    return false;
  }

  function renderBorderFrame(seconds) {
    borderLastSeconds = seconds;
    if (!initBorderWebGL() || !borderGl || !borderProgram || !borderUniforms) return;
    syncBorderCanvasSize();
    const gl = borderGl;
    const w = borderLogicalW;
    const h = borderLogicalH;
    const r = 0.0;
    const scale = borderScale;
    const diag = Math.sqrt(w * w + h * h);
    // 按屏幕尺寸做适度缩放：小屏(~1440px)保持 1.0x，大屏(~2560px)放大到 ~1.35x，确保全屏一眼清晰可见
    const sizeScale = Math.max(0.95, Math.min(1.45, Math.min(w, h) / 960.0));
    const progress = computeBorderProgress(seconds);
    const outline = Math.max(1.0, 2.0 * (w + h));
    const palette = BORDER_TONES[borderTone] || BORDER_TONES.cobalt;
    const isSubtle = borderIntensity === 'subtle';
    const allowMotion = !isSubtle && borderTone !== 'red' && !isBorderReducedMotion();

    gl.useProgram(borderProgram);
    if (borderVao) gl.bindVertexArray(borderVao);
    gl.uniform4f(borderUniforms.uWindow, w, h, r, scale);
    gl.uniform4f(borderUniforms.uMetrics0, progress, 1.0 / (0.42 * diag), 1.0 / (0.44 * diag), 1.0 / (0.36 * diag));
    gl.uniform4f(borderUniforms.uMetrics1, 1.0 / (w * w + h * h), 0.0, 0.0, outline);
    gl.uniform1f(borderUniforms.uSeconds, seconds);
    gl.uniform3f(borderUniforms.uBase, palette.base[0], palette.base[1], palette.base[2]);
    gl.uniform3f(borderUniforms.uMid, palette.mid[0], palette.mid[1], palette.mid[2]);
    gl.uniform3f(borderUniforms.uAccent, palette.accent[0], palette.accent[1], palette.accent[2]);
    if (isSubtle) {
      // 副屏弱提示边：更窄、更淡、无呼吸游走（静态 0 帧率消耗）
      gl.uniform4f(borderUniforms.uParams, sizeScale * 0.58, 0.42, 0.16, 0.36);
      gl.uniform2f(borderUniforms.uMotion, 0.55, 0.0);
    } else {
      // 主屏广域柔光（无硬切边界）+ 呼吸与四象限光斑慢游走
      gl.uniform4f(borderUniforms.uParams, sizeScale, 1.12, 1.15, 0.92);
      gl.uniform2f(borderUniforms.uMotion, 1.0, allowMotion ? 1.0 : 0.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function clearBorderCanvas() {
    if (!borderGl) return;
    borderGl.clearColor(0, 0, 0, 0);
    borderGl.clear(borderGl.COLOR_BUFFER_BIT);
  }

  function stopBorderAnimation() {
    if (borderRaf !== null) {
      cancelAnimationFrame(borderRaf);
      borderRaf = null;
    }
  }

  function startBorderAnimationLoop(startSeconds) {
    stopBorderAnimation();
    const initialSec = typeof startSeconds === 'number' && Number.isFinite(startSeconds) ? Math.max(0, startSeconds) : 0;
    borderStartMs = performance.now() - initialSec * 1000.0;
    let lastDrawMs = 0;
    renderBorderFrame(initialSec);
    const tick = (now) => {
      if (!borderActive) {
        borderRaf = null;
        return;
      }
      const elapsed = Math.max(0.0, (now - borderStartMs) / 1000.0);
      // 入场 1.8s 内保持满帧流畅；进入呼吸/游走期节流到 ~30fps，丝滑且极低 GPU 占用
      const minIntervalMs = elapsed < 1.8 ? 0 : 32;
      if (now - lastDrawMs >= minIntervalMs) {
        lastDrawMs = now;
        renderBorderFrame(elapsed);
      }
      borderRaf = requestAnimationFrame(tick);
    };
    borderRaf = requestAnimationFrame(tick);
  }

  if (borderCanvas) {
    borderCanvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      stopBorderAnimation();
      enableBorderCssFallback();
    });
  }

  window.addEventListener('resize', () => {
    if (!borderVisible || borderGlFailed) return;
    if (borderRaf === null) {
      renderBorderFrame(borderLastSeconds);
    } else {
      syncBorderCanvasSize();
    }
  });

  window.__cuaBorderSet = function(payload) {
    if (!screenBorderEl) return;
    if (!payload || !payload.active) {
      borderActive = false;
      stopBorderAnimation();
      screenBorderEl.classList.remove('active');
      if (borderFadeTimer !== null) {
        clearTimeout(borderFadeTimer);
        borderFadeTimer = null;
      }
      if (isBorderReducedMotion()) {
        borderVisible = false;
        clearBorderCanvas();
      } else {
        borderFadeTimer = setTimeout(() => {
          borderFadeTimer = null;
          if (!borderActive) {
            borderVisible = false;
            clearBorderCanvas();
          }
        }, 1050);
      }
      return;
    }

    const nextIntensity = payload.intensity === 'subtle' ? 'subtle' : 'primary';
    const nextTone = (payload.tone === 'accent' || payload.tone === 'green' || payload.tone === 'red')
      ? payload.tone
      : 'cobalt';
    const wasVisible = borderVisible;
    const changed = nextIntensity !== borderIntensity || nextTone !== borderTone;

    if (borderFadeTimer !== null) {
      clearTimeout(borderFadeTimer);
      borderFadeTimer = null;
    }

    borderIntensity = nextIntensity;
    borderTone = nextTone;
    borderActive = true;
    borderVisible = true;
    screenBorderEl.setAttribute('data-intensity', nextIntensity);
    screenBorderEl.setAttribute('data-tone', nextTone);

    if (typeof payload.freezeSeconds === 'number' && Number.isFinite(payload.freezeSeconds)) {
      stopBorderAnimation();
      renderBorderFrame(Math.max(0, payload.freezeSeconds));
      screenBorderEl.classList.add('active');
      return;
    }

    const shouldAnimate = nextIntensity === 'primary' && nextTone !== 'red' && !isBorderReducedMotion();

    if (!wasVisible) {
      if (shouldAnimate && initBorderWebGL()) {
        startBorderAnimationLoop(0.0);
      } else {
        stopBorderAnimation();
        renderBorderFrame(2.0);
      }
      screenBorderEl.classList.add('active');
      return;
    }

    // 已可见（或淡出中途恢复）：拉回不透明，不重播入场；主屏保持呼吸与游走，副屏/红闪切静态
    screenBorderEl.classList.add('active');
    if (shouldAnimate && initBorderWebGL()) {
      if (borderRaf === null) {
        startBorderAnimationLoop(Math.max(2.0, borderLastSeconds));
      } else if (changed) {
        renderBorderFrame(borderLastSeconds);
      }
    } else {
      stopBorderAnimation();
      renderBorderFrame(2.0);
    }
  };

  window.__cuaOverlayFade = function() {
    annotationsLayer.classList.add('fading');
    labelsEl.classList.add('fading');
  };

  window.__cuaOverlayClearAnnotations = function() {
    while (annotationsLayer.firstChild) annotationsLayer.removeChild(annotationsLayer.firstChild);
    while (labelsEl.firstChild) labelsEl.removeChild(labelsEl.firstChild);
    annotationsLayer.classList.remove('fading');
    labelsEl.classList.remove('fading');
  };

  window.__cuaOverlayRender = function(payload) {
    annotationsLayer.classList.remove('fading');
    labelsEl.classList.remove('fading');
    while (canvasDefs.firstChild) canvasDefs.removeChild(canvasDefs.firstChild);
    while (annotationsLayer.firstChild) annotationsLayer.removeChild(annotationsLayer.firstChild);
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
      canvasDefs.appendChild(marker);
    }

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
          annotationsLayer.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: 'none', stroke: c.stroke, 'stroke-width': 2.2, class: 'pulse'
          }));
          annotationsLayer.appendChild(el('circle', {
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
          annotationsLayer.appendChild(g);
          addChip(item.x, item.y - r - 10, item.label || dirLabelMap[scrollDir], c);
        } else if (item.aim) {
          annotationsLayer.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3.5, class: 'aim-ring'
          }));
          const gap = 10;
          annotationsLayer.appendChild(el('line', { x1: item.x - r - 6, y1: item.y, x2: item.x - gap, y2: item.y, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          annotationsLayer.appendChild(el('line', { x1: item.x + gap, y1: item.y, x2: item.x + r + 6, y2: item.y, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          annotationsLayer.appendChild(el('line', { x1: item.x, y1: item.y - r - 6, x2: item.x, y2: item.y - gap, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          annotationsLayer.appendChild(el('line', { x1: item.x, y1: item.y + gap, x2: item.x, y2: item.y + r + 6, stroke: c.stroke, 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
          annotationsLayer.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: 6,
            fill: c.stroke, stroke: '#ffffff', 'stroke-width': 2
          }));
          if (item.label) addChip(item.x, item.y - r - 10, item.label, c);
        } else {
          annotationsLayer.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: 'none', stroke: c.stroke, 'stroke-width': 2.5, class: 'pulse'
          }));
          annotationsLayer.appendChild(el('circle', {
            cx: item.x, cy: item.y, r: r,
            fill: c.fill, stroke: c.stroke, 'stroke-width': 3
          }));
          if (item.label) addChip(item.x, item.y - r - 10, item.label, c);
        }
      } else if (item.type === 'rect') {
        annotationsLayer.appendChild(el('rect', {
          x: item.x, y: item.y, width: item.width, height: item.height, rx: 8, ry: 8,
          fill: c.fill, stroke: c.stroke, 'stroke-width': 3
        }));
        if (item.label) addChip(item.x + item.width / 2, item.y - 10, item.label, c);
      } else if (item.type === 'arrow') {
        annotationsLayer.appendChild(el('line', {
          x1: item.from_x, y1: item.from_y, x2: item.to_x, y2: item.to_y,
          stroke: 'rgba(15, 23, 42, 0.55)', 'stroke-width': 6.5, 'stroke-linecap': 'round'
        }));
        annotationsLayer.appendChild(el('line', {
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
  html {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
  }
  body {
    margin: 0;
    padding: ${BANNER_PILL_TOP_PADDING}px 0 12px;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    user-select: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  body.ask-open #banner-identity,
  body.ask-open #subtitle {
    display: none !important;
  }
  #subtitle {
    display: none;
    pointer-events: none;
    max-width: calc(100vw - 36px);
    padding: 6px 14px;
    border-radius: 12px;
    background: rgba(13, 20, 36, 0.88);
    border: 1px solid rgba(96, 165, 250, 0.24);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    color: #f8fafc;
    font-size: 14px;
    font-weight: 400;
    line-height: 1.45;
    text-align: center;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.34);
    overflow: hidden;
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
    background: rgba(13, 20, 36, 0.76);
    color: rgba(226, 232, 240, 0.9);
    font-size: 13px;
  }
  #subtitle.fading {
    opacity: 0;
  }
  @keyframes bannerEnter {
    0% { opacity: 0.88; transform: translateY(-8px) scale(0.985); }
    100% { opacity: 1; transform: translateY(0) scale(1); }
  }
  @keyframes bannerSweep {
    0% { transform: translateX(-120%) skewX(-22deg); opacity: 0; }
    18% { opacity: 0.9; }
    82% { opacity: 0.85; }
    100% { transform: translateX(360%) skewX(-22deg); opacity: 0; }
  }
  #banner-shell {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    opacity: 1;
    transition: opacity 360ms ease;
  }
  #banner-shell.entering {
    animation: bannerEnter 320ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  #banner-shell.fading {
    opacity: 0;
  }
  #banner-identity {
    flex-shrink: 0;
    pointer-events: none;
    height: ${BANNER_IDENTITY_HEIGHT}px;
    box-sizing: border-box;
    padding: 0 11px;
    border-radius: 999px;
    background: rgba(11, 18, 33, 0.84);
    border: 1px solid rgba(96, 165, 250, 0.28);
    box-shadow: 0 3px 12px rgba(0, 0, 0, 0.34);
    color: rgba(241, 245, 249, 0.94);
    font-size: 11px;
    font-weight: 500;
    line-height: 18px;
    letter-spacing: 0.03em;
    white-space: nowrap;
    opacity: 0;
    transition: opacity 260ms ease, border-color 180ms ease;
  }
  #banner-identity[data-tone="accent"] {
    border-color: rgba(251, 146, 60, 0.38);
  }
  #banner-identity[data-tone="green"] {
    border-color: rgba(74, 222, 128, 0.36);
  }
  #banner-identity[data-tone="red"] {
    border-color: rgba(248, 113, 113, 0.42);
  }
  #banner-identity.visible {
    opacity: 1;
  }
  #banner-identity.fading {
    opacity: 0;
  }
  #hud-badge {
    flex-shrink: 0;
    display: none;
    align-items: center;
    gap: 5px;
    height: 26px;
    max-width: 132px;
    box-sizing: border-box;
    padding: 0 9px 0 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.09);
    border: 1px solid rgba(191, 219, 254, 0.18);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    pointer-events: none;
  }
  #hud-badge.visible {
    display: inline-flex;
  }
  #hud-badge.no-icon {
    padding: 0 9px;
  }
  #hud-icon {
    display: none;
    flex-shrink: 0;
    width: 15px;
    height: 15px;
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
    letter-spacing: 0.015em;
    color: rgba(241, 245, 249, 0.96);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #banner {
    position: relative;
    overflow: hidden;
    width: min(${BANNER_PILL_MAX_WIDTH}px, calc(100vw - 24px));
    max-width: calc(100vw - 24px);
    height: ${BANNER_PILL_HEIGHT}px;
    box-sizing: border-box;
    padding: 0 10px 0 12px;
    border-radius: 999px;
    background: linear-gradient(180deg, rgba(23, 35, 58, 0.97) 0%, rgba(12, 19, 34, 0.985) 100%);
    backdrop-filter: blur(20px) saturate(1.25);
    -webkit-backdrop-filter: blur(20px) saturate(1.25);
    color: #f8fafc;
    border: 1.5px solid rgba(96, 165, 250, 0.58);
    box-shadow:
      0 12px 30px rgba(4, 10, 24, 0.56),
      0 0 0 1px rgba(6, 11, 22, 0.8),
      0 0 18px rgba(59, 130, 246, 0.24),
      inset 0 1px 0 rgba(191, 219, 254, 0.26),
      inset 0 -1px 0 rgba(0, 0, 0, 0.4);
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: grab;
    transition: border-color 180ms ease, box-shadow 180ms ease;
  }
  #banner::after {
    content: '';
    position: absolute;
    top: -6px;
    bottom: -6px;
    left: 0;
    width: 32%;
    pointer-events: none;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(191, 219, 254, 0.26) 50%, rgba(255, 255, 255, 0) 100%);
    opacity: 0;
    transform: translateX(-120%) skewX(-22deg);
  }
  #banner-shell.entering #banner::after {
    animation: bannerSweep 1050ms cubic-bezier(0.22, 1, 0.36, 1) 120ms 1 forwards;
  }
  #banner[data-tone="accent"] {
    border-color: rgba(251, 146, 60, 0.68);
    box-shadow:
      0 12px 30px rgba(4, 10, 24, 0.56),
      0 0 0 1px rgba(6, 11, 22, 0.8),
      0 0 18px rgba(249, 115, 22, 0.24),
      inset 0 1px 0 rgba(254, 215, 170, 0.26),
      inset 0 -1px 0 rgba(0, 0, 0, 0.4);
  }
  #banner[data-tone="green"] {
    border-color: rgba(74, 222, 128, 0.6);
    box-shadow:
      0 12px 30px rgba(4, 10, 24, 0.56),
      0 0 0 1px rgba(6, 11, 22, 0.8),
      0 0 18px rgba(34, 197, 94, 0.22),
      inset 0 1px 0 rgba(187, 247, 208, 0.24),
      inset 0 -1px 0 rgba(0, 0, 0, 0.4);
  }
  #banner[data-tone="red"] {
    border-color: rgba(248, 113, 113, 0.72);
    box-shadow:
      0 12px 30px rgba(4, 10, 24, 0.56),
      0 0 0 1px rgba(6, 11, 22, 0.8),
      0 0 20px rgba(239, 68, 68, 0.28),
      inset 0 1px 0 rgba(254, 202, 202, 0.26),
      inset 0 -1px 0 rgba(0, 0, 0, 0.4);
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
    opacity: 0.42;
    transition: opacity 150ms ease;
  }
  #banner:hover .grip {
    opacity: 0.85;
  }
  @keyframes dotPulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(1.24); opacity: 0.65; }
  }
  @keyframes dotRingBreath {
    0%, 100% { box-shadow: 0 0 0 4px var(--dot-glow, rgba(59, 130, 246, 0.34)); }
    50% { box-shadow: 0 0 0 7px rgba(96, 165, 250, 0.14); }
  }
  #banner .dot {
    flex-shrink: 0;
    width: 9px;
    height: 9px;
    border-radius: 999px;
    background: var(--dot-color, #60a5fa);
    box-shadow: 0 0 0 4px var(--dot-glow, rgba(59, 130, 246, 0.34));
  }
  #banner .dot.pulsing {
    animation: dotPulse 1.8s ease-in-out infinite, dotRingBreath 1.8s ease-in-out infinite;
  }
  #banner-text {
    flex: 1;
    min-width: 0;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.2;
    letter-spacing: 0.015em;
    color: #f8fafc;
    text-align: left;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-right: 2px;
  }
  #banner-divider {
    display: none;
    flex-shrink: 0;
    width: 1px;
    height: 16px;
    background: rgba(191, 219, 254, 0.18);
  }
  #banner-divider.visible {
    display: inline-block;
  }
  #banner-hint {
    display: none;
    flex-shrink: 0;
    font-size: 12px;
    font-weight: 400;
    color: rgba(226, 232, 240, 0.72);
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
    height: 28px;
    padding: 0 11px;
    border-radius: 999px;
    border: 1px solid rgba(248, 113, 113, 0.44);
    background: rgba(239, 68, 68, 0.16);
    color: #fecaca;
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
    background: rgba(239, 68, 68, 0.34);
    border-color: rgba(252, 165, 165, 0.82);
    color: #ffffff;
  }
  #banner-stop .sq {
    width: 7px;
    height: 7px;
    border-radius: 1.5px;
    background: #f87171;
  }
  #banner-stop:hover .sq {
    background: #ffffff;
  }
  #banner-stop kbd {
    margin-left: 2px;
    padding: 1px 5px;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.1);
    color: rgba(254, 226, 226, 0.85);
    font-family: -apple-system, BlinkMacSystemFont, "SF Mono", ui-monospace, monospace;
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.3;
  }
  #banner-stop:hover kbd {
    background: rgba(255, 255, 255, 0.18);
    color: #ffffff;
  }
  @media (prefers-reduced-motion: reduce) {
    #banner-shell.entering,
    #banner-shell.entering #banner::after,
    #banner .dot.pulsing {
      animation: none !important;
    }
  }
  #ask-card {
    display: none;
    width: min(${BANNER_ASK_CARD_MAX_WIDTH}px, calc(100vw - 24px));
    max-width: calc(100vw - 24px);
    box-sizing: border-box;
    margin-top: 2px;
    padding: 14px 16px 13px;
    border-radius: 12px;
    background: #12161e;
    color: #f1f5f9;
    border: 1px solid #2b3343;
    box-shadow:
      0 16px 40px rgba(0, 0, 0, 0.56),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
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
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: #090d14;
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
    background: #0b111b;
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
  <div id="banner-shell">
    <div id="banner" class="no-hud" data-tone="cobalt" title="按住拖动位置">
      <span class="grip" aria-hidden="true">
        <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
          <circle cx="2" cy="2.5" r="1.1"/><circle cx="6" cy="2.5" r="1.1"/>
          <circle cx="2" cy="7" r="1.1"/><circle cx="6" cy="7" r="1.1"/>
          <circle cx="2" cy="11.5" r="1.1"/><circle cx="6" cy="11.5" r="1.1"/>
        </svg>
      </span>
      <div id="hud-badge" aria-hidden="true">
        <img id="hud-icon" alt="" />
        <span id="hud-name"></span>
      </div>
      <span class="dot"></span>
      <span id="banner-text"></span>
      <span id="banner-divider" aria-hidden="true"></span>
      <span id="banner-hint"></span>
      <button id="banner-stop" type="button" title="点击或双击 Esc 立即中止">
        <span class="sq"></span><span>双击 Esc 停止</span>
      </button>
    </div>
  </div>
  <div id="banner-identity" data-tone="cobalt" aria-hidden="true"></div>
  <div id="subtitle" aria-live="polite"></div>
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
<script>
  const COLORS = {
    accent: { stroke: '#fb923c', glow: 'rgba(249, 115, 22, 0.34)' },
    blue:   { stroke: '#60a5fa', glow: 'rgba(59, 130, 246, 0.34)' },
    green:  { stroke: '#4ade80', glow: 'rgba(34, 197, 94, 0.32)' },
    red:    { stroke: '#f87171', glow: 'rgba(239, 68, 68, 0.36)' }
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
  const bannerIdentityEl = document.getElementById('banner-identity');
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
  let bannerRevealed = false;
  let bannerEnterTimer = null;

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
      document.body.classList.remove('ask-open');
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
    document.body.classList.add('ask-open');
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

  window.__cuaBannerResetEntrance = function() {
    bannerRevealed = false;
    if (bannerEnterTimer) {
      clearTimeout(bannerEnterTimer);
      bannerEnterTimer = null;
    }
    bannerShellEl.classList.remove('entering');
  };

  window.__cuaBannerFade = function() {
    bannerRevealed = false;
    if (bannerEnterTimer) {
      clearTimeout(bannerEnterTimer);
      bannerEnterTimer = null;
    }
    bannerShellEl.classList.remove('entering');
    bannerShellEl.classList.add('fading');
    bannerIdentityEl.classList.add('fading');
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

  window.__cuaBannerSetOpacity = function(opacity) {
    const num = Number(opacity);
    const clamped = Number.isFinite(num) ? Math.min(1, Math.max(0.2, num)) : 1;
    document.body.style.opacity = String(clamped);
  };

  window.__cuaBannerRender = function(payload) {
    if (payload && typeof payload.bannerOpacity === 'number') {
      window.__cuaBannerSetOpacity(payload.bannerOpacity);
    }
    const shouldPlayEnter = !bannerRevealed || bannerShellEl.classList.contains('fading');
    bannerRevealed = true;
    bannerShellEl.classList.remove('fading');
    bannerIdentityEl.classList.remove('fading');
    if (shouldPlayEnter) {
      if (bannerEnterTimer) {
        clearTimeout(bannerEnterTimer);
        bannerEnterTimer = null;
      }
      bannerShellEl.classList.remove('entering');
      void bannerShellEl.offsetWidth;
      bannerShellEl.classList.add('entering');
      bannerEnterTimer = setTimeout(function() {
        bannerEnterTimer = null;
        bannerShellEl.classList.remove('entering');
      }, 1300);
    }
    const toneName = (payload && payload.bannerTone && COLORS[payload.bannerTone]) ? payload.bannerTone : 'blue';
    const borderTone = (payload && typeof payload.borderTone === 'string' && payload.borderTone)
      ? payload.borderTone
      : (toneName === 'blue' ? 'cobalt' : toneName);
    bannerEl.setAttribute('data-tone', borderTone);
    bannerIdentityEl.setAttribute('data-tone', borderTone);
    if (payload && payload.identityText !== undefined) {
      const idText = (typeof payload.identityText === 'string') ? payload.identityText.trim() : '';
      bannerIdentityEl.textContent = idText;
      bannerIdentityEl.classList.toggle('visible', Boolean(idText));
    }
    if (payload && payload.appTarget !== undefined) {
      window.__cuaBannerSetTarget(payload.appTarget);
    }
    if (!payload || !payload.preserveCaption) {
      window.__cuaBannerSubtitle(
        (payload && typeof payload.caption === 'string') ? payload.caption : '',
        (payload && payload.captionKind === 'thinking') ? 'thinking' : 'speaking'
      );
    }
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

export class CuaOverlayService implements CuaOverlayServiceLike {
  private overlayWindows = new Map<number, BrowserWindow>()
  private overlayReadyPromises = new Map<number, Promise<BrowserWindow>>()
  private bannerWin: BrowserWindow | null = null
  private bannerReadyPromise: Promise<BrowserWindow> | null = null
  private customBannerPosition: CuaSavedBannerPosition | null = null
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
  private cursorIdleTimer: NodeJS.Timeout | null = null
  private cursorHideTimer: NodeJS.Timeout | null = null
  private cursorRevealTimer: NodeJS.Timeout | null = null
  private cursorVisible = false
  private cursorTempHidden = false
  private cursorPinnedForSession = false
  private cursorMovesInFlight = 0
  private cursorSeq = 0
  private lastCursorState: CuaCursorState | null = null
  private activeCursorDisplayId: number | null = null
  private activeAnnotationDisplayId: number | null = null
  private activeTargetBounds: { x: number; y: number; width: number; height: number } | null = null
  private activeTargetDisplayId: number | null = null
  private activeBorderState: {
    active: boolean
    primaryDisplayId: number | null
    tone: CuaScreenBorderTone
  } = { active: false, primaryDisplayId: null, tone: 'cobalt' }
  private appliedBorderByDisplay = new Map<number, string>()
  private borderSyncSeq = 0
  private borderFlashTimer: NodeJS.Timeout | null = null
  private disposed = false
  private persistentSessionActive = false
  private escRegistered = false
  private lastEscAt = 0
  private annotationVisible = false
  private activeForegroundController: AbortController | null = null
  private activeForegroundStopped = false
  private renderEpoch = 0
  private bannerOpacity = 0.9
  private occlusionBypassDepth = 0
  private savedOverlayOpacities = new Map<number, number>()
  private savedBannerOpacity: number | null = null
  private hiddenOverlayIdsForBypass = new Set<number>()
  private bannerHiddenForBypass = false
  private currentBannerAppTarget: { name?: string; iconDataUrl?: string } | null = null
  private currentIdentityText = ''
  private screenListenersBound = false
  private readonly handleDisplayAdded = (): void => {
    if (this.activeBorderState.active) {
      void this.syncScreenBorders(
        true,
        this.activeTargetDisplayId ?? this.activeBorderState.primaryDisplayId,
        this.activeBorderState.tone
      )
    }
  }
  private readonly handleDisplayRemoved = (_event: unknown, oldDisplay?: Electron.Display): void => {
    const removedId = oldDisplay?.id
    if (typeof removedId === 'number') {
      const win = this.overlayWindows.get(removedId)
      this.overlayWindows.delete(removedId)
      this.overlayReadyPromises.delete(removedId)
      this.savedOverlayOpacities.delete(removedId)
      this.hiddenOverlayIdsForBypass.delete(removedId)
      this.appliedBorderByDisplay.delete(removedId)
      if (win && !win.isDestroyed()) {
        win.destroy()
      }
      if (this.activeCursorDisplayId === removedId) {
        this.activeCursorDisplayId = null
        this.cursorVisible = false
        this.lastCursorState = null
      }
      if (this.activeAnnotationDisplayId === removedId) {
        this.activeAnnotationDisplayId = null
      }
      if (this.activeTargetDisplayId === removedId) {
        this.activeTargetDisplayId = null
      }
      if (this.customBannerPosition?.displayId === removedId) {
        this.customBannerPosition = null
      }
    }
    if (this.activeBorderState.active) {
      void this.syncScreenBorders(
        true,
        this.activeTargetDisplayId ?? this.activeBorderState.primaryDisplayId,
        this.activeBorderState.tone
      )
    }
    this.repositionVisibleBannerIfNeeded()
  }
  private readonly handleDisplayMetricsChanged = (_event: unknown, display?: Electron.Display): void => {
    if (!display) return
    const win = this.overlayWindows.get(display.id)
    if (win && !win.isDestroyed()) {
      try {
        win.setBounds(display.bounds, false)
      } catch (err) {
        log.debug('Failed to resize overlay window on display metrics change:', err)
      }
    }
    this.repositionVisibleBannerIfNeeded()
  }

  private ensureScreenListeners(): void {
    if (this.screenListenersBound) return
    if (typeof screen.on !== 'function') return
    this.screenListenersBound = true
    screen.on('display-added', this.handleDisplayAdded)
    screen.on('display-removed', this.handleDisplayRemoved)
    screen.on('display-metrics-changed', this.handleDisplayMetricsChanged)
  }

  private unbindScreenListeners(): void {
    if (!this.screenListenersBound) return
    this.screenListenersBound = false
    if (typeof screen.removeListener !== 'function') return
    screen.removeListener('display-added', this.handleDisplayAdded)
    screen.removeListener('display-removed', this.handleDisplayRemoved)
    screen.removeListener('display-metrics-changed', this.handleDisplayMetricsChanged)
  }

  private getFallbackDisplay(): Electron.Display {
    if (typeof screen.getPrimaryDisplay === 'function') {
      const primary = screen.getPrimaryDisplay()
      if (primary) return primary
    }
    const cursor = screen.getCursorScreenPoint()
    return screen.getDisplayNearestPoint(cursor)
  }

  private getAllDisplaysSafe(): Electron.Display[] {
    if (typeof screen.getAllDisplays === 'function') {
      const list = screen.getAllDisplays()
      if (Array.isArray(list) && list.length > 0) return list
    }
    return [this.getFallbackDisplay()]
  }

  private getDisplayForPointSafe(point: { x: number; y: number }): Electron.Display {
    const displays = this.getAllDisplaysSafe()
    if (displays.length > 1) {
      return resolveDisplayForPoint(point, displays, displays[0]) ?? displays[0]
    }
    return screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) })
  }

  private getDisplayForBoundsSafe(bounds: { x: number; y: number; width: number; height: number }): Electron.Display {
    const displays = this.getAllDisplaysSafe()
    if (displays.length > 1) {
      return resolveDisplayForBounds(bounds, displays, displays[0]) ?? displays[0]
    }
    return screen.getDisplayNearestPoint({
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    })
  }

  private repositionVisibleBannerIfNeeded(): void {
    const bWin = this.bannerWin
    if (!bWin || bWin.isDestroyed() || !bWin.isVisible() || this.bannerDragTimer) return
    const placement = this.resolveBannerPlacement(null)
    const targetHeight = this.activeAskCard ? BANNER_ASK_WIN_HEIGHT : BANNER_WIN_HEIGHT
    const nextBounds = computeBannerWindowBounds(placement.display.workArea, placement.savedPosition, targetHeight)
    this.programmaticBannerMove = true
    try {
      bWin.setBounds(nextBounds, false)
    } catch (err) {
      log.debug('Failed to reposition banner window:', err)
    } finally {
      this.programmaticBannerMove = false
    }
    this.syncBannerInteractiveByCursor(bWin)
  }

  setActiveTargetBounds(bounds: { x: number; y: number; width: number; height: number } | null): void {
    if (
      !bounds ||
      !isFiniteNum(bounds.x) ||
      !isFiniteNum(bounds.y) ||
      !isFiniteNum(bounds.width) ||
      !isFiniteNum(bounds.height) ||
      bounds.width <= 0 ||
      bounds.height <= 0
    ) {
      this.activeTargetBounds = null
      this.activeTargetDisplayId = null
      return
    }
    this.activeTargetBounds = { ...bounds }
    const display = this.getDisplayForBoundsSafe(bounds)
    const prevDisplayId = this.activeTargetDisplayId
    this.activeTargetDisplayId = display.id

    if (prevDisplayId !== display.id) {
      if (this.activeBorderState.active) {
        void this.syncScreenBorders(true, display.id, this.activeBorderState.tone)
      }
      if (!this.customBannerPosition) {
        this.repositionVisibleBannerIfNeeded()
      }
    }
  }

  private async syncScreenBorders(
    active: boolean,
    primaryDisplayId: number | null,
    tone: CuaScreenBorderTone = 'cobalt'
  ): Promise<void> {
    if (this.disposed) return
    const seq = ++this.borderSyncSeq
    this.activeBorderState = { active, primaryDisplayId, tone }

    if (!active) {
      const clearPayload = JSON.stringify({ active: false })
      for (const [displayId, win] of this.overlayWindows.entries()) {
        if (!win.isDestroyed() && this.appliedBorderByDisplay.get(displayId) !== 'inactive') {
          this.appliedBorderByDisplay.set(displayId, 'inactive')
          void win.webContents
            .executeJavaScript(`window.__cuaBorderSet && window.__cuaBorderSet(${clearPayload})`)
            .catch(() => {})
        }
      }
      this.hideIdleOverlayWindows()
      return
    }

    this.ensureScreenListeners()
    const displays = this.getAllDisplaysSafe()
    const assignments = computeBorderAssignments(displays, primaryDisplayId, true, tone)
    const displayMap = new Map(displays.map((d) => [d.id, d]))

    await Promise.all(
      assignments.map(async (assignment) => {
        const display = displayMap.get(assignment.displayId)
        if (!display) return
        const stateKey = `active:${assignment.intensity}:${assignment.tone}`
        const existingWin = this.overlayWindows.get(assignment.displayId)
        if (
          existingWin &&
          !existingWin.isDestroyed() &&
          existingWin.isVisible() &&
          this.appliedBorderByDisplay.get(assignment.displayId) === stateKey
        ) {
          return
        }
        try {
          const win = await this.ensureWindowForDisplay(display)
          if (win.isDestroyed() || this.disposed || seq !== this.borderSyncSeq || !this.activeBorderState.active) {
            return
          }
          if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
            this.hiddenOverlayIdsForBypass.add(assignment.displayId)
          } else {
            win.showInactive()
            win.setAlwaysOnTop(true, 'screen-saver')
            win.moveTop()
            this.keepBannerAboveOverlay()
          }
          const payload = JSON.stringify({
            active: true,
            intensity: assignment.intensity,
            tone: assignment.tone,
          })
          await win.webContents.executeJavaScript(`window.__cuaBorderSet && window.__cuaBorderSet(${payload})`)
          if (!win.isDestroyed() && seq === this.borderSyncSeq && this.activeBorderState.active) {
            this.appliedBorderByDisplay.set(assignment.displayId, stateKey)
          }
        } catch (err) {
          log.debug('Failed to sync screen border on display:', assignment.displayId, err)
        }
      })
    )
  }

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

  private usesCssWindowOpacity(): boolean {
    return shouldAvoidNativeWindowOpacity()
  }

  private raiseBannerWindowToTop(win: BrowserWindow | null = this.bannerWin): void {
    if (!win || win.isDestroyed()) return
    win.setAlwaysOnTop(true, 'screen-saver')
    win.moveTop()
  }

  private keepBannerAboveOverlay(): void {
    if (this.bannerWin && !this.bannerWin.isDestroyed() && this.bannerWin.isVisible()) {
      this.bannerWin.moveTop()
    }
  }

  private getEffectiveBannerWindowOpacity(): number {
    // ask_user 提问卡片与胶囊共处同一窗口，卡片展示期间强制窗口 100% 不透明，防止透出底层文字重叠
    return this.activeAskCard ? 1 : this.bannerOpacity
  }

  private syncBannerWindowOpacity(win: BrowserWindow | null = this.bannerWin): void {
    const effective = this.getEffectiveBannerWindowOpacity()
    if (this.usesCssWindowOpacity()) {
      if (win && !win.isDestroyed()) {
        void win.webContents
          .executeJavaScript(`window.__cuaBannerSetOpacity && window.__cuaBannerSetOpacity(${effective})`)
          .catch((err) => {
            log.debug('Failed to update banner CSS opacity:', err)
          })
      }
      return
    }
    if (this.occlusionBypassDepth > 0) {
      this.savedBannerOpacity = effective
      return
    }
    if (win && !win.isDestroyed()) {
      try {
        win.setOpacity(effective)
      } catch (err) {
        log.debug('Failed to update banner opacity:', err)
      }
    }
  }

  setBannerOpacity(percent: number): void {
    const normalized =
      typeof percent === 'number' && Number.isFinite(percent)
        ? Math.min(100, Math.max(20, Math.round(percent)))
        : 90
    this.bannerOpacity = normalized / 100
    this.syncBannerWindowOpacity()
  }

  async withOcclusionBypassed<T>(fn: () => Promise<T>): Promise<T> {
    if (this.usesCssWindowOpacity()) {
      if (this.occlusionBypassDepth === 0) {
        this.hiddenOverlayIdsForBypass.clear()
        this.bannerHiddenForBypass = false
        for (const [displayId, win] of this.overlayWindows.entries()) {
          if (!win.isDestroyed() && win.isVisible()) {
            this.hiddenOverlayIdsForBypass.add(displayId)
            win.hide()
          }
        }
        if (this.bannerWin && !this.bannerWin.isDestroyed() && this.bannerWin.isVisible()) {
          this.bannerHiddenForBypass = true
          this.bannerWin.hide()
        }
      }
      this.occlusionBypassDepth += 1
      try {
        return await fn()
      } finally {
        this.occlusionBypassDepth = Math.max(0, this.occlusionBypassDepth - 1)
        if (this.occlusionBypassDepth === 0) {
          const restoreIds = Array.from(this.hiddenOverlayIdsForBypass)
          const restoreBanner = this.bannerHiddenForBypass
          this.hiddenOverlayIdsForBypass.clear()
          this.bannerHiddenForBypass = false
          for (const displayId of restoreIds) {
            const win = this.overlayWindows.get(displayId)
            if (win && !win.isDestroyed()) {
              win.showInactive()
              win.setAlwaysOnTop(true, 'screen-saver')
              win.moveTop()
            }
          }
          if (restoreBanner && this.bannerWin && !this.bannerWin.isDestroyed()) {
            this.bannerWin.showInactive()
            this.raiseBannerWindowToTop(this.bannerWin)
          } else {
            this.keepBannerAboveOverlay()
          }
        }
      }
    }

    if (this.occlusionBypassDepth === 0) {
      this.savedOverlayOpacities.clear()
      for (const [displayId, win] of this.overlayWindows.entries()) {
        if (!win.isDestroyed()) {
          try {
            this.savedOverlayOpacities.set(displayId, win.getOpacity())
            win.setOpacity(0)
          } catch (err) {
            log.debug('Failed to temporarily hide overlay window opacity:', err)
          }
        }
      }
      if (this.bannerWin && !this.bannerWin.isDestroyed()) {
        try {
          this.savedBannerOpacity = this.bannerWin.getOpacity()
          this.bannerWin.setOpacity(0)
        } catch (err) {
          log.debug('Failed to temporarily hide banner window opacity:', err)
        }
      }
    }
    this.occlusionBypassDepth += 1
    try {
      return await fn()
    } finally {
      this.occlusionBypassDepth = Math.max(0, this.occlusionBypassDepth - 1)
      if (this.occlusionBypassDepth === 0) {
        const restoreMap = new Map(this.savedOverlayOpacities)
        const restoreBanner = this.savedBannerOpacity
        this.savedOverlayOpacities.clear()
        this.savedBannerOpacity = null
        for (const [displayId, win] of this.overlayWindows.entries()) {
          if (!win.isDestroyed()) {
            try {
              win.setOpacity(restoreMap.get(displayId) ?? 1)
            } catch (err) {
              log.debug('Failed to restore overlay window opacity:', err)
            }
          }
        }
        if (this.bannerWin && !this.bannerWin.isDestroyed()) {
          try {
            this.bannerWin.setOpacity(this.activeAskCard ? 1 : (restoreBanner ?? this.bannerOpacity))
          } catch (err) {
            log.debug('Failed to restore banner window opacity:', err)
          }
        }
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

  private clearCursorRevealTimer(): void {
    if (this.cursorRevealTimer) {
      clearTimeout(this.cursorRevealTimer)
      this.cursorRevealTimer = null
    }
  }

  private clearCursorTimers(): void {
    if (this.cursorIdleTimer) {
      clearTimeout(this.cursorIdleTimer)
      this.cursorIdleTimer = null
    }
    if (this.cursorHideTimer) {
      clearTimeout(this.cursorHideTimer)
      this.cursorHideTimer = null
    }
  }

  private clearAnnotationsLayer(onlyDisplayId?: number): void {
    const clearOne = (win: BrowserWindow | undefined) => {
      if (win && !win.isDestroyed()) {
        void win.webContents
          .executeJavaScript('window.__cuaOverlayClearAnnotations && window.__cuaOverlayClearAnnotations()')
          .catch(() => {})
      }
    }
    if (typeof onlyDisplayId === 'number') {
      clearOne(this.overlayWindows.get(onlyDisplayId))
      if (this.activeAnnotationDisplayId === onlyDisplayId) {
        this.activeAnnotationDisplayId = null
      }
    } else {
      for (const win of this.overlayWindows.values()) {
        clearOne(win)
      }
      this.activeAnnotationDisplayId = null
    }
    // 滚动双箭头波流清除时，若虚拟光标正处于滚动态暂隐，立即在原位柔和浮现
    if (this.cursorVisible && this.cursorTempHidden) {
      this.revealCursor()
    }
  }

  private shouldKeepCursorPersistent(): boolean {
    return this.persistentSessionActive || this.cursorPinnedForSession
  }

  private isOverlayWindowBusy(displayId: number): boolean {
    if (this.activeBorderState.active) return true
    if (this.activeForegroundController) return true
    if (this.annotationVisible && this.activeAnnotationDisplayId === displayId) return true
    if ((this.cursorVisible || this.cursorMovesInFlight > 0) && this.activeCursorDisplayId === displayId) {
      return true
    }
    if (this.cursorMovesInFlight > 0 && this.activeCursorDisplayId === null) return true
    return false
  }

  private hideOverlayWindowIfIdle(displayId: number): void {
    if (this.isOverlayWindowBusy(displayId)) return
    const win = this.overlayWindows.get(displayId)
    if (win && !win.isDestroyed()) {
      win.hide()
    }
  }

  private hideIdleOverlayWindows(): void {
    for (const displayId of this.overlayWindows.keys()) {
      this.hideOverlayWindowIfIdle(displayId)
    }
  }

  private getCursorOverlayWindow(): BrowserWindow | null {
    if (this.activeCursorDisplayId !== null) {
      const win = this.overlayWindows.get(this.activeCursorDisplayId)
      if (win && !win.isDestroyed()) return win
    }
    return null
  }

  private hideCursorImmediate(): void {
    this.cursorSeq += 1
    this.clearCursorTimers()
    this.clearCursorRevealTimer()
    this.cursorVisible = false
    this.cursorTempHidden = false
    this.cursorPinnedForSession = false
    this.lastCursorState = null
    this.activeCursorDisplayId = null
    for (const win of this.overlayWindows.values()) {
      if (!win.isDestroyed()) {
        void win.webContents
          .executeJavaScript('window.__cuaCursorClear && window.__cuaCursorClear()')
          .catch(() => {})
      }
    }
    this.hideIdleOverlayWindows()
  }

  revealCursor(): void {
    this.clearCursorRevealTimer()
    if (!this.cursorVisible || !this.cursorTempHidden) {
      this.cursorTempHidden = false
      return
    }
    this.cursorTempHidden = false
    const win = this.getCursorOverlayWindow()
    if (win) {
      void win.webContents
        .executeJavaScript('window.__cuaCursorReveal && window.__cuaCursorReveal()')
        .catch(() => {})
    }
  }

  private scheduleCursorRevealFallback(seq: number, delayMs: number): void {
    this.clearCursorRevealTimer()
    const safeDelay = Math.max(400, delayMs)
    this.cursorRevealTimer = setTimeout(() => {
      if (seq !== this.cursorSeq || !this.cursorVisible || !this.cursorTempHidden) return
      this.revealCursor()
    }, safeDelay)
  }

  private scheduleCursorIdleHide(seq: number): void {
    this.clearCursorTimers()
    // 持续操作会话期间虚拟光标常驻停留在上次目标位置，直到会话结束/急停/显式清除才收起
    if (this.shouldKeepCursorPersistent()) return
    // 非持续动作常驻 30s 后用 1.0s 柔和淡出；淡出中途若有新动作立刻取消淡出并连续滑出
    this.cursorIdleTimer = setTimeout(() => {
      if (seq !== this.cursorSeq || this.shouldKeepCursorPersistent()) return
      const win = this.getCursorOverlayWindow()
      if (win) {
        void win.webContents
          .executeJavaScript('window.__cuaCursorFade && window.__cuaCursorFade()')
          .catch(() => {})
      }
    }, CURSOR_IDLE_HIDE_MS)

    this.cursorHideTimer = setTimeout(() => {
      if (seq !== this.cursorSeq || this.shouldKeepCursorPersistent()) return
      const prevDisplayId = this.activeCursorDisplayId
      this.cursorVisible = false
      this.lastCursorState = null
      this.activeCursorDisplayId = null
      if (prevDisplayId !== null) {
        const win = this.overlayWindows.get(prevDisplayId)
        if (win && !win.isDestroyed()) {
          void win.webContents
            .executeJavaScript('window.__cuaCursorClear && window.__cuaCursorClear()')
            .catch(() => {})
        }
      }
      this.hideIdleOverlayWindows()
    }, CURSOR_IDLE_HIDE_MS + CURSOR_IDLE_FADE_MS)
  }

  clearCursor(): void {
    this.hideCursorImmediate()
  }

  async moveCursor(options: CuaCursorMoveOptions): Promise<void> {
    if (options.signal?.aborted) return
    if (!isFiniteNum(options.x) || !isFiniteNum(options.y)) return

    if (options.persistent === true) {
      this.cursorPinnedForSession = true
    }

    const display = this.getDisplayForPointSafe({
      x: Math.round(options.x),
      y: Math.round(options.y),
    })
    const now = Date.now()
    const plan = planCursorMotion(
      options,
      this.lastCursorState,
      { id: display.id, bounds: display.bounds },
      now,
      this.cursorVisible
    )
    if (!plan) return

    const prevCursorDisplayId = this.activeCursorDisplayId
    let clearedPrevCursor = false
    if (prevCursorDisplayId !== null && prevCursorDisplayId !== display.id) {
      const prevWin = this.overlayWindows.get(prevCursorDisplayId)
      if (prevWin && !prevWin.isDestroyed()) {
        clearedPrevCursor = true
        void prevWin.webContents
          .executeJavaScript('window.__cuaCursorClear && window.__cuaCursorClear()')
          .catch(() => {})
      }
    }

    const seq = ++this.cursorSeq
    this.clearCursorTimers()
    this.clearCursorRevealTimer()
    this.cursorTempHidden = false
    this.cursorMovesInFlight += 1

    try {
      const win = await this.ensureWindowForDisplay(display)
      if (win.isDestroyed() || seq !== this.cursorSeq || options.signal?.aborted) {
        if (clearedPrevCursor && prevCursorDisplayId !== null) {
          if (this.activeCursorDisplayId === prevCursorDisplayId) {
            this.activeCursorDisplayId = null
            this.cursorVisible = false
          }
          this.hideOverlayWindowIfIdle(prevCursorDisplayId)
        }
        return
      }
      // 先 showInactive 完成系统窗口落位（macOS 菜单栏钳制），再以真实 actualBounds 为原点绘制
      if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
        this.hiddenOverlayIdsForBypass.add(display.id)
      } else {
        win.showInactive()
        win.setAlwaysOnTop(true, 'screen-saver')
        win.moveTop()
        this.keepBannerAboveOverlay()
      }
      const actualBounds = win.getBounds()
      const localPlan = offsetCursorPlanForDisplay(plan, actualBounds.x, actualBounds.y)
      const payload = JSON.stringify(localPlan)
      await win.webContents.executeJavaScript(`window.__cuaCursorMove && window.__cuaCursorMove(${payload})`)
      if (win.isDestroyed() || seq !== this.cursorSeq) return

      this.cursorVisible = true
      this.activeCursorDisplayId = display.id
      this.lastCursorState = {
        x: plan.to.x,
        y: plan.to.y,
        displayId: display.id,
        displayBounds: display.bounds,
        updatedAt: Date.now(),
      }
      if (prevCursorDisplayId !== null && prevCursorDisplayId !== display.id) {
        this.hideOverlayWindowIfIdle(prevCursorDisplayId)
      }
      this.scheduleCursorIdleHide(seq)

      const waitForCompletion = options.waitForCompletion !== false
      const explicitZeroDuration = options.durationMs === 0
      const syncWaitMs = explicitZeroDuration ? 0 : computeCursorSyncWaitMs(plan)
      if (waitForCompletion && syncWaitMs > 0 && !options.signal?.aborted) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          }, syncWaitMs)
          options.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (seq === this.cursorSeq && this.cursorVisible && plan.action === 'scroll') {
        this.cursorTempHidden = true
        this.scheduleCursorRevealFallback(seq, plan.scrollRevealMs ?? CURSOR_SCROLL_REVEAL_FALLBACK_MS)
      }
    } catch (err) {
      log.debug('Failed to move virtual cursor:', err)
    } finally {
      this.cursorMovesInFlight = Math.max(0, this.cursorMovesInFlight - 1)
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
    const display = this.getDisplayForBoundsSafe(bounds)
    this.customBannerPosition = { x: bounds.x, y: bounds.y, displayId: display.id }
  }

  private hideBannerWindow(): void {
    this.stopBannerDrag(false)
    this.stopBannerHitPoll()
    this.activeAskCard = null
    this.activeAskCardHeight = 0
    this.setBannerFocusable(false)
    this.setBannerInteractive(false)
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      void this.bannerWin.webContents
        .executeJavaScript('window.__cuaBannerResetEntrance && window.__cuaBannerResetEntrance()')
        .catch(() => {})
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
    const flashPrimaryId = this.activeTargetDisplayId ?? this.activeBorderState.primaryDisplayId
    this.activeTargetBounds = null
    this.activeTargetDisplayId = null
    this.hideCursorImmediate()
    const epoch = ++this.renderEpoch
    // 按 SPEC 契约：急停时边框短闪红色（420ms）后柔和收起
    void this.syncScreenBorders(true, flashPrimaryId, 'red')
    if (this.borderFlashTimer) {
      clearTimeout(this.borderFlashTimer)
    }
    this.borderFlashTimer = setTimeout(() => {
      this.borderFlashTimer = null
      if (epoch !== this.renderEpoch || this.persistentSessionActive || this.activeForegroundController) return
      void this.syncScreenBorders(false, null, 'cobalt')
    }, 420)
    void this.renderOnDisplay(
      [],
      '旗鱼已中止操作',
      epoch,
      'red',
      false,
      '',
      false,
      '',
      'speaking',
      false,
      DEFAULT_STOPPED_IDENTITY_TEXT
    )
      .then((shown) => {
        if (!shown || epoch !== this.renderEpoch) return
        this.scheduleBannerAutoHide(epoch, 1_800)
      })
      .catch(() => {})
  }

  private clearTimers(): void {
    this.clearCanvasTimers()
    this.clearBannerTimers()
    if (this.borderFlashTimer) {
      clearTimeout(this.borderFlashTimer)
      this.borderFlashTimer = null
    }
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

  private async ensureWindowForDisplay(display: Electron.Display): Promise<BrowserWindow> {
    this.ensureScreenListeners()
    const displayId = display.id
    const displayBounds = display.bounds
    const syncBoundsIfChanged = (win: BrowserWindow) => {
      const cur = win.getBounds()
      if (
        cur.x !== displayBounds.x ||
        cur.y !== displayBounds.y ||
        cur.width !== displayBounds.width ||
        cur.height !== displayBounds.height
      ) {
        win.setBounds(displayBounds, false)
      }
    }
    const existing = this.overlayWindows.get(displayId)
    if (existing && !existing.isDestroyed()) {
      syncBoundsIfChanged(existing)
      return existing
    }
    const pending = this.overlayReadyPromises.get(displayId)
    if (pending) {
      const w = await pending
      if (!w.isDestroyed()) {
        syncBoundsIfChanged(w)
        return w
      }
    }

    const createPromise = (async () => {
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
        // 允许覆盖 macOS 顶部菜单栏区域，避免 showInactive 时被 NSWindow.constrainFrameRect 下推到 workArea.y
        enableLargerThanScreen: true,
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
      if (this.occlusionBypassDepth > 0 && !this.usesCssWindowOpacity()) {
        this.savedOverlayOpacities.set(displayId, 1)
        try {
          win.setOpacity(0)
        } catch {
          // ignore
        }
      }

      win.on('closed', () => {
        if (this.overlayWindows.get(displayId) === win) {
          this.overlayWindows.delete(displayId)
        }
        this.appliedBorderByDisplay.delete(displayId)
      })

      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(buildOverlayHtml())
      try {
        await win.loadURL(dataUrl)
      } catch (err) {
        if (!win.isDestroyed()) {
          win.destroy()
        }
        throw err
      }
      // loadURL 期间若服务已 dispose 或该显示器已被拔出，立即销毁防止窗口泄漏
      const stillConnected = this.getAllDisplaysSafe().some((d) => d.id === displayId)
      if (this.disposed || !stillConnected || win.isDestroyed()) {
        if (!win.isDestroyed()) {
          win.destroy()
        }
        return win
      }
      this.overlayWindows.set(displayId, win)
      return win
    })()

    this.overlayReadyPromises.set(displayId, createPromise)
    try {
      return await createPromise
    } finally {
      if (this.overlayReadyPromises.get(displayId) === createPromise) {
        this.overlayReadyPromises.delete(displayId)
      }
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
      // 同步用户设定的状态胶囊不透明度（若当前正在展示 ask_user 卡片则强制 100% 不透明）
      // Windows 下跳过原生 setOpacity 以免触发 SetLayeredWindowAttributes 与 UpdateLayeredWindow 冲突，
      // 改为在 loadURL 完成后通过窗内 CSS opacity 同步。
      if (!this.usesCssWindowOpacity()) {
        if (this.occlusionBypassDepth > 0) {
          this.savedBannerOpacity = this.getEffectiveBannerWindowOpacity()
          try {
            win.setOpacity(0)
          } catch (err) {
            log.debug('Failed to apply bypassed banner opacity:', err)
          }
        } else {
          this.syncBannerWindowOpacity(win)
        }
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
      try {
        await win.loadURL(dataUrl)
      } catch (err) {
        if (!win.isDestroyed()) {
          win.destroy()
        }
        throw err
      }
      if (this.disposed) {
        if (!win.isDestroyed()) {
          win.destroy()
        }
        return win
      }
      this.bannerWin = win
      if (this.usesCssWindowOpacity()) {
        this.syncBannerWindowOpacity(win)
      }
      return win
    })()

    try {
      return await this.bannerReadyPromise
    } finally {
      this.bannerReadyPromise = null
    }
  }

  private resolveAnnotationDisplay(items: CuaOverlayAnnotationItem[]): Electron.Display {
    const anchor = pickAnchorPoint(items)
    if (anchor) {
      return this.getDisplayForPointSafe(anchor)
    }
    if (this.activeTargetBounds) {
      return this.getDisplayForBoundsSafe(this.activeTargetBounds)
    }
    const cursor = screen.getCursorScreenPoint()
    return this.getDisplayForPointSafe(cursor)
  }

  private resolveBannerPlacement(anchor: { x: number; y: number } | null): {
    display: Electron.Display
    savedPosition: CuaSavedBannerPosition | null
  } {
    const displays = this.getAllDisplaysSafe()
    const cursor = screen.getCursorScreenPoint()
    const fallbackDisplay = this.getFallbackDisplay()
    const result = resolveBannerDisplayAndPosition({
      displays,
      activeTargetDisplayId: this.activeTargetDisplayId,
      anchorPoint: anchor,
      customBannerPosition: this.customBannerPosition,
      cursorPoint: cursor,
      fallbackDisplay,
    })
    if (result.clearedStaleCustomPosition) {
      this.customBannerPosition = null
    }
    return { display: result.display, savedPosition: result.savedPosition }
  }

  private resolvePrimaryBorderDisplayId(items: CuaOverlayAnnotationItem[]): number {
    if (this.activeTargetDisplayId !== null) {
      return this.activeTargetDisplayId
    }
    const anchor = pickAnchorPoint(items)
    if (anchor) {
      return this.getDisplayForPointSafe(anchor).id
    }
    if (this.activeCursorDisplayId !== null) {
      return this.activeCursorDisplayId
    }
    return this.resolveBannerPlacement(null).display.id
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
    preserveCaption = false,
    identityText?: string
  ): Promise<boolean> {
    const anchor = pickAnchorPoint(items)
    const tasks: Promise<void>[] = []

    if (items.length > 0) {
      const annotationDisplay = this.resolveAnnotationDisplay(items)
      const prevAnnDisplayId = this.activeAnnotationDisplayId
      if (prevAnnDisplayId !== null && prevAnnDisplayId !== annotationDisplay.id) {
        this.clearAnnotationsLayer(prevAnnDisplayId)
        this.hideOverlayWindowIfIdle(prevAnnDisplayId)
      }
      this.activeAnnotationDisplayId = annotationDisplay.id
      tasks.push(
        (async () => {
          const win = await this.ensureWindowForDisplay(annotationDisplay)
          if (win.isDestroyed() || epoch !== this.renderEpoch) return
          // 先 showInactive 触发 macOS 菜单栏位置钳制，再读取真实 actualBounds，避免首帧坐标偏下跳动
          if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
            this.hiddenOverlayIdsForBypass.add(annotationDisplay.id)
          } else {
            win.showInactive()
            win.setAlwaysOnTop(true, 'screen-saver')
            win.moveTop()
            this.keepBannerAboveOverlay()
          }
          const actualBounds = win.getBounds()
          const relativeItems = offsetItemsForDisplay(items, actualBounds.x, actualBounds.y)
          const payload = JSON.stringify({ items: relativeItems, banner: '', bannerTone })
          await win.webContents.executeJavaScript(`window.__cuaOverlayRender && window.__cuaOverlayRender(${payload})`)
        })()
      )
    } else if (this.overlayWindows.size > 0) {
      this.clearAnnotationsLayer()
      this.hideIdleOverlayWindows()
    }

    if (banner) {
      if (identityText !== undefined) {
        this.currentIdentityText = identityText
      }
      const resolvedIdentity = identityText !== undefined ? identityText : this.currentIdentityText
      const placement = this.resolveBannerPlacement(anchor)
      tasks.push(
        (async () => {
          const targetHeight = this.activeAskCard ? BANNER_ASK_WIN_HEIGHT : BANNER_WIN_HEIGHT
          const bannerBounds = computeBannerWindowBounds(
            placement.display.workArea,
            placement.savedPosition,
            targetHeight
          )
          const bWin = await this.ensureBannerWindow(bannerBounds)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          const resolvedBorderTone: CuaScreenBorderTone =
            bannerTone === 'accent'
              ? 'accent'
              : bannerTone === 'green'
                ? 'green'
                : bannerTone === 'red'
                  ? 'red'
                  : 'cobalt'
          const payload = JSON.stringify({
            banner,
            bannerTone,
            borderTone: resolvedBorderTone,
            ...(this.usesCssWindowOpacity() ? { bannerOpacity: this.getEffectiveBannerWindowOpacity() } : {}),
            pulse,
            hint,
            canStop,
            caption,
            captionKind,
            preserveCaption,
            appTarget: this.currentBannerAppTarget,
            identityText: resolvedIdentity,
          })
          await bWin.webContents.executeJavaScript(`window.__cuaBannerRender && window.__cuaBannerRender(${payload})`)
          if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          if (this.activeAskCard) {
            const askPayload = JSON.stringify(this.activeAskCard)
            await bWin.webContents.executeJavaScript(`window.__cuaBannerAsk && window.__cuaBannerAsk(${askPayload})`)
            if (bWin.isDestroyed() || epoch !== this.renderEpoch) return
          }
          if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
            this.bannerHiddenForBypass = true
          } else {
            bWin.showInactive()
            this.raiseBannerWindowToTop(bWin)
            this.startBannerHitPoll(bWin)
          }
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
    const display = this.resolveAnnotationDisplay(normalized)
    const prevAnnDisplayId = this.activeAnnotationDisplayId
    if (prevAnnDisplayId !== null && prevAnnDisplayId !== display.id) {
      this.clearAnnotationsLayer(prevAnnDisplayId)
      this.hideOverlayWindowIfIdle(prevAnnDisplayId)
    }
    this.activeAnnotationDisplayId = display.id
    try {
      const win = await this.ensureWindowForDisplay(display)
      if (win.isDestroyed()) return
      // 先 showInactive 完成系统窗口落位（macOS 菜单栏钳制），再以真实 actualBounds 为原点绘制瞄准准星
      if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
        this.hiddenOverlayIdsForBypass.add(display.id)
      } else {
        win.showInactive()
        win.setAlwaysOnTop(true, 'screen-saver')
        win.moveTop()
        this.keepBannerAboveOverlay()
      }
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
      const targetWin =
        this.activeAnnotationDisplayId !== null
          ? this.overlayWindows.get(this.activeAnnotationDisplayId)
          : undefined
      if (targetWin && !targetWin.isDestroyed()) {
        void targetWin.webContents
          .executeJavaScript('window.__cuaOverlayFade && window.__cuaOverlayFade()')
          .catch(() => {})
      }
    }, fadeDelay)

    this.canvasHideTimer = setTimeout(() => {
      if (epoch !== this.renderEpoch) return
      if (clearAnnotationFlag) {
        this.annotationVisible = false
      }
      this.clearAnnotationsLayer()
      if (!this.activeForegroundController) {
        this.hideIdleOverlayWindows()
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
    const identityText = this.persistentSessionActive ? DEFAULT_OPERATING_IDENTITY_TEXT : ''
    const shown = await this.renderOnDisplay(
      normalized,
      banner,
      epoch,
      'accent',
      false,
      'Esc 清除',
      false,
      '',
      'speaking',
      false,
      identityText
    )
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

    const identityText = this.persistentSessionActive ? DEFAULT_OPERATING_IDENTITY_TEXT : ''
    void this.renderOnDisplay(items, banner, epoch, tone, false, '', false, '', 'speaking', false, identityText)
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
    this.clearCursorTimers()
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
    const identityText =
      options.identityText !== undefined
        ? options.identityText
        : options.suspendEscShortcut
          ? DEFAULT_WAITING_IDENTITY_TEXT
          : DEFAULT_OPERATING_IDENTITY_TEXT
    const borderTone: CuaScreenBorderTone =
      options.borderTone ?? (options.suspendEscShortcut ? 'accent' : tone === 'red' ? 'red' : 'cobalt')
    const primaryDisplayId = this.resolvePrimaryBorderDisplayId(items)
    const epoch = ++this.renderEpoch

    void this.syncScreenBorders(true, primaryDisplayId, borderTone)

    void this.renderOnDisplay(
      items,
      banner,
      epoch,
      tone,
      pulse,
      hint,
      canStop,
      caption,
      captionKind,
      false,
      identityText
    )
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
              true,
              DEFAULT_OPERATING_IDENTITY_TEXT
            ).catch((err) => {
              log.debug('Failed to transition persistent banner to thinking state:', err)
            })
          }, options.transitionToThinkingAfterMs)
        }
      })
      .catch((err) => {
        log.warn('Failed to render persistent status overlay:', err)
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
      identityText: this.currentIdentityText || DEFAULT_OPERATING_IDENTITY_TEXT,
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
    const placement = this.resolveBannerPlacement(null)
    const bannerBounds = computeBannerWindowBounds(
      placement.display.workArea,
      placement.savedPosition,
      BANNER_ASK_WIN_HEIGHT
    )
    void this.ensureBannerWindow(bannerBounds)
      .then(async (bWin) => {
        if (bWin.isDestroyed() || this.activeAskCard !== normalized) return
        this.syncBannerWindowOpacity(bWin)
        const askPayload = JSON.stringify(normalized)
        await bWin.webContents.executeJavaScript(`window.__cuaBannerAsk && window.__cuaBannerAsk(${askPayload})`)
        if (bWin.isDestroyed() || this.activeAskCard !== normalized) return
        if (this.usesCssWindowOpacity() && this.occlusionBypassDepth > 0) {
          this.bannerHiddenForBypass = true
        } else {
          bWin.showInactive()
          this.raiseBannerWindowToTop(bWin)
          this.startBannerHitPoll(bWin)
        }
      })
      .catch((err) => {
        log.warn('Failed to show ask card overlay:', err)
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
    this.syncBannerWindowOpacity(bWin)
    void bWin.webContents
      .executeJavaScript('window.__cuaBannerAsk && window.__cuaBannerAsk(null)')
      .catch(() => {})
    const placement = this.resolveBannerPlacement(null)
    const compactBounds = computeBannerWindowBounds(
      placement.display.workArea,
      placement.savedPosition,
      BANNER_WIN_HEIGHT
    )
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
    this.activeTargetBounds = null
    this.activeTargetDisplayId = null
    void this.syncScreenBorders(false, null, 'cobalt')
    this.hideCursorImmediate()
    if (!this.persistentSessionActive && !this.activeForegroundController) {
      this.customBannerPosition = null
      return
    }
    this.persistentSessionActive = false
    this.clearBannerTimers()
    this.releaseEscShortcutIfIdle()
    if (this.activeForegroundController) return

    const banner = options?.banner?.trim()
    if (!banner) {
      this.customBannerPosition = null
      this.hideBannerWindow()
      return
    }

    const lingerMs = clampDurationMs(options?.lingerMs ?? 3_000)
    const tone: CuaOverlayColor = options?.tone ?? 'green'
    const hint = options?.hint ?? ''
    const caption = options?.caption ?? ''
    const captionKind = options?.captionKind ?? 'speaking'
    const identityText = tone === 'red' ? DEFAULT_STOPPED_IDENTITY_TEXT : DEFAULT_FINISHED_IDENTITY_TEXT
    const epoch = ++this.renderEpoch

    const renderPromise = this.renderOnDisplay(
      [],
      banner,
      epoch,
      tone,
      false,
      hint,
      false,
      caption,
      captionKind,
      false,
      identityText
    )
    // renderOnDisplay 首个同步段已读取本次收尾所需的 placement，立即同步重置拖放记忆避免跨会话竞态
    this.customBannerPosition = null
    void renderPromise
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
    this.currentIdentityText = ''
    this.activeTargetBounds = null
    this.activeTargetDisplayId = null
    this.customBannerPosition = null
    void this.syncScreenBorders(false, null, 'cobalt')
    this.hideCursorImmediate()
    for (const win of this.overlayWindows.values()) {
      if (!win.isDestroyed()) {
        win.hide()
      }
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
      this.clearCursorTimers()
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
    const primaryDisplayId = this.resolvePrimaryBorderDisplayId(items)
    void this.syncScreenBorders(true, primaryDisplayId, 'cobalt')
    let renderFinished = false
    let renderShown = false
    let pendingLinger = false

    const scheduleReleaseLinger = () => {
      if (options?.keepBannerOnRelease || this.persistentSessionActive) {
        if (items.length > 0) {
          this.scheduleCanvasAutoHide(epoch, lingerMs, false)
        }
      } else {
        void this.syncScreenBorders(false, null, 'cobalt')
        this.scheduleAutoHide(epoch, lingerMs, false)
      }
    }

    void this.renderOnDisplay(
      items,
      banner,
      epoch,
      'accent',
      true,
      '',
      true,
      caption,
      captionKind,
      false,
      DEFAULT_OPERATING_IDENTITY_TEXT
    )
      .then((shown) => {
        renderFinished = true
        renderShown = shown
        if (pendingLinger && shown && epoch === this.renderEpoch && !this.activeForegroundController) {
          scheduleReleaseLinger()
        }
      })
      .catch((err) => {
        renderFinished = true
        log.warn('Failed to show foreground overlay hint:', err)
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
      const ownWindows = new Set<BrowserWindow>(this.overlayWindows.values())
      if (this.bannerWin) ownWindows.add(this.bannerWin)
      const hostWindows = BrowserWindow.getAllWindows().filter(
        (w) => !w.isDestroyed() && !ownWindows.has(w)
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
    this.disposed = true
    this.unbindScreenListeners()
    this.stopBannerDrag(false)
    this.stopBannerHitPoll()
    this.bannerInteractive = false
    this.clearTimers()
    this.clearCursorTimers()
    this.clearCursorRevealTimer()
    this.cursorVisible = false
    this.cursorTempHidden = false
    this.cursorPinnedForSession = false
    this.cursorMovesInFlight = 0
    this.lastCursorState = null
    this.activeCursorDisplayId = null
    this.activeAnnotationDisplayId = null
    this.activeTargetBounds = null
    this.activeTargetDisplayId = null
    this.activeBorderState = { active: false, primaryDisplayId: null, tone: 'cobalt' }
    this.appliedBorderByDisplay.clear()
    this.persistentSessionActive = false
    this.annotationVisible = false
    this.activeForegroundController = null
    this.customBannerPosition = null
    this.currentIdentityText = ''
    if (this.escRegistered) {
      try {
        globalShortcut.unregister('Escape')
      } catch {
        // ignore
      }
      this.escRegistered = false
    }
    for (const win of this.overlayWindows.values()) {
      if (!win.isDestroyed()) {
        win.destroy()
      }
    }
    this.overlayWindows.clear()
    this.overlayReadyPromises.clear()
    this.savedOverlayOpacities.clear()
    if (this.bannerWin && !this.bannerWin.isDestroyed()) {
      this.bannerWin.destroy()
    }
    this.bannerWin = null
  }
}

export const cuaOverlayService = new CuaOverlayService()
