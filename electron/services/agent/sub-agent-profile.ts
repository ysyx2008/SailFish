/**
 * 成员模型解析 —— 纯函数
 *
 * 优先级：派出时给这个成员写的 profile_id > 设置里的成员默认（subAgentProfileId）
 * > 跟随派出者（返回 undefined，成员沿用共享的模型选择，行为与未指定时一致）。
 * 口径分两种：成员身上写错的 id 是这次派出的参数错，整批不派、把错报回去；
 * 设置里的默认指向已删掉的 profile 时不声张，跟随派出者（与压缩专用模型同口径）。
 */
import type { AiProfile } from '@shared/types'

export function resolveDispatchProfileIds(
  tasks: ReadonlyArray<{ profileId?: string }>,
  configuredId: string | undefined,
  profiles: AiProfile[],
): { profileIds: Array<string | undefined> } | { error: string } {
  const exists = (id: string) => profiles.some(p => p.id === id)
  const configured = configuredId?.trim()
  const fallback = configured && exists(configured) ? configured : undefined
  const profileIds: Array<string | undefined> = []
  for (let i = 0; i < tasks.length; i++) {
    const own = tasks[i].profileId?.trim()
    if (own) {
      if (!exists(own)) {
        return { error: `子任务 ${i + 1} 指定的 profile_id「${own}」不存在（没有这个 AI 配置）。本次未派出。` }
      }
      profileIds.push(own)
    } else {
      profileIds.push(fallback)
    }
  }
  return { profileIds }
}
