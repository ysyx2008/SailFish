/**
 * 执行方式（会话控制权 B）：命令走可见终端还是后台静默，由用户按会话指定。
 *
 * 通道划分只认三个内置命令工具：
 * - 可见：execute_command —— 命令打在用户看得见的终端窗里。
 * - 后台：exec / await_exec（本机静默执行及其跟进）、remote_exec（伙计在远程主机静默执行）。
 * 其余工具（开窗、文件、检索等）不是命令执行通道，不归这里管。
 *
 * 本模块只做纯判定：分类、按档位给出放行/拒绝/先问的结论、按档位过滤工具清单。
 * 真正的拦截动作在两处接线：工具清单生成（tools.ts / sailfish.ts）与工具分发收口
 * （agent.ts 的 executeToolWithChecks）。判定不依赖提示词，模型绕不过去。
 */
import type { CommandChannelMode } from '@shared/types'
import type { ToolDefinition } from '../ai.service'
import { t } from './i18n'

export type CommandChannel = 'visible' | 'background'

const VISIBLE_CHANNEL_TOOLS: ReadonlySet<string> = new Set(['execute_command'])
const BACKGROUND_CHANNEL_TOOLS: ReadonlySet<string> = new Set(['exec', 'await_exec', 'remote_exec'])

/** 工具属于哪条命令通道；不是命令通道的工具返回 null（不受执行方式约束） */
export function classifyCommandChannel(toolName: string): CommandChannel | null {
  if (VISIBLE_CHANNEL_TOOLS.has(toolName)) return 'visible'
  if (BACKGROUND_CHANNEL_TOOLS.has(toolName)) return 'background'
  return null
}

export type CommandChannelGate =
  | { kind: 'allow' }
  | { kind: 'block'; error: string }
  | { kind: 'ask' }

/**
 * 按这场对话的执行方式给一次工具调用定性：
 * - auto：全部放行（与没有这个设置时完全一致）。
 * - visibleOnly：后台通道拒绝；backgroundOnly：可见通道拒绝。
 * - askBackground：后台通道先问用户（由调用方走既有确认门），可见通道直接放行。
 */
export function commandChannelGate(mode: CommandChannelMode, toolName: string): CommandChannelGate {
  const channel = classifyCommandChannel(toolName)
  if (!channel || mode === 'auto') return { kind: 'allow' }
  if (mode === 'visibleOnly' && channel === 'background') {
    return { kind: 'block', error: t('error.command_channel_background_blocked', { name: toolName }) }
  }
  if (mode === 'backgroundOnly' && channel === 'visible') {
    return { kind: 'block', error: t('error.command_channel_visible_blocked', { name: toolName }) }
  }
  if (mode === 'askBackground' && channel === 'background') {
    return { kind: 'ask' }
  }
  return { kind: 'allow' }
}

/** 这条通道在当前档位下是否干脆不该出现在工具清单里（ask 档两个通道都在，只是在执行时问） */
export function isChannelToolHidden(mode: CommandChannelMode, toolName: string): boolean {
  const gate = commandChannelGate(mode, toolName)
  return gate.kind === 'block'
}

/** 按执行方式过滤工具清单：被禁通道的工具直接不给。auto / askBackground 不动清单。 */
export function filterToolsByCommandChannel<T extends ToolDefinition>(
  tools: readonly T[],
  mode: CommandChannelMode
): T[] {
  if (mode === 'auto' || mode === 'askBackground') return [...tools]
  return tools.filter(tool => !isChannelToolHidden(mode, tool.function.name))
}
