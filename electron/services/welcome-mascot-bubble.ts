/**
 * 首页旗鱼头像对话气泡的 AI 台词生成（非 Agent 循环，单次轻调用）。
 *
 * 结合人设（名字、MBTI、IDENTITY / SOUL）、当下时间、羁绊、轻工作线索、
 * 随机使用小技巧以及后台实时事件，生成一句简短、克制、带性格甚至略带俏皮的随口搭话。
 */

import type { AiMessage } from './ai.service'
import type { SensorEvent } from './sensor/types'
import { createLogger } from '../utils/logger'

const log = createLogger('WelcomeMascotBubble')

export const WELCOME_MASCOT_MAX_CHARS_ZH = 16
export const WELCOME_MASCOT_MAX_CHARS_EN = 45

export type WelcomeMascotTrigger = 'open' | 'click' | 'event'

export interface WelcomeMascotContext {
  trigger: WelcomeMascotTrigger
  language: string
  agentName: string
  mbti?: string | null
  mbtiStyle?: string | null
  identitySnippet?: string
  soulSnippet?: string
  timeLabel: string
  daysTogether: number
  trustLabel?: string
  watchAnomalyCount?: number
  openTodoCount?: number
  overdueTodoCount?: number
  recentTitles?: string[]
  tipHint?: string
  eventSummary?: string
  recentLines?: string[]
}

export interface WelcomeMascotResult {
  success: boolean
  text?: string
  skipped?: boolean
  error?: string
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
      const title = typeof payload.title === 'string'
        ? payload.title.trim().slice(0, 24)
        : (typeof payload.summary === 'string' ? payload.summary.trim().slice(0, 24) : '')
      return {
        kind: 'calendar',
        summary: isEn
          ? (title ? `Upcoming calendar event: ${title}` : 'An upcoming calendar event is starting soon')
          : (title ? `有个日程快到了：${title}` : '有个日程马上要开始了'),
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
      ? 'User just poked/clicked your mascot avatar'
      : ctx.trigger === 'event'
        ? 'A live background event just happened while the user is on the home screen'
        : 'User just opened or returned to the home screen')
    : (ctx.trigger === 'click'
      ? '用户刚刚点了一下你的头像'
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
  }
  if (ctx.watchAnomalyCount && ctx.watchAnomalyCount > 0) {
    clueLines.push(isEn ? `- Watch anomalies: ${ctx.watchAnomalyCount}` : `- 关切异常：${ctx.watchAnomalyCount} 项`)
  }
  if (ctx.openTodoCount && ctx.openTodoCount > 0) {
    const overdue = ctx.overdueTodoCount && ctx.overdueTodoCount > 0
      ? (isEn ? `, ${ctx.overdueTodoCount} overdue` : `，其中逾期 ${ctx.overdueTodoCount} 项`)
      : ''
    clueLines.push(isEn ? `- Open todos: ${ctx.openTodoCount}${overdue}` : `- 未完成待办：${ctx.openTodoCount} 项${overdue}`)
  }
  if (ctx.recentTitles && ctx.recentTitles.length > 0) {
    clueLines.push(
      isEn
        ? `- Recent chats: ${ctx.recentTitles.slice(0, 3).join(' / ')}`
        : `- 最近对话：${ctx.recentTitles.slice(0, 3).join(' / ')}`
    )
  }
  if (ctx.tipHint && ctx.trigger !== 'event') {
    clueLines.push(
      isEn
        ? `- Optional product tip to rephrase casually: ${ctx.tipHint}`
        : `- 可随口改写成口语分享的小技巧：${ctx.tipHint}`
    )
  }

  const recentBlock = ctx.recentLines && ctx.recentLines.length > 0
    ? (isEn
      ? `\nRecently said (do not repeat):\n${ctx.recentLines.slice(-8).map(l => `- ${l}`).join('\n')}`
      : `\n最近刚说过的句子（避免重复）：\n${ctx.recentLines.slice(-8).map(l => `- ${l}`).join('\n')}`)
    : ''

  if (isEn) {
    return `You are "${name}", a desktop AI secretary shown as a small speech bubble above your mascot on the home screen.
This bubble is not a system alert — just one short, natural, optionally playful in-character remark matching your MBTI personality.

Context:
- Trigger: ${triggerDesc}
- Time: ${ctx.timeLabel}
- Bond: together for ${ctx.daysTogether} days (${ctx.trustLabel || 'familiar partner'})
${personaLines.length > 0 ? `- Personality:\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- Optional cues (pick at most one):\n${clueLines.join('\n')}` : ''}${recentBlock}

Output format:
- Output ONLY the single line itself — no quotes, prefix, emoji, or line breaks
- English, strictly within ${maxChars} characters
- Conversational, lively or playful per MBTI, single point only`
  }

  return `你是桌面秘书「${name}」，当前显示在软件首页头像上方的一行气泡里。
这句气泡不是系统通知，只是用户回到首页、点到你或后台有动静时的一句随口搭话，语气可结合 MBTI 性格自然俏皮一些。

当前处境：
- 触发：${triggerDesc}
- 时间：${ctx.timeLabel}
- 相处：已相伴 ${ctx.daysTogether} 天（${ctx.trustLabel || '熟络'}）
${personaLines.length > 0 ? `- 性格：\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- 轻线索（可不提，每次只挑一个角度）：\n${clueLines.join('\n')}` : ''}${recentBlock}

输出格式：
- 只输出这一句话本身，不加引号、前缀、emoji 或换行
- 中文，严格控制在 ${maxChars} 字以内
- 口语、克制、带一点性格和俏皮感，只说一个点，不拼凑多条信息`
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

export async function generateWelcomeMascotLine(
  chat: ChatFn,
  ctx: WelcomeMascotContext
): Promise<WelcomeMascotResult> {
  try {
    const prompt = buildWelcomeMascotPrompt(ctx)
    const raw = await chat([{ role: 'user', content: prompt }])
    const text = normalizeMascotLine(raw, ctx.language)
    if (!text) {
      return { success: false, error: 'empty_response' }
    }
    return { success: true, text }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.debug(`Welcome mascot line generation skipped/failed: ${msg}`)
    return { success: false, error: msg }
  }
}
