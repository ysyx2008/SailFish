import type { AiModelType, AiProfile, ApiFormat, FetchedAiModel, ThinkingMode } from '@shared/types'

export interface BatchProfileBase {
  name?: string
  apiUrl: string
  apiKey: string
  proxy?: string
  contextLength?: number
  maxOutputTokens?: number
  temperature?: number
  thinkingMode?: ThinkingMode
  extraBody?: Record<string, unknown>
  modelType?: AiModelType
  visionProfileId?: string
  apiFormat?: ApiFormat
}

/**
 * 根据表单共用连接信息与多选拉取出的模型列表，批量构造独立的 AiProfile。
 *
 * 每个模型优先保留接口返回的视觉能力、上下文长度与最大输出长度，
 * 其余连接与推理参数从表单继承；不引入额外同步概念。
 */
export function buildBatchAiProfiles(
  base: BatchProfileBase,
  models: readonly FetchedAiModel[],
  createId: () => string,
): AiProfile[] {
  const prefix = (base.name ?? '').trim()
  const temperature = typeof base.temperature === 'number' && !Number.isNaN(base.temperature)
    ? base.temperature
    : undefined
  const thinkingMode = base.thinkingMode && base.thinkingMode !== 'default'
    ? base.thinkingMode
    : undefined

  return models.map((model) => {
    const modelType: AiModelType = model.supportsVision
      ? 'vision'
      : (base.modelType || 'general')
    const visionProfileId = modelType === 'vision' ? undefined : base.visionProfileId
    const extraBody = base.extraBody
      ? (JSON.parse(JSON.stringify(base.extraBody)) as Record<string, unknown>)
      : undefined

    return {
      id: createId(),
      name: prefix ? `${prefix} · ${model.id}` : model.id,
      apiUrl: base.apiUrl,
      apiKey: base.apiKey,
      model: model.id,
      proxy: base.proxy,
      contextLength: model.contextLength ?? base.contextLength,
      maxOutputTokens: model.maxOutputTokens ?? base.maxOutputTokens,
      temperature,
      thinkingMode,
      extraBody,
      modelType,
      visionProfileId,
      apiFormat: base.apiFormat || 'auto',
    }
  })
}

/**
 * 返回一批待保存配置中最小的偏小上下文长度（tokens）；若均满足推荐值则返回 null。
 */
export function findSmallestSmallContext(
  profiles: ReadonlyArray<Pick<AiProfile, 'contextLength'>>,
  recommendedMinContext: number,
): number | null {
  let smallest: number | null = null
  for (const p of profiles) {
    const v = p.contextLength
    if (typeof v === 'number' && v > 0 && v < recommendedMinContext) {
      if (smallest === null || v < smallest) {
        smallest = v
      }
    }
  }
  return smallest
}
