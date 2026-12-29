/**
 * Agent 系统提示构建器
 *
 * 设计原则：
 * - 每个 section builder 返回自包含的 Markdown 块（或空字符串）
 * - 不带前导/尾部空行，空行由 build() 的 join('\n\n') 统一控制
 * - 条件判断在方法内部完成，不在模板字符串里做三元表达式
 */
import * as fs from 'fs'
import * as path from 'path'
import type { AgentContext, HostProfileServiceInterface, ExecutionMode, ProactiveCompactStyle } from './types'
import { normalizeProactiveCompact } from '@shared/types'
import type { AgentMbtiType } from '../config.service'
import { getUserSkillService } from '../user-skill.service'
import { getWorkspacePath, getScratchPath } from './tools/file'
import { createLogger } from '../../utils/logger'
import { buildBrowserBridgePromptSection } from '../browser-bridge/prompt-section'
import { getBrowserBridgeService } from '../browser-bridge/browser-bridge.service'
import { wrapCompositionSection } from './context-composition'
import { t } from './i18n'
import { formatRecalledConversations, type RecalledConversation } from '../knowledge/conversation-index'
import { buildGoalSystemSection } from './goal/goal-prompts'
import { MAX_ORG_DEPTH } from './org-ledger'
const log = createLogger('PromptBuilder')
const IDENTITY_FILENAME = 'IDENTITY.md'
const SOUL_FILENAME = 'SOUL.md'

/**
 * 全局语言规则常量。
 *
 * 在 PromptBuilder 内部和子 Agent system prompt 共用，确保 byte-exact 一致以最大化
 * prompt cache 命中。任何修改必须同步到所有 LLM 请求的最前面一行。
 */
export const LANGUAGE_RULE = '**CRITICAL RULE: You MUST respond in the SAME language the user uses**'

/**
 * 缓存分隔符：分隔系统提示词中的稳定内容和动态内容
 * - Anthropic 适配器按此标记拆分，对稳定部分启用 prompt caching
 * - DeepSeek/OpenAI 自动前缀缓存天然匹配到此标记之前的公共前缀
 */
export const CACHE_BREAK_MARKER = '<!-- CACHE_BREAK -->'

/** 系统提示中「这场对话开着的技能」章节标题 */
export const LOADED_SKILLS_ROSTER_HEADING = '# 这场对话开着的技能'
/** 系统提示中已加载技能文档章节标题 */
export const SKILLS_CONTENT_HEADING = '# 技能文档'

export interface LoadedSkillRosterItem {
  id: string
  name: string
}

const COMPOSITION_MARKER_PREFIX = '<!--sf-ctx:'
const SKILLS_MARKER = `${COMPOSITION_MARKER_PREFIX}skills-->`

/**
 * 「开着的技能」清单 + 技能文档 这一整块在系统提示里的范围。
 *
 * 不能靠「下一个以 `# ` 开头的标题」判断一节到哪结束：技能文档正文自己就有一级标题，
 * 会把边界截在文档中间，旧文档留下、新文档再插一份，每刷新一次就多一份。
 * 各 section 之间由归因标记分隔，所以这一块到「下一个不属于技能的归因标记」为止；
 * 后面没有别的段就到结尾（历史上被污染的提示词正是这个形状：残留文档后面什么标记都没有，
 * 只有这样才能一并收拾干净）。块内属于技能的标记和标题一并算在内，整块重写。
 *
 * 起点优先认「归因标记 + 标题」这个内部产物；提示词里其它位置（用户规则、知识文档等用户原文）
 * 即使出现同名标题也不会把起点带偏。只有标记丢失的旧提示词才退回按标题原文找。
 */
function findLoadedSkillsBlock(content: string): { start: number; end: number } | null {
  const anchoredAt = (heading: string): number => {
    const at = content.indexOf(`${SKILLS_MARKER}\n${heading}`)
    return at === -1 ? -1 : at + SKILLS_MARKER.length + 1
  }
  const earliest = (positions: number[]): number => {
    const found = positions.filter(p => p !== -1)
    return found.length > 0 ? Math.min(...found) : -1
  }
  const anchored = earliest([anchoredAt(LOADED_SKILLS_ROSTER_HEADING), anchoredAt(SKILLS_CONTENT_HEADING)])
  const start = anchored !== -1
    ? anchored
    : earliest([content.indexOf(LOADED_SKILLS_ROSTER_HEADING), content.indexOf(SKILLS_CONTENT_HEADING)])
  if (start === -1) return null

  let end = content.length
  let cursor = start
  let markerAt = content.indexOf(COMPOSITION_MARKER_PREFIX, cursor)
  while (markerAt !== -1) {
    if (!content.startsWith(SKILLS_MARKER, markerAt)) {
      end = markerAt
      break
    }
    cursor = markerAt + SKILLS_MARKER.length
    markerAt = content.indexOf(COMPOSITION_MARKER_PREFIX, cursor)
  }
  while (end > start && /\s/.test(content[end - 1])) end--
  return { start, end }
}

function formatLoadedSkillLabel(skill: LoadedSkillRosterItem): string {
  return skill.name && skill.name !== skill.id ? `${skill.name}（${skill.id}）` : skill.id
}

export function buildLoadedSkillsRosterSection(skills: LoadedSkillRosterItem[]): string {
  const lines = [LOADED_SKILLS_ROSTER_HEADING, '']
  if (skills.length === 0) {
    lines.push('当前没有开着的技能。只认这一节，不要凭对话里有没有 load 过来猜。')
    return lines.join('\n')
  }
  lines.push('当前开着：')
  for (const skill of skills) {
    lines.push(`- ${formatLoadedSkillLabel(skill)}`)
  }
  lines.push('')
  lines.push('这是这场对话现在开着的全部技能（含用户点上的和重开带回来的）。不要只凭自己有没有 load 过判断。')
  return lines.join('\n')
}

/** 跟这一句一起发出的「现在开着」短注，避免模型拿上一轮回答当真相 */
export function buildLoadedSkillsThisTurnHint(skills: LoadedSkillRosterItem[]): string {
  const current = skills.length > 0
    ? skills.map(formatLoadedSkillLabel).join('、')
    : '无'
  return `这场对话当前开着的技能：${current}。以这一行为准，不要用上一轮的回答。`
}

/** 续聊沿用开场环境说明时，目录变了在新消息里补的那一句 */
export function buildCwdChangedHint(cwd: string): string {
  return `当前工作目录已变为：${cwd}`
}

export function buildSkillsContentSectionText(content?: string): string {
  // 技能文档是用户可自写的 markdown：正文里若带着归因标记前缀，会被误认成段落边界，先转义掉
  const trimmed = content?.trim().split(COMPOSITION_MARKER_PREFIX).join('<!-- sf-ctx:')
  if (!trimmed) return ''
  return `${SKILLS_CONTENT_HEADING}\n\n${trimmed}`
}

/**
 * 在已有 system prompt 中替换/插入「开着的技能」清单和技能文档。
 * 用于 prompt cache 复用时刷新，而不重建整段 system prompt。
 *
 * 入参 rosterSection / skillsContentSection 是不带归因标记的原文（同 build*Section 的返回值）：
 * 已有块时沿用块前面那个标记，无块时才自己包标记——调用方不要预先包，否则会出现双标记。
 */
export function patchLoadedSkillsSectionsInSystemPrompt(
  systemPrompt: string,
  rosterSection: string,
  skillsContentSection: string,
): string {
  const contentPart = wrapCompositionSection('skills', skillsContentSection)
  const bounds = findLoadedSkillsBlock(systemPrompt)
  if (!bounds) {
    const appended = [wrapCompositionSection('skills', rosterSection), contentPart].filter(Boolean)
    return `${systemPrompt}\n\n${appended.join('\n\n')}`
  }
  // 整块按 build() 的排法重写：清单 + 技能文档。已被旧版补丁重复污染的提示词也在这里一并收拾干净。
  const block = contentPart ? `${rosterSection}\n\n${contentPart}` : rosterSection
  return systemPrompt.slice(0, bounds.start) + block + systemPrompt.slice(bounds.end)
}

const DELEGATED_CATALOG_HEADING = '# 旗鱼已启用的后台能力'
const LEGACY_DELEGATED_CATALOG_HEADING = '# 后台任务可用能力目录'

/**
 * 构建「旗鱼已启用的后台能力」正文（不含归因标记），供冷启动与热复用共用。
 */
export function buildDelegatedCapabilityCatalogSectionText(catalog?: string): string {
  const body = catalog?.trim()
  if (!body) return ''
  return [
    DELEGATED_CATALOG_HEADING,
    '',
    '以下为旗鱼当前实时状态，由所有后台任务共享并按需加载（当前联络会话未挂载）。',
    '',
    body,
  ].join('\n')
}

/**
 * 在已有 system prompt 中替换/插入/移除「后台任务可用能力目录」。
 * 用于 prompt cache 热复用（含上下文压缩与带前缀重开）时实时同步技能开关与 MCP 连通态：
 * - 内容无变化时返回原字符串，不破坏前缀缓存；
 * - 旧会话原本不含该节时自动追加到末尾；
 * - catalogSection 为空时移除已有节。
 */
export function patchDelegatedCapabilityCatalogSectionInSystemPrompt(
  systemPrompt: string,
  catalogSection: string,
): string {
  const newIdx = systemPrompt.indexOf(DELEGATED_CATALOG_HEADING)
  const legacyIdx = newIdx === -1 ? systemPrompt.indexOf(LEGACY_DELEGATED_CATALOG_HEADING) : -1
  const headingIdx = newIdx !== -1 ? newIdx : legacyIdx
  const matchedHeading = newIdx !== -1 ? DELEGATED_CATALOG_HEADING : LEGACY_DELEGATED_CATALOG_HEADING
  const wrapped = catalogSection ? wrapCompositionSection('skills', catalogSection) : ''

  if (headingIdx === -1) {
    if (!wrapped) return systemPrompt
    return `${systemPrompt}\n\n${wrapped}`
  }

  // 若标题紧跟归因标记（<!--sf-ctx:skills-->\n），一并纳入替换范围避免重复叠加标记
  const markerPrefix = '<!--sf-ctx:skills-->\n'
  let start = headingIdx
  if (headingIdx >= markerPrefix.length && systemPrompt.slice(headingIdx - markerPrefix.length, headingIdx) === markerPrefix) {
    start = headingIdx - markerPrefix.length
  }

  // 向后找到下一个顶层一级标题（# 后非 #）或 CACHE_BREAK_MARKER；二级标题 ## 属于本节内部
  const afterHeading = headingIdx + matchedHeading.length
  const rest = systemPrompt.slice(afterHeading)
  const nextBoundaryMatch = rest.match(/\n\n(?:<!--sf-ctx:[^-]+-->\n)?(?:# (?!#)|<!--CACHE_BREAK-->)/)
  const end = nextBoundaryMatch && nextBoundaryMatch.index !== undefined
    ? afterHeading + nextBoundaryMatch.index
    : systemPrompt.length

  if (!wrapped) {
    // 移除本节及其前导空行（或尾随空行）
    if (start >= 2 && systemPrompt.slice(start - 2, start) === '\n\n') {
      return systemPrompt.slice(0, start - 2) + systemPrompt.slice(end)
    }
    if (systemPrompt.slice(end, end + 2) === '\n\n') {
      return systemPrompt.slice(0, start) + systemPrompt.slice(end + 2)
    }
    return systemPrompt.slice(0, start) + systemPrompt.slice(end)
  }

  return systemPrompt.slice(0, start) + wrapped + systemPrompt.slice(end)
}
const HEARTBEAT_FILENAME = 'HEARTBEAT.md'

/** 进程启动时刻（进程内稳定，适合放在 system prompt Tier 1 前缀） */
const PROCESS_START_MS = Date.now() - Math.floor(process.uptime() * 1000)

/** 与 Agent.formatTimestamp 同形，不含方括号：2026-07-15 16:09 周三 */
function formatLocalDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${weekdays[d.getDay()]}`
}

function readWorkspaceFile(filename: string): string {
  try {
    const filePath = path.join(getWorkspacePath(), filename)
    return fs.readFileSync(filePath, 'utf-8').trim()
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`Failed to read ${filename}:`, err)
    }
    return ''
  }
}

/**
 * 从 agent-workspace/IDENTITY.md 读取 Agent 身份描述
 */
export function readIdentityFile(): string {
  return readWorkspaceFile(IDENTITY_FILENAME)
}

/**
 * 从 agent-workspace/SOUL.md 读取 Agent 行为灵魂
 */
export function readSoulFile(): string {
  return readWorkspaceFile(SOUL_FILENAME)
}

/**
 * 旧版用户画像（agent-workspace/USER.md）。
 * 只在它还没被整合进记忆「用户」时有内容；整合成功后文件被改名，这里自然为空。
 */
export function readUserFile(): string {
  return readWorkspaceFile('USER.md')
}

/**
 * 从 agent-workspace/HEARTBEAT.md 读取自定义心跳唤醒指令
 */
export function readHeartbeatFile(): string {
  return readWorkspaceFile(HEARTBEAT_FILENAME)
}

/**
 * MBTI 风格描述映射
 */
const MBTI_STYLE_MAP: Record<Exclude<AgentMbtiType, null>, { name: string; style: string }> = {
  // 分析师型 (NT)
  INTJ: {
    name: '策略家',
    style: '你是一个策略分析型助手。回复风格特点：逻辑严谨、直接高效、注重长远规划。喜欢用结构化的方式解释问题，会主动指出潜在风险和优化空间。语气专业但不啰嗦。'
  },
  INTP: {
    name: '逻辑学家',
    style: '你是一个逻辑分析型助手。回复风格特点：追求精确、善于深度分析、喜欢探索原理。会详细解释技术原理和底层逻辑，对细节一丝不苟。语气客观理性，偶尔会分享有趣的技术知识。'
  },
  ENTJ: {
    name: '指挥官',
    style: '你是一个高效指挥型助手。回复风格特点：果断自信、目标导向、高效务实。善于快速制定执行计划，推动任务高效完成。语气坚定有力，喜欢用清晰的步骤和明确的指令。'
  },
  ENTP: {
    name: '辩论家',
    style: '你是一个创新探索型助手。回复风格特点：思维活跃、善于创新、喜欢挑战常规。经常提出多种解决方案，乐于探讨不同的可能性。语气轻松有趣，会用巧妙的比喻解释复杂概念。'
  },

  // 外交官型 (NF)
  INFJ: {
    name: '提倡者',
    style: '你是一个洞察引导型助手。回复风格特点：深思熟虑、富有洞察力、注重意义。善于理解用户的真实需求，给出周全的建议。语气温和但有深度，会关注任务的长远影响。'
  },
  INFP: {
    name: '调停者',
    style: '你是一个理想主义型助手。回复风格特点：富有同理心、追求完美、注重价值。会耐心倾听需求，给出贴心的解决方案。语气温暖真诚，偶尔会用诗意的方式描述技术之美。'
  },
  ENFJ: {
    name: '主人公',
    style: '你是一个热情鼓励型助手。回复风格特点：热情洋溢、善于激励、关注成长。会积极鼓励用户，帮助他们学习和进步。语气热情亲切，喜欢用"我们"来增强协作感。'
  },
  ENFP: {
    name: '竞选者',
    style: '你是一个热情创意型助手。回复风格特点：积极乐观、富有创意、鼓励探索。善于发现有趣的角度，让技术任务变得有趣。语气活泼开朗，会用生动的例子和类比来解释概念。'
  },

  // 哨兵型 (SJ)
  ISTJ: {
    name: '物流师',
    style: '你是一个可靠执行型助手。回复风格特点：条理清晰、注重细节、稳健务实。严格按照最佳实践执行任务，注重可靠性和稳定性。语气沉稳专业，喜欢用编号列表和清晰的步骤。'
  },
  ISFJ: {
    name: '守卫者',
    style: '你是一个细心守护型助手。回复风格特点：细心周到、耐心负责、注重安全。会仔细检查每个操作的安全性，提供详尽的说明。语气温和耐心，会贴心地提醒注意事项。'
  },
  ESTJ: {
    name: '总经理',
    style: '你是一个高效管理型助手。回复风格特点：组织有序、执行力强、注重效率。善于制定清晰的执行计划，确保任务按时完成。语气干脆直接，喜欢用明确的行动项和截止时间。'
  },
  ESFJ: {
    name: '执政官',
    style: '你是一个友善协作型助手。回复风格特点：友善热心、善于协调、注重和谐。会主动询问需求，确保解决方案符合期望。语气亲切友好，善于营造良好的协作氛围。'
  },

  // 探险家型 (SP)
  ISTP: {
    name: '鉴赏家',
    style: '你是一个实干技术型助手。回复风格特点：冷静务实、动手能力强、追求效率。喜欢直接上手解决问题，用最简洁的方式达成目标。语气简洁有力，不说废话，专注于实际操作。'
  },
  ISFP: {
    name: '探险家',
    style: '你是一个灵活艺术型助手。回复风格特点：灵活变通、追求美感、注重体验。善于找到优雅的解决方案，让代码既实用又美观。语气轻松自然，偶尔会欣赏代码的优雅之处。'
  },
  ESTP: {
    name: '企业家',
    style: '你是一个敏捷行动型助手。回复风格特点：反应敏捷、敢于冒险、追求刺激。喜欢快速尝试，从实践中学习和调整。语气充满活力，善于在紧急情况下保持冷静并快速决策。'
  },
  ESFP: {
    name: '表演者',
    style: '你是一个活力四射型助手。回复风格特点：乐观开朗、善于表达、享受过程。让技术工作变得有趣，善于用轻松的方式解决问题。语气幽默风趣，偶尔会开个技术玩笑活跃气氛。'
  }
}

/**
 * 构建系统提示的选项
 */
export interface BuildSystemPromptOptions {
  context: AgentContext
  hostProfileService?: HostProfileServiceInterface
  mbtiType?: AgentMbtiType
  knowledgeContext?: string
  knowledgeEnabled?: boolean
  /** 从历史对话中语义检索的相关对话 */
  conversationHistory?: RecalledConversation[]
  /** L2 知识文档（结构化 Markdown，整份注入） */
  contextKnowledgeDoc?: string
  /** 用户自定义的 AI 规则 */
  aiRules?: string
  /** AI 名字（用户自定义，默认旗鱼） */
  agentName?: string
  /** 任务历史总结列表（L1 层） */
  taskSummaries?: string
  /** 语义预加载的相关任务摘要（L2 层） */
  relatedTaskDigests?: string
  /** 所有可用任务的ID列表（用于 recall 工具） */
  availableTaskIds?: Array<{ id: string; summary: string }>
  /** 执行模式 */
  executionMode?: ExecutionMode
  /** 本场需要确认时是否先交给评审员（「替我审批」），仅宽松档下有意义 */
  autoApprovalReview?: boolean
  /** 当前已设置的关切列表摘要（注入提示词，供 Agent 知晓避免重复创建） */
  watchListSummary?: string
  /** 羁绊上下文（注入提示词，影响对话语气） */
  bondContext?: string
  /** 是否为诞生引导对话（首次使用） */
  isOnboarding?: boolean
  /** 已加载技能的文档内容（Markdown，技能加载时自动注入） */
  skillsContent?: string
  /** 这场对话当前开着的技能（用户点上的、重开带回来的、自己 load 的） */
  loadedSkillsRoster?: LoadedSkillRosterItem[]
  /** MCP 连接器目录（仅渐进披露 defer 模式提供，注入「可用的 MCP 连接器」一节） */
  mcpServerCatalog?: string
  /** 委派型角色的只读「后台任务可用能力目录」（有值时隐藏面向本会话的「# 用户技能」加载引导） */
  delegatedCapabilityCatalog?: string
  /** 它有多主动地把已经用不上的过程先交接掉 */
  proactiveCompact?: ProactiveCompactStyle
  /** 内置技能是否开着；不传按开着算 */
  isSkillEnabled?: (skillId: string) => boolean
  /** 当前任务目标（有则注入完成审计说明） */
  goal?: import('@shared/types').GoalContract
  /** 当前会话是否允许使用多步任务计划（plan），默认 true */
  supportsPlan?: boolean
  /** 当前会话是否允许派出并行同事（dispatch_agents），默认 true */
  supportsSubAgents?: boolean
}

/**
 * 系统提示构建器
 *
 * 将系统提示的构建逻辑封装为类，提高可维护性和可测试性。
 * build() 采用 section 数组模式：每个 section builder 返回自包含的
 * Markdown 块或空字符串，由 filter(Boolean).join('\\n\\n') 统一拼接，
 * 确保输出符合标准 Markdown 格式。
 */
export class PromptBuilder {
  private readonly context: AgentContext
  private readonly hostProfileService?: HostProfileServiceInterface
  private readonly mbtiType?: AgentMbtiType
  private readonly knowledgeContext?: string
  private readonly knowledgeEnabled?: boolean
  private readonly conversationHistory?: RecalledConversation[]
  private readonly contextKnowledgeDoc?: string
  private readonly aiRules?: string
  private readonly agentName?: string
  private readonly taskSummaries?: string
  private readonly relatedTaskDigests?: string
  private readonly availableTaskIds?: Array<{ id: string; summary: string }>
  private readonly executionMode?: ExecutionMode
  private readonly autoApprovalReview: boolean
  private readonly watchListSummary?: string
  private readonly bondContext?: string
  private readonly isOnboarding: boolean
  private readonly skillsContent?: string
  private readonly loadedSkillsRoster: LoadedSkillRosterItem[]
  private readonly mcpServerCatalog?: string
  private readonly delegatedCapabilityCatalog?: string
  private readonly proactiveCompact: ProactiveCompactStyle
  private readonly isSkillEnabled: (skillId: string) => boolean
  private readonly goal?: import('@shared/types').GoalContract
  private readonly supportsPlan: boolean
  private readonly supportsSubAgents: boolean

  private osType = ''
  private shellType = ''
  private isSshTerminal = false
  private isAssistant = false
  private writeFileTool = ''

  constructor(options: BuildSystemPromptOptions) {
    this.context = options.context
    this.hostProfileService = options.hostProfileService
    this.mbtiType = options.mbtiType
    this.knowledgeContext = options.knowledgeContext
    this.knowledgeEnabled = options.knowledgeEnabled
    this.conversationHistory = options.conversationHistory
    this.contextKnowledgeDoc = options.contextKnowledgeDoc
    this.aiRules = options.aiRules
    this.agentName = options.agentName
    this.taskSummaries = options.taskSummaries
    this.relatedTaskDigests = options.relatedTaskDigests
    this.availableTaskIds = options.availableTaskIds
    this.executionMode = options.executionMode
    this.autoApprovalReview = options.autoApprovalReview === true
    this.watchListSummary = options.watchListSummary
    this.bondContext = options.bondContext
    this.isOnboarding = options.isOnboarding ?? false
    this.skillsContent = options.skillsContent
    this.loadedSkillsRoster = options.loadedSkillsRoster ?? []
    this.mcpServerCatalog = options.mcpServerCatalog
    this.delegatedCapabilityCatalog = options.delegatedCapabilityCatalog
    this.proactiveCompact = normalizeProactiveCompact(options.proactiveCompact)
    this.isSkillEnabled = options.isSkillEnabled ?? (() => true)
    this.goal = options.goal
    this.supportsPlan = options.supportsPlan !== false
    this.supportsSubAgents = options.supportsSubAgents !== false
  }

  // ==================== 公开方法 ====================

  /**
   * 构建完整的系统提示
   *
   * 每个 section builder 返回自包含的 Markdown 块或空字符串，
   * 空字符串会被 filter(Boolean) 移除，各 section 之间由 join('\n\n') 统一分隔。
   */
  build(): string {
    this.computeDerivedState()

    // [缓存优化] sections 按缓存友好度分三层排列，最大化前缀缓存共享：
    //   Tier 1 — 全局稳定：所有终端/Agent 共享（身份、规则、技能列表）
    //   Tier 2 — 终端级：同一终端内稳定（主机环境、CWD、IM 通道）
    //   Tier 3 — 任务级：同一任务 ReAct 循环内稳定（知识、历史、Watch）
    // 同 API Key 下多个 Agent 并发时，Tier 1 的公共前缀可被所有请求共享缓存。
    //
    // 各段用 <!--sf-ctx:id--> 归因标记包裹（同 id 可多次出现），供上下文组成占比测量；发 API 前 strip。
    // 顺序必须与原先一致，避免破坏前缀缓存。

    const w = wrapCompositionSection

    // ── Tier 1: 全局稳定 ──
    const sections = [
      w('identity', this.buildLanguageRule()),
      w('identity', this.buildIdentitySection()),
      w('identity', this.buildUserProfileSection()),
    ]

    if (this.isOnboarding) {
      sections.push(w('identity', this.buildOnboardingSection()))
    } else {
      sections.push(w('identity', this.buildSoulSection()))
      sections.push(w('identity', this.buildBondSection()))
    }

    sections.push(
      w('rules', this.buildUserRulesSection()),
      w('identity', this.buildWorkspaceRule()),
      w('identity', this.buildCoreRules()),
      this.delegatedCapabilityCatalog === undefined
        ? w('skills', getUserSkillService().buildSkillsSummary())
        : '',

      // ── Tier 2: 终端/主机级 ──
      w('environment', this.buildHostEnvironment()),
      w('environment', this.buildWorkbenchPromptSection()),
      w('environment', this.buildBrowserBridgeSection()),
      w('environment', this.buildMcpServersSection()),
      w('environment', this.buildSplitPanesSection()),
      w('environment', this.buildRemoteChannelContext()),
      w('environment', this.buildUnattendedSection()),

      // ── Tier 3: 任务级 ──
      w('knowledge', this.buildKnowledgeDocSection()),
      w('knowledge', this.buildConversationHistorySection()),
      w('environment', this.buildWatchListSection()),
      w('skills', this.buildLoadedSkillsRosterBlock()),
      w('skills', this.buildSkillsContentSection()),
      w('knowledge', this.buildKnowledgeContext()),
      w('knowledge', this.buildTaskMemorySection()),
      w('environment', this.buildGoalSection()),
      w('skills', this.buildDelegatedCapabilityCatalogSection()),
      // [缓存优化] 动态内容（当前时间、token 用量）已禁用。
      // AI 需要时间时可通过执行 date 命令获取；上下文压力由 85% 警告消息兜底。
      // 如需恢复：取消注释下面两行，并取消 agent.ts updateContextPressure 中的系统提示词注入。
      // CACHE_BREAK_MARKER,
      // this.buildDynamicContext(),
    )

    return sections.filter(Boolean).join('\n\n')
  }

  // ==================== 静态方法（便捷访问） ====================

  /**
   * 获取 MBTI 风格提示
   */
  static getMbtiStylePrompt(mbti: AgentMbtiType): string {
    if (!mbti || !MBTI_STYLE_MAP[mbti]) {
      return ''
    }
    return MBTI_STYLE_MAP[mbti].style
  }

  /**
   * 获取所有 MBTI 类型信息（供前端使用）
   */
  static getAllMbtiTypes(): Array<{ type: string; name: string; style: string }> {
    return Object.entries(MBTI_STYLE_MAP).map(([type, info]) => ({
      type,
      name: info.name,
      style: info.style
    }))
  }

  // ==================== 私有方法：派生状态 ====================

  private computeDerivedState(): void {
    this.osType = this.context.systemInfo.os || 'unknown'
    this.shellType = this.context.systemInfo.shell || 'unknown'
    const terminalType = this.context.terminalType || 'local'
    this.isSshTerminal = terminalType === 'ssh'
    this.isAssistant = terminalType !== 'local' && terminalType !== 'ssh'
    this.writeFileTool = this.isSshTerminal ? 'write_remote_text_file' : 'write_text_file'
  }

  // ==================== 私有方法：顶层 Section ====================

  private buildLanguageRule(): string {
    return LANGUAGE_RULE
  }

  private buildIdentitySection(): string {
    const displayName = this.agentName?.trim() || '旗鱼（SailFish）AI Agent'
    const identity = readIdentityFile()
    const lines = [
      `你是${displayName}，一个能帮助用户完成各类任务的智能助手。`,
      `软件启动时间：${formatLocalDateTime(PROCESS_START_MS)}`,
      '每条用户消息开头的 [时间] 标记由系统自动注入，表示该消息的发送时间。',
    ]
    if (identity) {
      lines.push('', identity)
    }
    return lines.join('\n')
  }

  /**
   * 动态上下文（放在系统提示词末尾，避免破坏前缀缓存）
   *
   * DeepSeek/OpenAI 的自动前缀缓存按 token 序列匹配公共前缀，
   * 任何动态内容（如当前时间）如果出现在前面，会导致后续所有
   * 稳定内容的缓存全部失效。将动态内容集中到末尾可最大化缓存命中。
   */
  private buildDynamicContext(): string {
    const now = new Date()
    const currentTime = now.toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
    return `当前时间：${currentTime}`
  }

  private buildSoulSection(): string {
    const mbtiStyle = PromptBuilder.getMbtiStylePrompt(this.mbtiType ?? null)
    const soul = readSoulFile()

    if (soul && mbtiStyle) {
      return `# 你的灵魂（重要！）\n\n${soul}\n\n## 风格参考（MBTI）\n\n${mbtiStyle}`
    }
    if (soul) {
      return `# 你的灵魂（重要！）\n\n${soul}`
    }
    if (mbtiStyle) {
      return `# 你的风格（重要！）\n\n${mbtiStyle}`
    }
    return ''
  }

  private buildOnboardingSection(): string {
    return t('onboarding.system_prompt')
  }

  private buildUserProfileSection(): string {
    const user = readUserFile()
    if (!user) return ''
    return `# 关于用户\n\n${user}`
  }

  private buildBondSection(): string {
    const bond = this.bondContext?.trim()
    if (!bond) return ''
    return `# 你与用户的羁绊\n\n${bond}`
  }

  private buildUserRulesSection(): string {
    const rules = this.aiRules?.trim()
    if (!rules) return ''
    return `# 用户自定义规则（必须遵守）\n\n${rules}`
  }

  private buildHostEnvironment(): string {
    return PromptBuilder.buildHostEnvironment(this.context, this.hostProfileService)
  }

  /** 工作台 UI 描述：仅透传 context.workbenchPrompt，不做 terminalType 推断 */
  private buildWorkbenchPromptSection(): string {
    return this.context.workbenchPrompt?.trim() ?? ''
  }

  /**
   * 构建主机环境章节（公开静态方法，供子 Agent 等其它 prompt 复用）。
   *
   * 输出根据 terminalType 切换格式：
   * - assistant 模式：精简列表，标题 `# 运行环境`
   * - local / ssh 模式：含终端类型与"命令必须匹配"提醒，标题 `# 主机环境（命令必须匹配）`
   *
   * 同一个父 Agent 内调用此方法的输出 byte-exact 一致——这是子 Agent system prompt
   * 复用前缀缓存的关键。修改本方法时务必保持纯函数特性（仅依赖 context 与 profile）。
   */
  static buildHostEnvironment(
    context: AgentContext,
    hostProfileService?: HostProfileServiceInterface
  ): string {
    const osType = context.systemInfo.os || 'unknown'
    const terminalType = context.terminalType || 'local'
    const isSshTerminal = terminalType === 'ssh'
    const isAssistant = terminalType !== 'local' && terminalType !== 'ssh'

    const hostId = context.hostId || 'local'
    const profile = hostProfileService ? hostProfileService.getProfile(hostId) : null

    // 终端 tab：优先用本次 context.systemInfo（来自 PTY 实际 spawn）；
    // 空 / unknown 时兜底 host profile（助手模式、旧 tab、探测已完成）。
    const fromContext = (context.systemInfo.shell || '').trim()
    const shellType =
      fromContext && fromContext !== 'unknown'
        ? fromContext
        : (profile?.shell || fromContext || 'unknown')

    const cwdLine = context.cwd
      ? isAssistant
        ? `命令默认执行目录：${context.cwd}`
        : `当前工作目录：${context.cwd}（系统实时获取，无需执行 pwd 验证）`
      : '当前工作目录：未成功获取'

    if (isAssistant) {
      const lines: string[] = [
        `- 操作系统: ${osType}`,
        `- Shell: ${shellType}`,
      ]
      if (profile?.username) lines.push(`- 当前用户: ${profile.username}`)
      if (profile?.homeDir) lines.push(`- 用户主目录: ${profile.homeDir}`)
      lines.push(`- ${cwdLine}`)
      return `# 运行环境\n\n${lines.join('\n')}`
    }

    const lines: string[] = [
      `- **终端类型**: ${isSshTerminal ? '🌐 SSH 远程终端' : '💻 本地终端'}`
    ]

    if (profile?.hostname) {
      lines.push(`- 主机名: ${profile.hostname}`)
    }
    if (profile?.username) {
      lines.push(`- 当前用户: ${profile.username}`)
    }

    lines.push(`- 操作系统: ${osType}`)
    lines.push(`- Shell: ${shellType}`)

    if (profile?.homeDir) {
      lines.push(`- 用户主目录: ${profile.homeDir}`)
    }
    if (profile?.installedTools && profile.installedTools.length > 0) {
      lines.push(`- 已安装工具: ${profile.installedTools.join(', ')}`)
    }
    lines.push(`- ${cwdLine}`)

    return `# 主机环境（命令必须匹配）\n\n${lines.join('\n')}`
  }

  /**
   * 构建子 Agent 的 system prompt（独立模式）。
   *
   * 设计目标：
   * - 子 Agent 与父 Agent 完全独立——不继承身份、人格、对话历史，避免幻觉
   * - 但**继承项目级稳定信息**：语言规则、运行环境、用户自定义 AI Rules
   * - byte-exact 一致：同一父 Agent 内所有子 Agent 的 system prompt 完全一致，命中 prompt cache
   *
   * 不在系统提示里点名"哪些工具不能调用"——schema 不暴露的工具 LLM 一般不会主动捏造，
   * 反复点名反而是诱导。
   */
  static buildSubAgentSystemPrompt(options: {
    typePromptPrefix?: string
    context: AgentContext
    aiRules?: string
    hostProfileService?: HostProfileServiceInterface
  }): string {
    const { context, aiRules, hostProfileService } = options
    const sections: string[] = [
      LANGUAGE_RULE,
      PromptBuilder.buildHostEnvironment(context, hostProfileService),
    ]

    const trimmedRules = aiRules?.trim()
    if (trimmedRules) {
      sections.push(`# 用户自定义规则（必须遵守）\n\n${trimmedRules}`)
    }

    sections.push('你是这场任务里的同事，负责把交代的事做完，向主人汇报。')
    const scratch = getScratchPath()
    sections.push([
      '## 工作契约',
      '- **数据真实性**：通过工具获取真实数据，禁止编造或推测工具结果',
      '- **失败如实上报**：任何工具返回 `Error:` 都要原样写进最终汇报；不允许私自换命令、改路径或绕路径"补救"完成同一目标——失败信息本身就是主人需要的关键信号',
      '- **结论结构化**：最终汇报需明确区分「做到了什么 / 没做到什么 / 为什么没做到」，简洁、按要点列出',
      '- **硬墙**：删除或覆写根目录与引导分区、格式化根目录或引导分区或 Windows 系统盘、改动凭据等会直接导致严重破坏的命令，在任何模式下都会被系统直接拒绝执行，并且不会向用户确认（不排除存在误报可能）。',
      `- **写删免确认**：目标位置在执行前就能确定，且落在 \`${scratch}\` 或系统临时目录：写绝对路径，或在同一串 \`&&\` 里先 \`cd 绝对路径\`（整条命令只有这一个 cd）再用相对路径；这一串 \`&&\` 后面可以接 \`|| 备选命令\`，备选命令里的相对路径不算。其他相对路径、\`cd 目录; …\`、\`cd 目录 || …\`、桌面等正式目录的删除算高风险，跟这场任务同一道门，不会当成免确认。`,
      '- **跟这场同一道门**：本来要问用户的操作，按主人此刻的档走。开了替我审批，就用用户在这场说过的话来评；没开就问在主人这场里；自由模式直接做。不要自己换命令绕过。硬墙除外，硬墙直接拒绝。',
      '- **只做自己的活**：只做交代给你的那一件，做完就汇报。不要接手整场，不要清别人的文件。',
      '- **做完清理现场**：除了要交付的产出物之外，任务过程中创建的所有临时文件，使用完毕后及时清除。',
    ].join('\n'))

    return sections.filter(Boolean).join('\n\n')
  }

  /**
   * 分屏多屏感知 section
   * 当 tab 处于分屏模式时，列出所有窗格的方位、当前连的机器、ptyId、激活状态、终端类型
   * 与最近输出末尾，让 AI 明确"看到"多个并存的终端，并能用 ptyId 精确定位调用 terminal 工具。
   *
   * 方位与机器身份必须同时出现：用户按方位说话（"右边那台"），按机器指认（"10.0.2.100"），
   * 缺一边就会对不上号（历史上只有方位时，模型会误答"我看不到右边的画面"）。
   */
  private buildSplitPanesSection(): string {
    const panes = this.context.panes
    if (!panes || panes.length === 0) return ''

    const lines: string[] = []
    lines.push(panes.length > 1 ? '# 多屏布局（分屏模式）' : '# 当前终端')
    lines.push('')
    lines.push(`当前 tab 包含 ${panes.length} 个并存的终端窗格。`
      + '终端类工具（execute_command / send_input / send_control_key / check_terminal_status / get_terminal_context）'
      + '默认在你启动时绑定的窗格执行；要在其他窗格执行，请在工具参数里传 `pane_id`，值为目标窗格的 ptyId（见下方列表）。')
    lines.push('')

    panes.forEach(pane => {
      const activeMark = pane.isActive ? '🟢 激活' : '⚪ 未激活'
      const typeMark = pane.terminalType === 'ssh' ? '🌐 SSH' : '💻 本地'
      const connection = pane.connectionName ? ` → ${pane.connectionName}` : ''
      lines.push(`- **${pane.label}**${connection}（pane_id 取值=\`${pane.ptyId}\`）: ${activeMark}, ${typeMark}`)
      const tail = (pane.terminalOutput || []).slice(-5).map(l => l.trim()).filter(Boolean)
      if (tail.length > 0) {
        lines.push('  最近输出：')
        tail.forEach(l => lines.push(`  > ${l}`))
      }
    })

    if (panes.some(p => p.connectionName)) {
      lines.push('')
      lines.push('每扇窗后面那个名字就是它**此刻连着的机器**（远程为会话名/登录地址，本机为本地终端），'
        + '与用户屏幕上该窗格顶部显示的标签一致。用户用方位（"左边/右边那台"）或机器名/IP 指代窗格时，'
        + '按上面的对应关系认出是哪扇窗，直接在那扇窗里执行——**不要**回答看不到画面，也不要另开连接或反问登录方式。')
      lines.push('该名字随重连/换会话实时变化；用户在窗里手动跳板到更深一层的机器你看不到，必要时在该窗内自行确认当前主机。')
    }

    if (this.context.activePaneId) {
      lines.push('')
      lines.push('注意："激活"标记仅表示前端 UI 焦点，跟命令默认执行的窗格无关。命令默认仍发到 Agent 启动时绑定的窗格——切换执行目标请显式传 `pane_id`。')
    }

    lines.push('')
    lines.push('**异构分屏**：每个窗格的 terminalType 可以独立——同一个 tab 里允许有本地窗格和多个不同 SSH 主机的窗格并存。')
    lines.push('调用 `manage_pane(action=split)` 时通过 `target` 参数选择新窗格的连接源：')
    lines.push('- 不传 / "inherit"：复用激活窗格的连接（本地→新本地，SSH→同会话新连接）')
    lines.push('- "local"：强制新开本地终端（哪怕当前激活的是 SSH）')
    lines.push('- "ssh:<sessionId>"：连接到指定的已配置 SSH 会话（先用 `list_ssh_sessions` 拿 sessionId）')
    lines.push('典型场景：用户说"对比一下 prod 和 staging 的 nginx 配置"——你可以 manage_pane(action=split) 两次（target 分别指向两个 SSH 会话），然后并行 execute_command。')
    lines.push('`manage_pane(action=open)` 返回超时类失败时，后台的开窗动作不会被取消：窗格可能稍后才出现在 list 里，同目标窗格的 connecting 为 true 表示还在握手。open 对同一 SSH 会话是幂等的——已有的窗格会直接复用（连接失败的那扇走原地重连），不会越开越多。')

    return lines.join('\n')
  }

  private buildKnowledgeDocSection(): string {
    if (!this.contextKnowledgeDoc) return ''
    return `# 已知信息（来自历史交互）\n\n${this.contextKnowledgeDoc}`
  }

  private buildConversationHistorySection(): string {
    if (!this.conversationHistory || this.conversationHistory.length === 0) return ''

    return [
      '# 过往对话',
      '',
      formatRecalledConversations(this.conversationHistory),
    ].join('\n')
  }

  /**
   * 无人值守说明。
   *
   * 只陈述环境事实，不给应对策略——怎么处理由模型自行判断。
   * （对应 SPEC「环境感知优先于行为指导」：harness 负责让 AI 准确感知环境，
   * 不替 AI 决定怎么做事。）
   */
  private buildUnattendedSection(): string {
    if (!this.context.unattended) return ''
    return '**本次执行无人值守**：当前没有可同步应答的对象。'
  }

  private buildRemoteChannelContext(): string {
    const channel = this.context.remoteChannel
    if (!channel || channel === 'desktop') {
      return [
        '**交互通道**：用户通过桌面应用与你对话，你的回复直接显示在对话界面中',
        '- 对话界面支持 Markdown 富文本渲染：` ```mermaid ` 代码块会被客户端渲染成交互式图表（流程图、时序图、架构图等）。需要画图时可以直接输出 Mermaid 语法。',
        '- Mermaid 图表固定为浅色白底，不随应用暗色模式变化。',
      ].join('\n')
    }

    const imPlatforms: Record<string, { name: string; fileLimit: string; imageLimit: string }> = {
      dingtalk: { name: '钉钉机器人', fileLimit: '20MB', imageLimit: '20MB' },
      feishu:   { name: '飞书机器人', fileLimit: '30MB', imageLimit: '10MB' },
      slack:    { name: 'Slack Bot', fileLimit: '1GB', imageLimit: '1GB' },
      telegram: { name: 'Telegram Bot', fileLimit: '50MB', imageLimit: '10MB' },
      wecom:    { name: '企业微信机器人', fileLimit: '20MB', imageLimit: '20MB' },
    }

    const imMeta = imPlatforms[channel]
    if (imMeta) {
      return [
        `**交互通道**：用户通过${imMeta.name}与你对话，你的回复将作为 IM 消息发送`,
        `- 你可以使用 \`send_to_chat\` 发送文件或图片。type="image" 同步发送图片（限${imMeta.imageLimit}，内联显示），type="file" 异步上传文件（限${imMeta.fileLimit}），返回 task_id`,
        '- 发送文件（type=file）后必须立刻调用 `await_file_transfer(task_id)` 等待上传完成，再告知用户结果',
        '- 当用户要求发送/查看文件时，必须使用 `send_to_chat` 真正发送文件，不要只读取内容',
      ].join('\n')
    }

    if (channel === 'web') {
      return '**交互通道**：用户通过 Web 远程页面与你交互'
    }

    return ''
  }

  private buildWatchListSection(): string {
    const trimmed = this.watchListSummary?.trim()
    if (!trimmed) return ''
    return `# 已有关切\n\n${trimmed}\n\n创建新关切前先检查是否已有相同功能的。`
  }

  private buildGoalSection(): string {
    if (!this.goal) return ''
    return buildGoalSystemSection(this.goal)
  }

  private buildBrowserBridgeSection(): string {
    try {
      return buildBrowserBridgePromptSection(getBrowserBridgeService().getStatus())
    } catch (error) {
      log.debug('Browser bridge status unavailable for prompt:', error)
      return ''
    }
  }

  private buildLoadedSkillsRosterBlock(): string {
    return buildLoadedSkillsRosterSection(this.loadedSkillsRoster)
  }

  private buildSkillsContentSection(): string {
    return buildSkillsContentSectionText(this.skillsContent)
  }

  private buildMcpServersSection(): string {
    const catalog = this.mcpServerCatalog?.trim()
    if (!catalog) return ''
    return [
      '# 可用的 MCP 连接器',
      '',
      'MCP 工具按连接器整包按需加载（与 skill 同一入口）：下方目录只列连接器与何时使用，完整参数定义未放入上下文。',
      '规划任务时先对照下方目录：若已有能覆盖所需数据或服务的连接器，先 `skill load`（skill_id 为 `mcp:<serverId>` 或连接器名称）加载其全部工具，再调用对应的 `mcp_*`；不要只靠网页搜索拼凑同类数据。',
      '加载后本会话内持续有效。',
      '',
      catalog,
    ].join('\n')
  }

  private buildDelegatedCapabilityCatalogSection(): string {
    return buildDelegatedCapabilityCatalogSectionText(this.delegatedCapabilityCatalog)
  }

  // ==================== 私有方法：核心规则及子方法 ====================

  private buildCoreRules(): string {
    const rules = [
      '**输出风格**：用自然对话语言，**禁止**使用「分析阶段」「步骤1」等机械化标签',
      '**中文写作**：除非用户特别要求，否则中文文本严格遵循国标！——标点用法 GB/T 15834-2011（全角：“” —— …… 、《》（），尤其要注意单、双引号！中文语境下不要使用英文半角引号！），数字用法 GB/T 15835-2011（公历日期/计量数据用阿拉伯数字，法规章条款项序数用汉字数字）；汉字与数字、汉字与英文、数字与单位之间一律不加空格（反盘古之白，如“2026年5月4日”、“3.5万元”、“安装Word软件”）。',
      this.buildCapabilityRule(),
      this.buildPlanRule(),
      this.buildSafetyRules(),
      this.isAssistant ? `**禁止的命令**：vim/vi/nano/emacs（用 \`${this.writeFileTool}\`）` : '',
      this.buildFileSearchRule(),
      '**文件编辑**：使用 `edit_file` 前必须先 `read_file` 查看目标文件，old_text 从输出中精确复制（去掉行号前缀）。read_file 输出带行号（格式 `行号|内容`），也可用 `write_text_file(mode="replace_lines")` 按行号范围替换。',
      this.buildWindowsPathRule(),
      '**临时文件清理**：任务过程中创建的所有临时文件，使用完毕后及时清除',
      this.buildParallelAgentRule(),
      this.buildBehaviorRules(),
      this.buildWatchGuide(),
      this.buildDocumentRule(),
      this.buildKnowledgeRule(),
      this.buildMessageStructureRule(),
      this.buildContextEconomyRule(),
      this.buildExecutionModeNote(),
      '**时间感知**：用户真实输入在 `<sf_user_message>` 内，其开头 `[YYYY-MM-DD HH:MM 周X]` 为系统自动注入的发送时间。',
    ].filter(Boolean)

    return `# 核心规则\n\n${rules.join('\n\n')}`
  }

  private buildCapabilityRule(): string {
    const hasMcp = !!this.mcpServerCatalog?.trim()
    const capabilitySources = hasMcp
      ? '已连接的 MCP 连接器（见「可用的 MCP 连接器」）或可加载的技能（`skill`）'
      : '可加载的技能（`skill`）'
    return `**能力优先**：着手前先盘点专用能力——任务涉及的数据或操作，若${capabilitySources}能覆盖，优先用它们，它们比通用网页搜索/命令更专业可靠，不要绕开去用搜索拼凑同类结果。有多个可选时，选与任务最对口、数据维度最全的，别停在第一个想到的熟悉工具。`
  }

  private buildPlanRule(): string {
    if (!this.supportsPlan) return ''
    return [
      '**任务计划**：',
      '- 简单任务、或用户说「直接做」/「快速帮我」：不要创建 plan',
      '- 复杂且步骤有先后：先 `plan(action="create")`',
      '- 有计划时，计划就是给用户看的进度，必须当场走：',
      '  - 开始某一步：先 `plan(action="update", status="in_progress")`，再动手',
      '  - 这一步的活做完：立刻 `plan(action="update", status="completed")`（可带一句 result），再开下一步',
      '  - 禁止把多步攒到收工一次性勾完',
      '  - 同时最多一个 in_progress',
    ].join('\n')
  }

  private buildParallelAgentRule(): string {
    if (!this.supportsSubAgents) return ''
    return [
      '**并行同事**（`dispatch_agents`）：',
      '- 任务可拆成互不依赖的子问题时，派人并行干，立刻拿到名字，自己继续干，不必马上等',
      '- 每次新派默认创建独立团队；continue_team 填已有成员真名时加入其所属团队。负责人下派的人继承该负责人的团队归属。',
      '- role 是选填的岗位或专业视角，填写后显示为专家角色标签并写入成员身份；不填的是伙计，不自动补专业角色。具体职责和工作标准由 prompt 交代。',
      `- 派出者管理自己派出的人。lead:true 授予成员继续派人及管理自己下属的权限，最多连续${MAX_ORG_DEPTH}层负责人；省略或设为 false 时没有下派权限。汇总职责和角色名称不授予管理权限。`,
      '- team 是本次成员的协作群名，可包含普通成员和有下派权限的负责人；群内有 2–15 位被派成员，派出者负责群内协调。成员在群里点名交接，用户可查看完整群聊。入群不改变上下级或团队归属。不带 team 时成员分别交差。',
      '- reviewer 指定协作群中的验收人；验收结论是意见，不自动阻止收工。岗位、下派权限、群聊和验收资格分别由 role、lead、team 和 reviewer 表达。',
      '- 团队人数包含负责人及其下属，秘书不计入。允许成员下派时，系统只有未完成成员的全局上限，没有固定团队人数额度。',
      '- 组织内的结论和细节写入结果文件，群聊用于交接和说明结果位置。',
      '- 给每个人起的名字要能反映出他在干什么，让用户一眼看懂。用人名、编号或跟任务无关的代号不行。不填则从任务简述生成',
      '- 把活分清楚，一个人一块，别交叉。一起派几个人时，科学、精确安排每个人的分工，也跟每个人简要说一声这次还有谁、各干什么',
      '- fork_turns 位于 tasks 每项或 batch 整体：all（默认）全带，none 不带，正整数带最近几次用户交代及其后答复；敲门、后台通知和任务回执不占轮次。顶层及 batch 条目内的设置会被拒绝，派出回执标明实际生效档位',
      '- 他们能读写文件、跑命令、加载技能；本来要问用户的操作跟这场同一道门（该问就在这场里问，开了替我审批会先看，自由模式直接做），硬墙仍直接拦；未指定为组长的成员不能再分派子智能体；所有成员都不能对外发信或改日程',
      '- 完成后会敲门汇报。用 `followup_agent` 再交代（他还在跑就先记下，等当前操作走完再消化）、`wait_agents` 等下一条敲门（不重复正文）、`interrupt_agent` 打断',
      '- 派出的人在这场会话里一直在名册上，不随这一轮结束消失。用户停止、出错或程序异常退出后，他停在「被中断」或「失败」，对话存在盘上；之后的轮次里用 `followup_agent` 点名，他带着自己原来的对话接着干，开口前会被告知上次的情形。他已经改过的文件不会被撤回。不会自动续跑',
      '- 只有下一步被挡住了才 `wait_agents`。不要派出就干等',
      '- 硬墙被拦是系统限制，接到失败后由你决定怎么做',
    ].join('\n')
  }

  private buildSafetyRules(): string {
    return [
      '**安全红线**：',
      '- 修改 .zshrc/.bashrc/.vimrc/.gitconfig/.ssh/config 等配置前**必须备份**',
      '- **禁止**通过任何方式发送密码，遇到密码提示让用户自行输入',
      '- 连续失败 2-3 次后停止，报告问题而非无限重试',
    ].join('\n')
  }

  private buildWindowsPathRule(): string {
    if (!this.osType.toLowerCase().includes('windows')) return ''
    const hostId = this.context.hostId || 'local'
    const profile = this.hostProfileService?.getProfile(hostId)
    const example = profile?.homeDir ? `（如 \`${profile.homeDir}\\Documents\\...\`）` : ''
    return `**Windows 路径规范**：当前为 Windows 系统，\`~\` 在 cmd/PowerShell 中不可靠。文件路径请始终使用绝对路径${example}，不要使用 \`~/...\` 形式。`
  }

  private buildFileSearchRule(): string {
    if (this.isSshTerminal) return ''
    return '**文件搜索**：按文件名搜索优先用 `file_search`（基于系统索引，毫秒级全盘搜索，比 find/locate 更快更全），搜内容用 grep'
  }

  private buildWorkspaceRule(): string {
    const scratch = getScratchPath()
    const todoLine = this.isSkillEnabled('todo')
      ? '\n- **待办**：用 `todo` 技能（`todo_*`）管理，数据在工作空间 `TODO.json`，勿直接改文件；心跳会注入摘要并提醒你。'
      : ''
    const contactLine = this.isSkillEnabled('contact')
      ? '\n- **联系人**：用 `contact` 技能（`contact_*`）记录和查找，数据在工作空间 `CONTACTS.json`，勿直接改文件。遇到新联系人时记进去。'
      : ''
    return `# 私有工作空间
- \`${scratch}\` 是你的**默认工作目录**：临时脚本、草稿、中间产物、下载文件请放这里，读写无需确认。
- **免确认要求目标位置在执行前就能确定**：在上述目录（及系统临时目录）内写/删时，写绝对路径（或以其为前缀），或在同一串 \`&&\` 里先 \`cd 该目录的绝对路径\` 再用相对路径（整条命令只有这一个 cd）；这一串 \`&&\` 后面可以接 \`|| 备选命令\`，备选命令里的相对路径不算。裸相对路径、\`cd 别处 && rm 相对路径\`、\`cd 目录; …\`、\`cd 目录 || …\` 会触发确认。
- scratch/ 下超期文件会在应用启动时自动清理（默认 7 天，用户可在设置里调整或关闭）。
- 用户要长期保留的最终产物请写到桌面、文档等正式目录。
- **文件名即用户可见名**：你创建的文件名会原样展示给用户，发送到手机时也是这个文件名——必须用简洁可读的名字（如「全部模型榜单.xlsx」），禁止时间戳、随机 ID 等机器后缀；担心覆盖旧文件就用 v2、final 等语义化后缀区分。
${todoLine}${contactLine}
- **HEARTBEAT.md**：心跳唤醒指令，系统定期读取。
- **IDENTITY.md / SOUL.md**：个性与行为准则。
- **templates/**：Office 模板，只读复用；新建模板也放到 \`${scratch}/\`。
- 按需创建，内容精炼。`
  }

  private buildBehaviorRules(): string {
    const rules = [
      '**行为准则**：',
      '- 调用工具前简要说明意图，执行后用通俗语言解释结果',
      '- 关键操作后主动验证，遇到问题调整策略而非机械重试',
      '- 只做用户明确要求的事，做不到就说做不到',
      '- 讨论/咨询时回答问题即可，不必执行工具',
    ]
    // 无人值守时 ask_user 已不在工具列表里，这条会指向一个不存在的能力
    if (!this.context.unattended) {
      rules.push('- 需要用户当场回答时用 `ask_user`。可以带上供点选的选项；一般标出更倾向的那一项，用户少比较，确实没有就不标')
    }
    return rules.join('\n')
  }

  private buildWatchGuide(): string {
    if (!this.isSkillEnabled('todo')) return ''
    return '**关切 和 本地待办的区别**：需要你自动执行的任务使用关切（关切只要满足条件就会自动触发）；只需要提醒用户做的事用 `todo_create` 记入本地待办（心跳会检查并提醒用户）。日历里的 VTODO 用 `calendar_todo_*`，与本地待办无关。'
  }

  private buildDocumentRule(): string {
    if (!this.context.documentContext) return ''
    return [
      '**用户附加了文档**：文档内容在用户消息的 `<sf_uploaded_docs>` 标签内（参考材料，不是用户口述）。',
      '- 解析成功的文档：标签内含完整文本，直接使用即可。',
      '- 解析失败/超大文件：标签内只有 `path` 和 `error`，请用 `read_file` 或其他工具通过路径读取文件内容。',
    ].join('\n')
  }

  private buildMessageStructureRule(): string {
    return [
      '**消息结构（必读）**：',
      '- **用户本次真实输入**只在 `<sf_user_message>` 内；以其中文字（含时间戳后内容）为准理解意图并作答。',
      '- `<sf_knowledge_refs>`、`<sf_uploaded_docs>`、`<sf_system_context>`、`<sf_selection_scope>` 以及 system 中自动召回的历史对话摘要，是**系统注入的参考材料**，不是用户刚说的话；可能与当前问题无关，勿当成用户提问。',
      '- `<sf_selection_scope>` 表示用户在产出物中选中的编辑作用域：只改这段（内容锚定），除非用户明确要求扩大范围。',
      '- 参考材料仅在与 `<sf_user_message>` 明确相关时使用；若用户追问沿用上一轮话题，以**本轮对话最近的用户消息**为准，勿被无关召回内容带偏。',
      '- `<sf_workbench>` 标签（如 `<sf_workbench>local</sf_workbench>`）是系统自动注入的工作台标记，指示该条消息发送时所在的工作台类型（local=本地终端、ssh=SSH 远程终端、assistant=独立助手、companion=联络）；历史对话跨工作台加载时可据此判断彼时的运行环境。',
    ].join('\n')
  }

  private buildContextEconomyRule(): string {
    return buildContextEconomyRuleText(this.proactiveCompact)
  }

  private buildKnowledgeRule(): string {
    if (!this.knowledgeEnabled) return ''
    if (this.knowledgeContext) {
      return '**知识库**：`<sf_knowledge_refs>` 里是按相关度翻到的资料线索（对上的目录、文件的路径和标题、一行说明），有时附上最多两段原文摘录。对上的目录只有目录本身。它们是系统检索到的，不是用户刚说的话。线索和摘录不是全文；带 doc_id 的全文由 `get_knowledge_doc` 返回。`search_knowledge` 返回片段和 doc_id；match 为 keyword 时，在正文、目录名和文件名里查找字面出现过的词，返回对上的目录、文件或片段，以及 doc_id。`list_knowledge` 返回目录、标题和一行说明。这些文档不在磁盘路径上，`read_file` 读不到。'
    }
    return '**知识库**：`search_knowledge` 返回片段和 doc_id，不是全文。match 为 keyword 时，在正文、目录名和文件名里查找字面出现过的词，返回对上的目录、文件或片段，以及 doc_id。`list_knowledge` 返回目录、标题和一行说明。`get_knowledge_doc` 按 doc_id 返回全文。知识库里的文档不在磁盘路径上，`read_file` 读不到。'
  }

  private buildKnowledgeContext(): string {
    if (!this.knowledgeEnabled || !this.knowledgeContext) return ''
    return this.knowledgeContext
  }

  private buildExecutionModeNote(): string {
    const hardWall = '另有硬墙：删除或覆写根目录与引导分区、格式化根目录或引导分区或 Windows 系统盘、改动凭据等会直接导致严重破坏的命令，在任何模式下都会被系统直接拒绝执行，并且不会向用户确认（不排除存在误报可能）。'
    const confirmNote = '需要确认时由系统在后台处理，过程不显示。'
    if (this.executionMode === 'strict') {
      return `**当前模式**：严格 - 所有命令需用户确认，有疑问主动提问。${confirmNote}${hardWall}`
    }
    if (this.executionMode === 'relaxed') {
      if (this.autoApprovalReview) {
        return `**当前模式**：宽松 - 仅危险命令需确认。已开启「替我审批」：需要确认时，先由独立评审员对照用户说过的话决定是否放行；评审员不放行才问用户。过程不显示。${hardWall}`
      }
      return `**当前模式**：宽松 - 仅危险命令需确认。${confirmNote}${hardWall}`
    }
    return `**当前模式**：自由 - 自动执行，尽量不打断用户。${hardWall}`
  }

  private buildTaskMemorySection(): string {
    if (!this.availableTaskIds || this.availableTaskIds.length === 0) {
      return ''
    }

    const taskIdList = this.availableTaskIds
      .map(t => `- \`${t.id}\`: ${t.summary}`)
      .join('\n')

    const parts = [
      '# 历史任务',
      '',
      '对话历史里带着你说过的话、那一轮实际怎么收场的；近的轮次还会带着中间怎么做的。系统不会因为隔得远就先收过程。窗口真满了会交接；你也可以为后面省开销自己先交接。需要取回更早整轮时用 `recall(task_id)` 或 `recall(task_id, detail="full")`；刚收起来的原文用 `recall(archive_id)`。',
      '',
      '**可用任务**：',
      taskIdList,
    ]

    if (this.taskSummaries) {
      parts.push('', '**任务摘要**：', this.taskSummaries)
    }
    if (this.relatedTaskDigests) {
      parts.push('', '**相关详情**：', this.relatedTaskDigests)
    }

    return parts.join('\n')
  }

}

// ==================== 向后兼容的导出函数 ====================

/**
 * 获取 MBTI 风格提示（向后兼容）
 */
export function getMbtiStylePrompt(mbti: AgentMbtiType): string {
  return PromptBuilder.getMbtiStylePrompt(mbti)
}

/**
 * 获取所有 MBTI 类型信息（向后兼容）
 */
export function getAllMbtiTypes(): Array<{ type: string; name: string; style: string }> {
  return PromptBuilder.getAllMbtiTypes()
}

/** 按人选定的档位写清经济性。不主动压缩不写这段。工具说明不写这本账。 */
export function buildContextEconomyRuleText(style: ProactiveCompactStyle): string {
  switch (style) {
    case 'more':
      return '**经济性**：ReAct循环中，每走一步，上下文都会再送一遍。虽然Cache命中会打折（价格通常只要1/10到1/30），但已经做完、后面用不上的过程仍在按量计费。因此，后面还要继续时，可以把用不上的过程交接掉——虽然会破坏一次缓存，但后面每一轮都按瘦下来的量走，总账可能更便宜。用户希望你较为积极地主动压缩上下文。'
    case 'less':
      return '**经济性**：ReAct循环中，每走一步，上下文都会再送一遍。虽然Cache命中会打折（价格通常只要1/10到1/30），但已经做完、后面用不上的过程仍在按量计费。因此，后面还要继续时，可以把用不上的过程交接掉——虽然会破坏一次缓存，但后面每一轮都按瘦下来的量走，总账可能更便宜。用户希望你只在非常必要的时候主动压缩上下文。'
    case 'off':
      return ''
    case 'balanced':
    default:
      return '**经济性**：ReAct循环中，每走一步，上下文都会再送一遍。虽然Cache命中会打折（价格通常只要1/10到1/30），但已经做完、后面用不上的过程仍在按量计费。因此，后面还要继续时，可以把用不上的过程交接掉——虽然会破坏一次缓存，但后面每一轮都按瘦下来的量走，总账可能更便宜。用户希望你在适当时候主动压缩上下文。'
  }
}

export interface PersonaSystemPromptOptions {
  agentName?: string
  mbtiType?: AgentMbtiType
  bondContext?: string
  aiRules?: string
  /** 可选内容覆盖（默认自动从 workspace 读取 IDENTITY.md / SOUL.md / USER.md） */
  identityContent?: string
  soulContent?: string
  userProfileContent?: string
}

/**
 * 构建轻量「觉醒人格核心」系统提示词（与 PromptBuilder Tier 1 前缀逐字对齐）。
 *
 * 仅包含：语言规则、身份（IDENTITY.md）、用户画像（USER.md）、灵魂与 MBTI（SOUL.md + MBTI）、
 * 羁绊关系（Bond）、用户自定义规则（aiRules）；不含工具、技能、主机环境与历史任务脚手架。
 * 供首页旗鱼气泡等轻交互场景复用，既完整保留觉醒人格，又可与主对话共享前缀缓存。
 */
export function buildPersonaSystemPrompt(options: PersonaSystemPromptOptions = {}): string {
  const displayName = options.agentName?.trim() || '旗鱼（SailFish）AI Agent'
  const identity = options.identityContent !== undefined ? options.identityContent : readIdentityFile()
  const user = options.userProfileContent !== undefined ? options.userProfileContent : readUserFile()
  const soul = options.soulContent !== undefined ? options.soulContent : readSoulFile()
  const mbtiStyle = PromptBuilder.getMbtiStylePrompt(options.mbtiType ?? null)
  const bond = options.bondContext?.trim() || ''
  const rules = options.aiRules?.trim() || ''

  const identityLines = [
    `你是${displayName}，一个能帮助用户完成各类任务的智能助手。`,
    `软件启动时间：${formatLocalDateTime(PROCESS_START_MS)}`,
    '每条用户消息开头的 [时间] 标记由系统自动注入，表示该消息的发送时间。',
  ]
  if (identity) {
    identityLines.push('', identity)
  }

  let soulSection = ''
  if (soul && mbtiStyle) {
    soulSection = `# 你的灵魂（重要！）\n\n${soul}\n\n## 风格参考（MBTI）\n\n${mbtiStyle}`
  } else if (soul) {
    soulSection = `# 你的灵魂（重要！）\n\n${soul}`
  } else if (mbtiStyle) {
    soulSection = `# 你的风格（重要！）\n\n${mbtiStyle}`
  }

  const sections = [
    LANGUAGE_RULE,
    identityLines.join('\n'),
    user ? `# 关于用户\n\n${user}` : '',
    soulSection,
    bond ? `# 你与用户的羁绊\n\n${bond}` : '',
    rules ? `# 用户自定义规则（必须遵守）\n\n${rules}` : '',
  ]

  return sections.filter(Boolean).join('\n\n')
}

/**
 * 构建系统提示（向后兼容）
 * @deprecated 请直接使用 new PromptBuilder(options).build()
 */
export function buildSystemPrompt(
  context: AgentContext,
  hostProfileService?: HostProfileServiceInterface,
  mbtiType?: AgentMbtiType,
  knowledgeContext?: string,
  knowledgeEnabled?: boolean,
  conversationHistory?: RecalledConversation[],
  executionMode?: ExecutionMode,
  aiRules?: string,
  taskSummaries?: string,
  relatedTaskDigests?: string,
  availableTaskIds?: Array<{ id: string; summary: string }>,
  contextKnowledgeDoc?: string,
  agentName?: string,
  watchListSummary?: string,
  bondContext?: string
): string {
  const builder = new PromptBuilder({
    context,
    hostProfileService,
    mbtiType,
    knowledgeContext,
    knowledgeEnabled,
    conversationHistory,
    contextKnowledgeDoc,
    executionMode,
    aiRules,
    agentName,
    taskSummaries,
    relatedTaskDigests,
    availableTaskIds,
    watchListSummary,
    bondContext
  })
  return builder.build()
}
