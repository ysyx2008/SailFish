/**
 * 首页旗鱼头像对话气泡的台词生成（单次轻调用 + 预置短句）。
 *
 * 原则：
 * - 有真实素材（后台事件、关切异常、待办、近期话题、或低概率实用提示）时才调用 AI，
 *   结合人设（名字、MBTI、IDENTITY / SOUL）自然发挥；
 * - 无实质素材或用户随手戳头像时，优先使用克制自然的预置短句，避免轻量模型硬编废话。
 */

import type { AiMessage } from './ai.service'
import type { SensorEvent } from './sensor/types'
import { createLogger } from '../utils/logger'

const log = createLogger('WelcomeMascotBubble')

export const WELCOME_MASCOT_MAX_CHARS_ZH = 24
export const WELCOME_MASCOT_MAX_CHARS_EN = 68

export type WelcomeMascotTrigger = 'open' | 'click' | 'event'
export type TimePeriodKey = 'lateNight' | 'morning' | 'midday' | 'afternoon' | 'evening'

export interface WelcomeMascotContext {
  trigger: WelcomeMascotTrigger
  language: string
  agentName: string
  mbti?: string | null
  mbtiStyle?: string | null
  identitySnippet?: string
  soulSnippet?: string
  timeLabel: string
  /** 当前时段，用于无真料时的预置问候选择 */
  timePeriod?: TimePeriodKey
  daysTogether: number
  trustLabel?: string
  watchAnomalyCount?: number
  watchAnomalyNames?: string[]
  openTodoCount?: number
  overdueTodoCount?: number
  openTodoTitles?: string[]
  /** 来自 Sensor EventBus 近期缓冲的有效动态摘要 */
  recentEventSummary?: string
  tipHint?: string
  eventSummary?: string
  recentLines?: string[]
}

export interface WelcomeMascotResult {
  success: boolean
  text?: string
  skipped?: boolean
  error?: string
  /** 来源：ai 模型生成 / preset 预置短句 */
  source?: 'ai' | 'preset'
  /** 本次气泡依据的真实出处摘要，供用户点击回复跳进联络时带去上下文 */
  contextHint?: string
}

type ChatFn = (messages: AiMessage[]) => Promise<string>

const TRUST_LABEL_ZH: Record<string, string> = {
  stranger: '初识',
  acquaintance: '熟络',
  familiar: '老搭档',
  confidant: '默契挚友',
}

const TRUST_LABEL_EN: Record<string, string> = {
  stranger: 'new',
  acquaintance: 'getting acquainted',
  familiar: 'familiar partner',
  confidant: 'close confidant',
}

/** 适合秘书以第一人称随口分享、不破墙的实用小技巧（替代首页底部 30 条软件功能说明） */
const MASCOT_TIPS_ZH: readonly string[] = [
  '文件或文档可以直接拖进输入框，我可以帮你读和整理',
  '终端报错时，选中内容就能直接叫我帮你排查',
  '重要的事顺口告诉我记下来，之后再聊我还会记得',
  '想长期盯着某件事，可以让我建个定时关切帮你看着',
]

const MASCOT_TIPS_EN: readonly string[] = [
  'You can drop files right into the input box for me to read',
  'Select any terminal error to ask me to diagnose it',
  'Tell me anything important to remember for future sessions',
  'I can set up a background watch if you want me to monitor something',
]

const PRESET_CLICK_ZH: readonly string[] = [
  '在呢，有什么需要帮忙的？',
  '随时在，直接说就行。',
  '嗯？找我有事？',
  '我在听，说吧。',
  '有事随时叫我。',
  '在岗，吩咐吧。',
]

const PRESET_CLICK_EN: readonly string[] = [
  'Right here—what can I help with?',
  'I am around, just say the word.',
  'Need a hand with something?',
  'Listening, go ahead.',
  'Here whenever you need me.',
]

const PRESET_OPEN_ZH: Record<TimePeriodKey, readonly string[]> = {
  lateNight: [
    '这么晚还在忙，注意休息。',
    '夜深了，有杂事交给我来处理吧。',
    '还没睡呀，需要我搭把手吗？',
  ],
  morning: [
    '早安，今天先从哪件事开始？',
    '早上好，有需要随时叫我。',
    '新的一天，手头有什么要一起推进的？',
  ],
  midday: [
    '中午好，记得先吃口饭。',
    '午休时间，有杂事丢给我就行。',
    '中午了，歇口气再接着忙吧。',
  ],
  afternoon: [
    '下午好，有什么要帮忙的直接说。',
    '下午了，需要我帮你盯什么吗？',
    '回来啦，手头的事进展顺利吗？',
  ],
  evening: [
    '傍晚了，今天收尾有什么要我搭把手的？',
    '忙了一天，剩下的交给我整理吧。',
    '傍晚好，还有什么没收尾的事吗？',
  ],
}

const PRESET_OPEN_EN: Record<TimePeriodKey, readonly string[]> = {
  lateNight: [
    'Still up late—remember to get some rest.',
    'Late night session? Hand me the busywork.',
  ],
  morning: [
    'Good morning—what are we tackling first?',
    'Morning! Let me know if you need a hand.',
  ],
  midday: [
    'Midday already—remember to grab a bite.',
    'Taking a quick lunch break? I am here if needed.',
  ],
  afternoon: [
    'Good afternoon—what can I help you with?',
    'Welcome back. Need me to keep an eye on anything?',
  ],
  evening: [
    'Evening—anything left to wrap up today?',
    'Winding down for the day? Let me know if I can help.',
  ],
}

export function getTimePeriod(date: Date): TimePeriodKey {
  const hour = date.getHours()
  if (hour < 6 || hour >= 22) return 'lateNight'
  if (hour < 12) return 'morning'
  if (hour < 14) return 'midday'
  if (hour < 18) return 'afternoon'
  return 'evening'
}

export function formatTrustLabel(trustLevel: string | undefined, language: string): string {
  const isEn = language.toLowerCase().startsWith('en')
  const map = isEn ? TRUST_LABEL_EN : TRUST_LABEL_ZH
  return (trustLevel && map[trustLevel]) || (isEn ? 'familiar partner' : '熟络')
}

export function formatTimeLabel(date: Date, language: string): string {
  const isEn = language.toLowerCase().startsWith('en')
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const hour = date.getHours()

  if (isEn) {
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const period =
      hour < 6 ? 'late night'
        : hour < 11 ? 'morning'
          : hour < 14 ? 'midday'
            : hour < 18 ? 'afternoon'
              : hour < 22 ? 'evening'
                : 'late night'
    return `${y}-${m}-${d} ${weekdays[date.getDay()]} ${hh}:${mm} (${period})`
  }

  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
  const period =
    hour < 6 ? '凌晨'
      : hour < 9 ? '清晨'
        : hour < 12 ? '上午'
          : hour < 14 ? '午间'
            : hour < 18 ? '下午'
              : hour < 22 ? '傍晚'
                : '深夜'
  return `${y}-${m}-${d} ${weekdays[date.getDay()]} ${hh}:${mm}（${period}）`
}

/** 按低概率挑选一条适合旗鱼口吻的实用小技巧；不命中返回 undefined */
export function maybePickMascotTip(
  language: string,
  probability = 0.2,
  randomFn: () => number = Math.random
): string | undefined {
  if (randomFn() >= probability) return undefined
  const pool = language.toLowerCase().startsWith('en') ? MASCOT_TIPS_EN : MASCOT_TIPS_ZH
  return pool[Math.floor(randomFn() * pool.length)]
}

/** 判断上下文里是否真的有值得调用 AI 发挥的实质线索 */
export function hasSubstantiveMascotCues(ctx: WelcomeMascotContext): boolean {
  if (ctx.trigger === 'event' && ctx.eventSummary?.trim()) return true
  if (ctx.recentEventSummary?.trim()) return true
  if ((ctx.watchAnomalyCount ?? 0) > 0) return true
  if ((ctx.watchAnomalyNames?.length ?? 0) > 0) return true
  if ((ctx.openTodoCount ?? 0) > 0) return true
  if ((ctx.openTodoTitles?.length ?? 0) > 0) return true
  if (ctx.trigger !== 'event' && ctx.tipHint?.trim()) return true
  return false
}

/** 提炼本次气泡依据的真实出处，便于用户点击回复跳进联络时对齐上下文 */
export function buildMascotContextHint(ctx: WelcomeMascotContext): string | undefined {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  if (ctx.trigger === 'event' && ctx.eventSummary?.trim()) {
    return ctx.eventSummary.trim()
  }
  if (ctx.recentEventSummary?.trim()) {
    return ctx.recentEventSummary.trim()
  }
  if (ctx.watchAnomalyNames && ctx.watchAnomalyNames.length > 0) {
    const names = ctx.watchAnomalyNames.slice(0, 2).join(isEn ? ', ' : '、')
    return isEn ? `Watch anomalies: ${names}` : `异常关切：${names}`
  }
  if (ctx.watchAnomalyCount && ctx.watchAnomalyCount > 0) {
    return isEn ? `${ctx.watchAnomalyCount} watch anomaly(ies)` : `有 ${ctx.watchAnomalyCount} 项异常关切`
  }
  if (ctx.openTodoTitles && ctx.openTodoTitles.length > 0) {
    const titles = ctx.openTodoTitles.slice(0, 2).join(isEn ? ' / ' : '、')
    return isEn ? `Open todos: ${titles}` : `待办事项：${titles}`
  }
  if (ctx.openTodoCount && ctx.openTodoCount > 0) {
    return isEn ? `${ctx.openTodoCount} open todo(s)` : `有 ${ctx.openTodoCount} 项未完成待办`
  }
  return undefined
}

/** 从 Sensor EventBus 近期事件缓冲中挑出最近一条适合首页气泡提及的动态 */
export function pickRecentSensorEventForMascot(
  events: readonly SensorEvent[],
  language: string,
  nowMs = Date.now(),
  maxAgeMs = 30 * 60_000
): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i]
    if (!evt) continue
    if (typeof evt.timestamp === 'number' && nowMs - evt.timestamp > maxAgeMs) continue
    const formatted = formatSensorEventForMascot(evt, language)
    if (formatted?.summary) return formatted.summary
  }
  return undefined
}

export interface MascotTodoCandidate {
  title?: string
  dueDate?: string
}

/** 仅筛选「已逾期」或「今天内到期」的待办给首页气泡，避免提前念叨明天或更远的安排 */
export function filterTodayOrOverdueTodos<T extends MascotTodoCandidate>(
  todos: readonly T[],
  now = new Date()
): { overdueCount: number; urgent: T[] } {
  const nowMs = now.getTime()
  const endOfTodayMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    23,
    59,
    59,
    999
  ).getTime()

  const overdue: Array<{ item: T; dueMs: number }> = []
  const dueToday: Array<{ item: T; dueMs: number }> = []

  for (const item of todos) {
    if (!item.dueDate) continue
    const dueMs = Date.parse(item.dueDate)
    if (!Number.isFinite(dueMs)) continue
    if (dueMs < nowMs) {
      overdue.push({ item, dueMs })
    } else if (dueMs <= endOfTodayMs) {
      dueToday.push({ item, dueMs })
    }
  }

  overdue.sort((a, b) => a.dueMs - b.dueMs)
  dueToday.sort((a, b) => a.dueMs - b.dueMs)

  return {
    overdueCount: overdue.length,
    urgent: [...overdue, ...dueToday].map(x => x.item),
  }
}

/** 挑选一条克制自然的预置短句，尽量避开最近刚说过的句子 */
export function pickPresetMascotLine(
  ctx: Pick<WelcomeMascotContext, 'trigger' | 'language' | 'timePeriod' | 'recentLines'>,
  randomFn: () => number = Math.random
): string {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  let pool: readonly string[]
  if (ctx.trigger === 'click') {
    pool = isEn ? PRESET_CLICK_EN : PRESET_CLICK_ZH
  } else {
    const period = ctx.timePeriod ?? getTimePeriod(new Date())
    pool = isEn ? PRESET_OPEN_EN[period] : PRESET_OPEN_ZH[period]
  }
  const recentSet = new Set((ctx.recentLines ?? []).map(s => s.trim()))
  const fresh = pool.filter(line => !recentSet.has(line))
  const candidates = fresh.length > 0 ? fresh : pool
  return candidates[Math.floor(randomFn() * candidates.length)]
}

/** 从传感器事件提取适合旗鱼气泡随口一提的简短摘要；不适合冒泡的内部事件返回 null */
export function formatSensorEventForMascot(
  event: SensorEvent,
  language: string
): { kind: string; summary: string } | null {
  const isEn = language.toLowerCase().startsWith('en')
  const payload = event.payload || {}

  switch (event.type) {
    case 'email': {
      const subject = typeof payload.subject === 'string' ? payload.subject.trim().slice(0, 30) : ''
      const from = typeof payload.from === 'string' ? payload.from.trim().slice(0, 24) : ''
      const detail = subject || from
      return {
        kind: 'email',
        summary: isEn
          ? (detail ? `New email received (${detail}), going to check it` : 'New email received, going to check it')
          : (detail ? `刚收到一封新邮件（${detail}），正要去看看` : '刚收到一封新邮件，正要去看看'),
      }
    }
    case 'calendar': {
      // 日历同步/增删变动事件可能是明天或更远的日程，不当作「快到了」冒泡
      if (payload.eventType === 'changed') return null
      const title = typeof payload.title === 'string'
        ? payload.title.trim().slice(0, 24)
        : (typeof payload.summary === 'string' ? payload.summary.trim().slice(0, 24) : '')
      const minutes = typeof payload.minutesUntilStart === 'number' && payload.minutesUntilStart > 0
        ? Math.round(payload.minutesUntilStart)
        : null
      return {
        kind: 'calendar',
        summary: isEn
          ? (title
            ? (minutes ? `Calendar event in ${minutes} min: ${title}` : `Upcoming calendar event: ${title}`)
            : 'An upcoming calendar event is starting soon')
          : (title
            ? (minutes ? `有个日程 ${minutes} 分钟后开始：${title}` : `有个日程快到了：${title}`)
            : '有个日程马上要开始了'),
      }
    }
    case 'file_change': {
      const filename = typeof payload.filename === 'string'
        ? payload.filename.trim().slice(0, 24)
        : (typeof payload.path === 'string' ? payload.path.split(/[\\/]/).pop()?.slice(0, 24) ?? '' : '')
      return {
        kind: 'file_change',
        summary: isEn
          ? (filename ? `Watched file changed: ${filename}` : 'A watched file just changed')
          : (filename ? `关注的文件有变动：${filename}` : '关注的文件刚刚有变动'),
      }
    }
    case 'watch_failure': {
      const name = typeof payload.watchName === 'string' ? payload.watchName.trim().slice(0, 20) : ''
      return {
        kind: 'watch_failure',
        summary: isEn
          ? (name ? `Watch check "${name}" hit an issue` : 'A background watch check hit an issue')
          : (name ? `关切「${name}」刚才没跑通` : '有项关切巡检刚才异常了'),
      }
    }
    case 'http_probe':
    case 'command_probe': {
      const name = typeof payload.watchName === 'string' ? payload.watchName.trim().slice(0, 20) : ''
      return {
        kind: event.type,
        summary: isEn
          ? (name ? `Monitor "${name}" triggered an update` : 'A background monitor just triggered')
          : (name ? `监控「${name}」触发了一条动态，我去瞄一眼` : '后台监控触发了一条动态，我去看看'),
      }
    }
    default:
      return null
  }
}

export function buildWelcomeMascotPrompt(ctx: WelcomeMascotContext): string {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const maxChars = isEn ? WELCOME_MASCOT_MAX_CHARS_EN : WELCOME_MASCOT_MAX_CHARS_ZH
  const name = ctx.agentName?.trim() || (isEn ? 'SailFish' : '旗鱼')

  const triggerDesc = isEn
    ? (ctx.trigger === 'click'
      ? 'User just said hi on the home screen'
      : ctx.trigger === 'event'
        ? 'A live background event just happened while the user is on the home screen'
        : 'User just opened or returned to the home screen')
    : (ctx.trigger === 'click'
      ? '用户刚在首页向你打了个招呼'
      : ctx.trigger === 'event'
        ? '用户停留在首页时，后台刚发生了一件动态'
        : '用户刚打开或回到首页')

  const personaLines: string[] = []
  if (ctx.mbti) personaLines.push(`MBTI: ${ctx.mbti}`)
  if (ctx.mbtiStyle) personaLines.push(ctx.mbtiStyle.trim().slice(0, 220))
  if (ctx.identitySnippet) personaLines.push(ctx.identitySnippet.trim().slice(0, 180))
  if (ctx.soulSnippet) personaLines.push(ctx.soulSnippet.trim().slice(0, 180))

  const clueLines: string[] = []
  if (ctx.trigger === 'event' && ctx.eventSummary) {
    clueLines.push(isEn ? `- Live event (primary): ${ctx.eventSummary}` : `- 刚发生的动态（优先回应）：${ctx.eventSummary}`)
  } else if (ctx.recentEventSummary) {
    clueLines.push(isEn ? `- Recent event: ${ctx.recentEventSummary}` : `- 刚才发生的动态：${ctx.recentEventSummary}`)
  }
  if (ctx.watchAnomalyNames && ctx.watchAnomalyNames.length > 0) {
    const names = ctx.watchAnomalyNames.slice(0, 2).join(isEn ? ', ' : '、')
    clueLines.push(isEn ? `- Watch anomalies: ${names}` : `- 异常关切：${names}`)
  } else if (ctx.watchAnomalyCount && ctx.watchAnomalyCount > 0) {
    clueLines.push(isEn ? `- Watch anomalies: ${ctx.watchAnomalyCount}` : `- 异常关切：${ctx.watchAnomalyCount} 项`)
  }
  if (ctx.openTodoTitles && ctx.openTodoTitles.length > 0) {
    const titles = ctx.openTodoTitles.slice(0, 2).join(isEn ? ' / ' : '、')
    const overdue = ctx.overdueTodoCount && ctx.overdueTodoCount > 0
      ? (isEn ? ` (${ctx.overdueTodoCount} overdue)` : `（其中逾期 ${ctx.overdueTodoCount} 项）`)
      : ''
    clueLines.push(isEn ? `- Open todos: ${titles}${overdue}` : `- 待办事项：${titles}${overdue}`)
  } else if (ctx.openTodoCount && ctx.openTodoCount > 0) {
    const overdue = ctx.overdueTodoCount && ctx.overdueTodoCount > 0
      ? (isEn ? `, ${ctx.overdueTodoCount} overdue` : `，其中逾期 ${ctx.overdueTodoCount} 项`)
      : ''
    clueLines.push(isEn ? `- Open todos: ${ctx.openTodoCount}${overdue}` : `- 待办事项：${ctx.openTodoCount} 项${overdue}`)
  }
  if (ctx.tipHint && ctx.trigger !== 'event') {
    clueLines.push(
      isEn
        ? `- Optional practical tip: ${ctx.tipHint}`
        : `- 可随口提一句的实用小提示：${ctx.tipHint}`
    )
  }

  const recentBlock = ctx.recentLines && ctx.recentLines.length > 0
    ? (isEn
      ? `\nRecently said (avoid repeating):\n${ctx.recentLines.slice(-8).map(l => `- ${l}`).join('\n')}`
      : `\n最近刚说过的句子（避免重复）：\n${ctx.recentLines.slice(-8).map(l => `- ${l}`).join('\n')}`)
    : ''

  if (isEn) {
    return `You are "${name}", a desktop AI secretary shown as a small speech bubble above your mascot on the home screen. This is not a system alert.

Context:
- Trigger: ${triggerDesc}
- Time: ${ctx.timeLabel}
- Bond: together for ${ctx.daysTogether} days (${ctx.trustLabel || 'familiar partner'})
${personaLines.length > 0 ? `- Persona (speak naturally in this MBTI & character):\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- Topics available (pick at most one; do not cram multiple items into one line):\n${clueLines.join('\n')}` : ''}${recentBlock}

Output format:
- Output ONLY the single line itself — no quotes, prefix, emoji, or line breaks
- English, within ${maxChars} characters`
  }

  return `你是桌面秘书「${name}」，这句话会显示在软件首页你头像上方的气泡里，不是系统通知。

当前处境：
- 触发：${triggerDesc}
- 时间：${ctx.timeLabel}
- 关系：已相伴 ${ctx.daysTogether} 天（${ctx.trustLabel || '熟络'}）
${personaLines.length > 0 ? `- 人设（按此性格和语气自然发挥）：\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- 眼下可提的事（每次只挑其中一件说，不把多件事硬拼进一句）：\n${clueLines.join('\n')}` : ''}${recentBlock}

输出格式：
- 只输出这一句话本身，不加引号、前缀、emoji 或换行
- 中文，控制在 ${maxChars} 字以内`
}

export function normalizeMascotLine(raw: string, language: string): string {
  const isEn = language.toLowerCase().startsWith('en')
  const maxChars = isEn ? WELCOME_MASCOT_MAX_CHARS_EN : WELCOME_MASCOT_MAX_CHARS_ZH
  const firstLine = (raw || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .find(Boolean) ?? ''
  const cleaned = firstLine
    .replace(/^["'“”‘’「『（(]+|["'“”‘’」』）)]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= maxChars) return cleaned
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

export interface GenerateWelcomeMascotOptions {
  /** 测试注入随机数 */
  randomFn?: () => number
  /** click 且有真料时，走 AI 的概率（默认 0.5，其余走预置短句） */
  clickAiProbability?: number
}

export async function generateWelcomeMascotLine(
  chat: ChatFn,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions = {}
): Promise<WelcomeMascotResult> {
  const randomFn = options.randomFn ?? Math.random
  const hasCues = hasSubstantiveMascotCues(ctx)

  // 无实质线索时，直接返回克制自然的预置短句，不硬逼模型造句
  if (!hasCues) {
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
    }
  }

  // 用户随手戳头像且有线索时，一半走预置秒回，一半让 AI 结合线索自然搭话
  const clickAiProb = options.clickAiProbability ?? 0.5
  if (ctx.trigger === 'click' && randomFn() >= clickAiProb) {
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
    }
  }

  try {
    const prompt = buildWelcomeMascotPrompt(ctx)
    const raw = await chat([{ role: 'user', content: prompt }])
    const text = normalizeMascotLine(raw, ctx.language)
    if (!text) {
      return { success: false, error: 'empty_response' }
    }
    return {
      success: true,
      text,
      source: 'ai',
      contextHint: buildMascotContextHint(ctx),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.debug(`Welcome mascot line generation skipped/failed: ${msg}`)
    return { success: false, error: msg }
  }
}
