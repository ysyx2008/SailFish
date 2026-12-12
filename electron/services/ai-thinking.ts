import { THINKING_MODES, type AiProfile, type ThinkingMode } from '@shared/types'

/**
 * 由宿主协议层托管的核心请求体字段，自定义 extraBody 不得覆盖。
 */
export const PROTECTED_REQUEST_BODY_KEYS: ReadonlySet<string> = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'stream',
  'stream_options',
  'system',
])

const THINKING_MODE_SET: ReadonlySet<string> = new Set(THINKING_MODES)

export function isThinkingMode(value: unknown): value is ThinkingMode {
  return typeof value === 'string' && THINKING_MODE_SET.has(value)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 校验并规范化自定义请求参数对象；空对象或非纯对象返回 undefined。
 */
export function sanitizeExtraBody(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) return undefined
  const entries = Object.entries(raw)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries)
}

/**
 * 解析本次请求实际生效的思考模式：会话临时覆盖优先，否则回落到模型配置默认，最终默认 default（不传）。
 */
export function resolveEffectiveThinkingMode(
  profile: Pick<AiProfile, 'thinkingMode'>,
  override?: ThinkingMode,
): ThinkingMode {
  if (isThinkingMode(override)) return override
  if (isThinkingMode(profile.thinkingMode)) return profile.thinkingMode
  return 'default'
}

/**
 * 按 OpenAI 兼容协议写入思考模式参数。
 */
export function applyOpenAiThinking(
  body: Record<string, unknown>,
  mode: ThinkingMode,
): void {
  switch (mode) {
    case 'default':
      return
    case 'off':
      body.reasoning_effort = 'none'
      return
    case 'on':
      body.thinking = { type: 'enabled' }
      return
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
      body.reasoning_effort = mode
      return
  }
}

/**
 * 按 Anthropic 原生协议写入思考模式参数；开启思考时自动省略 temperature 避免 400。
 */
export function applyAnthropicThinking(
  body: Record<string, unknown>,
  mode: ThinkingMode,
): void {
  switch (mode) {
    case 'default':
      return
    case 'off':
      body.thinking = { type: 'disabled' }
      return
    case 'on':
      body.thinking = { type: 'adaptive' }
      delete body.temperature
      return
    case 'low':
    case 'medium':
    case 'high':
      body.thinking = { type: 'adaptive' }
      body.output_config = { effort: mode }
      delete body.temperature
      return
    case 'xhigh':
      body.thinking = { type: 'adaptive' }
      body.output_config = { effort: 'max' }
      delete body.temperature
      return
  }
}

/**
 * 合并用户配置的自定义额外请求参数到最终请求体（跳过受保护的核心协议字段）。
 * 若在 Anthropic 协议下通过 extraBody 开启了 thinking 且未显式指定 temperature，则自动移除 temperature 避免 400。
 */
export function applyExtraBody(
  body: Record<string, unknown>,
  extraBody: Record<string, unknown> | undefined,
  options?: { isAnthropic?: boolean },
): void {
  const safe = sanitizeExtraBody(extraBody)
  if (!safe) return
  for (const [key, value] of Object.entries(safe)) {
    if (PROTECTED_REQUEST_BODY_KEYS.has(key)) continue
    body[key] = value
  }
  if (
    options?.isAnthropic &&
    !('temperature' in safe) &&
    isPlainObject(safe.thinking) &&
    safe.thinking.type !== 'disabled'
  ) {
    delete body.temperature
  }
}
