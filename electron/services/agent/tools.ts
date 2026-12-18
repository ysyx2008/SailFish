/**
 * Agent 工具定义
 */
import type { ToolDefinition } from '../ai.service'
import type { McpService } from '../mcp.service'
import type { PluginRegistry } from '../plugin/registry'
import type { McpToolSession } from './mcp-tool-session'
import { toMcpSkillId } from '../mcp-progressive-constants'
import { BuiltinSkillEnablement } from './skills/enablement'
import { getUserSkillService } from '../user-skill.service'
import { getConfigService } from '../config.service'
import { isConfigured as isWebSearchConfigured } from '../web-search/index'
import { jinaAvailable as isJinaReaderAvailable } from '../web-fetch.service'
import type { AgentExecutionPhase } from './types'
import { t } from './i18n'
import { MAX_WAIT_SECONDS } from './background-watch'
import { getStreamPlaceholder } from './tool-metadata'
import { resolveContextAction } from './tools/context'
import { describeAwaitExecCall, describeExecCall } from './tools/exec'
import { estimateSftpPutTimeoutMs } from './tools/sftp'

// 重新导出 ToolDefinition 类型供技能模块使用
export type { ToolDefinition }

import type { TerminalType, RemoteChannel } from '@shared/types'
import { ASSISTANT_WORKBENCH_AGENT_TOOLS } from '@sailfish/workbench-assistant/agent-tools'
import { getAllTerminalTools } from './skills/terminal/tools'
import { MAX_LIVE_CHILDREN } from './sub-agent-roster'
import { MAX_ORG_DEPTH } from './org-ledger'
import {
  labelLength, MAX_ROLE_CHARS, MAX_TEAM_NAME_CHARS, MAX_TEAM_SIZE, MIN_TEAM_SIZE, SECRETARY, TEAM_LEADER,
  teamNameFrom, tidyLabel, WAKES_PER_CHECKPOINT
} from './expert-team'
import { REMOTE_OUTPUT_INLINE_CHARS, REMOTE_TIMEOUT_DEFAULT_SECONDS, REMOTE_TIMEOUT_MAX_SECONDS } from './remote-access/limits'

const SUB_AGENT_NAME_DESCRIPTION = '能反映出他在干什么的短名字，让用户一眼看懂（如「读 nginx 配置」）。不要用人名、编号或跟任务无关的代号。可选，不填则从任务简述生成'
const HOSTS_DESCRIPTION = '这个伙计能连的已存主机（sessionId）。不写就碰不到远程。'
const OWN_REMOTE_COMMANDS_DESCRIPTION = '只属于这个伙计的远程命令，每条一项，要同时写了 hosts。他能跑的是整批共有的 remote_commands 加这些，别的伙计碰不到这些。'
const FORK_TURNS_DESCRIPTION = '带多少对话。默认 all。none=不带，all=全带，正整数字符串（如 1、3）=最近几次用户交代及其后答复；敲门、后台通知和任务回执不占轮次。写在 tasks 每项或 batch 整体，顶层和 batch 条目内不支持。'

/** @deprecated Use TerminalType from @shared/types */
export type AgentMode = TerminalType

/**
 * 流式预卡片展示配置
 *
 * pre-card 和执行器 addStep 都通过 formatStreamPreCardFromMeta /
 * formatToolCallPrefixFromMeta 消费这些字段，对齐变成代码级机械保证
 *（详见 tool-metadata.ts）。
 *
 * 两种模式：
 * - 「声明式」（推荐）：填 titleKey + titleField + progressFields，覆盖绝大多数场景
 * - 「自定义渲染」：极少数复杂工具（如 dispatch_agents 要根据子任务数量构造文案）
 *   填 customRender，本字段优先级最高，命中后忽略 title* 字段
 *
 * 两种模式都支持 progressFields 共同的字符数尾缀。
 */
export interface ToolDisplayContext {
  /** 这场任务里派出过的伙计和专家（名字、角色、状态）；标题要认「对象是不是专家」时用 */
  subAgents?: () => ReadonlyArray<{ name: string; role?: string; status: string }>
}

export interface ToolStreamDisplay {
  /**
   * 标题前缀的 i18n 键，或根据 args 动态返回 i18n 键的函数。
   * 复杂工具（如 write_text_file 按 mode 切换标题）写函数；简单工具直接写 string。
   */
  titleKey?: string | ((args: Record<string, unknown>) => string)
  /**
   * args 里取哪个字段作为副标题（path / command / query 等）。
   * AI 还没流到此字段时会用占位符兜底，避免长字段流式期间卡片不出现。
   * 不指定则只显示标题前缀（如 get_terminal_context 这类无参工具）。
   */
  titleField?: string
  /**
   * 哪些字段累计字符数尾缀（如 content / markdown / old_text）。
   * 用于让 AI 流式输出长字段时用户能看到字符数在跳动。
   */
  progressFields?: string[]
  /**
   * 自定义渲染函数（可选），返回**前缀**（不含字符数尾缀）。
   * 命中后忽略 titleKey/titleField，但 progressFields / customProgress 仍生效（统一加在末尾）。
   * 返回 null 表示当前 args 还不足以构造（如 dispatch_agents 的 tasks 数组还没到），
   * 让调用方保留上一次缓存内容，避免"闪一下又消失"。
   */
  customRender?: (args: Record<string, unknown>, context?: ToolDisplayContext) => string | null
  /**
   * 自定义字符数计算（可选），用于 progressFields 表达不了的嵌套字段累计场景
   *（如 dispatch_agents 的 tasks[].prompt + tasks[].description）。
   * 返回 0 或 < 100 时不显示尾缀；progressFields 与 customProgress 同时存在时会累加。
   */
  customProgress?: (args: Record<string, unknown>) => number
}

/**
 * 工具元数据
 *
 * 这里是 Agent 基类决策时**唯一**应该读到的"具体工具差异"。
 * 任何"基类按工具名 switch / 硬编码工具名集合"的代码都应改为读这里的字段，
 * 见 SPEC.md「工具元数据驱动模型」。
 */
export interface ToolMeta {
  /** 支持的运行模式（不指定则支持所有模式） */
  supportedModes?: AgentMode[]

  /** 用途是打开、关闭终端窗格：这场对话的界面上没有终端位置时，不给 */
  needsTerminalSeat?: boolean

  /** 用途是维护多步任务计划（plan）：当前会话策略不支持任务计划时不给 */
  needsPlan?: boolean

  /** 用途是派发/管理并行同事（dispatch_agents 系列）：当前会话策略不支持并行同事时不给 */
  needsSubAgents?: boolean

  /** 流式预卡片展示配置（不指定则用通用兜底「调用: {toolName}」） */
  streamDisplay?: ToolStreamDisplay

  /**
   * 流式参数早校验（可选）：在 tool_call 参数还在流式生成时，用已到达的 partial args
   * 检测「注定失败」的情形，返回非空错误串即中止当前生成并把该工具定稿为失败，
   * 避免等整段长参数（如 content）流完才在执行阶段报错。
   *
   * 返回 null 表示暂无法判定或校验通过；返回 string 为给模型的错误信息。
   * 第二个参数是尚未结束的原始 JSON 串：tryParsePartialJson 会给未闭合字符串补引号，
   * 校验方必须自行判断字段是否真的写完，不能把半截路径当成完整目标。
   * 抽象层只读此元数据，不感知具体工具名（OOP 边界）。
   */
  streamValidate?: (args: Record<string, unknown>, rawPartial: string) => string | null

  /** 是否可与其他工具并行执行（默认 false：串行执行；副作用工具默认安全） */
  parallelizable?: boolean

  /** 执行此工具时的 Agent 执行阶段（默认 'executing_command'） */
  phase?: AgentExecutionPhase

  /**
   * 工具白名单 / 幂等键的字段子集（默认全 args 参与生成 key）。
   * 例如 execute_command 只取 ['command']，让"同一条命令"的不同上下文共享白名单。
   */
  idempotencyKey?: string[]

  /** 生命周期标志：影响 Agent 全局状态判断 */
  lifecycle?: {
    /** 调用此工具表示 onboarding 引导完成（如 personality_craft） */
    marksOnboardingComplete?: boolean
    /** 此工具的 tool_call 后会阻塞等待用户输入（如 ask_user） */
    blocksUntilUserInput?: boolean
  }

  /**
   * 伙计能不能用。默认能用。false = 仅主人可见，执行时也会硬拦。
   * 规划锁预留同一套过滤钩子，本次不实现锁本身。
   */
  allowedForSubAgent?: boolean

  /**
   * 被指定为组长的专家能不能用：派人、再交代、等待、打断。和 allowedForSubAgent: false 搭配，
   * 别的伙计和专家仍然看不到、用不了；组长只能对自己名下的人用。
   */
  allowedForLead?: boolean

  /**
   * 只给专家团里的专家。主人、伙计、不组团的专家都看不到，执行时也会硬拦。
   */
  onlyForTeamMember?: boolean

  /**
   * 伙计看到的工具说明。处境和主人不同时写这一份，避免共用说明骗人。
   */
  descriptionForSubAgent?: string

  /**
   * 只给带了远程主机范围的伙计。没有范围的 Agent（秘书、普通伙计）清单里没有它。
   */
  requiresRemoteAccess?: boolean

  /**
   * 动手范围。pane = 对着看得见的那扇窗干活（跑命令、动那台的文件）。
   * 执行时按这扇窗当初打开的连接认主机；没声明则不算对主机动手。
   */
  hostScope?: 'pane'

  /**
  /**
   * 本工具单次执行的等待上限（毫秒），覆盖执行器统一的 600 秒默认。
   * 数字 = 固定上限；函数 = 按本次调用参数估算（如按文件大小），返回 undefined 表示不放宽。
   * 解析与截断在 tool-metadata.resolveToolExecutionTimeoutMs：声明值统一封顶
   * MAX_TOOL_EXECUTION_TIMEOUT_MS（4 小时），估算函数抛错按未声明处理。
   */
  executionTimeoutMs?: number | ((args: Record<string, unknown>) => number | undefined)

  /**
   * 参数角色：用于历史摘要等场景"知道哪个字段是重点"
   */
  argRole?: {
    /**
     * 此 args 的"主命令"字段，单行历史摘要显示这个字段的值。
     * 如 execute_command/exec 的 'command'。
     */
    summaryLine?: string
  }
}

/**
 * 带元数据的工具定义
 *
 * 注：发送给 LLM 之前 `getAgentTools()` 会把 `_meta` 字段剥掉（见本文件末尾的 cleanTools）。
 */
export interface ToolDefinitionWithMeta extends ToolDefinition {
  _meta?: ToolMeta
}

// ============================================================================
// streamDisplay customRender 辅助函数
// ============================================================================

/**
 * write_text_file / write_remote_text_file 的预卡片标题渲染。
 * 按 mode 切换 6 种文案；path 未到时占位符兜底；不含字符数尾缀（progressFields 单独负责）。
 */
function writeTextFilePrefix(args: Record<string, unknown>): string {
  const path = typeof args.path === 'string' ? args.path : getStreamPlaceholder()
  const mode = typeof args.mode === 'string' ? args.mode : 'create'
  const insertAtLine = typeof args.insert_at_line === 'number' ? args.insert_at_line : undefined
  const startLine = typeof args.start_line === 'number' ? args.start_line : undefined
  const endLine = typeof args.end_line === 'number' ? args.end_line : undefined
  const replaceAll = typeof args.replace_all === 'boolean' ? args.replace_all : true
  switch (mode) {
    case 'overwrite': return `${t('file.overwrite')}: ${path}`
    case 'append': return `${t('file.append')}: ${path}`
    case 'insert':
      return insertAtLine !== undefined
        ? `${t('file.insert_at_line', { line: insertAtLine })}: ${path}`
        : `${t('file.create')}: ${path}`
    case 'replace_lines':
      return startLine !== undefined && endLine !== undefined
        ? `${t('file.replace_lines', { start: startLine, end: endLine })}: ${path}`
        : `${t('file.create')}: ${path}`
    case 'regex_replace':
      return `${t('file.regex_replace', { scope: replaceAll ? t('file.regex_scope_all') : t('file.regex_scope_first') })}: ${path}`
    case 'create':
    default:
      return `${t('file.create')}: ${path}`
  }
}

/** dispatch_agents 两种写法各自的条目：tasks[] 与 batch.items[]。 */
function dispatchAgentsEntries(args: Record<string, unknown>): { tasks: unknown[]; batchItems: unknown[]; instruction?: string } {
  const tasks = Array.isArray(args.tasks) ? (args.tasks as unknown[]) : []
  const batch = args.batch && typeof args.batch === 'object' ? args.batch as { items?: unknown; instruction?: unknown } : undefined
  const batchItems = Array.isArray(batch?.items) ? batch.items as unknown[] : []
  const instruction = typeof batch?.instruction === 'string' ? batch.instruction : undefined
  return { tasks, batchItems, instruction }
}

/**
 * dispatch_agents 的预卡片渲染，与 tools/sub-agent.ts 执行器 addStep 的 content 逐字对齐（同用 dispatchTitle）。
 * 条目还没到或为空时返回 null（上层调用方保留缓存）；组团不成立的参数不写团名，执行器会整批退回。
 */
function dispatchAgentsPrefix(args: Record<string, unknown>): string | null {
  const { tasks, batchItems } = dispatchAgentsEntries(args)
  const count = tasks.length + batchItems.length
  if (count === 0) return null
  const allExperts = batchItems.length === 0 && tasks.every(task => {
    const role = (task as { role?: unknown } | null)?.role
    return typeof role === 'string' && tidyLabel(role) !== ''
  })
  const team = teamNameFrom(args.team)
  const teamFits = allExperts && count >= MIN_TEAM_SIZE && count <= MAX_TEAM_SIZE
    && team !== undefined && labelLength(team) <= MAX_TEAM_NAME_CHARS
  return dispatchTitle(count, allExperts, teamFits ? team : undefined)
}

/**
 * 等待 / 再交代 / 打断那几张卡的对象是不是全是专家（有角色）：
 * 没给名字就看还在干的所有人（都不在干了就看全部）；名字对不上花名册的按伙计。
 */
function targetsAreExperts(names: string[] | undefined, context?: ToolDisplayContext): boolean {
  const all = context?.subAgents?.() ?? []
  if (names?.length) return names.every(name => !!all.find(c => c.name === name)?.role)
  const live = all.filter(c => c.status === 'pending' || c.status === 'running')
  const pool = live.length > 0 ? live : all
  return pool.length > 0 && pool.every(c => !!c.role)
}

/** wait_agents 那一张卡的标题：等的全是专家写「等待专家」，否则「等待伙计」 */
export function waitAgentsTitle(args: Record<string, unknown>, context?: ToolDisplayContext): string {
  const names = Array.isArray(args.names)
    ? args.names.filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    : undefined
  return t(targetsAreExperts(names, context) ? 'tool.wait_experts' : 'tool.wait_agents')
}

/** followup_agent / interrupt_agent 那一张卡的标题：对象是专家写「专家」，否则「伙计」，后面跟名字 */
function namedAgentTitle(expertKey: 'tool.followup_expert' | 'tool.interrupt_expert', helperKey: 'tool.followup_agent' | 'tool.interrupt_agent') {
  return (args: Record<string, unknown>, context?: ToolDisplayContext): string => {
    const name = typeof args.name === 'string' ? args.name : undefined
    const title = t(name && targetsAreExperts([name], context) ? expertKey : helperKey)
    return `${title}: ${name ?? getStreamPlaceholder()}`
  }
}
export const followupAgentTitle = namedAgentTitle('tool.followup_expert', 'tool.followup_agent')
export const interruptAgentTitle = namedAgentTitle('tool.interrupt_expert', 'tool.interrupt_agent')

/** 派出那一步的标题：组了团写团名，全是专家写专家，否则写伙计 */
export function dispatchTitle(count: number, allExperts: boolean, team?: string): string {
  const name = team?.trim()
  if (name) return t('expert.running_team', { team: name, count })
  return allExperts ? t('expert.running', { count }) : t('dispatch.running', { count })
}

/**
 * goal 的预卡片标题：按 action 和已到的参数切换（查看 / 创建 / 更新终态 / 改写正文）。
 * action 还没到时返回 null，上层保留缓存。
 */
function goalCallPrefix(args: Record<string, unknown>): string | null {
  const objective = typeof args.objective === 'string' ? args.objective : ''
  switch (args.action) {
    case 'get':
      return t('goal.tool_get')
    case 'create':
      return objective ? `${t('goal.tool_create')}: ${objective}` : t('goal.tool_create')
    case 'update':
      if (typeof args.status === 'string') return `${t('goal.tool_update')}: ${args.status}`
      return objective ? `${t('goal.tool_edit')}: ${objective}` : t('goal.tool_update')
    default:
      return null
  }
}

/**
 * read_file 的预卡片标题切换：info_only=true 时显示"读取文件 (仅查询信息)"，否则"读取文件"。
 * 提到顶层避免每次 getAgentTools 调用都生成新的函数引用（影响 toEqual 比较与 prompt cache）。
 */
function readFileTitleKey(args: Record<string, unknown>): string {
  return (args as { info_only?: unknown }).info_only === true
    ? 'file.reading_info_only'
    : 'file.reading'
}

function contextToolTitleKey(args: Record<string, unknown>): string {
  return resolveContextAction(args) === 'compress'
    ? 'agent.compact_tool_step'
    : 'context_tool.check_step'
}

/**
 * dispatch_agents 的字符数累计：tasks[] 的 prompt/description，batch 的 instruction 与 items[] 的 input/description。
 * 用 customProgress 暴露给 formatStreamPreCardFromMeta，让用户看到子任务指令在持续增长。
 */
function dispatchAgentsCharCount(args: Record<string, unknown>): number {
  const { tasks, batchItems, instruction } = dispatchAgentsEntries(args)
  let chars = instruction?.length ?? 0
  for (const entry of [...tasks, ...batchItems]) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as { prompt?: unknown; input?: unknown; description?: unknown; role?: unknown }
    for (const field of [rec.prompt, rec.input, rec.description, rec.role]) {
      if (typeof field === 'string') chars += field.length
    }
  }
  return chars
}

/**
 * 动态构建 skill 工具定义（合并 load_skill + unload_skill；目录含已连接 MCP）
 */
function buildSkillTool(mcpService?: McpService): ToolDefinitionWithMeta {
  const skills = new BuiltinSkillEnablement(getConfigService()).enabledSkills()
  const userSkills = getUserSkillService().getEnabledSkills()
  const catalogLines = [
    ...skills.map(s => `- ${s.id}: ${s.description}`),
    ...userSkills.map(s => `- ${s.id}: ${s.description || s.name}`)
  ]
  const skillsCompact = catalogLines.length > 0 ? catalogLines.join('\n') : '暂无'
  const skillIds = [...skills.map(s => `"${s.id}"`), ...userSkills.map(s => `"${s.id}"`)].join(', ') || '暂无'

  const mcpLines: string[] = []
  const mcpIdHints: string[] = []
  if (mcpService?.shouldDeferTools()) {
    for (const status of mcpService.getServerStatuses()) {
      const skillId = toMcpSkillId(status.id)
      mcpIdHints.push(`"${skillId}"`)
      // 目录细节在 system prompt；此处只给 id + 名称，避免 skill description 过胖
      mcpLines.push(`- ${status.name}（${skillId}）：MCP，先 skill load 再调 mcp_*`)
    }
  }
  const mcpBlock = mcpLines.length > 0
    ? `\n\n已连接 MCP（同样用 load/unload，skill_id 形如 mcp:<serverId>）：\n${mcpLines.join('\n')}`
    : ''
  const idHint = mcpIdHints.length > 0
    ? `${skillIds}, ${mcpIdHints.join(', ')}`
    : skillIds

  return {
    type: 'function',
    function: {
      name: 'skill',
      description: `加载或卸载这场对话里的技能。系统自带的、用户自己写的、已连接的外部工具包都走这一条。加载后整场对话有效；卸掉只影响这场对话，不删除技能库。涉及相关领域时先加载再执行。

⚠️ 创建/更新/删除/安装技能 → 必须先 load skill-manager，严禁用 write_text_file 直接写 SKILL.md
⚠️ MCP：对照系统提示「可用的 MCP 连接器」目录，用 skill load mcp:<id>（或连接器名称）整包加载后再调 mcp_*；不要只靠网页搜索。

可用技能：
${skillsCompact}${mcpBlock}`,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['load', 'unload'],
            description: '操作类型：load（加载）或 unload（卸载）。unload 只卸这场对话，不删库。'
          },
          skill_id: {
            type: 'string',
            description: `技能 ID 或 mcp:<serverId>，可选值: ${idHint}`
          }
        },
        required: ['action', 'skill_id']
      }
    },
    _meta: { parallelizable: true }
  }
}

/**
 * 动态构建 web_search 工具定义（仅在已配置时返回）
 */
function buildWebSearchTool(): ToolDefinitionWithMeta[] {
  if (!isWebSearchConfigured()) return []
  return [{
    type: 'function',
    function: {
      name: 'web_search',
      description: `搜索互联网获取实时信息。需要查找最新资料、验证事实、获取在线内容时使用。返回搜索结果列表（标题、URL、摘要）。

调用前先确认：若系统提示中列出的专用能力（MCP 连接器/技能）已覆盖所需数据，应用对应专用工具查询，本工具仅作通用检索与补充验证。`,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索查询词'
          },
          max_results: {
            type: 'number',
            description: '最大结果数（默认 5，最大 10）'
          }
        },
        required: ['query']
      }
    },
    _meta: {
      parallelizable: true,
      // 流式预卡片：标题用 i18n（zh: 网页搜索 / en: Web search），副标题取 query
      streamDisplay: { titleKey: 'web.search', titleField: 'query' }
    }
  }]
}

/**
 * 动态构建 web_fetch 工具定义
 *
 * 始终注入（不依赖任何配置就能用 Mozilla Readability 处理静态页面）。
 * 如果用户在 web-search 配了 Jina key，description 里强调"能读 SPA"——
 * 让 LLM 知道现在也能搞定飞书 API 文档 / Notion 公开页这类 JS 渲染的页面。
 */
function buildWebFetchTool(): ToolDefinitionWithMeta {
  const hasJina = isJinaReaderAvailable()
  // 拆成 base + jinaHint 两段：仅 jinaHint 随 Jina key 配置切换。
  // 注意：这并不能减少 prompt cache 失效——LLM provider 看 tool schema 是原子的，
  // 任何字节变化都会导致 cache miss。这样拆只是为了代码可读性（明确"哪部分变"）。
  // 切换 Jina key 频率极低，一次 cache miss 是可接受的成本。
  const baseDescription = `按 URL 抓取一个具体网页，返回 LLM 可读的文本/markdown。

适用场景：
- 已经知道想看哪个 URL（用户给的链接、或 web_search 拿到候选后想看详情）
- 阅读 API 文档、博客文章、技术文档、维基、新闻等
- 与 web_search 互补：search 给候选列表，fetch 看具体一篇

不适用：
- 需要登录的页面（通常会拿到登录墙，不是目标内容；注意辨别）
- PDF / 图片 / 视频等二进制 → 改用 exec 下载到本地后再 read_file

只需传 url；timeout 通常不必指定（默认 30 秒）。`
  const jinaHint = hasJina
    ? '\n\n当前提取后端：Jina Reader（已配置 API key）——SPA 渲染的页面也能读，如飞书 API 文档、Notion 公开页、现代 SaaS docs。'
    : '\n\n当前提取后端：本地 Readability——静态页面 OK，但 JS 渲染的 SPA（如飞书 API 文档、Notion 公开页）通常拿不到内容；如需读 SPA 请提示用户在 设置 → 联网搜索 配置 Jina API key。'
  const description = baseDescription + jinaHint

  return {
    type: 'function',
    function: {
      name: 'web_fetch',
      description,
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '要抓取的 http(s) URL'
          },
          timeout: {
            type: 'number',
            description: '总耗时上限（秒），默认 30，最大 60'
          }
        },
        required: ['url']
      }
    },
    _meta: {
      parallelizable: true,
      streamDisplay: { titleKey: 'web.fetch.short', titleField: 'url' }
    }
  }
}

/**
 * 工具获取选项
 */
export interface GetAgentToolsOptions {
  /** Agent 运行模式，用于过滤不适用的工具 */
  mode?: AgentMode
  /** 请求来源通道（用于条件性加载 IM 专属工具） */
  remoteChannel?: RemoteChannel
  /**
   * 是否带上历史任务记忆管理。查看/压缩从一开始就在；
   * 记忆管理仍按水位打开，避免一开始就摆出「丢任务」这扇门。
   */
  includeContextTools?: boolean
  /**
   * 本次执行无人值守：没有可同步应答的对象。
   * 为真时，会阻塞等待用户输入的工具不会出现在列表里——环境里不存在的能力不该假装存在。
   */
  unattended?: boolean
  /** MCP 渐进披露会话（defer 时提供已 load 子集） */
  mcpToolSession?: McpToolSession
  /** 当前会话是否允许挂目标（仅任务会话） */
  supportsGoal?: boolean
  /**
   * 这场对话的界面上有没有产出物面板，缺省为有。
   * 没有时不给查看、维护面板的工具：联络只有聊天区，不该摸到一块不存在的面板。
   */
  hasArtifactPanel?: boolean
  /**
   * 这场对话的界面上有没有终端座位，缺省为有。
   * 没有时不给管理终端窗格的工具：联络只有聊天区，打不开终端。
   */
  hasTerminalSeat?: boolean
  /** 这场对话是否允许使用多步任务计划（plan），缺省为允许 */
  supportsPlan?: boolean
  /** 这场对话是否允许派出并行同事（dispatch_agents 系列），缺省为允许 */
  supportsSubAgents?: boolean
  /** 这位伙计带了远程主机范围：为真时才带上只给有范围的伙计的工具 */
  remoteAccess?: boolean
}

/**
 * 窗格类工具（manage_pane / list_ssh_sessions）的说明按形态分版。
 *
 * 助手页与终端页对「能不能关掉最后一扇窗」的规矩正好相反，两条并排摆着模型得先猜
 * 自己算哪一种。裁剪只依据形态——它在一次会话里不变，说明才不会变成变量把前缀缓存
 * 每轮打掉（见 SPEC「给模型看的说明必须与它当下的处境一致」）。
 */
interface PaneToolDescriptions {
  open: string
  close: string
  sshUsage: string
}

/** 本机与远程终端共用一版：眼前都已经有一扇窗，差别只在连着谁 */
const TERMINAL_PANE_DESC: PaneToolDescriptions = {
  open: '- open：不分屏、直接连一台真终端。可选 target：不传/local 开本机、ssh:<sessionId>（先 list_ssh_sessions）。已有终端时再开一扇。open 超时类失败只代表没等到结果：开窗动作不会被取消，窗格可能随后出现，list 里能看到同目标窗格是否已存在或正在 connecting。',
  close: '- close：关掉一扇（必填 pane_id=ptyId）。不能关掉最后一扇。',
  sshUsage: '用途：当你想连接到某台已配置的服务器时，先调本工具拿 sessionId，再调 manage_pane(action="open", target="ssh:<sessionId>") 开一扇连过去（要并排对比就用 split）。无需用户手工切换或输入凭证。',
}

/**
 * 直接以运行形态为键，不另起一套分类词汇——形态的真相源是 AgentMode。
 * 新增一种形态时这张表会缺 key、当场编译不过，逼人明确决定它该看哪一版说明。
 *
 * `unspecified` 是没指明形态时的保守版本（两边规矩都留着），不是第四种形态。
 */
const PANE_TOOL_DESC: Record<AgentMode | 'unspecified', PaneToolDescriptions> = {
  local: TERMINAL_PANE_DESC,
  ssh: TERMINAL_PANE_DESC,
  assistant: {
    open: '- open：不分屏、直接连一台真终端。可选 target：不传/local 开本机、ssh:<sessionId>（先 list_ssh_sessions）。还没有终端时用它打开：终端显示在左边，这场对话在右边。用户正在看文件时打开终端，文件会收进产出物清单。已有终端时再开一扇。open 超时类失败只代表没等到结果：开窗动作不会被取消，窗格可能随后出现，list 里能看到同目标窗格是否已存在或正在 connecting。',
    close: '- close：关掉一扇（必填 pane_id=ptyId）。可以关掉最后一扇：关掉后对话占满窗口，之前收进清单的文件不会自动回来。',
    sshUsage: '用途：要连某台已配置的服务器时，先调本工具拿 sessionId，再用 manage_pane(action="open", target="ssh:<sessionId>") 打开真终端（还没有终端时用 open；已有终端想再开一扇用 split）。不需要用户手动切换或输入凭证。',
  },
  unspecified: {
    open: '- open：不分屏、直接连一台真终端。可选 target：不传/local 开本机、ssh:<sessionId>（先 list_ssh_sessions）。助手页还没有终端时用它打开：终端显示在左边，这场对话在右边。用户正在看文件时打开终端，文件会收进产出物清单。已有终端时再开一扇。open 超时类失败只代表没等到结果：开窗动作不会被取消，窗格可能随后出现，list 里能看到同目标窗格是否已存在或正在 connecting。',
    close: '- close：关掉一扇（必填 pane_id=ptyId）。终端页不能关最后一扇；助手页可以关最后一扇：关掉后对话占满窗口，之前收进清单的文件不会自动回来。',
    sshUsage: '用途：要连某台已配置的服务器时，先调本工具拿 sessionId，再用 manage_pane(action="open", target="ssh:<sessionId>") 打开真终端（助手页还没有终端时用 open；已有终端想再开一扇用 split）。不需要用户手动切换或输入凭证。',
  },
}

/**
 * 获取可用工具定义
 * @param mcpService 可选的 MCP 服务，用于动态加载 MCP 工具
 * @param options 可选配置，如终端类型
 * @param pluginRegistry 可选的插件注册表，用于加载插件工具
 */
function getGoalTools(): ToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'goal',
        description: `管理当前任务的目标，按 action 区分：
- get：查看目标正文、状态和用量。
- create：给当前任务挂一个会自己推进的目标。只有用户明确要求时才能用；已有未完成目标时不要覆盖；看不出怎样才算做完，先问清楚再创建。
- update：二选一。
  · 标终态：status 取 complete 或 blocked，reason 写明依据。complete 要求目标里每条要求都能在这场对话里指出证据，没有证据不许报完成；blocked 要求同一处障碍连续三轮都过不去，难、慢、不确定、还没做完都不算。
  · 改正文：只传 objective，目标本身、状态和已花的用量不变。只有用户在对话里明确要求改目标时才能用；自动续跑且这一轮没有人开口时会被拒绝；已达成或预算用尽的目标不能改。`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['get', 'create', 'update'],
              description: 'get=查看，create=创建，update=标终态或改正文'
            },
            objective: {
              type: 'string',
              description: '目标正文，要写得能验收。create 时是新目标，update 改正文时是改写后的完整正文'
            },
            token_budget: {
              type: 'number',
              description: '仅 create 可选的 token 预算。用户没说就不要填'
            },
            status: {
              type: 'string',
              enum: ['complete', 'blocked'],
              description: 'update 标终态：complete=达成，blocked=停滞'
            },
            reason: {
              type: 'string',
              description: '标终态时必填：达成写证据；停滞写卡在哪、已经试过什么'
            }
          },
          required: ['action']
        }
      },
      _meta: {
        allowedForSubAgent: false,
        streamDisplay: { customRender: goalCallPrefix }
      }
    } as ToolDefinitionWithMeta,
  ]
}

export function getAgentTools(mcpService?: McpService, options?: GetAgentToolsOptions, pluginRegistry?: PluginRegistry): ToolDefinition[] {
  // 本机命令（child_process.spawn）。可见性由 _meta.supportedModes 决定：本地终端眼前已是本机窗，不另给。
  // 终端窗里的命令由 terminal 技能的 execute_command 提供。
  const execIntro = `【在本机执行 Shell 命令】通过本机 shell 执行命令字符串，支持管道/&&/重定向/脚本内联。不支持交互式命令(vim/nano/tmux)。`
  const execDangerousExamples = `- 解释器内联（node -e / python -c / bash -c / zsh -c / perl -e / ruby -e / php -r）、包装器与调度器（sudo / env / docker / ssh / make / npx）、find -exec / -delete、tar --to-command、git rebase --exec：转手执行的内容无法静态看清。宽松模式把它们标成中风险，默认不问。要让它们也问，用严格模式，或在设置里打开「宽松模式下要求确认中风险命令」
- 外层若能拆开，里层仍是高风险命令（如 rm）时，按里层问，不会因为套了 bash -c / sudo 就变成不问
- 跑脚本请直接执行脚本文件：exec("node script.js")、exec("python a.py")`
  const execWaitAndUsage = `**等待与转后台**：
- wait_seconds 内结束返回完整结果；没结束就转后台（返回 task_id），这一轮会盯到它结束、结果自动送回，不用专门再等
- 常驻命令（服务、监听）设 service: true，否则这一轮会一直等它
- 看进度、等某句日志、停掉：用 await_exec
- 启动服务示例：exec("npm run dev", wait_seconds: 5, service: true)，再 await_exec(task_id, pattern: "Listening on") 确认`
  const execDescriptionForParent = `${execIntro}

**需要用户在场的操作**：exec 在幕后运行，接不住密码提示（sudo 等）和需要人确认的交互。这类操作先用 manage_pane(action=open) 打开真终端，让用户在窗里输入。

**安全规则（宽松只问高风险；严格会问；自由模式不问）**：
${execDangerousExamples}

${execWaitAndUsage}`
  const execDescriptionForSubAgent = `${execIntro}

**安全规则（跟这场任务同一道门）**：
- 命中 dangerous：跟主人这场的执行档一样。该问就问在主人这场里（开了替我审批会先看用户在这场说过的话）；自由模式直接做。不要自己换命令绕过
- 命中 blocked 一律拦住，不会问人。这是硬墙，不是暂时失败
- scratch 及系统临时目录里，用绝对路径的普通写删可以直接做
- 相对路径、先 cd 再删、桌面等正式目录的删除算高风险，走上面同一道门，不会当成免确认
${execDangerousExamples}

${execWaitAndUsage}`

  const execTool: ToolDefinitionWithMeta = {
        type: 'function',
        function: {
          name: 'exec',
          description: execDescriptionForParent,
          parameters: {
            type: 'object',
            properties: {
              description: {
                type: 'string',
                description: '这条命令是干什么的，十来个字的人话（如「构建前端」「同步订单表」），显示在进度卡片上给用户看'
              },
              command: {
                type: 'string',
                description: '要执行的 shell 命令'
              },
              cwd: {
                type: 'string',
                description: '本机工作目录（可选）'
              },
              wait_seconds: {
                type: 'number',
                description: `先等多少秒（默认 60，最大 ${MAX_WAIT_SECONDS}），没结束就转后台；填 0 表示不等，直接转后台`
              },
              max_seconds: {
                type: 'number',
                description: '命令最长允许运行多少秒（最大 86400）。到点会被强制结束。不填就不设上限'
              },
              service: {
                type: 'boolean',
                description: '常驻命令（服务、监听）设 true：不盯、结束不回报。有终点的别设'
              },
              skill_id: {
                type: 'string',
                description: '技能 ID（可选）。指定后会自动将该技能配置的 API Key 等 env 注入到子进程，无需明文传递 key'
              }
            },
            required: ['command']
          }
        },
        _meta: {
          supportedModes: ['assistant', 'ssh'],
          idempotencyKey: ['command'],
          argRole: { summaryLine: 'command' },
          streamDisplay: { customRender: describeExecCall },
          descriptionForSubAgent: execDescriptionForSubAgent
        }
      }

  const awaitExecTool: ToolDefinitionWithMeta = {
        type: 'function',
        function: {
          name: 'await_exec',
          description: `对 exec 转后台的命令：等结束、等某句输出、看最新进度，或停掉。
- 等日志：await_exec(task_id, pattern: "Listening on")，命中即返回
- 看进度：await_exec(task_id, wait_seconds: 0)
- 停掉：await_exec(task_id, stop: true)，连子进程一起；只能停这场对话自己起的
- 忘了标常驻：await_exec(task_id, service: true)
返回：已结束给全量输出和 exit_code；仍在跑给最近 8KB 输出。task_id 不对或结束超过 5 分钟会报错`,
          parameters: {
            type: 'object',
            properties: {
              task_id: {
                type: 'string',
                description: 'exec 转后台时返回的 task_id（如 "exec-1"）'
              },
              wait_seconds: {
                type: 'number',
                description: `最长等多少秒（默认 30，最大 ${MAX_WAIT_SECONDS}），结束或命中 pattern 提前返回；填 0 表示不等，只看现在的状态`
              },
              pattern: {
                type: 'string',
                description: '可选正则（JS 语法，多行模式）。一旦命中立即返回，便于"等服务启动"等场景。如 "Listening on" 或 "error:"'
              },
              service: {
                type: 'boolean',
                description: '设 true 改标成常驻：不盯、结束不回报'
              },
              stop: {
                type: 'boolean',
                description: '设 true 停掉它，停完告诉用户停了什么、为什么'
              }
            },
            required: ['task_id']
          }
        },
        _meta: {
          supportedModes: ['assistant', 'ssh'],
          parallelizable: true,  // 可同时 await 多个 task_id
          streamDisplay: { customRender: describeAwaitExecCall }
        }
      }

  const { open: paneOpenDesc, close: paneCloseDesc, sshUsage: sshUsageDesc } =
    PANE_TOOL_DESC[options?.mode ?? 'unspecified']

  // 内置工具（所有模式通用）。伙计能否使用看 ToolMeta.allowedForSubAgent，不靠列表前缀。
  const builtinTools: ToolDefinition[] = [
    execTool,
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: `读取本地文件。支持文本、PDF、Word(.doc/.docx)、WPS 文字/表格(.wps/.wpt/.et/.ett)、图片(jpg/png/gif/bmp/webp/ico，自动注入视觉上下文)。自动检测二进制文件。大文件先用 info_only 查信息，再按行范围读取。远程文件请用命令行。`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '文件路径（绝对路径或相对于当前目录）'
            },
            info_only: {
              type: 'boolean',
              description: '仅获取文件信息（大小、行数等），不读取内容'
            },
            start_line: { type: 'number', description: '起始行号（从1开始）' },
            end_line: { type: 'number', description: '结束行号（包含）' },
            max_lines: { type: 'number', description: '从开头读取的最大行数' },
            tail_lines: { type: 'number', description: '从末尾读取的行数' }
          },
          required: ['path']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant', 'ssh'],
        parallelizable: true,
        // 标题按 info_only 切换："读取文件" vs "读取文件 (仅查询信息)"，path 字段做副标题
        streamDisplay: { titleKey: readFileTitleKey, titleField: 'path' }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'file_search',
        description: `快速搜索本地文件名（基于系统索引，毫秒级）。多个关键词用空格分隔表示文件名需同时包含所有关键词（AND 关系，不要求连续，不区分大小写）。例如 "员工 奖惩" 可命中 "员工奖惩管理.docx" 和 "2024员工奖惩明细.xlsx"。仅搜文件名不搜内容，搜内容请用 grep。`,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '搜索关键词。多个关键词用空格分隔表示同时包含（AND，不要求顺序与连续），如 "员工 奖惩" 命中 "员工奖惩管理.docx"。也支持通配符 * ?'
            },
            path: {
              type: 'string',
              description: '限制搜索目录（可选，不指定则全盘搜索）'
            },
            type: {
              type: 'string',
              enum: ['file', 'dir', 'all'],
              description: '搜索类型：file（仅文件）、dir（仅目录）、all（全部，默认）'
            },
            limit: {
              type: 'number',
              description: '最大结果数量，默认 50'
            }
          },
          required: ['query']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant', 'ssh'],
        parallelizable: true,
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'search_knowledge',
        description: '搜索知识库。返回片段和 doc_id，不是全文。全文由 get_knowledge_doc 按 doc_id 返回。match 不填或为 related 时按相关度。match 为 keyword 时，在正文、目录名和文件名里查找字面出现过的词：目录对上只给出目录本身，文件名对上给出该文件的路径、标题和 doc_id，正文对上给出含这些词的片段。',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '简短的搜索词，1-3个核心关键词即可，避免堆砌'
            },
            match: {
              type: 'string',
              enum: ['related', 'keyword'],
              description: 'related：按相关度（默认）。keyword：正文、目录名、文件名里要出现这些词。'
            },
            limit: {
              type: 'integer',
              description: '返回结果数量（整数），默认 5，范围 1-20'
            }
          },
          required: ['query']
        }
      },
      _meta: { parallelizable: true }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'list_knowledge',
        description: '列出知识库里一个目录这一层的内容：直属的下级目录（含里面一共多少份文件），和直属的文件（路径、标题、一行说明），不返回正文。更深的层级列那个下级目录。all_folders 为 true 时改为列出这个目录下所有层级的目录（只列目录，不列文件，最多 1000 个）。目录不存在会报错。',
        parameters: {
          type: 'object',
          properties: {
            folder: {
              type: 'string',
              description: '目录，例如「公司制度/差旅」。不填则列根目录。'
            },
            all_folders: {
              type: 'boolean',
              description: 'true：列出 folder 下所有层级的目录，只列目录，不列文件。默认 false，只列这一层。'
            }
          }
        }
      },
      _meta: { parallelizable: true }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'focus_knowledge_folder',
        description: '把这场对话之后自动翻档案的范围限定在某个目录（含下级）。folder 为空则这场改看全库。范围外的文档不会自动出现，仍可以搜索或列目录。',
        parameters: {
          type: 'object',
          properties: {
            folder: {
              type: 'string',
              description: '目录。空字符串表示这场看全库。'
            }
          },
          required: ['folder']
        }
      },
      _meta: { parallelizable: false, allowedForSubAgent: false }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'get_knowledge_doc',
        description: '按文档 ID 精确获取知识库中的完整文档内容。当用户通过 @docs 引用了特定文档时（消息中会显示 doc_id:xxx），使用此工具获取完整内容。',
        parameters: {
          type: 'object',
          properties: {
            doc_id: {
              type: 'string',
              description: '文档 ID，从用户消息中的 doc_id:xxx 获取'
            }
          },
          required: ['doc_id']
        }
      },
      _meta: { parallelizable: true }
    } as ToolDefinitionWithMeta,
    ...buildWebSearchTool(),
    // web_fetch：始终注入（无配置就用本地 Readability，配了 Jina 自动升级）
    // 紧跟 web_search 之后，与子 Agent 白名单顺序对齐，保持"父=子前缀"
    buildWebFetchTool(),
    // ==================== edit 子 Agent 额外允许的工具 ====================
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: `查找替换修改本地文件（修改首选工具）。使用前必须先 read_file 查看文件，old_text 必须从 read_file 输出中精确复制（不含行号前缀）。old_text 必须在文件中唯一匹配，匹配多处时提供更多上下文使其唯一。创建新文件请用 write_text_file。`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '本地文件路径（绝对路径或相对于当前目录）'
            },
            old_text: {
              type: 'string',
              description: '要替换的原始文本，必须与文件内容完全匹配（包括空白和换行）'
            },
            new_text: {
              type: 'string',
              description: '替换后的新文本'
            },
            replace_all: {
              type: 'boolean',
              description: '替换所有匹配（默认 false，仅替换唯一匹配）'
            }
          },
          required: ['path', 'old_text', 'new_text']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant', 'ssh'],
        phase: 'writing_file',
        // 白名单键只取 path：同一文件的任意编辑操作共享「本次允许」
        idempotencyKey: ['path'],
        // 同 write_text_file：path 未到时占位符兜底，old_text + new_text 累计字符数尾缀
        streamDisplay: {
          titleKey: 'file.edit',
          titleField: 'path',
          progressFields: ['old_text', 'new_text']
        }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'write_text_file',
        description: `写入或创建本地纯文本文件。部分修改请优先用 edit_file。大文件分段写入（先 create 再 append）。重要文件请先备份。目标已存在且要整文件重写时请用 mode="overwrite"；mode="create" 若目标已存在则按覆盖处理（确认规则与覆盖相同）。`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '本地文件路径（绝对路径或相对于当前目录）'
            },
            mode: {
              type: 'string',
              enum: ['create', 'overwrite', 'append', 'insert', 'replace_lines', 'regex_replace'],
              description: '写入方式（必填，无默认）：create=新建（目标已存在则按覆盖处理）；overwrite=整文件覆盖重写；append=末尾追加；insert=指定行插入；replace_lines=按行号范围替换；regex_replace=正则替换'
            },
            content: {
              type: 'string',
              description: '文件内容（覆盖/追加/插入/行替换模式必填）'
            },
            insert_at_line: { type: 'number', description: 'insert: 插入行号（从1开始）' },
            start_line: { type: 'number', description: 'replace_lines: 起始行号' },
            end_line: { type: 'number', description: 'replace_lines: 结束行号' },
            pattern: { type: 'string', description: 'regex_replace: 正则表达式' },
            replacement: { type: 'string', description: 'regex_replace: 替换内容（支持 $1 $2）' },
            replace_all: { type: 'boolean', description: 'regex_replace: 替换全部（默认 true）' }
          },
          required: ['path', 'mode']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant', 'ssh'],
        phase: 'writing_file',
        // 白名单键只取 path：同一路径的任意写入操作共享「本次允许」
        idempotencyKey: ['path'],
        // 流式预卡片：mode 切换 6 种文案，path 占位符兜底，content 累计字符数尾缀。
        // customRender 只负责前缀，progressFields 在外层统一加尾缀。
        streamDisplay: {
          customRender: writeTextFilePrefix,
          progressFields: ['content']
        }
      }
    } as ToolDefinitionWithMeta,
    // ==================== 父 Agent 专用工具 ====================
    // await_exec 放在子 Agent 白名单之后，保持子 Agent 工具列表是父列表的连续前缀。
    awaitExecTool,
    {
      type: 'function',
      function: {
        name: 'write_remote_text_file',
        description: `通过 SFTP 写入远程纯文本文件。大文件分段写入（先 create 再 append）。路径不支持 ~。局部修改请用命令行 sed/awk。目标已存在且要整文件重写时请用 mode="overwrite"；mode="create" 若目标已存在则按覆盖处理（确认规则与覆盖相同）。`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '远程文件路径'
            },
            mode: {
              type: 'string',
              enum: ['create', 'overwrite', 'append'],
              description: '写入方式（必填，无默认）：create=新建（目标已存在则按覆盖处理）；overwrite=整文件覆盖重写；append=末尾追加'
            },
            content: {
              type: 'string',
              description: '文件内容'
            }
          },
          required: ['path', 'mode', 'content']
        }
      },
      _meta: {
        supportedModes: ['ssh'],
        phase: 'writing_file',
        hostScope: 'pane',
        // 白名单键只取 path：同一路径的任意远程写入操作共享「本次允许」
        idempotencyKey: ['path'],
        // 与 write_text_file 共享同一套预卡片渲染（mode 切换文案、path 占位符、字符数尾缀）
        streamDisplay: {
          customRender: writeTextFilePrefix,
          progressFields: ['content']
        }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'sftp_put',
        description: `通过 SFTP 上传本地文件到远程主机。这是向远程主机传文件的标准方式，大文件 / 安装包一律走本工具。

适用场景（write_remote_text_file 不擅长的）：
- 大文件 / 二进制（write_remote_text_file 要把整个内容塞进 tool_args，token 灾难且二进制不支持）
- 已有本地工件（构建产物、用 write_text_file 拼好的多文件批量推送）

短文本配置 / 脚本（< 2KB）依然首选 write_remote_text_file，无需先在本地落盘。

行为：远程已存在时除非 overwrite=true 否则报错；上传成功后不再回写终端，避免污染输出。

传输口径（Linux/Unix 远程主机）：上传先写远程临时文件 <remote_path>.part，全部字节传完并通过 SHA-256 校验后才改名落到目标路径——目标路径上不会出现半截文件。中途中断（断线、超时、取消）后，以相同参数再次调用会接着 .part 的已有进度续传，不重头再来；resume=false 时删掉半截重新整传。成功结果包含 SHA-256 校验结论，校验不一致的文件不会落名；安装包、镜像等大文件以本工具返回的校验通过为准（终端 scp 没有续传、没有校验，还占着终端且输出不可靠）。
续传与校验要求远程主机能执行 sha256sum（Linux/Unix）。Windows 远程主机走兼容直传：无续传、无校验，结果里会如实注明。

**窗格选择**：本工具只能针对 SSH 窗格执行。当前默认窗格是 SSH 时直接用；是本地终端时必须先 manage_pane(action=list) 找到 SSH 窗格的 ptyId（或用 manage_pane action=split 创建一个），再通过 pane_id 指定。`,
        parameters: {
          type: 'object',
          properties: {
            local_path: {
              type: 'string',
              description: '本地源文件绝对路径'
            },
            remote_path: {
              type: 'string',
              description: '远程目标文件绝对路径（不支持 ~ 展开，需用绝对路径）'
            },
            overwrite: {
              type: 'boolean',
              description: '远程已存在时是否覆盖（默认 false，存在则报错）'
            },
            resume: {
              type: 'boolean',
              description: '是否续传远程已有的半截文件 <remote_path>.part（默认 true）。false = 删掉半截文件重新整传'
            },
            wait_seconds: {
              type: 'number',
              description: '前台最多等待秒数（默认 15，0 = 立即转后台，最大 180）。超时或用户发来新消息时自动转后台继续上传，不阻塞对话，完成后自动通知。'
            },
            pane_id: {
              type: 'string',
              description: '【分屏专用·可选】指定操作哪个 SSH 窗格。值=manage_pane(action=list) 返回的窗格 ptyId。不传则用 Agent 当前默认窗格——若默认窗格不是 SSH 会报错。'
            }
          },
          required: ['local_path', 'remote_path']
        }
      },
      _meta: {
        // local 模式 tab 通过 pane_id 指向 SSH 窗格也能用；assistant 模式无终端，工具不可用
        supportedModes: ['local', 'ssh'],
        phase: 'writing_file',
        hostScope: 'pane',
        // 大文件按大小放宽单次执行的等待上限（600 秒基础 + 大小/保守速率），
        // 解析处统一封顶 4 小时；其他工具不受影响
        executionTimeoutMs: estimateSftpPutTimeoutMs,
        streamDisplay: {
          titleKey: 'sftp.upload',
          titleField: 'remote_path'
        }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'sftp_get',
        description: `通过 SFTP 下载远程文件到本地。

典型用法：把远程日志/数据/二进制拉到本地 agent workspace，再用 read_file / grep 等本地工具深度分析——比 cat 大文件灌进上下文省 token，比终端命令更适合二进制。

local_path 省略时自动落到 agent workspace 根目录（文件名同 remote 的 basename），后续 read_file 可直接读。
local_path 填相对路径时也归一到 workspace 内；填绝对路径才落到任意位置。

**窗格选择**：本工具只能针对 SSH 窗格执行。当前默认窗格是 SSH 时直接用；是本地终端时必须先 manage_pane(action=list) 找到 SSH 窗格的 ptyId（或用 manage_pane action=split 创建一个），再通过 pane_id 指定。`,
        parameters: {
          type: 'object',
          properties: {
            remote_path: {
              type: 'string',
              description: '远程源文件绝对路径'
            },
            local_path: {
              type: 'string',
              description: '本地目标路径（可选）。省略 → workspace/<basename>；相对路径 → workspace/<相对路径>；绝对路径 → 原样使用'
            },
            pane_id: {
              type: 'string',
              description: '【分屏专用·可选】指定从哪个 SSH 窗格下载。值=manage_pane(action=list) 返回的窗格 ptyId。不传则用 Agent 当前默认窗格——若默认窗格不是 SSH 会报错。'
            }
          },
          required: ['remote_path']
        }
      },
      _meta: {
        supportedModes: ['local', 'ssh'],
        hostScope: 'pane',
        streamDisplay: {
          titleKey: 'sftp.download',
          titleField: 'remote_path'
        }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'ask_user',
        description: `向用户提问并等待回复。可以带上供点选的选项。一般标出更倾向的那一项，用户少比较；确实没有就不标，提问照样出去。用户仍可自己打字。调用后暂停直到用户回复。`,
        parameters: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: '要向用户提出的问题'
            },
            options: {
              type: 'array',
              items: { type: 'string' },
              minItems: 2,
              maxItems: 10,
              description: '供点选的选项。有的话至少 2 个、最多 10 个。带上选项时，一般同时标出更倾向的那一项'
            },
            allow_multiple: { type: 'boolean', description: '允许多选（默认 false）' },
            default_value: { type: 'string', description: 'options 里更倾向的那一项。一般有，超时未回复时用它；确实没有就不填' },
            timeout: { type: 'number', description: '超时秒数（默认 120，最短 1，最长 600）' }
          },
          required: ['question']
        }
      },
      _meta: {
        // 此工具的 tool_call 后会阻塞等待用户输入（task-memory 据此识别"任务在等待确认"）
        lifecycle: { blocksUntilUserInput: true },
        allowedForSubAgent: false,
      }
    } as ToolDefinitionWithMeta,
    ...(options?.supportsGoal ? getGoalTools() : []),
    // ==================== Plan 工具（合并 create/update/clear） ====================
    {
      type: 'function',
      function: {
        name: 'plan',
        description: `管理任务执行计划。4+ 步骤且有依赖关系时使用，简单任务不需要。

**action**：
- create: 创建计划（需 title + steps）
- update: 更新步骤状态（需 step_index + status）
- pause: 暂停计划，停止自动推进，等待用户指示后再继续（可选 reason）
- resume: 恢复已暂停的计划，继续执行
- clear: 归档计划（可选 reason）`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['create', 'update', 'pause', 'resume', 'clear'],
              description: '操作类型'
            },
            title: { type: 'string', description: 'create: 计划标题' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: '步骤标题' },
                  description: { type: 'string', description: '步骤说明（可选）' }
                },
                required: ['title']
              },
              description: 'create: 步骤列表'
            },
            step_index: { type: 'number', description: 'update: 步骤索引（从 0 开始）' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed', 'failed', 'skipped'],
              description: 'update: 步骤状态'
            },
            result: { type: 'string', description: 'update: 步骤结果说明（可选）' },
            reason: { type: 'string', description: 'pause/clear: 暂停或归档原因（可选）' }
          },
          required: ['action']
        }
      },
      _meta: { allowedForSubAgent: false, needsPlan: true }
    } as ToolDefinitionWithMeta,
    buildSkillTool(mcpService),
    // ==================== 这场回忆（上一件事 / 刚收起来的原文） ====================
    {
      type: 'function',
      function: {
        name: 'recall',
        description: `回忆这场对话里不在眼前的内容。上一件已做完的事、刚被压缩收起来的原文，都从这里取。翻别的对话请用 search_history。

- 任务号（task_id）：取该任务。默认摘要（命令、路径、错误、关键发现），detail="full" 给完整执行步骤。
- 归档号（archive_id）：取压缩时收走的原文。归档里存的是完整原文；只带 archive_id 时是一览，每条只露开头（内容约 500 字符、工具入参约 200 字符），再加 message_index 取那一条的全文，超过 20000 字符的用 offset 接着读。
- 两个都不带（只带 detail 也算）：列出这场里还能取什么。
- 两个都给：请只给一个。
- 取任务必须带 task_id；取归档必须带 archive_id。

上下文中的「任务历史」列出可回忆的任务号；压缩成功后会告诉你归档号。`,
        parameters: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: '任务 ID。与 archive_id 二选一'
            },
            archive_id: {
              type: 'string',
              description: '压缩归档 ID（如 "ca-1"）。与 task_id 二选一'
            },
            message_index: {
              type: 'number',
              description: '取归档时指定其中第几条（一览里 ### 后的序号，从 0 起），返回那一条的全文。留空等于不给'
            },
            offset: {
              type: 'number',
              description: '取归档单条时从第几个字符读起（按字符，不按字节），默认 0，留空等于不给'
            },
            detail: {
              type: 'string',
              enum: ['summary', 'full'],
              description: '取任务时的详细程度，默认 summary。取归档时忽略'
            },
            step_index: {
              type: 'number',
              description: '取任务且 detail=full 时可指定步骤索引（从 0 开始）'
            }
          }
        }
      },
      _meta: { parallelizable: true }
    } as ToolDefinitionWithMeta,
    // ==================== 历史搜索工具 ====================
    {
      type: 'function',
      function: {
        name: 'search_history',
        description: `搜索跨会话的历史对话记录（recall 只查当前会话）。支持两种模式：keyword（关键字匹配，默认）和 semantic（语义搜索，用自然语言描述要找什么）。keyword 模式需提供 keyword/start_date/end_date 至少一个；semantic 模式需提供 keyword 作为语义查询。detail: summary（默认）仅任务和结果，full 含工具调用记录。`,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '搜索关键字或语义查询（semantic 模式下用自然语言描述）' },
            mode: {
              type: 'string',
              enum: ['keyword', 'semantic'],
              description: '搜索模式：keyword=关键字匹配（默认），semantic=向量语义搜索'
            },
            start_date: { type: 'string', description: '开始时间（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）' },
            end_date: { type: 'string', description: '结束时间' },
            detail: {
              type: 'string',
              enum: ['summary', 'full'],
              description: '输出级别。summary=仅任务和结果；full=额外包含工具调用记录。默认 summary'
            },
            limit: {
              type: 'number',
              description: '返回结果数量，默认 10，最大 30'
            }
          },
          required: []
        }
      }
    },
    // ==================== 并行子 Agent ====================
    {
      type: 'function',
      function: {
        name: 'dispatch_agents',
        description: `派出这场任务里的同事并行干活。role 是选填的岗位或专业视角，建议填写以便辨认分工；填写后显示为专家，不填的是伙计。派出的都立刻开工，立刻返回每个人的名字。tasks 每人各写一份指令；batch 用一份共同指令加一批条目，每个条目派一个人，两种写法可以同用。每次新派默认创建独立团队，continue_team 指定已有成员真名时加入其所属团队；负责人下派继承团队归属。team 仅表示本次 tasks 成员的协作群名，群内 ${MIN_TEAM_SIZE}–${MAX_TEAM_SIZE} 位被派成员，不和 batch 同用。派出者管理自己派出的人并负责群内协调；lead:true 的成员可以继续派人，也可以参加本次协作群，入群不改变上下级或团队归属。群内规矩在派出后的回执里。同时向模型发几个请求由系统按接口的承受情况调节，暂时发不出去的排队，轮到了再发。每个成员各自占用对话上下文和费用。一场任务里没做完的成员最多 ${MAX_LIVE_CHILDREN} 个，这次要派的加上没做完的超过这个数时，整批不派。

伙计也能在已存的 SSH 主机上后台跑命令：给伙计写 hosts（list_ssh_sessions 返回的 sessionId），并列出他要在远程跑的命令：大家共有的写在 remote_commands，只有这个伙计要跑的写在他自己的 remote_commands（不同的机器要跑不同命令时，各伙计各写各的）。命令不限只读。严格和宽松下，派出前弹卡等用户点头；替我审批下，由运维专家看这一批主机和命令，认为可以做的直接做，该问用户的才弹卡，不该做的整批不派；自由模式不问人，专家认为不该直接做的整批不派。整批不派时，回执里写明原因。关切、唤醒里派不出去。伙计只能在自己的主机上原样跑属于他的那份命令，不开终端窗。`,
        parameters: {
          type: 'object',
          properties: {
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: SUB_AGENT_NAME_DESCRIPTION },
                  role: { type: 'string', description: `选填的岗位或专业视角，建议填写，几个字，最长 ${MAX_ROLE_CHARS} 个字。填写后显示为专家角色标签，也写入当前成员身份；不填时不自动补专业角色。名字和角色都不能用「${TEAM_LEADER}」。负责人、协作群成员和验收人都可以不填 role；下派权限由 lead 决定，入群由 team 决定，验收资格由 reviewer 决定。` },
                  lead: { type: 'boolean', description: `true 时授予成员下派及管理自己下属的权限，role 可不填；省略或设为 false 时没有下级管理权限。汇总职责和角色名称不授予此权限。该成员仍向派出者汇报，可以参加本次 team 协作群。负责人可以派人、再交代、等待、打断，只能管理自己名下的人；名下有人没做完时不会收工。最多连续${MAX_ORG_DEPTH}层负责人，第${MAX_ORG_DEPTH}层仍可派执行成员，不能再指定负责人。所有未完成成员共用全局人数上限。负责人和他派出的每个人都各自调用模型。` },
                  reviewer: { type: 'boolean', description: '当验收人，只在带 team 时有意义。验收人可以在群里对交上来的东西给「通过」或「打回」的结论，结论记在群里、写进团停下时交给组长的那段话；它只是意见，不拦着团收工。团里不能人人都是验收人' },
                  description: { type: 'string', description: '任务简述（一句话，用于进度展示）' },
                  prompt: { type: 'string', description: '详细任务指令' },
                  fork_turns: { type: 'string', description: FORK_TURNS_DESCRIPTION },
                  hosts: { type: 'array', items: { type: 'string' }, description: HOSTS_DESCRIPTION },
                  remote_commands: { type: 'array', items: { type: 'string' }, description: OWN_REMOTE_COMMANDS_DESCRIPTION }
                },
                required: ['description', 'prompt']
              },
              description: '每人各写一份指令'
            },
            team: { type: 'string', description: `本次 tasks 成员的协作群名，最长 ${MAX_TEAM_NAME_CHARS} 个字；可包含普通成员和有下派权限的负责人，入群不改变上下级或团队归属。` },
            continue_team: { type: 'string', description: '继续已有团队时填写该团队任一成员的真名；秘书省略时新建独立团队，历史成员不自动加入。组长下派自动归入当前团队，不填写此项。给已有成员续交代不改变所属团队' },
            batch: {
              type: 'object',
              description: '一份共同指令加一批条目。交给每个伙计的指令是 instruction、换行、再接本条目的 input',
              properties: {
                instruction: { type: 'string', description: '每个伙计都收到的共同指令' },
                items: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string', description: SUB_AGENT_NAME_DESCRIPTION },
                      description: { type: 'string', description: '任务简述（一句话，用于进度展示）' },
                      input: { type: 'string', description: '这个伙计自己的那部分，接在共同指令后面' },
                      hosts: { type: 'array', items: { type: 'string' }, description: HOSTS_DESCRIPTION },
                      remote_commands: { type: 'array', items: { type: 'string' }, description: OWN_REMOTE_COMMANDS_DESCRIPTION }
                    },
                    required: ['description', 'input']
                  }
                },
                fork_turns: { type: 'string', description: `${FORK_TURNS_DESCRIPTION}这一批共用。` }
              },
              required: ['instruction', 'items']
            },
            remote_commands: {
              type: 'array',
              items: { type: 'string' },
              description: '这一批所有写了 hosts 的伙计共有的远程命令，每条一项。伙计只能原样跑这些，再加上他自己的 remote_commands。每个写了 hosts 的伙计，共有的加自己的至少要有一条。'
            }
          },
          required: []
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant'],
        allowedForSubAgent: false,
        allowedForLead: true,
        needsSubAgents: true,
        streamDisplay: {
          customRender: dispatchAgentsPrefix,
          customProgress: dispatchAgentsCharCount
        }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'followup_agent',
        description: `向已派出的伙计再交代一句。他还在跑就先记下，等当前这条命令或这一轮走完再消化，不会掐断正在跑的操作；已经做完或被打断的，在同一条线上继续，以前几轮派出的也可以。急着停用 interrupt_agent。`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'dispatch_agents 返回的名字' },
            message: { type: 'string', description: '要补充的交代' },
            remote_commands: {
              type: 'array',
              items: { type: 'string' },
              description: '补给这个伙计的远程命令。用户批准后才交给他，他能连的主机不变。'
            }
          },
          required: ['name', 'message']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant'],
        allowedForSubAgent: false,
        allowedForLead: true,
        needsSubAgents: true,
        streamDisplay: { customRender: followupAgentTitle }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'wait_agents',
        description: `等下一批敲门（不传 names 则等任何一个还活着的）。第一个回来后再稍等一会儿，把这期间回来的一起报；超时也返回，不等全部做完。返回这次新到的名字和各状态的人数，不重复正文——正文在敲门里，全员一人一行在总览文件里。秘书点名别的组长名下的人时也能等（敲门仍归那位组长）；组长只能等自己名下的人。`,
        parameters: {
          type: 'object',
          properties: {
            names: {
              type: 'array',
              items: { type: 'string' },
              description: '要等的名字；省略则等所有还活着的伙计'
            },
            timeout: {
              type: 'number',
              description: '超时秒数（默认 120，范围 1-600）'
            }
          }
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant'],
        allowedForSubAgent: false,
        allowedForLead: true,
        needsSubAgents: true,
        streamDisplay: { customRender: waitAgentsTitle }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'interrupt_agent',
        description: `打断一个还在跑的伙计。`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要打断的名字' }
          },
          required: ['name']
        }
      },
      _meta: {
        supportedModes: ['local', 'assistant'],
        allowedForSubAgent: false,
        allowedForLead: true,
        needsSubAgents: true,
        streamDisplay: { customRender: interruptAgentTitle }
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'team_say',
        description: `在自己所属的协作群里说一句。群里的话全群都看得见，用户也看得见。to 写要谁接手（成员名字，或「${TEAM_LEADER}」）：被点到的成员会接着干，他正忙着就等手上这一步走完再看；点到组长，组长会收到；在项目组织下面几层的群里，还可以点「${SECRETARY}」，话会直接带到最上面的秘书那里。不写 to 就只是告知，不叫醒任何人。成员之间互相叫醒每满 ${WAKES_PER_CHECKPOINT} 次会停下来等组长看过，这期间点名只记在群里、先不叫醒人。`,
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'array', items: { type: 'string' }, description: `要谁接手：成员名字，或「${TEAM_LEADER}」。可以为空` },
            message: { type: 'string', description: '要说的话' },
            verdict: { type: 'string', enum: ['pass', 'reject'], description: '验收结论：pass 通过，reject 打回。只有被指定为验收人的成员能带；不写就是普通发言' }
          },
          required: ['message']
        }
      },
      _meta: {
        onlyForTeamMember: true,
        streamDisplay: { titleKey: 'tool.team_say' }
      }
    } as ToolDefinitionWithMeta,
    // ==================== 分屏管理（仅终端 Agent 可用） ====================
    {
      type: 'function',
      function: {
        name: 'manage_pane',
        description: `管理当前会话的终端窗格与连通。用 action 区分操作：

- list：列出窗格（ptyId / label / isActive / terminalType / connected / connecting）。connected 仅表示主进程尚未观察到断开，不是远端健康探测。connecting 为 true 表示这一扇正在握手，不要再调 ensure_connected。
${paneOpenDesc}
- split：再开一扇（须已有终端）。必填 direction=horizontal|vertical；可选 target：不传/inherit 复用激活窗格、local、ssh:<sessionId>。成功后返回的 ptyId 就是之后 execute_command / focus / close 用的编号，与 list 里那扇窗相同。
${paneCloseDesc}
- focus：切焦点并切换 Agent 默认操作窗格（必填 pane_id）。
- ensure_connected：确保 SSH 窗格连通；已通则幂等；正在连接则立刻返回、不要再调；已断且未在握手才原地重连（成功=新 shell）。可选 pane_id。

窗格唯一标识是 ptyId（SSH 重连 reuseId 保持不变）。分屏或再开一扇成功后返回的编号就是这个值，给 execute_command 等传 pane_id 时直接用，不必再 list。
窗里的命令用 execute_command 打进指定或当前那扇窗。
SSH 断线：ensure_connected 或依赖用时懒重连（结果会告知，不自动重跑命令）；勿叫用户点按钮。
典型：list_ssh_sessions → manage_pane(action=open, target="ssh:…") → execute_command。`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'open', 'split', 'close', 'focus', 'ensure_connected'],
              description: '要执行的窗格操作'
            },
            direction: {
              type: 'string',
              enum: ['horizontal', 'vertical'],
              description: 'action=split 时必填：horizontal=左右、vertical=上下'
            },
            target: {
              type: 'string',
              description: 'action=open/split 可选：inherit / local / ssh:<sessionId>'
            },
            pane_id: {
              type: 'string',
              description: 'action=close/focus 必填；ensure_connected 可选。值为目标窗格 ptyId'
            }
          },
          required: ['action']
        }
      },
      _meta: {
        supportedModes: ['local', 'ssh', 'assistant'],
        needsTerminalSeat: true,
        // streaming-tool-executor 只看工具名：合并后整体不可并行（list 失去并行是可接受代价）
        parallelizable: false,
        allowedForSubAgent: false,
        streamDisplay: { titleKey: 'tool.manage_pane' },
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'list_ssh_sessions',
        description: `列出用户已配置好的 SSH 会话清单（不含密码 / 私钥等敏感字段），返回每个会话的 sessionId、name、host、port、username、group、lastUsedAt。

${sshUsageDesc}

sessionId 也可以写进 dispatch_agents 的 hosts，让伙计在后台连那几台。用户说"在 xxx 服务器上看一下..."时，对照本清单找到对应 sessionId。`,
        parameters: {
          type: 'object',
          properties: {}
        }
      },
      _meta: {
        supportedModes: ['local', 'ssh', 'assistant'],
        needsTerminalSeat: true,
        parallelizable: true,
        allowedForSubAgent: false,
        streamDisplay: { titleKey: 'tool.list_ssh_sessions' },
      }
    } as ToolDefinitionWithMeta,
    {
      type: 'function',
      function: {
        name: 'remote_exec',
        description: `在派给你的远程主机上后台跑一条命令，返回退出码和输出。不开终端，不能交互（不能输密码，不能用 vim、top 这类全屏程序）。只能跑批准过的命令，原文一字不差；别的命令、别的主机会被拒绝。超时默认 ${REMOTE_TIMEOUT_DEFAULT_SECONDS} 秒，最长 ${REMOTE_TIMEOUT_MAX_SECONDS} 秒。输出超过 ${REMOTE_OUTPUT_INLINE_CHARS} 字时只留开头和结尾，全文存成文件，路径随结果给出。`,
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string', description: '主机的 sessionId，见你的任务说明' },
            command: { type: 'string', description: '批准清单里的一条命令，原文' },
            timeout_seconds: { type: 'number', description: '超时秒数' }
          },
          required: ['host', 'command']
        }
      },
      _meta: {
        supportedModes: ['assistant'],
        requiresRemoteAccess: true,
        parallelizable: true,
        argRole: { summaryLine: 'command' },
        streamDisplay: { titleKey: 'tool.remote_exec', titleField: 'command' },
      }
    } as ToolDefinitionWithMeta,

    // ==================== 发消息给用户 ====================
    {
      type: 'function',
      function: {
        name: 'talk_to_user',
        description: `向用户发送 IM 消息或应用内推送通知，不会直接展示在桌面对话中。用于后台主动触达用户（如关切触发、唤醒、定时提醒、后台任务完成通知等）。
**不要用它重复你在当前对话回复中已经说过或即将说的内容**——用户就在对话现场时，你的回复本身已足够，重复推送会造成打扰。仅当用户可能不在对话现场（IM 远程、后台运行、长时间未交互后的主动触达）时使用。`,
        parameters: {
          type: 'object',
          properties: {
            message: {
              type: 'string',
              description: '要发送给用户的消息内容'
            },
            title: {
              type: 'string',
              description: '消息标题（可选，一般为你的名字，指定后以卡片形式发送）'
            }
          },
          required: ['message']
        }
      },
      _meta: {
        streamDisplay: { titleKey: 'im.tool_send_notification', titleField: 'message' },
        allowedForSubAgent: false,
      }
    } as ToolDefinitionWithMeta,

  ]

  // 只给带了远程范围的伙计的工具：按处境出现，不靠工具名
  const situationTools = options?.remoteAccess
    ? builtinTools
    : builtinTools.filter(tool => !(tool as ToolDefinitionWithMeta)._meta?.requiresRemoteAccess)

  // 根据运行模式过滤工具
  let filteredTools: ToolDefinition[] = situationTools
  if (options?.mode) {
    filteredTools = situationTools.filter(tool => {
      const meta = (tool as ToolDefinitionWithMeta)._meta
      // 没有 _meta 或没有 supportedModes 的工具支持所有模式
      if (!meta?.supportedModes) return true
      // 检查当前模式是否在支持列表中
      return meta.supportedModes.includes(options.mode!)
    })
  }
  if (options?.hasTerminalSeat === false) {
    filteredTools = filteredTools.filter(tool => !(tool as ToolDefinitionWithMeta)._meta?.needsTerminalSeat)
  }
  if (options?.supportsPlan === false) {
    filteredTools = filteredTools.filter(tool => !(tool as ToolDefinitionWithMeta)._meta?.needsPlan)
  }
  if (options?.supportsSubAgents === false) {
    filteredTools = filteredTools.filter(tool => !(tool as ToolDefinitionWithMeta)._meta?.needsSubAgents)
  }

  // IM 通道专属工具：所有 IM 平台均可发送文件和图片
  const imPlatformMeta: Record<string, { name: string; fileLimit: string; imageLimit: string }> = {
    dingtalk: { name: '钉钉', fileLimit: '20MB', imageLimit: '20MB' },
    feishu:   { name: '飞书', fileLimit: '30MB', imageLimit: '10MB' },
    slack:    { name: 'Slack', fileLimit: '1GB', imageLimit: '1GB' },
    telegram: { name: 'Telegram', fileLimit: '50MB', imageLimit: '10MB' },
    wecom:    { name: '企业微信', fileLimit: '20MB', imageLimit: '20MB' },
    wechat:   { name: '微信', fileLimit: '20MB', imageLimit: '20MB' },
  }
  const imMeta = options?.remoteChannel ? imPlatformMeta[options.remoteChannel] : undefined
  if (imMeta) {
    filteredTools.push({
      type: 'function',
      function: {
        name: 'send_to_chat',
        description: `发送本地文件或图片到当前${imMeta.name}聊天。
- image：同步发送，立即返回结果。
- file：异步上传，返回 task_id，需调用 await_file_transfer 等待结果。

**限制**：文件 ≤${imMeta.fileLimit}，图片 ≤${imMeta.imageLimit}，一次一个文件。`,
        parameters: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description: '文件的绝对路径'
            },
            type: {
              type: 'string',
              enum: ['file', 'image'],
              description: '发送类型：image（图片，内联显示）或 file（文件附件，异步上传）。默认 file'
            },
            file_name: {
              type: 'string',
              description: 'type=file 时可选，自定义文件名'
            }
          },
          required: ['file_path']
        }
      },
      _meta: { allowedForSubAgent: false }
    } as ToolDefinitionWithMeta)

    filteredTools.push({
      type: 'function',
      function: {
        name: 'await_file_transfer',
        description: `等待 send_to_chat(type=file) 返回的异步上传任务完成。
- 任务完成（成功/失败）立即返回。
- 若 wait_seconds 内仍在上传，返回 isRunning=true，可再次调用继续等待。
- 整个上传只要有数据在流动就不会中断，wait_seconds 仅控制本次调用的阻塞时长。`,
        parameters: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: 'send_to_chat 返回的 task_id（格式 ft-N）'
            },
            wait_seconds: {
              type: 'number',
              description: '本次最多等待秒数（1-300，默认 30）'
            }
          },
          required: ['task_id']
        }
      },
      _meta: { allowedForSubAgent: false }
    } as ToolDefinitionWithMeta)
  }

  // 查看/压缩 + 取回归档从一开始就在。记忆管理仍按水位打开。
  filteredTools.push(...getAlwaysOnContextTools())
  if (options?.includeContextTools) {
    filteredTools.push(...getMemoryManagementTools())
  }

  if (options?.mode === 'assistant') {
    if (options.hasArtifactPanel !== false) {
      filteredTools.push(...(ASSISTANT_WORKBENCH_AGENT_TOOLS as unknown as ToolDefinitionWithMeta[]))
    }
    // 终端工具组随「终端」技能装上：这场有了终端才有，开窗入口 manage_pane 一直在
  }

  // 终端工作台（local / ssh）：注入 PTY 终端工具（execute_command 等）
  // 工具由 terminal 工作台贡献，等价于 assistant 工作台贡献 list_workbench_artifacts 等
  if (options?.mode === 'local' || options?.mode === 'ssh') {
    filteredTools.push(...(getAllTerminalTools() as ToolDefinitionWithMeta[]))
  }

  // 注意：保留 _meta 字段，让 Agent 基类能通过 getMetaByName 查到工具的元数据
  // （phase / parallelizable / streamDisplay 等运行时决策都依赖此元数据）。
  // 真正发给 LLM 之前由 stripToolMeta 在调用方剥离，避免浪费 token。
  // 添加插件工具
  if (pluginRegistry) {
    filteredTools.push(...pluginRegistry.getToolDefinitions())
  }

  // MCP：始终渐进披露（skill load mcp:…）；已 load server 的 schema 追加末尾
  if (mcpService?.shouldDeferTools()) {
    const loadedServers = options?.mcpToolSession?.getLoadedServerIds() ?? []
    const loadedDefs = mcpService.getToolDefinitionsByServerIds(loadedServers)
    filteredTools = [...filteredTools, ...loadedDefs]
  }

  if (options?.unattended) return filterUnattendedTools(filteredTools)

  return filteredTools
}

/**
 * 移除会阻塞等待用户输入的工具（无人值守时用）。
 *
 * 工具清单是环境描述的一部分——这个环境里确实没有可应答的人，就不该让该能力出现。
 * 判据取 `_meta.lifecycle.blocksUntilUserInput`，不硬编码工具名：将来任何新增的
 * 「阻塞等人回答」工具自动适用。
 *
 * 独立导出是因为工具有多个来源：`getAgentTools` 覆盖内置 / 插件 / MCP，而技能加载的
 * 工具在 `SkillSession` 合并之后才成形，需要在最终列表上再过一次。
 */
export function filterUnattendedTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.filter(
    tool => !(tool as ToolDefinitionWithMeta)._meta?.lifecycle?.blocksUntilUserInput
  )
}

/**
 * 只给专家团成员的工具：不在专家团里就去掉。只看元数据，不认工具名。
 */
export function filterTeamMemberTools(tools: readonly ToolDefinition[], inTeam: boolean): ToolDefinition[] {
  if (inTeam) return [...tools]
  return tools.filter(tool => !(tool as ToolDefinitionWithMeta)._meta?.onlyForTeamMember)
}

/**
 * 伙计工具清单：只看元数据，不认工具名。默认能用。
 */
export function filterSubAgentTools(tools: readonly ToolDefinition[], options?: { lead?: boolean }): ToolDefinition[] {
  return tools
    .filter(tool => {
      const meta = (tool as ToolDefinitionWithMeta)._meta
      return meta?.allowedForSubAgent !== false || (options?.lead === true && meta.allowedForLead === true)
    })
    .map(tool => {
      const alt = (tool as ToolDefinitionWithMeta)._meta?.descriptionForSubAgent
      if (!alt) return tool
      return {
        ...tool,
        function: { ...tool.function, description: alt }
      }
    })
}

/**
 * 剥离 ToolDefinition 上的 `_meta` 字段，得到可以安全发给 LLM 的形态。
 *
 * Agent 内部工具列表（`getAgentTools()` 返回值）保留 `_meta` 用于运行时决策；
 * 在真正调用 AI Service 之前调用本函数清理，避免把内部元数据当作 token 发出去。
 */
export function stripToolMeta(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map(tool => {
    const { _meta, ...clean } = tool as ToolDefinitionWithMeta
    void _meta
    return clean as ToolDefinition
  })
}

/**
 * 查看/压缩：从一开始就在。取回归档已并进 recall。
 */
function getAlwaysOnContextTools(): ToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'context',
        description: `查看或压缩当前对话占用的上下文。

- check：只回报已用 / 上限 / 剩余（估算，含本轮新增）。不附带该不该压的判断。
- compress：和人按「压缩上下文」同一套交接。读完整场，把较早的过程收成给未来的你的小结并归档，可用 recall(archive_id) 取回。不用自己写全文小结，也不用指定留几轮。

该不该自己压，以系统说明里的取向为准。查的时候只给你报数。`,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['check', 'compress'],
              description: 'check 查看用量；compress 压缩较早过程。省略且未写 summary 时按 check。'
            },
            summary: {
              type: 'string',
              description: 'compress 时可选。只写要重点留下的一两句，不是交接正文。不写也能压。'
            }
          }
        }
      },
      _meta: {
        streamDisplay: { titleKey: contextToolTitleKey },
        allowedForSubAgent: false,
      }
    } as ToolDefinitionWithMeta
  ]
}

function getMemoryManagementTools(): ToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'manage_memory',
        description: `管理历史任务记忆。suggestions 设置压缩级别（0=完整 1=工具摘要 2=请求+回复 3=结构化摘要 4=一句话），discard 丢弃不需要的任务。`,
        parameters: {
          type: 'object',
          properties: {
            suggestions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  task_id: { type: 'string', description: '任务 ID' },
                  level: { type: 'number', description: '压缩级别（0-4）' },
                  reason: { type: 'string', description: '设置该级别的简要原因' }
                },
                required: ['task_id', 'level']
              },
              description: '对历史任务的压缩级别建议'
            },
            discard: {
              type: 'array',
              items: { type: 'string' },
              description: '要完全丢弃的任务 ID 列表'
            }
          }
        }
      }
    } as ToolDefinitionWithMeta
  ]
}
