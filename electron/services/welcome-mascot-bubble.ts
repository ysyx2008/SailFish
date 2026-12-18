/**
 * 首页旗鱼头像对话气泡的台词生成（三层内容源 + 连点递进）。
 *
 * 原则：
 * 1. 主动冒泡（open / event）——「安静守岗，有事才说」：
 *    - 有真实动态或紧迫事（后台事件、异常关切、今天到期/逾期的主动待办）时，调 AI 按 MBTI 自然说一句；
 *    - 平时无事回到首页，只按时段轻打一声招呼，不硬刷存在感。
 * 2. 主动点击头像（click）——「有营养轮换 + 连点有反应」：
 *    - 第 1 下（或间隔后再次点击）：在「紧迫动态 / 真实工作台状态 / 实用秘书能力 / MBTI 轻闲聊」之间不重复轮换；
 *    - 短时间连点第 2~3 下：好奇/轻吐槽（按 MBTI 气质分档）；
 *    - 连续戳 4 下及以上：RPG 彩蛋反应（按 MBTI 气质分档）。
 * 3. 所有涉及工作台事实或能力的台词都附带 contextHint，点气泡回复进「联络」时可无缝接住上下文。
 */

import type { AiMessage } from './ai.service'
import type { SensorEvent } from './sensor/types'
import { createLogger } from '../utils/logger'
import { MASCOT_TIPS_ZH, MASCOT_TIPS_EN, type MascotTipEntry } from './welcome-mascot-tips'

const log = createLogger('WelcomeMascotBubble')

export const WELCOME_MASCOT_MAX_CHARS_ZH = 24
export const WELCOME_MASCOT_MAX_CHARS_EN = 68
/** 展示兜底硬截断上限：比提示词目标多留余量，避免模型略超几字或中英混排时把话硬砍成「…」 */
export const WELCOME_MASCOT_HARD_MAX_CHARS_ZH = 40
export const WELCOME_MASCOT_HARD_MAX_CHARS_EN = 96
/** 定时关切未跑通在首页气泡里的时效窗口：仅主动关注最近 24 小时内的失败/超时 */
export const WELCOME_MASCOT_WATCH_FAILURE_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 版本升级后新功能 tips 优先介绍窗口：满 7 天自动退场回常规池 */
export const WELCOME_MASCOT_SPOTLIGHT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export interface MascotVersionState {
  /** 上次运行记录到的应用版本号 */
  lastSeenVersion: string
  /** 本次升级进入的新版本号（仅从旧版本升级时开启；新装为空） */
  spotlightVersion?: string
  /** 升级到 spotlightVersion 的时间戳（ms） */
  spotlightStartedAt?: number
  /** 在本版本优先期已经展示过的新功能 tip 文本（每条优先展示 1 次） */
  shownTipTexts?: string[]
}

export interface MascotWatchFailure {
  id?: string
  name: string
  status?: 'failed' | 'timeout'
  /** 上次执行失败/超时的时间戳（ms） */
  at?: number
  /** 精简后的失败原因（如 DNS 解析失败、网络超时等） */
  error?: string
}

export interface MascotWatchCandidate {
  id: string
  name?: string
  enabled?: boolean
  lastRun?: {
    at?: number
    status?: string
    error?: string
  }
}

export type WelcomeMascotTrigger = 'open' | 'click' | 'event'
export type TimePeriodKey = 'lateNight' | 'morning' | 'midday' | 'afternoon' | 'evening'
export type MbtiTemperament = 'NT' | 'NF' | 'SJ' | 'SP' | 'default'
export type ClickCategory = 'cues' | 'status' | 'tip' | 'banter'
export type MascotLineCategory =
  | ClickCategory
  | 'poke_mid'
  | 'poke_high'
  | 'open_greeting'
  | 'version_spotlight'

export type MascotCueKind = 'live_event' | 'recent_event' | 'watch_failure' | 'todo' | 'tip'

export interface MascotCueItem {
  kind: MascotCueKind
  /** 唯一去重键（如 watch:<id>:<at> / todo:<id> / event:<id>） */
  key: string
  /** 加权随机抽取权重（越高越容易被先抽中） */
  weight: number
  /** 仅给 AI 看的这一件事的事实描述 */
  promptLine: string
  /** 用户点击气泡回复跳进「联络」时带过去的精确出处摘要 */
  contextHint: string
}

export interface WelcomeMascotContext {
  trigger: WelcomeMascotTrigger
  language: string
  agentName: string
  /** 完整的觉醒人格核心 system prompt（含 IDENTITY / SOUL / MBTI / Bond / USER / aiRules） */
  personaSystemPrompt?: string
  mbti?: string | null
  mbtiStyle?: string | null
  identitySnippet?: string
  soulSnippet?: string
  timeLabel: string
  /** 当前时段，用于预置问候与轻闲聊角度选择 */
  timePeriod?: TimePeriodKey
  daysTogether: number
  trustLabel?: string
  /** 正在运行的非内置关切总数 */
  activeWatchCount?: number
  /** 当前处于失败/超时状态的启用关切总数（用于避免状态短句误报「都在正常跑着」） */
  watchAnomalyCount?: number
  /** 兼容旧字段：异常关切名列表 */
  watchAnomalyNames?: string[]
  /** 本次应提及的近期未跑通关切（24 小时内，open 场景已排除重复提醒；传入此字段时以其为准） */
  watchFailures?: MascotWatchFailure[]
  /** 已连接的 MCP 工具连接器数量 */
  connectedMcpCount?: number
  /** 本次应用连续运行时长（小时） */
  sessionHours?: number
  openTodoCount?: number
  overdueTodoCount?: number
  openTodoTitles?: string[]
  /** 来自 Sensor EventBus 近期缓冲的有效动态摘要 */
  recentEventSummary?: string
  tipHint?: string
  eventSummary?: string
  /** 代码侧已按权重与去重规则选定的唯一单主题线索（传入时只把这一件事送给 AI，减少 token 并确保去重精准） */
  selectedCue?: MascotCueItem
  recentLines?: string[]
  /** 短时间内连续点击头像的次数（1 起步） */
  clickStreak?: number
  /** 最近几次点击已出过的类别，用于轮换不重样 */
  recentClickCategories?: ClickCategory[]
  /** 当前版本升级后尚未介绍过的新功能 tips（7 天内且每条未展示过；空则已退场） */
  versionSpotlightTips?: readonly MascotTipEntry[]
  /** 是否为本次会话首次进入首页的开场（默认 true；为 false 表示后续切回首页，启用分层发言克制概率） */
  isFirstOpen?: boolean
}

export interface WelcomeMascotResult {
  success: boolean
  text?: string
  skipped?: boolean
  error?: string
  /** 来源：ai 模型生成 / preset 预置短句 */
  source?: 'ai' | 'preset'
  /** 本次台词所属类别，便于调用方做轮换记忆 */
  category?: MascotLineCategory
  /** 本次气泡依据的真实出处摘要，供用户点击回复跳进联络时带去上下文 */
  contextHint?: string
  /** 若本次为新版本能力介绍（version_spotlight），记录对应的原始 tip 文本用于持久化去重 */
  spotlightTipText?: string
}

type ChatFn = (messages: AiMessage[]) => Promise<string>

const TRUST_LABEL_ZH: Record<string, string> = {
  stranger: '初识',
  acquaintance: '熟络',
  companion: '老搭档',
  soulmate: '默契知己',
  familiar: '老搭档',
  confidant: '默契挚友',
}

const TRUST_LABEL_EN: Record<string, string> = {
  stranger: 'new',
  acquaintance: 'getting acquainted',
  companion: 'familiar partner',
  soulmate: 'close confidant',
  familiar: 'familiar partner',
  confidant: 'close confidant',
}

/** 按 MBTI 四大气质分档的点击轻闲聊预置句（无真料时也有性格感） */
const PRESET_BANTER_ZH: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    '手头有棘手的问题？扔过来一起拆解。',
    '目前风平浪静，正好适合推进块硬骨头。',
    '逻辑理顺了再动手，需要我帮你列个方案吗？',
    '随时待命，有复杂活儿尽管抛给我。',
  ],
  NF: [
    '今天节奏怎么样？有想聊的随时找我。',
    '累了就歇口气，手头杂事交给我分担点。',
    '我一直都在，不管正事还是随口聊聊都行。',
    '刚刚在想今天有没有什么能帮上忙的地方。',
  ],
  SJ: [
    '各项都在稳步推进，有新安排直接交代吧。',
    '随时在岗，需要整理清单还是核对细节？',
    '手头的事按部就班来就行，我在这儿搭把手。',
    '有需要提前准备的事项，随时跟我说一声。',
  ],
  SP: [
    '随时准备开工，咱们先拿哪件事开刀？',
    '状态满格，有什么好玩的活儿直接甩过来！',
    '闲着也是闲着，要不要找件小事顺手解决了？',
    '我在呢，说干就干，直接吩咐吧。',
  ],
  default: [
    '在呢，有什么想一起推进的事吗？',
    '随时在岗，有杂事直接交给我处理。',
    '我在听，有需要搭把手的尽管说。',
    '手头忙的话，可以分点杂活给我。',
  ],
}

const PRESET_BANTER_EN: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    'Got a tricky problem? Toss it over and let us break it down.',
    'All quiet right now—good window to tackle a tough problem.',
    'Standing by. Hand me anything that needs structured thinking.',
  ],
  NF: [
    'How is your pace today? Always here to chat or help out.',
    'Take a breather if you need one—I can take some busywork.',
    'Right here whenever you want to talk through an idea.',
  ],
  SJ: [
    'Everything is steady on my end. Ready for the next task.',
    'On duty—need a checklist organized or details double-checked?',
    'Let me know if anything needs preparing ahead of time.',
  ],
  SP: [
    'Ready to roll—what are we tackling first?',
    'All charged up. Throw something interesting my way!',
    'Around and ready to jump in whenever you say the word.',
  ],
  default: [
    'Right here—anything we should tackle together?',
    'On standby. Hand me whatever busywork is in your way.',
    'Listening—just say the word when you need a hand.',
  ],
}

/** 连点第 2~3 下：好奇 / 轻吐槽（按 MBTI 分档） */
const PRESET_POKE_MID_ZH: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    '连续点我，是在测试我的响应延迟吗？',
    '嗯？连戳两下了，有什么待解的难题？',
    '收到信号了，说吧，想让我分析什么？',
  ],
  NF: [
    '连戳好几下，是不是有什么心事想聊聊？',
    '哈哈我在呢，是不是突然想到什么事了？',
    '感受到你的召唤啦，说吧，怎么了？',
  ],
  SJ: [
    '点这么多下，是有急事要马上安排吗？',
    '我在岗没走神，有任务直接吩咐就好。',
    '收到收到，需要我优先处理哪一项？',
  ],
  SP: [
    '哎哟别光戳呀，有啥好玩的事直说！',
    '连点两下了，是不是手痒想搞点新花样？',
    '别戳啦我醒着呢，说吧要干点啥！',
  ],
  default: [
    '怎么连着点我呀，有事直接说嘛。',
    '嗯？连戳好几下了，找我有急事？',
    '我在听呢，别光点，说吧怎么啦。',
  ],
}

const PRESET_POKE_MID_EN: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    'Multiple taps—are we benchmarking my response latency?',
    'Signal received twice. What puzzle are we solving?',
  ],
  NF: [
    'A few pokes in a row—something on your mind?',
    'Haha I am right here! Did something just come up?',
  ],
  SJ: [
    'Several taps—is there something urgent to prioritize?',
    'Still right at my post. Just give me the task.',
  ],
  SP: [
    'Hey, no need to keep poking—what are we up to?',
    'Double tap! Got something fun for me to jump on?',
  ],
  default: [
    'A couple of pokes already—need a hand with something?',
    'Still listening! Just tell me what you need.',
  ],
}

/** 连点 4 下及以上：RPG 彩蛋 / 被戳晕反应（按 MBTI 分档） */
const PRESET_POKE_HIGH_ZH: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    '警告：继续高频点击将触发旗鱼假装死机。',
    '根据统计，再戳下去我就要开始跟你讲冷笑话了。',
    '好吧你赢了，今天的点击 KPI 已超额完成。',
  ],
  NF: [
    '呜哇被戳晕啦，再戳我就要游去躲起来了…',
    '你是把我当解压玩具按了吗，那我就陪你玩会儿~',
    '好啦好啦投降，今天是不是有点无聊呀？',
  ],
  SJ: [
    '再戳下去，我的背鳍都要被你按歪了。',
    '已记录本次高频戳鱼事件，请适度解压。',
    '行吧，允许你摸鱼十秒，十秒后咱们继续开工。',
  ],
  SP: [
    '停停停！再戳我就要在屏幕里游一圈给你看了！',
    '哇你手速好快，差点把我点出残影来！',
    '被你戳得头晕眼花，快给我派个正经任务回回血！',
  ],
  default: [
    '被戳晕啦，再点我就要游走躲起来了…',
    '哎呀别戳了，我的背鳍都快被你按扁了！',
    '好吧，既然这么闲，要不要聊两句解解闷？',
  ],
}

const PRESET_POKE_HIGH_EN: Record<MbtiTemperament, readonly string[]> = {
  NT: [
    'Warning: further rapid clicking may trigger simulated hibernation.',
    'Click quota exceeded. You officially win this round.',
  ],
  NF: [
    'Whoa, getting dizzy here—one more poke and I swim away!',
    'Am I your stress ball today? Alright, I will allow it.',
  ],
  SJ: [
    'High-frequency poking logged. Please handle your secretary gently.',
    'Ten-second break approved. After that, back to business.',
  ],
  SP: [
    'Whoa fast fingers! Give me a real mission before I spin out!',
    'Stop poking or I am doing laps across your screen!',
  ],
  default: [
    'Getting dizzy here—one more poke and I am swimming off!',
    'Alright, alright, you got my full attention. Want to chat?',
  ],
}

/** 主动回到首页且无急事时的克制时段问候 */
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

/** 主动点击走 AI 轻闲聊时的轻松生活化小角度（绝不提“点头像”） */
const LIGHT_CHAT_ANGLES_ZH: Record<TimePeriodKey, readonly string[]> = {
  lateNight: ['夜深了关心一下作息或陪着收个尾', '深夜还在电脑前，轻松打个气'],
  morning: ['开启今天工作节奏的一句轻松开场', '聊聊上午精神状态或准备怎么开工'],
  midday: ['随口问问午饭吃什么或提醒午休片刻', '午间放松一下再继续'],
  afternoon: ['下午容易犯困，轻松提提神或问问进展', '下午茶时间随口搭句话'],
  evening: ['傍晚看看今天收尾顺不顺利', '忙了一天，轻松放松一下节奏'],
}

const LIGHT_CHAT_ANGLES_EN: Record<TimePeriodKey, readonly string[]> = {
  lateNight: ['check in gently on working late and getting rest', 'light encouragement for a late session'],
  morning: ['a relaxed morning kickoff remark', 'light remark about easing into the day'],
  midday: ['casual remark about lunch or a midday breather', 'light note about recharging at noon'],
  afternoon: ['a light afternoon pick-me-up', 'casual check-in on afternoon focus'],
  evening: ['a relaxed remark about wrapping up the day', 'light wind-down note after a busy day'],
}

export function getTimePeriod(date: Date): TimePeriodKey {
  const hour = date.getHours()
  if (hour < 6 || hour >= 22) return 'lateNight'
  if (hour < 12) return 'morning'
  if (hour < 14) return 'midday'
  if (hour < 18) return 'afternoon'
  return 'evening'
}

export function getMbtiTemperament(mbti: string | null | undefined): MbtiTemperament {
  const code = (mbti || '').trim().toUpperCase()
  if (code.length < 4) return 'default'
  const second = code[1]
  const third = code[2]
  const fourth = code[3]
  if (second === 'N' && third === 'T') return 'NT'
  if (second === 'N' && third === 'F') return 'NF'
  if (second === 'S' && fourth === 'J') return 'SJ'
  if (second === 'S' && fourth === 'P') return 'SP'
  return 'default'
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
  return pool[Math.floor(randomFn() * pool.length)].text
}

/** 判断上下文里是否真的有值得主动开口提醒的实质线索 */
export function hasSubstantiveMascotCues(ctx: WelcomeMascotContext): boolean {
  if (ctx.selectedCue) return true
  if (ctx.trigger === 'event' && ctx.eventSummary?.trim()) return true
  if (ctx.recentEventSummary?.trim()) return true
  if (ctx.watchFailures !== undefined) {
    if (ctx.watchFailures.length > 0) return true
  } else {
    if ((ctx.watchAnomalyCount ?? 0) > 0) return true
    if ((ctx.watchAnomalyNames?.length ?? 0) > 0) return true
  }
  if ((ctx.openTodoCount ?? 0) > 0) return true
  if ((ctx.openTodoTitles?.length ?? 0) > 0) return true
  if (ctx.trigger !== 'event' && ctx.tipHint?.trim()) return true
  return false
}

/** 基于 100% 真实工作台状态生成可供点击轮换的状态短句 */
export function buildWorkbenchStatusCandidates(
  ctx: Pick<
    WelcomeMascotContext,
    'language' | 'activeWatchCount' | 'watchAnomalyCount' | 'connectedMcpCount' | 'sessionHours' | 'daysTogether'
  >
): Array<{ text: string; contextHint?: string }> {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const items: Array<{ text: string; contextHint?: string }> = []

  if ((ctx.activeWatchCount ?? 0) > 0 && (ctx.watchAnomalyCount ?? 0) === 0) {
    const n = ctx.activeWatchCount!
    items.push({
      text: isEn
        ? `${n} background watch${n > 1 ? 'es' : ''} running smoothly, no issues.`
        : `后台 ${n} 个关切都在正常跑着，没啥异常。`,
      contextHint: isEn
        ? `${n} active background watch(es) running normally with no anomalies`
        : `后台共有 ${n} 个启用中的关切正在正常运行，目前无异常`,
    })
  }

  if ((ctx.connectedMcpCount ?? 0) > 0) {
    const n = ctx.connectedMcpCount!
    items.push({
      text: isEn
        ? `${n} tool connector${n > 1 ? 's' : ''} online and ready to go.`
        : `已连上 ${n} 个工具连接器，随时能开工。`,
      contextHint: isEn
        ? `${n} MCP tool connector(s) currently connected`
        : `当前已连接 ${n} 个 MCP 工具连接器`,
    })
  }

  if ((ctx.sessionHours ?? 0) >= 1) {
    const h = Math.floor(ctx.sessionHours!)
    items.push({
      text: isEn
        ? `We have been at it for ${h}h today—take a quick breather.`
        : `今天已经一起忙了 ${h} 小时，记得歇口水。`,
    })
  }

  if (ctx.daysTogether >= 2) {
    items.push({
      text: isEn
        ? `We have been working together for ${ctx.daysTogether} days now.`
        : `算算咱们已经一起搭档 ${ctx.daysTogether} 天了。`,
    })
  }

  return items
}

export function makeWatchFailureKey(id: string, at: number): string {
  return `${id}:${at}`
}

/** 将底层错误/失败原因精简为单行可读摘要，避免换行或超长堆栈挤占提示词 */
function compactMascotFailureReason(raw: unknown, maxChars = 80): string {
  if (typeof raw !== 'string') return ''
  const singleLine = raw
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!singleLine) return ''
  const chars = Array.from(singleLine)
  if (chars.length <= maxChars) return singleLine
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/** 从启用中的关切里筛出最近 24 小时内上次执行未跑通（failed/timeout）的条目，保留完整名称与失败原因，按时间倒序 */
export function pickRecentWatchFailures(
  watches: readonly MascotWatchCandidate[],
  nowMs = Date.now(),
  maxAgeMs = WELCOME_MASCOT_WATCH_FAILURE_MAX_AGE_MS,
  excludeKeys?: ReadonlySet<string>,
  limit = 2
): MascotWatchFailure[] {
  const candidates: Array<MascotWatchFailure & { at: number }> = []
  for (const w of watches) {
    if (!w || w.enabled === false) continue
    const status = w.lastRun?.status
    if (status !== 'failed' && status !== 'timeout') continue
    const at = w.lastRun?.at
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (nowMs - at > maxAgeMs || at > nowMs + 60_000) continue
    if (excludeKeys && w.id && excludeKeys.has(makeWatchFailureKey(w.id, at))) continue
    const name = (w.name || '').trim()
    if (!name) continue
    const error = compactMascotFailureReason(w.lastRun?.error)
    candidates.push({ id: w.id, name, status, at, ...(error ? { error } : {}) })
  }
  candidates.sort((a, b) => b.at - a.at)
  return candidates.slice(0, limit)
}

function formatWatchFailureClock(at: number): string {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatWatchFailureItems(
  failures: readonly MascotWatchFailure[],
  isEn: boolean
): string {
  return failures
    .slice(0, 2)
    .map((f) => {
      const name = f.name.trim()
      const statusText = isEn
        ? (f.status === 'timeout' ? 'timed out' : 'failed')
        : (f.status === 'timeout' ? '超时' : '失败')
      const reason = compactMascotFailureReason(f.error)
      const hasAt = typeof f.at === 'number' && Number.isFinite(f.at)
      const hhmm = hasAt ? formatWatchFailureClock(f.at as number) : ''
      if (isEn) {
        const meta = [
          hasAt ? `${statusText} at ${hhmm}` : statusText,
          reason ? `reason: ${reason}` : '',
        ].filter(Boolean).join(', ')
        return `"${name}" (${meta})`
      }
      const meta = [
        hasAt ? `${hhmm} ${statusText}` : statusText,
        reason ? `原因：${reason}` : '',
      ].filter(Boolean).join('，')
      return `「${name}」（${meta}）`
    })
    .join(isEn ? ', ' : '、')
}

function formatWatchFailureClue(
  ctx: Pick<WelcomeMascotContext, 'watchFailures' | 'watchAnomalyNames' | 'watchAnomalyCount'>,
  isEn: boolean
): string | null {
  if (ctx.watchFailures !== undefined) {
    if (ctx.watchFailures.length === 0) return null
    const items = formatWatchFailureItems(ctx.watchFailures, isEn)
    return isEn
      ? `Scheduled watch (background auto-check task) did not complete on last run: ${items}`
      : `定时关切（后台自动巡检任务）上次执行未跑通：${items}`
  }
  if (ctx.watchAnomalyNames && ctx.watchAnomalyNames.length > 0) {
    const fallbackItems = ctx.watchAnomalyNames
      .slice(0, 2)
      .map(n => n.trim())
      .filter(Boolean)
      .map(n => (isEn ? `"${n}"` : `「${n}」`))
      .join(isEn ? ', ' : '、')
    if (fallbackItems) {
      return isEn
        ? `Scheduled watch (background auto-check task) did not complete on last run: ${fallbackItems}`
        : `定时关切（后台自动巡检任务）上次执行未跑通：${fallbackItems}`
    }
  }
  if (ctx.watchAnomalyCount && ctx.watchAnomalyCount > 0) {
    return isEn
      ? `${ctx.watchAnomalyCount} scheduled watch(es) (background auto-check tasks) did not complete on last run`
      : `有 ${ctx.watchAnomalyCount} 项定时关切（后台自动巡检任务）上次执行未跑通`
  }
  return null
}

/** 提炼本次气泡依据的真实出处，便于用户点击回复跳进联络时对齐上下文 */
export function buildMascotContextHint(ctx: WelcomeMascotContext): string | undefined {
  if (ctx.selectedCue?.contextHint?.trim()) {
    return ctx.selectedCue.contextHint.trim()
  }
  const isEn = ctx.language.toLowerCase().startsWith('en')
  if (ctx.trigger === 'event' && ctx.eventSummary?.trim()) {
    return ctx.eventSummary.trim()
  }
  if (ctx.recentEventSummary?.trim()) {
    return ctx.recentEventSummary.trim()
  }
  const watchClue = formatWatchFailureClue(ctx, isEn)
  if (watchClue) {
    return watchClue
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

/** 生成传感器事件的去重键（用于首页气泡避免重复提及同一条动态） */
export function makeSensorEventKey(event: Pick<SensorEvent, 'id' | 'type' | 'timestamp'>): string {
  const id = typeof event.id === 'string' ? event.id.trim() : ''
  if (id) return id
  return `${event.type}:${event.timestamp}`
}

/** 从 Sensor EventBus 近期事件缓冲中挑出最近一条尚未提及过的有效动态（带去重键） */
export function pickRecentSensorEventItemForMascot(
  events: readonly SensorEvent[],
  language: string,
  nowMs = Date.now(),
  maxAgeMs = 30 * 60_000,
  excludeKeys?: ReadonlySet<string>
): { key: string; summary: string } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i]
    if (!evt) continue
    if (typeof evt.timestamp === 'number' && nowMs - evt.timestamp > maxAgeMs) continue
    const key = makeSensorEventKey(evt)
    if (excludeKeys?.has(key)) continue
    const formatted = formatSensorEventForMascot(evt, language)
    if (formatted?.summary) return { key, summary: formatted.summary }
  }
  return undefined
}

/** 从 Sensor EventBus 近期事件缓冲中挑出最近一条适合首页气泡提及的动态 */
export function pickRecentSensorEventForMascot(
  events: readonly SensorEvent[],
  language: string,
  nowMs = Date.now(),
  maxAgeMs = 30 * 60_000,
  excludeKeys?: ReadonlySet<string>
): string | undefined {
  return pickRecentSensorEventItemForMascot(events, language, nowMs, maxAgeMs, excludeKeys)?.summary
}

export interface MascotTodoCandidate {
  id?: string
  title?: string
  dueDate?: string
  priority?: 'low' | 'normal' | 'high' | 'urgent' | string
  createdAt?: string
}

export type MascotTodoUrgency = 'overdue' | 'due_today' | 'due_soon' | 'normal'

export interface PickedMascotTodo<T extends MascotTodoCandidate = MascotTodoCandidate> {
  item: T
  key: string
  urgency: MascotTodoUrgency
  displayLabel: string
}

const TODO_DUE_SOON_ABSOLUTE_MS = 48 * 60 * 60 * 1000
const TODO_DUE_SOON_REMAINING_MAX = 0.2

function formatLocalYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseTodoDueLocalYmd(dueDate: string): string | null {
  const trimmed = dueDate.trim()
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)
  if (match) return match[1]
  const d = new Date(trimmed)
  if (Number.isNaN(d.getTime())) return null
  return formatLocalYmd(d)
}

/** 纯日期 YYYY-MM-DD 按本地当日 23:59:59.999 解析，避免东八区上午 8 点后被误判逾期（与 TodoPanel.vue 对齐） */
function parseTodoDueDeadlineMs(dueDate: string): number | null {
  const trimmed = dueDate.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, mo, d] = trimmed.split('-').map(Number)
    return new Date(y, mo - 1, d, 23, 59, 59, 999).getTime()
  }
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

function classifyTodoUrgency(
  item: MascotTodoCandidate,
  now: Date
): { urgency: MascotTodoUrgency; dueMs: number | null } {
  if (!item.dueDate) return { urgency: 'normal', dueMs: null }
  const trimmed = item.dueDate.trim()
  if (!trimmed) return { urgency: 'normal', dueMs: null }
  const dueMs = parseTodoDueDeadlineMs(trimmed)
  if (dueMs === null) return { urgency: 'normal', dueMs: null }

  const nowMs = now.getTime()
  const todayYmd = formatLocalYmd(now)
  const dueYmd = parseTodoDueLocalYmd(trimmed)
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)

  if (isDateOnly ? (dueYmd !== null && dueYmd < todayYmd) : dueMs < nowMs) {
    return { urgency: 'overdue', dueMs }
  }

  const endOfTodayMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    23,
    59,
    59,
    999
  ).getTime()
  if ((dueYmd && dueYmd === todayYmd) || dueMs <= endOfTodayMs) {
    return { urgency: 'due_today', dueMs }
  }

  const remainingMs = dueMs - nowMs
  if (remainingMs <= TODO_DUE_SOON_ABSOLUTE_MS) {
    return { urgency: 'due_soon', dueMs }
  }

  if (item.createdAt) {
    const createdMs = Date.parse(item.createdAt)
    if (Number.isFinite(createdMs) && dueMs > createdMs) {
      const budgetRatio = remainingMs / (dueMs - createdMs)
      if (budgetRatio <= TODO_DUE_SOON_REMAINING_MAX) {
        return { urgency: 'due_soon', dueMs }
      }
    }
  }

  return { urgency: 'normal', dueMs }
}

/** 仅筛选「已逾期」或「今天内到期」的待办（纯日期按本地当日结束解析） */
export function filterTodayOrOverdueTodos<T extends MascotTodoCandidate>(
  todos: readonly T[],
  now = new Date()
): { overdueCount: number; urgent: T[] } {
  const overdue: Array<{ item: T; dueMs: number }> = []
  const dueToday: Array<{ item: T; dueMs: number }> = []

  for (const item of todos) {
    const { urgency, dueMs } = classifyTodoUrgency(item, now)
    if (dueMs === null) continue
    if (urgency === 'overdue') {
      overdue.push({ item, dueMs })
    } else if (urgency === 'due_today') {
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

export function makeTodoMascotKey(item: MascotTodoCandidate): string {
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (id) return id
  return typeof item.title === 'string' ? item.title.trim() : ''
}

function getTodoUrgencyTier(urgency: MascotTodoUrgency): number {
  switch (urgency) {
    case 'overdue': return 0
    case 'due_today': return 1
    case 'due_soon': return 2
    default: return 3
  }
}

function getTodoPriorityWeight(priority: string | undefined): number {
  switch ((priority || 'normal').toLowerCase()) {
    case 'urgent': return 0
    case 'high': return 1
    case 'low': return 3
    default: return 2
  }
}

function formatTodoDisplayLabel(
  item: MascotTodoCandidate,
  urgency: MascotTodoUrgency,
  language: string
): string {
  const title = (item.title || '').trim().slice(0, 28)
  const isEn = language.toLowerCase().startsWith('en')
  const pri = (item.priority || 'normal').toLowerCase()

  if (urgency === 'overdue') {
    return isEn ? `${title} (overdue)` : `${title}（已逾期）`
  }
  if (urgency === 'due_today') {
    return isEn ? `${title} (due today)` : `${title}（今天到期）`
  }
  if (urgency === 'due_soon') {
    if (pri === 'urgent') {
      return isEn ? `${title} (urgent, due soon)` : `${title}（紧急，即将到期）`
    }
    return isEn ? `${title} (due soon)` : `${title}（即将到期）`
  }
  if (pri === 'urgent') {
    return isEn ? `${title} (urgent)` : `${title}（紧急）`
  }
  if (pri === 'high') {
    return isEn ? `${title} (high priority, not due yet)` : `${title}（高优先，未到期）`
  }
  return isEn ? `${title} (not due yet)` : `${title}（未到期）`
}

/**
 * 从全部未完成待办中按「已逾期 → 今天到期 → 即将到期 → 优先级 → 截止时间」排序，
 * 避开 excludeKeys 挑选下一条最值得提醒的待办（用于首页气泡逐条轮换，既让急事靠前，也让未到期工作有机会被提及）。
 */
export function pickTodoForMascot<T extends MascotTodoCandidate>(
  todos: readonly T[],
  options: {
    language: string
    now?: Date
    excludeKeys?: ReadonlySet<string>
    /** 全部待办都在 excludeKeys 时是否回绕从头再来（click 为 true，open 为 false） */
    allowWrapAround?: boolean
  }
): {
  picked?: PickedMascotTodo<T>
  totalCount: number
  overdueCount: number
  wrappedAround: boolean
} {
  const now = options.now ?? new Date()
  const ranked: Array<{
    item: T
    key: string
    urgency: MascotTodoUrgency
    urgencyTier: number
    priorityWeight: number
    dueMs: number
    index: number
  }> = []

  let overdueCount = 0
  for (let i = 0; i < todos.length; i++) {
    const item = todos[i]
    const title = (item?.title || '').trim()
    if (!title) continue
    const key = makeTodoMascotKey(item)
    if (!key) continue
    const { urgency, dueMs } = classifyTodoUrgency(item, now)
    if (urgency === 'overdue') overdueCount++
    ranked.push({
      item,
      key,
      urgency,
      urgencyTier: getTodoUrgencyTier(urgency),
      priorityWeight: getTodoPriorityWeight(item.priority),
      dueMs: dueMs ?? Number.POSITIVE_INFINITY,
      index: i,
    })
  }

  ranked.sort((a, b) => {
    if (a.urgencyTier !== b.urgencyTier) return a.urgencyTier - b.urgencyTier
    if (a.priorityWeight !== b.priorityWeight) return a.priorityWeight - b.priorityWeight
    if (a.dueMs !== b.dueMs) return a.dueMs - b.dueMs
    return a.index - b.index
  })

  if (ranked.length === 0) {
    return { totalCount: 0, overdueCount: 0, wrappedAround: false }
  }

  const excludeKeys = options.excludeKeys
  const fresh = excludeKeys ? ranked.find(r => !excludeKeys.has(r.key)) : ranked[0]
  if (fresh) {
    return {
      picked: {
        item: fresh.item,
        key: fresh.key,
        urgency: fresh.urgency,
        displayLabel: formatTodoDisplayLabel(fresh.item, fresh.urgency, options.language),
      },
      totalCount: ranked.length,
      overdueCount,
      wrappedAround: false,
    }
  }

  if (options.allowWrapAround) {
    const first = ranked[0]
    return {
      picked: {
        item: first.item,
        key: first.key,
        urgency: first.urgency,
        displayLabel: formatTodoDisplayLabel(first.item, first.urgency, options.language),
      },
      totalCount: ranked.length,
      overdueCount,
      wrappedAround: true,
    }
  }

  return {
    totalCount: ranked.length,
    overdueCount,
    wrappedAround: false,
  }
}

function getTodoCueWeight(urgency: MascotTodoUrgency, priority: string | undefined): number {
  if (urgency === 'overdue' || urgency === 'due_today') return 4
  const pri = (priority || 'normal').toLowerCase()
  if (urgency === 'due_soon' || pri === 'urgent') return 3
  if (pri === 'high') return 2
  return 1
}

/**
 * 将近期后台动态、近期未跑通关切、全部未完成待办、显式小提示汇总成统一的单主题候选池（每条自带去重键与权重）。
 * 代码侧先按权重与去重规则抽定唯一一条，再只把这一件事送给 AI，既省 token 又避免 AI 无所适从或去重串台。
 */
export function buildMascotCueCandidates(params: {
  language: string
  now?: Date
  recentEvent?: { key: string; summary: string }
  watchFailures?: readonly MascotWatchFailure[]
  todos?: readonly MascotTodoCandidate[]
  tipHint?: string
}): MascotCueItem[] {
  const isEn = params.language.toLowerCase().startsWith('en')
  const now = params.now ?? new Date()
  const items: MascotCueItem[] = []

  if (params.recentEvent?.summary?.trim()) {
    const summary = params.recentEvent.summary.trim()
    items.push({
      kind: 'recent_event',
      key: `event:${params.recentEvent.key}`,
      weight: 4,
      promptLine: isEn ? `Recent event: ${summary}` : `刚才发生的动态：${summary}`,
      contextHint: summary,
    })
  }

  for (const failure of params.watchFailures ?? []) {
    const name = (failure.name || '').trim()
    if (!name) continue
    const rawKey =
      failure.id && typeof failure.at === 'number'
        ? makeWatchFailureKey(failure.id, failure.at)
        : name
    const formatted = formatWatchFailureItems([failure], isEn)
    const desc = isEn
      ? `Scheduled watch (background auto-check task) did not complete on last run: ${formatted}`
      : `定时关切（后台自动巡检任务）上次执行未跑通：${formatted}`
    items.push({
      kind: 'watch_failure',
      key: `watch:${rawKey}`,
      weight: 4,
      promptLine: desc,
      contextHint: desc,
    })
  }

  for (const todo of params.todos ?? []) {
    const title = (todo?.title || '').trim()
    if (!title) continue
    const rawKey = makeTodoMascotKey(todo)
    if (!rawKey) continue
    const { urgency } = classifyTodoUrgency(todo, now)
    const label = formatTodoDisplayLabel(todo, urgency, params.language)
    items.push({
      kind: 'todo',
      key: `todo:${rawKey}`,
      weight: getTodoCueWeight(urgency, todo.priority),
      promptLine: isEn ? `Open todo: ${label}` : `待办事项：${label}`,
      contextHint: isEn ? `Open todo: ${label}` : `待办事项：${label}`,
    })
  }

  const tip = params.tipHint?.trim()
  if (tip) {
    items.push({
      kind: 'tip',
      key: `tip:${tip}`,
      weight: 2,
      promptLine: isEn ? `Practical tip: ${tip}` : `实用小提示：${tip}`,
      contextHint: tip,
    })
  }

  return items
}

function drawWeightedItem<T extends { weight: number }>(
  pool: readonly T[],
  randomFn: () => number
): T | undefined {
  if (pool.length === 0) return undefined
  if (pool.length === 1) return pool[0]
  let totalWeight = 0
  for (const item of pool) {
    totalWeight += Math.max(0.001, item.weight)
  }
  let target = Math.min(0.999999999, Math.max(0, randomFn())) * totalWeight
  for (const item of pool) {
    target -= Math.max(0.001, item.weight)
    if (target < 0) return item
  }
  return pool[pool.length - 1]
}

/**
 * 从候选池中严格避开 excludeKeys，按权重抽取 1 条线索。
 * - 若所有候选均已说过：
 *   - allowWrapAround = false（open 场景）：返回 undefined，不反复唠叨；
 *   - allowWrapAround = true（click 场景）：标记 wrappedAround = true 开启新一轮，且候选 > 1 条时避开刚说过的 lastKey，防止回绕撞车。
 */
export function pickWeightedMascotCue(
  candidates: readonly MascotCueItem[],
  options: {
    excludeKeys?: ReadonlySet<string>
    lastKey?: string
    allowWrapAround?: boolean
    randomFn?: () => number
  } = {}
): { picked?: MascotCueItem; wrappedAround: boolean } {
  if (candidates.length === 0) {
    return { wrappedAround: false }
  }
  const randomFn = options.randomFn ?? Math.random
  const excludeKeys = options.excludeKeys
  const fresh = excludeKeys
    ? candidates.filter(item => !excludeKeys.has(item.key))
    : candidates

  if (fresh.length > 0) {
    return {
      picked: drawWeightedItem(fresh, randomFn),
      wrappedAround: false,
    }
  }

  if (options.allowWrapAround) {
    const avoidLast =
      options.lastKey && candidates.length > 1
        ? candidates.filter(item => item.key !== options.lastKey)
        : candidates
    const pool = avoidLast.length > 0 ? avoidLast : candidates
    return {
      picked: drawWeightedItem(pool, randomFn),
      wrappedAround: true,
    }
  }

  return { wrappedAround: false }
}

function pickFreshItem<T>(
  pool: readonly T[],
  getText: (item: T) => string,
  recentLines: readonly string[] | undefined,
  randomFn: () => number
): T {
  const recentSet = new Set((recentLines ?? []).map(s => s.trim()))
  const fresh = pool.filter(item => !recentSet.has(getText(item)))
  const candidates = fresh.length > 0 ? fresh : pool
  return candidates[Math.floor(randomFn() * candidates.length)]
}

/** 挑选一条克制自然的预置短句（支持按 MBTI 气质分档与连点档位），尽量避开最近刚说过的句子 */
export function pickPresetMascotLine(
  ctx: Pick<WelcomeMascotContext, 'trigger' | 'language' | 'timePeriod' | 'recentLines' | 'mbti' | 'clickStreak'>,
  randomFn: () => number = Math.random
): string {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const temperament = getMbtiTemperament(ctx.mbti)

  let pool: readonly string[]
  if (ctx.trigger === 'click') {
    const streak = ctx.clickStreak ?? 1
    if (streak >= 4) {
      pool = isEn ? PRESET_POKE_HIGH_EN[temperament] : PRESET_POKE_HIGH_ZH[temperament]
    } else if (streak >= 2) {
      pool = isEn ? PRESET_POKE_MID_EN[temperament] : PRESET_POKE_MID_ZH[temperament]
    } else {
      pool = isEn ? PRESET_BANTER_EN[temperament] : PRESET_BANTER_ZH[temperament]
    }
  } else {
    const period = ctx.timePeriod ?? getTimePeriod(new Date())
    pool = isEn ? PRESET_OPEN_EN[period] : PRESET_OPEN_ZH[period]
  }
  return pickFreshItem(pool, s => s, ctx.recentLines, randomFn)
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
      const name = typeof payload.watchName === 'string' ? payload.watchName.trim().slice(0, 24) : ''
      const reason = compactMascotFailureReason(payload.error)
      const base = isEn
        ? (name ? `Watch check "${name}" hit an issue` : 'A background watch check hit an issue')
        : (name ? `关切「${name}」刚才没跑通` : '有项关切巡检刚才异常了')
      return {
        kind: 'watch_failure',
        summary: reason
          ? (isEn ? `${base} (reason: ${reason})` : `${base}（原因：${reason}）`)
          : base,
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
    case 'milestone': {
      const milestoneType = typeof payload.milestoneType === 'string' ? payload.milestoneType : ''
      const value = typeof payload.value === 'number' && Number.isFinite(payload.value) ? Math.floor(payload.value) : 0
      if (value <= 0) return null
      if (milestoneType === 'days_together') {
        return {
          kind: 'milestone',
          summary: isEn
            ? `We have been partners for ${value} days`
            : `咱们已经相伴满 ${value} 天了`,
        }
      }
      if (milestoneType === 'anniversary') {
        return {
          kind: 'milestone',
          summary: isEn
            ? `Today marks our ${value}-year anniversary together`
            : `今天是咱们相伴 ${value} 周年纪念日`,
        }
      }
      if (milestoneType === 'conversations') {
        return {
          kind: 'milestone',
          summary: isEn
            ? (value === 1
              ? 'We just completed our very first conversation together'
              : `We have reached ${value} conversations together`)
            : (value === 1
              ? '刚才完成了咱们的第一次正式对话'
              : `咱们已经一起完成了 ${value} 次对话`),
        }
      }
      return null
    }
    case 'app_lifecycle': {
      if (payload.event === 'awakening_enabled') {
        return {
          kind: 'awakening_enabled',
          summary: isEn
            ? 'Just awakened and officially started working together as the desktop partner'
            : '刚刚开启觉醒，正式成为用户的桌面搭档',
        }
      }
      if (payload.event === 'connection_failed') {
        const channel = typeof payload.channel === 'string' ? payload.channel : ''
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        const rawName = typeof payload.name === 'string' ? payload.name.trim() : ''
        const reason = compactMascotFailureReason(payload.reason)
        if (channel === 'mcp') {
          const serverName = (rawName || id).slice(0, 32)
          const base = isEn
            ? (serverName ? `MCP server "${serverName}" failed to connect` : 'An MCP server failed to connect')
            : (serverName ? `MCP 服务「${serverName}」连接失败了` : '有个 MCP 服务刚才没连上')
          return {
            kind: 'connection_failed',
            summary: reason
              ? (isEn ? `${base} (reason: ${reason})` : `${base}（原因：${reason}）`)
              : base,
          }
        }
        if (channel === 'im') {
          const imLabelsZh: Record<string, string> = {
            wechat: '微信',
            feishu: '飞书',
            dingtalk: '钉钉',
            wecom: '企业微信',
            slack: 'Slack',
            telegram: 'Telegram',
          }
          const imLabelsEn: Record<string, string> = {
            wechat: 'WeChat',
            feishu: 'Feishu',
            dingtalk: 'DingTalk',
            wecom: 'WeCom',
            slack: 'Slack',
            telegram: 'Telegram',
          }
          const label = isEn
            ? (imLabelsEn[id] || rawName || id || 'IM')
            : (imLabelsZh[id] || rawName || id || '消息通道')
          const base = isEn
            ? `${label} connection failed or disconnected`
            : `${label}连接失败或断开了`
          return {
            kind: 'connection_failed',
            summary: reason
              ? (isEn ? `${base} (reason: ${reason})` : `${base}（原因：${reason}）`)
              : base,
          }
        }
      }
      return null
    }
    default:
      return null
  }
}

export function buildWelcomeMascotPrompt(
  ctx: WelcomeMascotContext,
  options?: { lightChatAngle?: string; pokeStreak?: number; versionSpotlightTip?: MascotTipEntry }
): string {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const maxChars = isEn ? WELCOME_MASCOT_MAX_CHARS_EN : WELCOME_MASCOT_MAX_CHARS_ZH
  const name = ctx.agentName?.trim() || (isEn ? 'SailFish' : '旗鱼')
  const lightChatAngle = options?.lightChatAngle?.trim()
  const pokeStreak = options?.pokeStreak && options.pokeStreak >= 2 ? Math.floor(options.pokeStreak) : undefined
  const spotlightTip = options?.versionSpotlightTip

  const sceneDesc = pokeStreak
    ? (isEn
      ? `User just tapped your avatar ${pokeStreak} times in a row within a few seconds`
      : `用户刚才在几秒内连续点了你头像第 ${pokeStreak} 次`)
    : spotlightTip
      ? (isEn
        ? 'You just upgraded to a newer version and are casually sharing one newly added capability on the home screen'
        : '你刚刚升级到了新版本，在首页顺口和用户分享一项新增的实用能力')
      : lightChatAngle
        ? (isEn
          ? `Casual one-liner while the user is on the home screen (angle: ${lightChatAngle})`
          : `用户停留在首页时的随口一句话（角度：${lightChatAngle}）`)
        : isEn
          ? (ctx.trigger === 'event'
            ? 'A live background event just happened while the user is on the home screen'
            : 'User is on the home screen and there is something real to mention')
          : (ctx.trigger === 'event'
            ? '用户停留在首页时，后台刚发生了一件动态'
            : '用户在首页，眼下有件真实事项可以顺口提一句')

  const hasSystemPersona = Boolean(ctx.personaSystemPrompt?.trim())
  const personaLines: string[] = []
  if (!hasSystemPersona) {
    if (ctx.mbti) personaLines.push(`MBTI: ${ctx.mbti}`)
    if (ctx.mbtiStyle) personaLines.push(ctx.mbtiStyle.trim().slice(0, 220))
    if (ctx.identitySnippet) personaLines.push(ctx.identitySnippet.trim().slice(0, 180))
    if (ctx.soulSnippet) personaLines.push(ctx.soulSnippet.trim().slice(0, 180))
  }

  const clueLines: string[] = []
  let singleTopicLine = ''
  if (spotlightTip) {
    const ver = spotlightTip.sinceVersion?.trim().replace(/^v/i, '')
    singleTopicLine = isEn
      ? (ver
        ? `Just upgraded to v${ver} with a new capability: ${spotlightTip.text}`
        : `Just upgraded to a new version with a new capability: ${spotlightTip.text}`)
      : (ver
        ? `刚升级到 v${ver}，新增的一项实用能力：${spotlightTip.text}`
        : `刚升级到新版本，新增的一项实用能力：${spotlightTip.text}`)
  } else if (!lightChatAngle && !pokeStreak) {
    if (ctx.selectedCue) {
      singleTopicLine = ctx.selectedCue.promptLine
    } else {
      if (ctx.trigger === 'event' && ctx.eventSummary) {
        clueLines.push(isEn ? `- Live event (primary): ${ctx.eventSummary}` : `- 刚发生的动态（优先回应）：${ctx.eventSummary}`)
      } else if (ctx.recentEventSummary) {
        clueLines.push(isEn ? `- Recent event: ${ctx.recentEventSummary}` : `- 刚才发生的动态：${ctx.recentEventSummary}`)
      }
      const watchClue = formatWatchFailureClue(ctx, isEn)
      if (watchClue) {
        clueLines.push(`- ${watchClue}`)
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
    }
  }

  const recentBlock = ctx.recentLines && ctx.recentLines.length > 0
    ? (isEn
      ? `\nRecently said (avoid repeating):\n${ctx.recentLines.slice(-5).map(l => `- ${l}`).join('\n')}`
      : `\n最近刚说过的句子（避免重复）：\n${ctx.recentLines.slice(-5).map(l => `- ${l}`).join('\n')}`)
    : ''

  if (isEn) {
    const header = hasSystemPersona
      ? 'You are speaking in a small speech bubble above your avatar on the home screen — just a brief heads-up or casual remark, without offering to take action on the user\'s behalf.'
      : `You are "${name}", a desktop AI secretary speaking in a small bubble on the home screen — just a brief heads-up or casual remark, without offering to take action on the user's behalf.`
    const topicBlock = singleTopicLine
      ? `\n- Topic to mention: ${singleTopicLine}`
      : clueLines.length > 0
        ? `\n- Topics available (pick at most one; do not combine multiple items):\n${clueLines.join('\n')}`
        : ''
    return `${header}

Context:
- Situation: ${sceneDesc}
- Time: ${ctx.timeLabel}${hasSystemPersona ? '' : `\n- Bond: together for ${ctx.daysTogether} days (${ctx.trustLabel || 'familiar partner'})`}${personaLines.length > 0 ? `\n- Persona:\n  ${personaLines.join('\n  ')}` : ''}${topicBlock}${recentBlock}

Output format:
- Output ONLY the single line itself — no quotes, prefix, emoji, or line breaks
- English, within ${maxChars} characters`
  }

  const header = hasSystemPersona
    ? '这句话会显示在软件首页你头像上方的气泡里，只是顺口提醒或随口一句话，不在这里替用户直接操作或承诺代办。'
    : `你是桌面秘书「${name}」，这句话会显示在软件首页你头像上方的气泡里，只是顺口提醒或随口一句话，不在这里替用户直接操作或承诺代办。`
  const topicBlock = singleTopicLine
    ? `\n- 这次要提的事：${singleTopicLine}`
    : clueLines.length > 0
      ? `\n- 眼下可提的事（每次只挑其中一件说，不把多件事硬拼进一句）：\n${clueLines.join('\n')}`
      : ''
  return `${header}

当前处境：
- 场景：${sceneDesc}
- 时间：${ctx.timeLabel}${hasSystemPersona ? '' : `\n- 关系：已相伴 ${ctx.daysTogether} 天（${ctx.trustLabel || '熟络'}）`}${personaLines.length > 0 ? `\n- 人设：\n  ${personaLines.join('\n  ')}` : ''}${topicBlock}${recentBlock}

输出格式：
- 只输出这一句话本身，不加引号、前缀、emoji 或换行
- 中文，控制在 ${maxChars} 字以内`
}

/** 组装发给模型的消息数组：有完整觉醒人格时拆为 system + user，保证人格代入与主对话一致 */
export function buildWelcomeMascotMessages(
  ctx: WelcomeMascotContext,
  options?: { lightChatAngle?: string; pokeStreak?: number; versionSpotlightTip?: MascotTipEntry }
): AiMessage[] {
  const userContent = buildWelcomeMascotPrompt(ctx, options)
  const systemPersona = ctx.personaSystemPrompt?.trim()
  if (systemPersona) {
    return [
      { role: 'system', content: systemPersona },
      { role: 'user', content: userContent },
    ]
  }
  return [{ role: 'user', content: userContent }]
}

export function normalizeMascotLine(raw: string, language: string): string {
  const isEn = language.toLowerCase().startsWith('en')
  const maxChars = isEn ? WELCOME_MASCOT_HARD_MAX_CHARS_EN : WELCOME_MASCOT_HARD_MAX_CHARS_ZH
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
  /** click 命中 banter 类别时，走 AI 轻闲聊的概率（默认 0.75；未说过的预置句偶尔穿插，说过后 100% 走 AI） */
  clickBanterAiProbability?: number
  /** 连戳（clickStreak >= 2）时，触发连戳彩蛋（poke_mid / poke_high）的概率（默认 0.15；其余 85% 照常进入含待办的正常轮换） */
  clickStreakPokeProbability?: number
  /** 连戳命中彩蛋分支时，走觉醒 AI 即兴回应的概率（默认 0.75；未说过的预置句偶尔穿插，说过后 100% 走 AI） */
  clickPokeAiProbability?: number
  /** open 无待提线索（且无新版本 spotlight）时，穿插未说过常规实用 tip 的概率（默认 0.4） */
  openIdleTipProbability?: number
  /** open 抽中非急事线索（如未到期待办，weight < 4）时，穿插未说过常规实用 tip 的概率（默认 0.25） */
  openNonUrgentTipProbability?: number
  /** 后续切回首页（isFirstOpen === false）且有要紧线索或版本亮点时的开口概率（默认 0.9） */
  openUrgentSpeakProbability?: number
  /** 后续切回首页（isFirstOpen === false）且只有普通未到期待办时的开口概率（默认 0.45） */
  openNormalCueSpeakProbability?: number
  /** 后续切回首页（isFirstOpen === false）且无新事空闲时的开口概率（默认 0.25，其余保持安静） */
  openIdleSpeakProbability?: number
}

/** 气泡内部轻量事件模型：将所有触发源统一纳入「门控 → 选材 → 表达」管线 */
export type MascotBubbleEvent =
  | { kind: 'sensor_event' }
  | { kind: 'home_open'; isFirstOpen: boolean }
  | { kind: 'mascot_click'; streak: number }

export type MascotTopic =
  | { kind: 'cue' }
  | { kind: 'version_spotlight'; tip: MascotTipEntry }
  | { kind: 'tip'; tip: MascotTipEntry }
  | { kind: 'status'; item: { text: string; contextHint?: string } }
  | { kind: 'banter' }
  | { kind: 'poke'; streak: number; category: 'poke_mid' | 'poke_high' }
  | { kind: 'open_greeting' }

/** 阶段 0：将上下文触发源规范化为内部气泡事件 */
export function resolveMascotBubbleEvent(ctx: WelcomeMascotContext): MascotBubbleEvent {
  if (ctx.trigger === 'event') {
    return { kind: 'sensor_event' }
  }
  if (ctx.trigger === 'click') {
    const streak =
      typeof ctx.clickStreak === 'number' && Number.isFinite(ctx.clickStreak) && ctx.clickStreak >= 1
        ? Math.floor(ctx.clickStreak)
        : 1
    return { kind: 'mascot_click', streak }
  }
  return {
    kind: 'home_open',
    isFirstOpen: ctx.isFirstOpen !== false,
  }
}

/** 阶段 1（门控）：决定本次事件是否开口（false 则安静跳过，0 token、不耗去重） */
export function shouldSpeakForMascotEvent(
  event: MascotBubbleEvent,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions = {},
  randomFn: () => number = options.randomFn ?? Math.random
): boolean {
  if (event.kind !== 'home_open' || event.isFirstOpen) {
    return true
  }
  const spotlightTips = ctx.versionSpotlightTips ?? []
  const hasCues = hasSubstantiveMascotCues(ctx)
  const hasUrgentCue =
    spotlightTips.length > 0 ||
    Boolean(ctx.selectedCue && ctx.selectedCue.weight >= 4) ||
    (!ctx.selectedCue &&
      (Boolean(ctx.recentEventSummary?.trim()) ||
        Boolean(ctx.watchFailures && ctx.watchFailures.length > 0) ||
        (ctx.overdueTodoCount ?? 0) > 0))
  const speakProb = hasUrgentCue
    ? (options.openUrgentSpeakProbability ?? 0.9)
    : hasCues
      ? (options.openNormalCueSpeakProbability ?? 0.45)
      : (options.openIdleSpeakProbability ?? 0.25)
  if (speakProb <= 0) return false
  if (speakProb >= 1) return true
  return randomFn() < speakProb
}

/** 阶段 2（选材）：按事件类型从统一候选源中选定本次唯一主题 */
export function resolveMascotTopic(
  event: MascotBubbleEvent,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions = {},
  randomFn: () => number = options.randomFn ?? Math.random
): MascotTopic {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const recentSet = new Set((ctx.recentLines ?? []).map(s => s.trim()))
  const spotlightTips = ctx.versionSpotlightTips ?? []
  const freshTips = (isEn ? MASCOT_TIPS_EN : MASCOT_TIPS_ZH).filter(
    item => !recentSet.has(item.text)
  )
  const hasCues = hasSubstantiveMascotCues(ctx)

  if (event.kind === 'sensor_event') {
    return hasCues ? { kind: 'cue' } : { kind: 'open_greeting' }
  }

  if (event.kind === 'mascot_click') {
    // 连戳（10 秒窗口内第 2 下起）以 15% 概率穿插连戳彩蛋，其余 85% 照常进入含待办的正常轮换
    if (event.streak >= 2) {
      const pokeProb = options.clickStreakPokeProbability ?? 0.15
      if (pokeProb > 0 && randomFn() < pokeProb) {
        return {
          kind: 'poke',
          streak: event.streak,
          category: event.streak >= 4 ? 'poke_high' : 'poke_mid',
        }
      }
    }

    const freshStatus = buildWorkbenchStatusCandidates(ctx).filter(
      item => !recentSet.has(item.text)
    )
    const available: ClickCategory[] = []
    if (hasCues) available.push('cues')
    if (freshStatus.length > 0) available.push('status')
    if (spotlightTips.length > 0 || freshTips.length > 0) available.push('tip')
    available.push('banter')

    const chosen = pickClickCategory(available, ctx.recentClickCategories, randomFn)
    if (chosen === 'cues') return { kind: 'cue' }
    if (chosen === 'status') {
      return {
        kind: 'status',
        item: freshStatus[Math.floor(randomFn() * freshStatus.length)],
      }
    }
    if (chosen === 'tip') {
      if (spotlightTips.length > 0) {
        return { kind: 'version_spotlight', tip: spotlightTips[0] }
      }
      return {
        kind: 'tip',
        tip: freshTips[Math.floor(randomFn() * freshTips.length)],
      }
    }
    return { kind: 'banter' }
  }

  // event.kind === 'home_open'
  if (!hasCues) {
    if (spotlightTips.length > 0) {
      return { kind: 'version_spotlight', tip: spotlightTips[0] }
    }
    const idleTipProb = options.openIdleTipProbability ?? 0.4
    if (freshTips.length > 0 && idleTipProb > 0 && randomFn() >= 1 - idleTipProb) {
      return {
        kind: 'tip',
        tip: freshTips[Math.floor(randomFn() * freshTips.length)],
      }
    }
    return { kind: 'open_greeting' }
  }

  // 非急事待办（weight < 4）时小概率穿插未说过常规 Tip，急事线索（weight >= 4）不被抢风头
  const nonUrgentTipProb = options.openNonUrgentTipProbability ?? 0.25
  if (
    ctx.selectedCue &&
    ctx.selectedCue.kind === 'todo' &&
    ctx.selectedCue.weight < 4 &&
    freshTips.length > 0 &&
    nonUrgentTipProb > 0 &&
    randomFn() >= 1 - nonUrgentTipProb
  ) {
    return {
      kind: 'tip',
      tip: freshTips[Math.floor(randomFn() * freshTips.length)],
    }
  }

  return { kind: 'cue' }
}

function pickClickCategory(
  available: readonly ClickCategory[],
  recentCategories: readonly ClickCategory[] | undefined,
  randomFn: () => number
): ClickCategory {
  if (available.length === 1) return available[0]
  const lastTwo = new Set((recentCategories ?? []).slice(-2))
  const fresh = available.filter(cat => !lastTwo.has(cat))
  if (fresh.length > 0) {
    return fresh[Math.floor(randomFn() * fresh.length)]
  }
  const lastOne = recentCategories?.[recentCategories.length - 1]
  const notLast = available.filter(cat => cat !== lastOne)
  const pool = notLast.length > 0 ? notLast : available
  return pool[Math.floor(randomFn() * pool.length)]
}

/** 比较主/次/修订三位版本号，a > b 返回正数，相等返回 0，a < b 返回负数 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v.trim().replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 核对并演进首页气泡版本状态：
 * - 全新安装（prev 为空）：仅记录当前版本号，不开启新功能 spotlight（对新用户而言全是新功能）
 * - 升级到更高版本：开启该版本 spotlight（7 天内每条新功能 tip 优先介绍 1 次）
 * - 版本未变：保持原状态
 * - 降级到更低版本：更新版本号并关闭旧 spotlight
 */
export function reconcileMascotVersionState(
  prev: MascotVersionState | null | undefined,
  currentVersion: string,
  nowMs = Date.now()
): MascotVersionState {
  const cur = (currentVersion || '').trim()
  if (!prev || !prev.lastSeenVersion) {
    return { lastSeenVersion: cur }
  }
  const cmp = compareSemver(cur, prev.lastSeenVersion)
  if (cmp === 0) return prev
  if (cmp > 0) {
    return {
      lastSeenVersion: cur,
      spotlightVersion: cur,
      spotlightStartedAt: nowMs,
      shownTipTexts: [],
    }
  }
  return { lastSeenVersion: cur }
}

/** 选出当前仍处于 7 天优先期内、且尚未展示过的本版本新功能 tips；过期或全部展示完自动退场返回空数组 */
export function pickActiveVersionSpotlightTips(
  language: string,
  state: MascotVersionState | null | undefined,
  nowMs = Date.now(),
  maxAgeMs = WELCOME_MASCOT_SPOTLIGHT_MAX_AGE_MS
): MascotTipEntry[] {
  if (!state?.spotlightVersion || typeof state.spotlightStartedAt !== 'number') return []
  if (nowMs - state.spotlightStartedAt > maxAgeMs || state.spotlightStartedAt > nowMs + 60_000) {
    return []
  }
  const shown = new Set((state.shownTipTexts ?? []).map(s => s.trim()))
  const pool = language.toLowerCase().startsWith('en') ? MASCOT_TIPS_EN : MASCOT_TIPS_ZH
  return pool.filter(
    item => item.sinceVersion === state.spotlightVersion && !shown.has(item.text.trim())
  )
}

/** 标记某条新功能 tip 已展示过，返回更新后的新状态 */
export function markSpotlightTipShown(
  state: MascotVersionState,
  tipText: string
): MascotVersionState {
  const clean = tipText.trim()
  if (!clean) return state
  const existing = state.shownTipTexts ?? []
  if (existing.includes(clean)) return state
  return {
    ...state,
    shownTipTexts: [...existing, clean],
  }
}

/** 从 electron-updater 的 releaseNotes（支持纯文本 / Markdown / HTML）提取 1~2 条精简亮点 */
export function extractReleaseHighlights(releaseNotes?: string, maxChars = 60): string {
  if (!releaseNotes || typeof releaseNotes !== 'string') return ''
  const plain = releaseNotes
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
  const lines = plain
    .split(/\r?\n/)
    .map(l =>
      l
        .replace(/^\s*(?:[-*•]+|\d+[.)、])\s*/, '')
        .replace(/^#+\s*/, '')
        .replace(/[*_`~]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(l => {
      if (!l || l.length < 3) return false
      if (/^v?\d+\.\d+\.\d+/i.test(l) && l.length < 24) return false
      if (/^(?:what'?s new|changelog|release notes|更新日志|更新内容|新功能|本次更新)[:：]?$/i.test(l)) {
        return false
      }
      return true
    })
  if (lines.length === 0) return ''
  const picked = lines.slice(0, 2).join('；')
  const chars = Array.from(picked)
  return chars.length <= maxChars ? picked : `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/** 将应用更新检测事件转换成适合推送给首页旗鱼气泡的简短事实摘要 */
export function formatAppUpdateForMascot(
  stage: 'available' | 'downloaded',
  info: { version?: string; releaseNotes?: string },
  language: string
): { kind: string; summary: string } | null {
  const version = (info?.version || '').trim().replace(/^v/i, '')
  if (!version) return null
  const isEn = language.toLowerCase().startsWith('en')
  const highlights = extractReleaseHighlights(info.releaseNotes)

  if (stage === 'downloaded') {
    const base = isEn
      ? `New version v${version} is downloaded and ready to install on restart`
      : `新版本 v${version} 已下载就绪，重启即可完成更新`
    return {
      kind: 'app_update_downloaded',
      summary: highlights ? `${base}${isEn ? '; highlights: ' : '；主要更新：'}${highlights}` : base,
    }
  }

  const base = isEn
    ? `New version v${version} is available to update`
    : `检测到新版本 v${version} 可以更新`
  return {
    kind: 'app_update_available',
    summary: highlights ? `${base}${isEn ? '; highlights: ' : '；主要更新：'}${highlights}` : base,
  }
}

async function speakVersionSpotlightTip(
  chat: ChatFn,
  ctx: WelcomeMascotContext,
  picked: MascotTipEntry
): Promise<WelcomeMascotResult> {
  try {
    const messages = buildWelcomeMascotMessages(ctx, { versionSpotlightTip: picked })
    const raw = await chat(messages)
    const text = normalizeMascotLine(raw, ctx.language)
    if (text) {
      return {
        success: true,
        text,
        source: 'ai',
        category: 'version_spotlight',
        contextHint: picked.contextHint,
        spotlightTipText: picked.text,
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.debug(`Welcome mascot version spotlight AI fallback to preset: ${msg}`)
  }
  return {
    success: true,
    text: picked.text,
    source: 'preset',
    category: 'version_spotlight',
    contextHint: picked.contextHint,
    spotlightTipText: picked.text,
  }
}

/** 阶段 3（表达）：将选定的唯一主题渲染为气泡台词（按主题走 AI 或预置秒出） */
async function renderMascotTopic(
  chat: ChatFn,
  event: MascotBubbleEvent,
  topic: MascotTopic,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions,
  randomFn: () => number
): Promise<WelcomeMascotResult> {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const recentSet = new Set((ctx.recentLines ?? []).map(s => s.trim()))
  const temperament = getMbtiTemperament(ctx.mbti)

  if (topic.kind === 'version_spotlight') {
    return speakVersionSpotlightTip(chat, ctx, topic.tip)
  }

  if (topic.kind === 'tip') {
    return {
      success: true,
      text: topic.tip.text,
      source: 'preset',
      category: 'tip',
      contextHint: topic.tip.contextHint,
    }
  }

  if (topic.kind === 'status') {
    return {
      success: true,
      text: topic.item.text,
      source: 'preset',
      category: 'status',
      contextHint: topic.item.contextHint,
    }
  }

  if (topic.kind === 'open_greeting') {
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
      category: 'open_greeting',
    }
  }

  if (topic.kind === 'poke') {
    const pokePool =
      topic.category === 'poke_high'
        ? (isEn ? PRESET_POKE_HIGH_EN[temperament] : PRESET_POKE_HIGH_ZH[temperament])
        : (isEn ? PRESET_POKE_MID_EN[temperament] : PRESET_POKE_MID_ZH[temperament])
    const freshPokePresets = pokePool.filter(line => !recentSet.has(line))
    const pokeAiProb = options.clickPokeAiProbability ?? 0.75

    // 未说过的预置句保留低概率（25%）秒回穿插；说过后或其余 75% 交由觉醒 AI 自由发挥
    if (freshPokePresets.length > 0 && randomFn() >= pokeAiProb) {
      return {
        success: true,
        text: freshPokePresets[Math.floor(randomFn() * freshPokePresets.length)],
        source: 'preset',
        category: topic.category,
      }
    }

    try {
      const messages = buildWelcomeMascotMessages(ctx, { pokeStreak: topic.streak })
      const raw = await chat(messages)
      const text = normalizeMascotLine(raw, ctx.language)
      if (text) {
        return {
          success: true,
          text,
          source: 'ai',
          category: topic.category,
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log.debug(`Welcome mascot poke AI fallback to preset: ${msg}`)
    }
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
      category: topic.category,
    }
  }

  if (topic.kind === 'banter') {
    const banterPool = isEn ? PRESET_BANTER_EN[temperament] : PRESET_BANTER_ZH[temperament]
    const freshBanterPresets = banterPool.filter(line => !recentSet.has(line))
    const aiProb = options.clickBanterAiProbability ?? 0.75
    if (freshBanterPresets.length > 0 && randomFn() >= aiProb) {
      return {
        success: true,
        text: freshBanterPresets[Math.floor(randomFn() * freshBanterPresets.length)],
        source: 'preset',
        category: 'banter',
      }
    }
    try {
      const period = ctx.timePeriod ?? getTimePeriod(new Date())
      const angles = isEn ? LIGHT_CHAT_ANGLES_EN[period] : LIGHT_CHAT_ANGLES_ZH[period]
      const angle = angles[Math.floor(randomFn() * angles.length)]
      const messages = buildWelcomeMascotMessages(ctx, { lightChatAngle: angle })
      const raw = await chat(messages)
      const text = normalizeMascotLine(raw, ctx.language)
      if (text) {
        return {
          success: true,
          text,
          source: 'ai',
          category: 'banter',
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log.debug(`Welcome mascot banter AI fallback to preset: ${msg}`)
    }
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
      category: 'banter',
    }
  }

  // topic.kind === 'cue'：走 AI 结合单一线索自然说一句（点击触发失败时平滑降级到预置句）
  try {
    const messages = buildWelcomeMascotMessages(ctx)
    const raw = await chat(messages)
    const text = normalizeMascotLine(raw, ctx.language)
    if (text) {
      return {
        success: true,
        text,
        source: 'ai',
        category: 'cues',
        contextHint: buildMascotContextHint(ctx),
      }
    }
    if (event.kind !== 'mascot_click') {
      return { success: false, error: 'empty_response' }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.debug(`Welcome mascot cue AI generation failed: ${msg}`)
    if (event.kind !== 'mascot_click') {
      return { success: false, error: msg }
    }
  }
  return {
    success: true,
    text: pickPresetMascotLine(ctx, randomFn),
    source: 'preset',
    category: 'banter',
  }
}

export async function generateWelcomeMascotLine(
  chat: ChatFn,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions = {}
): Promise<WelcomeMascotResult> {
  const randomFn = options.randomFn ?? Math.random
  const event = resolveMascotBubbleEvent(ctx)
  if (!shouldSpeakForMascotEvent(event, ctx, options, randomFn)) {
    return { success: true, skipped: true }
  }
  const topic = resolveMascotTopic(event, ctx, options, randomFn)
  return renderMascotTopic(chat, event, topic, ctx, options, randomFn)
}
