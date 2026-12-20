/**
 * 操作电脑（Computer Use）内置技能（默认关闭，用户在「设置 → 集成 → 操作电脑」或技能页开启）
 */
import { registerSkill } from '../registry'
import type { Skill } from '../types'
import { COMPUTER_USE_SKILL_ID, getCuaDisableThinking } from '../../../cua'
import { computerUseTools, computerUseSkillContent } from './tools'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('ComputerUseSkill')

/** 触发「操作电脑执行态」的桌面工具集合（从工具清单动态派生，仅排除纯屏幕指路标注 cua_annotate） */
const DESKTOP_OPERATION_TOOLS = new Set(
  computerUseTools
    .map((t) => t.function.name)
    .filter((name) => name !== 'cua_annotate')
)

const computerUseSkill: Skill = {
  id: COMPUTER_USE_SKILL_ID,
  name: '操作电脑',
  description:
    '查看并操作本机桌面图形界面软件（列窗口、截图、无障碍元素树、点击、输入、快捷键、滚动、剪贴板）。适用于没有命令行、API、MCP 或普通浏览器入口的桌面客户端。',
  tools: computerUseTools,
  content: computerUseSkillContent,
  defaultEnabled: false,
  inheritToSubAgents: false,
  onRunStart: async ({ data }) => {
    data.operatingDesktop = false
  },
  wrapToolCall: async (call, proceed, { data }) => {
    data.operatingDesktop = DESKTOP_OPERATION_TOOLS.has(call.name)
    return proceed()
  },
  resolveThinkingMode: ({ data, configService }) =>
    Boolean(data.operatingDesktop) && getCuaDisableThinking(configService) ? 'off' : undefined,
}

try {
  registerSkill(computerUseSkill)
} catch (error) {
  log.error('Failed to register:', error)
}

export { computerUseSkill }
export { executeCuaTool } from './executor'
