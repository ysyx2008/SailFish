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

const log = createLogger('WelcomeMascotBubble')

export const WELCOME_MASCOT_MAX_CHARS_ZH = 24
export const WELCOME_MASCOT_MAX_CHARS_EN = 68
/** 展示兜底硬截断上限：比提示词目标多留余量，避免模型略超几字或中英混排时把话硬砍成「…」 */
export const WELCOME_MASCOT_HARD_MAX_CHARS_ZH = 40
export const WELCOME_MASCOT_HARD_MAX_CHARS_EN = 96
/** 定时关切未跑通在首页气泡里的时效窗口：仅主动关注最近 24 小时内的失败/超时 */
export const WELCOME_MASCOT_WATCH_FAILURE_MAX_AGE_MS = 24 * 60 * 60 * 1000

export interface MascotWatchFailure {
  id?: string
  name: string
  status?: 'failed' | 'timeout'
  /** 上次执行失败/超时的时间戳（ms） */
  at?: number
}

export interface MascotWatchCandidate {
  id: string
  name?: string
  enabled?: boolean
  lastRun?: {
    at?: number
    status?: string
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
  recentLines?: string[]
  /** 短时间内连续点击头像的次数（1 起步） */
  clickStreak?: number
  /** 最近几次点击已出过的类别，用于轮换不重样 */
  recentClickCategories?: ClickCategory[]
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

interface MascotTipEntry {
  text: string
  contextHint: string
}

/** 适合秘书以第一人称随口分享、不破墙的实用能力提示 */
const MASCOT_TIPS_ZH: readonly MascotTipEntry[] = [
  {
    text: '文件或文档直接拖进输入框就行，我帮你读和整理。',
    contextHint: '提示用户可以直接把文件或文档拖进输入框让旗鱼阅读和整理',
  },
  {
    text: '终端报错时，选中那段内容就能直接叫我帮你排查。',
    contextHint: '提示用户可以在终端里选中报错内容直接请旗鱼排查',
  },
  {
    text: '有重要的事顺口告诉我记下来，之后再聊我都记得。',
    contextHint: '提示用户可以随时让旗鱼记住重要事项，后续对话会延续记忆',
  },
  {
    text: '想长期盯某件事，可以让我建个关切在后台替你看着。',
    contextHint: '提示用户可以请旗鱼创建后台关切（定时巡检/监控）长期盯着某件事',
  },
  {
    text: '手头有一堆杂事的话，直接丢给我帮你拆成待办。',
    contextHint: '提示用户可以把零散事项直接发给旗鱼拆解并记入待办',
  },
  {
    text: '远程服务器要是出状况，也可以直接让我上去查日志。',
    contextHint: '提示用户可以请旗鱼通过 SSH 检查远程服务器日志和状态',
  },
  {
    text: '点输入框加号就能直接截图圈画，有问题拍给我看。',
    contextHint: '提示用户可以通过输入框加号菜单或快捷键截屏并标注，直接发给旗鱼分析',
  },
  {
    text: '大活儿可以在输入框用 /goal 定个目标，我帮你一步步推进。',
    contextHint: '提示用户可以用 /goal 斜杠命令设定阶段目标，让旗鱼围绕目标持续推进',
  },
  {
    text: '任务太大太杂的话，我可以多派几个伙计分头帮你干。',
    contextHint: '提示用户复杂任务可以让旗鱼派出子智能体（伙计）分头并行处理',
  },
  {
    text: '嫌老弹确认卡，可以在输入框右下角把审批切到「替我审批」。',
    contextHint: '提示用户可在输入框右下角审批模式中切换为「替我审批」，减少重复确认打扰',
  },
  {
    text: '点输入框左下角加号能随时挂技能，需要啥本事现装就行。',
    contextHint: '提示用户可以通过输入框加号菜单按需为当前对话挂载技能',
  },
  {
    text: '刚才发错词不用重开对话，点一下自己发的气泡就能改完重发。',
    contextHint: '提示用户在任务对话中单击自己发出的消息气泡即可原地编辑并重新发送',
  },
  {
    text: '懒得打字时直接按语音说，我听完就能接着干活。',
    contextHint: '提示用户可以使用语音输入直接口述任务，无需手动打字',
  },
  {
    text: '碰到硬骨头可以在模型菜单调高思考深度，简单活儿用快档就行。',
    contextHint: '提示用户可以在输入框模型选择器中按任务难度切换不同思考深度',
  },
  {
    text: '在设置里接上外部工具连接器，我能帮你联动的软件会多不少。',
    contextHint: '提示用户可以在设置中配置 MCP 工具连接器，扩展旗鱼可调用的外部工具',
  },
  {
    text: '我生成的文档可以直接划选某一段，右键就能让我就地润色或改写。',
    contextHint: '提示用户在产出物文档中划选文字即可右键改写、润色或针对选区提要求',
  },
  {
    text: '一场对话聊太长的话，发个 /compact 我帮你把前文浓缩一下。',
    contextHint: '提示用户可以发送 /compact（或 /压缩）压缩当前长对话上下文',
  },
  {
    text: '老的 Xshell 连接配置能直接导进来，不用一台台重配。',
    contextHint: '提示用户支持一键导入 Xshell 会话配置到旗鱼的 SSH 连接列表',
  },
  {
    text: '内网机器也能直接配好跳板机连进去，不用每次手动二次登录。',
    contextHint: '提示用户可以在 SSH 连接中配置跳板机直连内网服务器',
  },
  {
    text: '连上服务器后打开文件栏，本地文件直接拖进去就能上传。',
    contextHint: '提示用户在 SSH 会话的 SFTP 文件栏中支持拖拽上传和下载文件',
  },
  {
    text: '接上日历之后，临近开会或日程变动我都会提前惦记着提醒你。',
    contextHint: '提示用户配置日历后，旗鱼可以关注日程并提前提醒即将开始的会议',
  },
  {
    text: '配好邮箱后，有重要新邮件进来我可以顺手帮你瞄一眼摘要。',
    contextHint: '提示用户配置邮箱后，旗鱼可以关注新邮件并在需要时帮忙汇总摘要',
  },
  {
    text: '出门不在电脑前，也可以在微信里直接找我办事。',
    contextHint: '提示用户绑定微信等远程联络渠道后，不在电脑旁也能随时指挥旗鱼干活',
  },
  {
    text: '觉得我说话太严肃或太跳脱，随时可以在觉醒设置里调我的性格。',
    contextHint: '提示用户可以在觉醒设置里调整旗鱼的 MBTI 性格与说话风格',
  },
  {
    text: '写正式报告或方案可以直接交给我，生成 Word 还能顺手转 PDF。',
    contextHint: '提示用户可以让旗鱼直接创建和编辑 Word 文档，并支持导出为 PDF',
  },
  {
    text: '乱糟糟的表格发给我就行，清洗、汇总、算公式我都能直接做。',
    contextHint: '提示用户可以让旗鱼处理 Excel 表格，包括数据清洗、汇总分析和公式计算',
  },
  {
    text: '要做汇报 PPT 也可以直接找我，先看预览再导出可编辑文件。',
    contextHint: '提示用户可以让旗鱼制作 PPT 幻灯片，支持预览并导出原生可编辑 .pptx',
  },
  {
    text: '手里有数据想画柱状图、地图甚至 K 线，直接让我出矢量图。',
    contextHint: '提示用户旗鱼内置图表能力，可生成柱状图、折线图、地图、K 线等 9 种矢量图表',
  },
  {
    text: '扫描件或图片型 PDF 也能发给我，我能逐页看懂里面的内容。',
    contextHint: '提示用户旗鱼支持渲染并阅读扫描版或图片型 PDF 页面内容',
  },
  {
    text: '直接把整个文件夹拖进对话框，我可以帮你分类、找重或做摘要。',
    contextHint: '提示用户可以直接拖入整个文件夹，让旗鱼批量整理、去重或汇总',
  },
  {
    text: '装上「浏览器助手」扩展，我能直接复用你浏览器里的登录态干活。',
    contextHint: '提示用户可在设置中安装浏览器助手扩展，让旗鱼直接操作已登录的浏览器标签页',
  },
  {
    text: '想抓网页数据、看榜单或填表，直接丢给我链接让我自己去跑。',
    contextHint: '提示用户旗鱼具备浏览器自动化能力，可打开网页提取信息或协助操作',
  },
  {
    text: '碰到没接口的桌面软件，开启桌面操控后我也能帮你点界面办事。',
    contextHint: '提示用户在授权桌面操控（Computer Use）后，旗鱼可直接操作独立桌面应用',
  },
  {
    text: '有网页公告或价格想长期盯变动，让我设个监控有变化就提醒你。',
    contextHint: '提示用户可以请旗鱼创建网页变更监控关切，发现变动自动通知',
  },
  {
    text: '好几台服务器要统一查磁盘或日志？试试「智能巡检」一起看。',
    contextHint: '提示用户可以使用智能巡检功能，由 AI 一次巡检多台服务器状态',
  },
  {
    text: '同时管多台机时，用批量操作面板能一次把命令发给多个终端。',
    contextHint: '提示用户在终端中可用批量操作面板（Ctrl+Shift+B）同时向多个标签页发送命令',
  },
  {
    text: '代码项目卡壳了直接告诉我目录，我能查调用链、改代码再跑测试。',
    contextHint: '提示用户可以把本地代码目录交给旗鱼排查代码、修改实现并运行测试',
  },
  {
    text: '我在对话里给你的命令不用来回复制，点一下就能直接发进终端跑。',
    contextHint: '提示用户在终端会话中，AI 回复里的代码块可一键发送到终端执行',
  },
  {
    text: '像下载目录自动归档这种重复活儿，可以让我定时在后台替你盯。',
    contextHint: '提示用户可以创建文件变动或定时关切，让旗鱼自动整理下载目录等重复事务',
  },
  {
    text: '常用资料存进本地知识库后，以后聊天我会自己翻出来参考。',
    contextHint: '提示用户把文档存入本地知识库后，旗鱼在后续对话中会自动检索引用',
  },
  {
    text: '知识库里要放敏感文档的话，可以在设置里设密码加密存着。',
    contextHint: '提示用户可以在「记忆与知识库」设置中为知识库启用密码加密保护',
  },
  {
    text: '经常联系的人可以让我记进通讯录，以后提名字我就知道找谁。',
    contextHint: '提示用户可以让旗鱼维护联系人通讯录，方便发邮件或协同联系时直接指代',
  },
  {
    text: '以前聊过的事找不着了？侧栏搜索框按回车能全文检索，还能置顶。',
    contextHint: '提示用户在侧栏对话搜索框按回车可全文搜索历史记录，重要对话支持置顶',
  },
  {
    text: '忙得顾不上盯屏幕时，设置里开语音播报，我可以把回复念给你听。',
    contextHint: '提示用户可以在设置中开启语音合成（TTS）自动播报，让旗鱼朗读文字回复',
  },
  {
    text: '开启 Web 服务后，局域网里拿手机或别的电脑开浏览器也能找我。',
    contextHint: '提示用户在设置中开启 Web 服务后，可通过浏览器远程与本机旗鱼交互',
  },
  {
    text: '有自己独一份的工作流，直接告诉我需求，我能现给你造个新技能。',
    contextHint: '提示用户可以用内置的技能创建能力，让旗鱼按个人工作流封装专属技能',
  },
  {
    text: '看腻了当前配色可以在设置里换主题，终端和界面会跟着整套换。',
    contextHint: '提示用户在设置中切换界面主题时，终端配色会自动联动保持统一视觉风格',
  },
  {
    text: '怕换电脑丢配置和记忆？设置里有一键全量打包备份，随时能带走。',
    contextHint: '提示用户可在设置中使用一键全量备份功能，将配置、会话、关切与记忆打包保存',
  },
  {
    text: '在「日程与待办」里，把待办直接拖进时间轴就能分配时段，还能拉边改时长。',
    contextHint: '提示用户在「日程与待办」工作台可将左侧待办池的待办直接拖入日/周时间轴或月历日格排期，并可拉边调整时长',
  },
  {
    text: '在日程空白时段直接单击或拖拽框选，就能原地秒建日程，不用到处找按钮。',
    contextHint: '提示用户在日/周视图空白网格单击或拖拽框选即可原地快速创建日程',
  },
  {
    text: '今天截止的待办会挂在日程顶部，顺手往下拖进小时格就能排好时间。',
    contextHint: '提示用户日程顶部全天/截止区的待办既可就地编辑，也可直接向下拖入当天小时格分配时段',
  },
  {
    text: '把待办拖进日程排好时段后，还能一键同步占住外部日历，防别人撞时间。',
    contextHint: '提示用户排好的本地待办时间块可在右侧详情一键「同步占住日历」写入 CalDAV 外部日历',
  },
  {
    text: '排进日程里的待办块带着小圆圈，做完直接在日历上打勾就行。',
    contextHint: '提示用户日历上与待办关联的时间块带完成勾选框，可直接勾选完成或重开待办',
  },
  {
    text: '在待办列表右键任意一条，可以直接点「帮我办」把活儿整条交给我。',
    contextHint: '提示用户在待办面板右键待办项可选择「帮我办」直接带完整原文与出处新开任务交给旗鱼，或选「分配时间」',
  },
  {
    text: '日程里的会议要改期或准备材料，点开详情直接选「找秘书处理」。',
    contextHint: '提示用户在外部日程详情中可点「找秘书处理」，带着完整会议上下文新开任务交给旗鱼处理',
  },
  {
    text: '就算没绑外部日历，也能在「日程与待办」里用本地时间块排好一整天。',
    contextHint: '提示用户未绑定外部日历账户时，依然可以使用「日程与待办」工作台的待办池和本地时间块来规划时间',
  },
]

const MASCOT_TIPS_EN: readonly MascotTipEntry[] = [
  {
    text: 'Drop any file into the input box and I will read it for you.',
    contextHint: 'Tip: user can drag files or documents into the input box for analysis',
  },
  {
    text: 'Select any terminal error and ask me to diagnose it right away.',
    contextHint: 'Tip: user can select terminal error output to ask for troubleshooting',
  },
  {
    text: 'Tell me anything important to remember and I will keep it in mind.',
    contextHint: 'Tip: user can ask SailFish to remember important facts across sessions',
  },
  {
    text: 'Need me to monitor something? I can set up a background watch.',
    contextHint: 'Tip: user can create a background watch to monitor webpages, emails, or checks',
  },
  {
    text: 'Got a pile of tasks? Toss them here and I will break them down.',
    contextHint: 'Tip: user can hand over messy tasks to organize into todos',
  },
  {
    text: 'If a remote server acts up, I can hop in and inspect its logs.',
    contextHint: 'Tip: user can ask SailFish to inspect remote server logs via SSH',
  },
  {
    text: 'Hit + in the composer to capture and annotate a screenshot for me.',
    contextHint: 'Tip: user can capture and annotate screenshots via the composer plus menu or shortcut',
  },
  {
    text: 'Start big work with /goal so I can keep pushing it step by step.',
    contextHint: 'Tip: user can use the /goal slash command to set an ongoing objective',
  },
  {
    text: 'For sprawling jobs, I can dispatch helper agents to work in parallel.',
    contextHint: 'Tip: user can let SailFish dispatch sub-agents to split and parallelize complex work',
  },
  {
    text: 'Too many approval prompts? Switch to auto-review at the bottom right.',
    contextHint: 'Tip: user can switch approval mode at the composer bottom-right to delegate routine checks',
  },
  {
    text: 'Click + at the bottom left to attach extra skills whenever you need.',
    contextHint: 'Tip: user can attach on-demand skills to a conversation from the composer plus menu',
  },
  {
    text: 'Sent a typo? Click your own message bubble to edit and resend it.',
    contextHint: 'Tip: user can click a sent message bubble in a task chat to edit and resend in place',
  },
  {
    text: 'Tired of typing? Use voice input and I will jump right on it.',
    contextHint: 'Tip: user can dictate tasks via voice input instead of typing',
  },
  {
    text: 'Dial up thinking depth in the model menu when a task gets tricky.',
    contextHint: 'Tip: user can adjust thinking depth in the model selector based on task complexity',
  },
  {
    text: 'Connect MCP tools in Settings to give me reach into more apps.',
    contextHint: 'Tip: user can configure MCP connectors in Settings to extend available tools',
  },
  {
    text: 'Select any passage in my generated docs and right-click to polish it.',
    contextHint: 'Tip: user can highlight text in artifact documents and right-click to rewrite or polish',
  },
  {
    text: 'Chat getting long? Send /compact and I will trim the history neatly.',
    contextHint: 'Tip: user can send /compact to summarize and compress a long conversation context',
  },
  {
    text: 'You can import existing Xshell sessions in one go—no manual setup.',
    contextHint: 'Tip: user can import Xshell SSH session configs directly into SailFish',
  },
  {
    text: 'Set up a jump host once and I will reach your internal servers directly.',
    contextHint: 'Tip: user can configure an SSH jump host to connect to internal servers seamlessly',
  },
  {
    text: 'Open the SFTP panel on an SSH tab to drag and drop files right over.',
    contextHint: 'Tip: user can drag and drop files in the SFTP panel for uploads and downloads',
  },
  {
    text: 'Link your calendar and I will watch upcoming meetings for you.',
    contextHint: 'Tip: user can connect a calendar so SailFish reminds them of upcoming events',
  },
  {
    text: 'Hook up your email and I can skim new messages for key highlights.',
    contextHint: 'Tip: user can configure email so SailFish can summarize important incoming messages',
  },
  {
    text: 'Away from your desk? Message me on WeChat to get things done.',
    contextHint: 'Tip: user can reach SailFish remotely through linked IM channels like WeChat',
  },
  {
    text: 'Want a different vibe from me? Tweak my MBTI style in Awaken settings.',
    contextHint: 'Tip: user can customize SailFish MBTI personality and tone in Awaken settings',
  },
  {
    text: 'Need a polished Word report or PDF? Just describe it and I will draft it.',
    contextHint: 'Tip: user can ask SailFish to create or edit Word documents and export them as PDF',
  },
  {
    text: 'Send me messy spreadsheets—I can clean, summarize, and build formulas.',
    contextHint: 'Tip: user can hand Excel files to SailFish for cleanup, analysis, and formula work',
  },
  {
    text: 'Need a slide deck? I can preview slides first and export editable PPTX.',
    contextHint: 'Tip: user can ask SailFish to build presentations with live preview and editable .pptx export',
  },
  {
    text: 'Got numbers to plot? I can draw vector charts, maps, and K-lines directly.',
    contextHint: 'Tip: user can ask SailFish to render 9 kinds of SVG charts including maps and candlesticks',
  },
  {
    text: 'Scanned or image-only PDFs work too—I can read them page by page.',
    contextHint: 'Tip: user can share scanned or image-based PDFs for SailFish to inspect visually',
  },
  {
    text: 'Drop an entire folder into chat and I can sort, dedupe, or summarize it.',
    contextHint: 'Tip: user can drag a whole folder into chat for batch organization or deduplication',
  },
  {
    text: 'Install the Browser Bridge extension so I can reuse your logged-in tabs.',
    contextHint: 'Tip: user can install the Browser Bridge extension in Settings to reuse active browser sessions',
  },
  {
    text: 'Drop a URL and I can browse, extract tables, or walk through web forms.',
    contextHint: 'Tip: user can use SailFish browser automation to fetch data or interact with web pages',
  },
  {
    text: 'For desktop apps without APIs, enable Computer Use so I can click for you.',
    contextHint: 'Tip: user can enable Computer Use so SailFish can operate standalone desktop apps',
  },
  {
    text: 'Watching a webpage for updates? I can monitor changes and alert you.',
    contextHint: 'Tip: user can set up a webpage change watch so SailFish alerts them on updates',
  },
  {
    text: 'Checking several servers at once? Try Smart Patrol to inspect them together.',
    contextHint: 'Tip: user can run Smart Patrol to inspect multiple servers in one pass',
  },
  {
    text: 'Managing multiple terminals? Open batch input to send one command to all.',
    contextHint: 'Tip: user can use the batch command panel (Ctrl+Shift+B) across multiple terminal tabs',
  },
  {
    text: 'Stuck in a codebase? Point me to the folder to trace, edit, and run tests.',
    contextHint: 'Tip: user can point SailFish at a local repo to investigate code, make edits, and test',
  },
  {
    text: 'No need to copy my commands—click to send code blocks straight to terminal.',
    contextHint: 'Tip: user can send code blocks from AI replies straight into the active terminal',
  },
  {
    text: 'Repetitive chores like sorting downloads? Set a watch and let me handle it.',
    contextHint: 'Tip: user can create a file-change or scheduled watch to automate local folder chores',
  },
  {
    text: 'Save reference docs in the local Knowledge Base and I will recall them.',
    contextHint: 'Tip: user can store docs in the local Knowledge Base for automatic retrieval in chat',
  },
  {
    text: 'Storing sensitive docs? Lock your local Knowledge Base with a password.',
    contextHint: 'Tip: user can enable password encryption for the Knowledge Base in Settings',
  },
  {
    text: 'Save frequent contacts with me so you can just mention them by name.',
    contextHint: 'Tip: user can keep a contact book with SailFish for quick email and collaboration lookups',
  },
  {
    text: 'Lost an old chat? Press Enter in sidebar search for full-text lookup.',
    contextHint: 'Tip: user can press Enter in the sidebar search box for full-text history search and pin chats',
  },
  {
    text: 'Hands busy? Turn on TTS in Settings and I will read my replies aloud.',
    contextHint: 'Tip: user can enable auto-speak TTS in Settings to hear SailFish replies read aloud',
  },
  {
    text: 'Enable Web Service in Settings to reach me from any browser on your LAN.',
    contextHint: 'Tip: user can enable the built-in Web Service to chat with SailFish from another device',
  },
  {
    text: 'Have a custom workflow? Describe it and I can build a reusable skill for it.',
    contextHint: 'Tip: user can use the built-in skill creator to turn recurring workflows into custom skills',
  },
  {
    text: 'Want a fresh look? Switching UI themes updates terminal colors to match.',
    contextHint: 'Tip: user can switch themes in Settings and terminal colors automatically harmonize',
  },
  {
    text: 'Switching machines? Use one-click full backup in Settings to pack it all.',
    contextHint: 'Tip: user can export a full backup zip of configs, chats, watches, and memory in Settings',
  },
  {
    text: 'Drag any todo straight onto the calendar timeline to block time and resize it.',
    contextHint: 'Tip: user can drag todos from the sidebar pool onto the day/week timeline or month grid to schedule and resize time blocks',
  },
  {
    text: 'Click or drag across any free slot on the calendar to create an event in place.',
    contextHint: 'Tip: user can click or drag-select empty slots on the day/week calendar grid to create events directly in place',
  },
  {
    text: 'Due-today todos sit at the top of the schedule—drag them down to pick a slot.',
    contextHint: 'Tip: user can drag due-today todos from the top all-day strip down into hourly slots to schedule them',
  },
  {
    text: 'Sync a scheduled todo block to your external calendar in one click to hold it.',
    contextHint: 'Tip: user can sync a local scheduled todo block to an external CalDAV calendar in one click from its detail drawer',
  },
  {
    text: 'Scheduled todo blocks come with a checkbox—tick them off right on the calendar.',
    contextHint: 'Tip: user can check off or reopen scheduled todo blocks directly on the calendar',
  },
  {
    text: 'Right-click any todo and pick "Handle it for me" to hand the whole task over.',
    contextHint: 'Tip: user can right-click a todo item to hand it directly to SailFish with full context or schedule time for it',
  },
  {
    text: 'Open any calendar event and click "Ask Secretary" to reschedule or prep for it.',
    contextHint: 'Tip: user can click "Ask Secretary" in an event detail drawer to start a task with full meeting context',
  },
  {
    text: 'Even without an external calendar, you can plan your day with local todo blocks.',
    contextHint: 'Tip: user can use the Schedule & Todos workspace with local time blocks even without connecting an external calendar',
  },
]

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

/** 从启用中的关切里筛出最近 24 小时内上次执行未跑通（failed/timeout）的条目，保留完整名称，按时间倒序 */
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
    candidates.push({ id: w.id, name, status, at })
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
      if (typeof f.at === 'number' && Number.isFinite(f.at)) {
        const hhmm = formatWatchFailureClock(f.at)
        return isEn
          ? `"${name}" (${statusText} at ${hhmm})`
          : `「${name}」（${hhmm} ${statusText}）`
      }
      return isEn ? `"${name}" (${statusText})` : `「${name}」（${statusText}）`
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

/** 从 Sensor EventBus 近期事件缓冲中挑出最近一条适合首页气泡提及的动态 */
export function pickRecentSensorEventForMascot(
  events: readonly SensorEvent[],
  language: string,
  nowMs = Date.now(),
  maxAgeMs = 30 * 60_000
): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i]
    if (!evt) continue
    if (typeof evt.timestamp === 'number' && nowMs - evt.timestamp > maxAgeMs) continue
    const formatted = formatSensorEventForMascot(evt, language)
    if (formatted?.summary) return formatted.summary
  }
  return undefined
}

export interface MascotTodoCandidate {
  title?: string
  dueDate?: string
}

/** 仅筛选「已逾期」或「今天内到期」的待办给首页气泡，避免提前念叨明天或更远的安排 */
export function filterTodayOrOverdueTodos<T extends MascotTodoCandidate>(
  todos: readonly T[],
  now = new Date()
): { overdueCount: number; urgent: T[] } {
  const nowMs = now.getTime()
  const endOfTodayMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    23,
    59,
    59,
    999
  ).getTime()

  const overdue: Array<{ item: T; dueMs: number }> = []
  const dueToday: Array<{ item: T; dueMs: number }> = []

  for (const item of todos) {
    if (!item.dueDate) continue
    const dueMs = Date.parse(item.dueDate)
    if (!Number.isFinite(dueMs)) continue
    if (dueMs < nowMs) {
      overdue.push({ item, dueMs })
    } else if (dueMs <= endOfTodayMs) {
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
      const name = typeof payload.watchName === 'string' ? payload.watchName.trim().slice(0, 20) : ''
      return {
        kind: 'watch_failure',
        summary: isEn
          ? (name ? `Watch check "${name}" hit an issue` : 'A background watch check hit an issue')
          : (name ? `关切「${name}」刚才没跑通` : '有项关切巡检刚才异常了'),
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
    default:
      return null
  }
}

export function buildWelcomeMascotPrompt(
  ctx: WelcomeMascotContext,
  options?: { lightChatAngle?: string; pokeStreak?: number }
): string {
  const isEn = ctx.language.toLowerCase().startsWith('en')
  const maxChars = isEn ? WELCOME_MASCOT_MAX_CHARS_EN : WELCOME_MASCOT_MAX_CHARS_ZH
  const name = ctx.agentName?.trim() || (isEn ? 'SailFish' : '旗鱼')
  const lightChatAngle = options?.lightChatAngle?.trim()
  const pokeStreak = options?.pokeStreak && options.pokeStreak >= 2 ? Math.floor(options.pokeStreak) : undefined

  const sceneDesc = pokeStreak
    ? (isEn
      ? `User just tapped your avatar ${pokeStreak} times in a row within a few seconds`
      : `用户刚才在几秒内连续点了你头像第 ${pokeStreak} 次`)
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
  if (!lightChatAngle && !pokeStreak) {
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

  const recentBlock = ctx.recentLines && ctx.recentLines.length > 0
    ? (isEn
      ? `\nRecently said (avoid repeating):\n${ctx.recentLines.slice(-12).map(l => `- ${l}`).join('\n')}`
      : `\n最近刚说过的句子（避免重复）：\n${ctx.recentLines.slice(-12).map(l => `- ${l}`).join('\n')}`)
    : ''

  if (isEn) {
    const header = hasSystemPersona
      ? 'You are speaking in a small speech bubble above your avatar on the home screen (not a system alert).'
      : `You are "${name}", a desktop AI secretary speaking in a small bubble on the home screen. This is not a system alert.`
    return `${header}

Context:
- Situation: ${sceneDesc}
- Time: ${ctx.timeLabel}${hasSystemPersona ? '' : `\n- Bond: together for ${ctx.daysTogether} days (${ctx.trustLabel || 'familiar partner'})`}
${personaLines.length > 0 ? `- Persona:\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- Topics available (pick at most one; do not combine multiple items):\n${clueLines.join('\n')}` : ''}${recentBlock}

Output format:
- Output ONLY the single line itself — no quotes, prefix, emoji, or line breaks
- English, within ${maxChars} characters`
  }

  const header = hasSystemPersona
    ? '这句话会显示在软件首页你头像上方的气泡里，不是系统通知。'
    : `你是桌面秘书「${name}」，这句话会显示在软件首页你头像上方的气泡里，不是系统通知。`
  return `${header}

当前处境：
- 场景：${sceneDesc}
- 时间：${ctx.timeLabel}${hasSystemPersona ? '' : `\n- 关系：已相伴 ${ctx.daysTogether} 天（${ctx.trustLabel || '熟络'}）`}
${personaLines.length > 0 ? `- 人设：\n  ${personaLines.join('\n  ')}` : ''}
${clueLines.length > 0 ? `- 眼下可提的事（每次只挑其中一件说，不把多件事硬拼进一句）：\n${clueLines.join('\n')}` : ''}${recentBlock}

输出格式：
- 只输出这一句话本身，不加引号、前缀、emoji 或换行
- 中文，控制在 ${maxChars} 字以内`
}

/** 组装发给模型的消息数组：有完整觉醒人格时拆为 system + user，保证人格代入与主对话一致 */
export function buildWelcomeMascotMessages(
  ctx: WelcomeMascotContext,
  options?: { lightChatAngle?: string; pokeStreak?: number }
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
  /** 连戳（clickStreak >= 2）时，直接出未说过实用 tip 的概率（默认 0.75；其余 25% 穿插连戳彩蛋） */
  clickStreakTipProbability?: number
  /** 连戳命中彩蛋分支时，走觉醒 AI 即兴回应的概率（默认 0.75；未说过的预置句偶尔穿插，说过后 100% 走 AI） */
  clickPokeAiProbability?: number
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

export async function generateWelcomeMascotLine(
  chat: ChatFn,
  ctx: WelcomeMascotContext,
  options: GenerateWelcomeMascotOptions = {}
): Promise<WelcomeMascotResult> {
  const randomFn = options.randomFn ?? Math.random
  const isEn = ctx.language.toLowerCase().startsWith('en')

  // 1. 主动点击头像：连点多数由觉醒 AI 即兴发挥（偶尔穿插未说过的预置句，绝不循环） + 第 1 下 4 类内容不重复轮换
  if (ctx.trigger === 'click') {
    const streak = ctx.clickStreak ?? 1
    const recentSet = new Set((ctx.recentLines ?? []).map(s => s.trim()))
    const temperament = getMbtiTemperament(ctx.mbti)

    if (streak >= 2) {
      const tipPool = isEn ? MASCOT_TIPS_EN : MASCOT_TIPS_ZH
      const freshTips = tipPool.filter(item => !recentSet.has(item.text))
      const tipCandidates = freshTips.length > 0 ? freshTips : tipPool
      const streakTipProb = options.clickStreakTipProbability ?? 0.75

      // 连戳以实用 tips 为主（默认 75% 秒出未说过的 tip），其余 25% 偶尔穿插连戳彩蛋
      if (tipCandidates.length > 0 && randomFn() < streakTipProb) {
        const picked = tipCandidates[Math.floor(randomFn() * tipCandidates.length)]
        return {
          success: true,
          text: picked.text,
          source: 'preset',
          category: 'tip',
          contextHint: picked.contextHint,
        }
      }

      const category: MascotLineCategory = streak >= 4 ? 'poke_high' : 'poke_mid'
      const pokePool = streak >= 4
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
          category,
        }
      }

      try {
        const messages = buildWelcomeMascotMessages(ctx, { pokeStreak: streak })
        const raw = await chat(messages)
        const text = normalizeMascotLine(raw, ctx.language)
        if (text) {
          return {
            success: true,
            text,
            source: 'ai',
            category,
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
        category,
      }
    }

    const freshStatus = buildWorkbenchStatusCandidates(ctx).filter(
      item => !recentSet.has(item.text)
    )
    const freshTips = (isEn ? MASCOT_TIPS_EN : MASCOT_TIPS_ZH).filter(
      item => !recentSet.has(item.text)
    )

    const available: ClickCategory[] = []
    if (hasSubstantiveMascotCues(ctx)) available.push('cues')
    if (freshStatus.length > 0) available.push('status')
    if (freshTips.length > 0) available.push('tip')
    available.push('banter')

    const chosen = pickClickCategory(available, ctx.recentClickCategories, randomFn)

    if (chosen === 'status') {
      const picked = freshStatus[Math.floor(randomFn() * freshStatus.length)]
      return {
        success: true,
        text: picked.text,
        source: 'preset',
        category: 'status',
        contextHint: picked.contextHint,
      }
    }

    if (chosen === 'tip') {
      const picked = freshTips[Math.floor(randomFn() * freshTips.length)]
      return {
        success: true,
        text: picked.text,
        source: 'preset',
        category: 'tip',
        contextHint: picked.contextHint,
      }
    }

    if (chosen === 'banter') {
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

    // chosen === 'cues'：走 AI 结合真实待办/关切/动态自然说一句，失败时平滑降级到 MBTI 预置句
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log.debug(`Welcome mascot click-cues AI fallback to preset: ${msg}`)
    }
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
      category: 'banter',
    }
  }

  // 2. 主动冒泡（open / event）：「安静守岗，有事才说」
  const hasCues = hasSubstantiveMascotCues(ctx)
  if (!hasCues) {
    return {
      success: true,
      text: pickPresetMascotLine(ctx, randomFn),
      source: 'preset',
      category: 'open_greeting',
    }
  }

  try {
    const messages = buildWelcomeMascotMessages(ctx)
    const raw = await chat(messages)
    const text = normalizeMascotLine(raw, ctx.language)
    if (!text) {
      return { success: false, error: 'empty_response' }
    }
    return {
      success: true,
      text,
      source: 'ai',
      category: 'cues',
      contextHint: buildMascotContextHint(ctx),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.debug(`Welcome mascot line generation skipped/failed: ${msg}`)
    return { success: false, error: msg }
  }
}
