/**
 * 压缩专用模型路由 —— 纯函数
 *
 * 交接小结是纯归纳任务，没必要陪主模型一起慢、一起贵：设置里可单独指定一个
 * 快速小模型 profile 专供写小结（手动 /compact 与自动压缩共用）。
 *
 * 口径与视觉模型路由（vision-routing）一致：配置缺失、为空、或指向的 profile
 * 已被删掉 → 返回 undefined，调用方跟随会话主模型，行为与未配置时完全一致，
 * 不因为一个失效的设置项让压缩整体失败。
 */
import type { AiProfile } from '@shared/types'

/**
 * 解析「写交接小结」应使用的 profileId。
 * 配置有效 → 返回该 id；未配置 / 配置失效 → undefined（跟随会话模型）。
 */
export function resolveCompactionProfileId(params: {
  /** 设置里的压缩专用模型 profile id（空字符串/未设置 = 跟随会话模型） */
  configuredId?: string
  profiles: AiProfile[]
}): string | undefined {
  const configuredId = params.configuredId?.trim()
  if (!configuredId) return undefined
  return params.profiles.some(p => p.id === configuredId) ? configuredId : undefined
}
