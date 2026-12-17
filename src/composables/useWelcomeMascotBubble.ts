import { computed, onScopeDispose, readonly, ref, watch, type Ref } from 'vue'

export type MascotBubbleMode = 'none' | 'offline' | 'thinking' | 'ai'

export interface MascotBubbleQuote {
  /** 旗鱼本次气泡说出口的完整台词 */
  text: string
  /** 若由邮件/关切等后台事件触发，附带原始事件摘要，便于联络里接住上下文 */
  eventSummary?: string
}

/**
 * 把用户对旗鱼首页气泡的回应组装成极简引用头（渲染层会将其展示为微信式引用条）。
 * 内部背景出处走 proactive-store 隐形注入给模型，不再暴露在用户气泡文本中。
 */
export function formatMascotReplyMessage(
  quote: MascotBubbleQuote,
  userMessage: string
): string {
  const quoteText = quote.text.replace(/\s+/g, ' ').trim()
  return `> 「${quoteText}」\n\n${userMessage}`
}

/**
 * 解析带首页气泡引用头的用户消息，用于在联络气泡中渲染微信式干净引用条。
 * 同时兼容历史记录中旧格式可能残留的 `> _背景：..._` 行（解析时直接剥离不展示）。
 */
export function parseMascotReplyMessage(
  raw: string
): { quote: string; body: string } | null {
  if (!raw || !raw.startsWith('> 「')) return null
  const match = raw.match(/^> 「([^\n]+)」(?:\n> _[^\n]+_)?\n\n([\s\S]*)$/)
  if (!match) return null
  const quote = match[1].trim()
  const body = match[2]
  if (!quote) return null
  return { quote, body }
}

const NORMAL_CHAR_MS = 42
const PAUSE_PUNCT_MS = 140
const END_PUNCT_MS = 220
const DISPLAY_HOLD_MS = 7000
const OPEN_COOLDOWN_MS = 60_000
const EVENT_COOLDOWN_MS = 10_000
const OPEN_SETTLE_DELAY_MS = 600
const CLICK_STREAK_WINDOW_MS = 10_000

const PAUSE_PUNCT = new Set(['，', '、', ',', '；', ';', '：', ':'])
const END_PUNCT = new Set(['。', '！', '？', '…', '.', '!', '?', '~', '～'])

/** RPG 对话框逐字打字节奏：遇到标点略作呼吸停顿 */
export function getRpgCharDelayMs(char: string): number {
  if (END_PUNCT.has(char)) return END_PUNCT_MS
  if (PAUSE_PUNCT.has(char)) return PAUSE_PUNCT_MS
  return NORMAL_CHAR_MS
}

export interface WelcomeMascotBubbleOptions {
  isOnline: Readonly<Ref<boolean>>
  awakened: Readonly<Ref<boolean>>
  active: Readonly<Ref<boolean>>
  ready: Readonly<Ref<boolean>>
  suppressAi: Readonly<Ref<boolean>>
  pickTipHint?: () => string | undefined
  clickFallbackText: () => string
  generateLine?: (params: {
    trigger: 'open' | 'click' | 'event'
    eventSummary?: string
    tipHint?: string
    clickStreak?: number
  }) => Promise<{
    success: boolean
    text?: string
    skipped?: boolean
    error?: string
    source?: 'ai' | 'preset'
    contextHint?: string
  }>
}

export function useWelcomeMascotBubble(options: WelcomeMascotBubbleOptions) {
  const aiState = ref<'idle' | 'thinking' | 'speaking'>('idle')
  const displayedText = ref('')
  const isTyping = ref(false)
  const currentQuote = ref<MascotBubbleQuote | null>(null)
  const isHovered = ref(false)

  let typingTimer: ReturnType<typeof setTimeout> | null = null
  let hideTimer: ReturnType<typeof setTimeout> | null = null
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let requestSeq = 0
  let lastOpenRequestAt = 0
  let lastEventRequestAt = 0
  let lastClickAt = 0
  let clickStreak = 0

  const canSpeakAi = computed(
    () =>
      options.isOnline.value &&
      options.awakened.value &&
      !options.suppressAi.value
  )

  const bubbleMode = computed<MascotBubbleMode>(() => {
    if (!options.isOnline.value) return 'offline'
    if (!canSpeakAi.value) return 'none'
    if (aiState.value === 'thinking') return 'thinking'
    if (aiState.value === 'speaking' && displayedText.value.length > 0) return 'ai'
    return 'none'
  })

  function clearTimers() {
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = null }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
  }

  function scheduleHide(seq: number) {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (isHovered.value) return
    hideTimer = setTimeout(() => {
      hideTimer = null
      if (seq !== requestSeq || isHovered.value) return
      aiState.value = 'idle'
      displayedText.value = ''
      currentQuote.value = null
    }, DISPLAY_HOLD_MS)
  }

  function setHovered(hovered: boolean) {
    isHovered.value = hovered
    if (hovered) {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    } else if (aiState.value === 'speaking' && !isTyping.value) {
      scheduleHide(requestSeq)
    }
  }

  function resetAiBubble() {
    requestSeq++
    clearTimers()
    aiState.value = 'idle'
    displayedText.value = ''
    isTyping.value = false
    currentQuote.value = null
    isHovered.value = false
    clickStreak = 0
    lastClickAt = 0
  }

  function startRpgTyping(fullText: string, seq: number, eventSummary?: string) {
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = null }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }

    const chars = Array.from(fullText)
    if (chars.length === 0) {
      resetAiBubble()
      return
    }

    aiState.value = 'speaking'
    displayedText.value = ''
    isTyping.value = true
    currentQuote.value = { text: fullText, eventSummary }

    let idx = 0
    const step = () => {
      if (seq !== requestSeq || !canSpeakAi.value) return
      const ch = chars[idx++]
      displayedText.value += ch
      if (idx < chars.length) {
        typingTimer = setTimeout(step, getRpgCharDelayMs(ch))
      } else {
        typingTimer = null
        isTyping.value = false
        scheduleHide(seq)
      }
    }

    typingTimer = setTimeout(step, 30)
  }

  async function requestLine(
    trigger: 'open' | 'click' | 'event',
    eventSummary?: string,
    streak?: number
  ): Promise<void> {
    if (!canSpeakAi.value) return
    const generate =
      options.generateLine ??
      ((params) => window.electronAPI?.welcome?.generateMascotLine?.(params) ?? Promise.resolve({ success: false }))

    const seq = ++requestSeq
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = null }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
    isTyping.value = false

    if (trigger === 'click') {
      aiState.value = 'thinking'
      displayedText.value = ''
    }

    try {
      const res = await generate({
        trigger,
        eventSummary,
        tipHint: trigger === 'open' ? options.pickTipHint?.() : undefined,
        clickStreak: trigger === 'click' ? streak : undefined,
      })
      if (seq !== requestSeq || !canSpeakAi.value) return

      if (res?.success && res.text) {
        startRpgTyping(res.text, seq, eventSummary || res.contextHint)
        return
      }

      if (trigger === 'click') {
        const fallback = options.clickFallbackText()
        if (fallback) {
          startRpgTyping(fallback, seq)
          return
        }
      }

      if (aiState.value === 'thinking') {
        aiState.value = 'idle'
      }
    } catch {
      if (seq !== requestSeq) return
      if (trigger === 'click') {
        const fallback = options.clickFallbackText()
        if (fallback && canSpeakAi.value) {
          startRpgTyping(fallback, seq)
          return
        }
      }
      if (aiState.value === 'thinking') {
        aiState.value = 'idle'
      }
    }
  }

  function scheduleOpenLine() {
    if (!options.active.value || !options.ready.value || !canSpeakAi.value) return
    if (aiState.value !== 'idle') return
    const now = Date.now()
    if (lastOpenRequestAt > 0 && now - lastOpenRequestAt < OPEN_COOLDOWN_MS) return
    if (lastEventRequestAt > 0 && now - lastEventRequestAt < EVENT_COOLDOWN_MS) return
    lastOpenRequestAt = now
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      void requestLine('open')
    }, OPEN_SETTLE_DELAY_MS)
  }

  function triggerClickLine() {
    if (!canSpeakAi.value) return
    if (aiState.value === 'thinking') return
    const now = Date.now()
    if (lastClickAt > 0 && now - lastClickAt <= CLICK_STREAK_WINDOW_MS) {
      clickStreak += 1
    } else {
      clickStreak = 1
    }
    lastClickAt = now
    void requestLine('click', undefined, clickStreak)
  }

  function triggerEventLine(summary: string) {
    const clean = summary.trim()
    if (!clean) return
    if (!options.active.value || !options.ready.value || !canSpeakAi.value) return
    const now = Date.now()
    if (lastEventRequestAt > 0 && now - lastEventRequestAt < EVENT_COOLDOWN_MS) return
    lastEventRequestAt = now
    // 实时事件冒泡视同刚完成一次主动开场，阻止紧随其后的 open（如当场开启觉醒）把事件气泡顶掉
    lastOpenRequestAt = now
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    void requestLine('event', clean)
  }

  // 断网 / 关闭觉醒 / 关闭气泡开关 / 进入初次见面引导时，立即收起 AI 气泡
  watch(canSpeakAi, (allowed) => {
    if (!allowed) {
      resetAiBubble()
    } else if (options.active.value && options.ready.value) {
      scheduleOpenLine()
    }
  })

  // 每次回到首页且页面就绪时冒一句
  watch(
    () => options.active.value && options.ready.value,
    (visible) => {
      if (visible) {
        scheduleOpenLine()
      } else {
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
      }
    },
    { immediate: true }
  )

  onScopeDispose(() => {
    resetAiBubble()
  })

  return {
    bubbleMode,
    displayedText: readonly(displayedText),
    isTyping: readonly(isTyping),
    currentQuote: readonly(currentQuote),
    setHovered,
    triggerClickLine,
    triggerEventLine,
  }
}
