// ⚠️ 必须是第一个 import：在任何 service 实例化之前完成 userData 目录重定向
import { runStartupMigrationIfNeeded, runStartupRestoreIfNeeded, getDataDirInfo, requestDataDirMigration, requestDataDirReset, requestFullRestore, isTargetNonEmpty } from './utils/bootstrap'
import { getReviewLane } from './utils/review-lane'
import { exportUserData, CopyCanceledError, validateBackupArchive } from './utils/data-backup'
import { app, BrowserWindow, ipcMain, shell, dialog, session, Tray, Menu, nativeImage, nativeTheme, powerMonitor, clipboard, protocol, net, ClipboardItem } from 'electron'
import { writeImageBufferToClipboard } from './utils/clipboard-image'
import { autoUpdater } from 'electron-updater'
import type { GenericServerOptions, GithubOptions } from 'builder-util-runtime'
import path, { join } from 'path'
import * as fs from 'fs'
import * as os from 'os'
import { pathToFileURL } from 'url'
import { getDefaultShell } from './utils/platform'
import { requestLocalNetworkAccess } from './utils/local-network-permission'
import { isAbortError } from './utils/abort'
import { createTerminalDataCoalescer } from './utils/terminal-data-coalescer'
import type { AttachmentInfo, DocumentParseProgress, UiThemeMode, UiThemeName, WebSearchSettings, IMProcessMode, SayResult, TerminalType, QuitConfirmCounts } from '@shared/types'
import { clampUiZoomFactor, isApprovalMode, stepUiZoomFactor, UI_ZOOM_DEFAULT } from '@shared/types'
import { imApprovalFromStored, persistSharedApproval, storedFromImApproval } from './services/im/approval'
import { getAppTitle as buildAppTitle, getBrandName } from '@shared/brand'
import { oemResolved } from '@shared/oem-resolve'
import { isOemFeatureEnabled } from '@shared/oem-features'
import { startCrashReporter, initCrashDiagnostics, recordMainProcessError, getCrashRecorder, markCleanExit } from './services/diagnostics/collector'
import { getDiagnosticsService } from './services/diagnostics/diagnostics.service'
import { FeedbackService } from './services/feedback/feedback.service'
import { CrashNotifier } from './services/diagnostics/notifier'
import { trustSystemCertificates } from './utils/system-ca'
import { shouldStayInApp } from './utils/in-app-navigation'
import { QuitCoordinator } from './utils/quit-coordinator'

const systemCaNote = trustSystemCertificates()

/** 开发服务器和本地文件留在窗口里，其余地址改到系统浏览器，不在这个窗口里打开。 */
function keepNavigationInApp(contents: BrowserWindow['webContents']): void {
  contents.on('will-navigate', (event, url) => {
    if (shouldStayInApp(url, process.env.VITE_DEV_SERVER_URL)) return
    event.preventDefault()
    shell.openExternal(url)
  })
}

/**
 * 展开路径开头的 `~` 为用户 home 目录。支持 `~`、`~/...`、`~\...`（兼容 Windows）。
 * 用于 shell.openPath / shell.showItemInFolder 等 Electron API（它们不支持 `~`）。
 */
function expandTildePath(p: string): string {
  if (!p) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2))
  }
  return p
}

/**
 * 反转义 Unix shell 路径转义字符：`\<space>` / `\(` / `\)` 等 → 真实字符。
 * Agent 工具卡片显示 shell 命令时会出现 `Application\ Support` 这种形式，
 * 经前端文件路径正则识别为整段链接后，路径会带 `\<char>` 转义，必须反转义后才能 openPath。
 * Windows 上 `\` 是路径分隔符，不应反转义。
 */
function unescapeShellPath(p: string): string {
  if (process.platform === 'win32') return p
  // shell 元字符（GNU bash 的可转义字符集合的常用子集）
  return p.replace(/\\([ \t!"#$&'()*,;<=>?@[\]^`{|}])/g, '$1')
}

/** 组合：先 expand `~`，再 unescape shell 转义。所有打开本地路径的 IPC 都该走这条 */
function resolveOpenablePath(p: string): string {
  return unescapeShellPath(expandTildePath(p))
}

// 崩溃转储要尽早开（启动早期的原生崩溃也要留下现场），且必须在 bootstrap 完成
// userData 重定向之后（否则转储落到旧数据目录）。崩溃记录另在单实例锁之后启动。
startCrashReporter()

// 开发模式下禁用硬件加速，避免热重载时 GPU 进程崩溃
// 这个调用必须在 app.whenReady() 之前
if (!app.isPackaged) {
  app.disableHardwareAcceleration()
}

// 合并注册全部特权 scheme：Electron 要求 registerSchemesAsPrivileged 在 app.whenReady() 前且仅调用一次
// （重复调用会覆盖前一次注册，导致 sft-local:// 失去 supportFetchAPI / corsEnabled 能力）
protocol.registerSchemesAsPrivileged([
  { scheme: 'sft-local', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ARTIFACT_PREVIEW_CUSTOM_SCHEME,
])

// 注册自定义协议，让系统将 sailfish:// 链接路由到本应用
// 开发模式需要传入 Electron 可执行文件路径
const APP_PROTOCOL = oemResolved.identity.protocol
if (!app.isPackaged) {
  app.setAsDefaultProtocolClient(APP_PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
} else {
  app.setAsDefaultProtocolClient(APP_PROTOCOL)
}

// 单实例锁：仅打包后启用，防止用户从 Spotlight/Launchpad 重复启动
// 开发/构建时不启用，以便 dev 与 build 可同时运行
const useSingleInstanceLock = app.isPackaged
const gotTheLock = useSingleInstanceLock ? app.requestSingleInstanceLock() : true
if (!gotTheLock) {
  app.quit()
}

// 崩溃记录必须等拿到单实例锁之后：重复启动时第二个实例马上就退出，若让它也走一遍
// 启动/退出标记，就会把正在运行实例的「运行中」标记误读成上次崩溃，还会抹平真实的
// 连续崩溃计数——统计从根上失真
if (gotTheLock) {
  initCrashDiagnostics()
}

registerGracefulShutdownSignals()
registerDevHotReloadGracefulShutdown()

// 深链 URL 队列：窗口未就绪时暂存，加载完成后依次发送
const pendingDeepLinkUrls: string[] = []

// macOS: open-url 可能在 app.ready 之前触发，需尽早注册
app.on('open-url', (event, url) => {
  event.preventDefault()
  if (mainWindow && !mainWindow.isDestroyed()) {
    handleDeepLink(url)
  } else {
    pendingDeepLinkUrls.push(url)
  }
})

const MAX_DEEP_LINK_TASK_LENGTH = 5000

/**
 * 解析 sailfish:// 深链 URL
 * 格式：sailfish://run?task=xxx
 */
function parseDeepLinkUrl(url: string): { action: string; task?: string; skillId?: string } | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== `${APP_PROTOCOL}:`) return null
    const action = parsed.hostname || parsed.pathname.replace(/^\/+/, '')
    if (action === 'run') {
      const task = parsed.searchParams.get('task')
      if (task && task.length <= MAX_DEEP_LINK_TASK_LENGTH) {
        return { action: 'run', task }
      }
    }
    if (action === 'install-skill') {
      const skillId = parsed.searchParams.get('id')
      if (skillId && skillId.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(skillId)) {
        return { action: 'install-skill', skillId }
      }
    }
    return { action }
  } catch (e) {
    log.warn('DeepLink: Failed to parse URL:', url, e)
    return null
  }
}

/**
 * 处理深链 URL：解析后发送给渲染进程执行
 */
function handleDeepLink(url: string) {
  log.info('DeepLink: Handling URL:', url.substring(0, 100))
  const parsed = parseDeepLinkUrl(url)
  if (!parsed) return

  const windowReady = mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isLoading()

  if (parsed.action === 'run' && parsed.task) {
    if (windowReady) {
      showMainWindow()
      mainWindow!.webContents.send('app:run-task', parsed.task)
    } else {
      pendingDeepLinkUrls.push(url)
    }
  } else if (parsed.action === 'install-skill' && parsed.skillId) {
    if (windowReady) {
      showMainWindow()
      mainWindow!.webContents.send('app:install-skill', parsed.skillId)
    } else {
      pendingDeepLinkUrls.push(url)
    }
  }
}

// 启动耗时基线：进程刚启动时记录，后续各阶段日志均以此为参考
// 用于在低配机器（特别是 Windows）上诊断启动慢的具体阶段
const APP_START_TIME = Date.now()

// 读取 package.json 获取版本号（开发模式下 app.getVersion() 返回 Electron 版本）
const packageJson = JSON.parse(fs.readFileSync(join(__dirname, '../package.json'), 'utf-8'))
const APP_VERSION = packageJson.version

// Steam 构建标识：主进程直接读环境变量，dev/build 均可靠
const IS_STEAM_BUILD = process.env.VITE_STEAM_BUILD === 'true'

/** 根据语言获取应用标题（Steam 版使用不同品牌名） */
function getAppTitle(language?: string): string {
  const lang = language || configService?.getLanguage() || 'zh-CN'
  return buildAppTitle(lang, APP_VERSION, IS_STEAM_BUILD)
}

/** 应用短名称（无版本号，用于通知标题等） */
function getAppName(language?: string): string {
  const lang = language || configService?.getLanguage() || 'zh-CN'
  if (IS_STEAM_BUILD) {
    return lang.startsWith('zh') ? '旗鱼终端' : 'SFTerm'
  }
  return getBrandName(lang)
}

/**
 * 修复 macOS/Linux GUI 应用的 PATH 环境变量问题
 * 当应用作为 GUI 应用启动时（双击 .app 或从 Dock/Spotlight 启动），
 * 不会加载用户的 shell 配置文件，导致 PATH 缺少开发工具路径
 * 
 * 优化策略：
 * 1. 立即添加常见路径（不阻塞启动）
 * 2. 异步获取完整 PATH（后台执行）
 * 3. 创建终端时等待 PATH 就绪
 */

// PATH 加载状态
let pathReady = false
let pathReadyResolve: (() => void) | null = null
const pathReadyPromise = new Promise<void>(resolve => {
  pathReadyResolve = resolve
})

/**
 * 立即添加常见的开发工具路径（同步，不阻塞）
 */
function addCommonPaths(): void {
  if (process.platform === 'win32') {
    pathReady = true
    pathReadyResolve?.()
    return
  }

  const homeDir = process.env.HOME || ''
  const commonPaths = [
    '/opt/homebrew/bin',                       // Homebrew (Apple Silicon)
    '/opt/homebrew/sbin',
    '/usr/local/bin',                          // Homebrew (Intel)
    '/usr/local/sbin',
    `${homeDir}/.local/bin`,                   // pipx, poetry 等
    `${homeDir}/.volta/bin`,                   // Volta
    `${homeDir}/.cargo/bin`,                   // Rust/Cargo
    '/usr/local/go/bin',                       // Go
    `${homeDir}/go/bin`,                       // Go workspace
  ]
  
  // 快速添加存在的路径（同步检查，但很快）
  const existingPaths = commonPaths.filter(p => {
    try {
      return fs.existsSync(p)
    } catch {
      return false
    }
  })
  
  if (existingPaths.length > 0) {
    const currentPaths = (process.env.PATH || '').split(':')
    const allPaths = Array.from(new Set([...existingPaths, ...currentPaths]))
    process.env.PATH = allPaths.join(':')
  }
}

/**
 * 异步获取用户 login shell 的完整环境变量
 * 
 * Electron 从 Finder/Dock 启动时 process.env 不含 shell 配置文件中的变量，
 * 通过启动一个 login interactive shell 执行 env 命令来捕获完整环境。
 */
async function fixShellEnvAsync(): Promise<void> {
  if (process.platform === 'win32') {
    pathReady = true
    pathReadyResolve?.()
    return
  }

  try {
    const { exec } = await import('child_process')
    const { promisify } = await import('util')
    const execAsync = promisify(exec)
    
    const userShell = process.env.SHELL || '/bin/zsh'
    const marker = `__SAILFISH_ENV_${Date.now()}__`
    
    // -l -i: login + interactive, 确保 .zprofile 和 .zshrc 都被 source
    const { stdout } = await execAsync(
      `${userShell} -l -i -c 'echo ${marker}START; env; echo ${marker}END'`,
      { timeout: 5000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, HOME: process.env.HOME } }
    )
    
    const startTag = `${marker}START\n`
    const endTag = `\n${marker}END`
    const startIdx = stdout.indexOf(startTag)
    const endIdx = stdout.lastIndexOf(endTag)
    
    if (startIdx >= 0 && endIdx > startIdx) {
      const envSection = stdout.substring(startIdx + startTag.length, endIdx)
      const skipKeys = new Set([
        '_', 'SHLVL', 'PWD', 'OLDPWD',
        'TERM_SESSION_ID', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
      ])
      let count = 0
      for (const line of envSection.split('\n')) {
        const eqIdx = line.indexOf('=')
        if (eqIdx <= 0) continue
        const key = line.substring(0, eqIdx)
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || skipKeys.has(key)) continue
        const value = line.substring(eqIdx + 1)
        if (process.env[key] !== value) {
          process.env[key] = value
          count++
        }
      }
      log.info(`fixShellEnv: merged ${count} env vars from login shell`)
    } else {
      log.warn('fixShellEnv: markers not found, falling back to PATH-only')
      await fixPathOnly(execAsync, userShell)
    }
  } catch (error) {
    log.warn('fixShellEnv: failed, falling back to PATH-only:', error)
    await fixPathFallback()
  } finally {
    pathReady = true
    pathReadyResolve?.()
    mainWindow?.webContents.send('path:ready')
  }
}

async function fixPathOnly(
  execAsync: (cmd: string, opts?: object) => Promise<{ stdout: string }>,
  userShell: string
): Promise<void> {
  try {
    const { stdout } = await execAsync(`${userShell} -l -c 'echo -n $PATH'`, {
      timeout: 3000,
      env: { ...process.env, HOME: process.env.HOME }
    })
    const shellPath = stdout.trim()
    if (shellPath && shellPath !== process.env.PATH) {
      const currentPaths = (process.env.PATH || '').split(':')
      const shellPaths = shellPath.split(':')
      process.env.PATH = Array.from(new Set([...shellPaths, ...currentPaths])).join(':')
    }
  } catch {
    await fixPathFallback()
  }
}

async function fixPathFallback(): Promise<void> {
  try {
    const homeDir = process.env.HOME || ''
    const nvmBase = `${homeDir}/.nvm/versions/node`
    if (fs.existsSync(nvmBase)) {
      const versions = fs.readdirSync(nvmBase)
      const nvmPaths = versions
        .map(v => `${nvmBase}/${v}/bin`)
        .filter(p => fs.existsSync(p))
      if (nvmPaths.length > 0) {
        const currentPaths = (process.env.PATH || '').split(':')
        process.env.PATH = Array.from(new Set([...nvmPaths, ...currentPaths])).join(':')
      }
    }
  } catch {
    // ignore
  }
}

/**
 * 等待 PATH 就绪
 */
async function waitForPath(): Promise<void> {
  if (pathReady) return
  await pathReadyPromise
}

/**
 * 检查 PATH 是否就绪
 */
function isPathReady(): boolean {
  return pathReady
}

// 立即添加常见路径（不阻塞）
addCommonPaths()

// 异步获取 shell 完整环境变量（后台执行）
fixShellEnvAsync()
import { AiService, resolveAiProfile } from './services/ai.service'
import { resolveRequestBudget } from './services/ai-request-budget'
import { ConfigService, McpServerConfig, setConfigServiceInstance, DEFAULT_KEYBOARD_SHORTCUTS, type KeyboardShortcuts } from './services/config.service'
import { initLogging, isLogLevel, setLogLevel as setBackendLogLevel, getLogDir, createLogger } from './utils/logger'
import { serializeAgentStepForIpc } from './utils/agent-step-ipc'
import { toSafeErrorMessage } from './utils/safe-error-message'
import { XshellImportService } from './services/xshell-import.service'
import type { AgentStep, AgentContext, AgentCallbacks, PendingUserHandoff } from './services/agent/types'
import type { PendingConfirmation, ExecutionMode } from './services/agent/types'
import type { OrchestratorConfig } from './services/agent/orchestrator-types'
import { HistoryService, AgentRecord } from './services/history.service'
import { HostProfileService, HostProfile } from './services/host-profile.service'
import type { UploadedFile, ParseOptions, ParsedDocument } from './services/document-parser.service'
import type { SftpConfig } from './services/sftp.service'
import { LocalFsService } from './services/local-fs.service'
import { ARTIFACT_PREVIEW_CUSTOM_SCHEME, initArtifactPreviewService } from './services/artifact-preview.service'
import { McpService } from './services/mcp.service'
import { McpAutoReconnectCoordinator } from './services/mcp-auto-reconnect'
import { classifyMcpConnectError } from './services/mcp-connect-error'
import { getUserSkillService, UserSkill } from './services/user-skill.service'
import { BuiltinSkillEnablement } from './services/agent/skills/enablement'
import { getSkillMarketService, type MarketSkill, type MarketSkillItem, type SkillOperationResult, type SkillRegistry, type SkillPreviewResult, type SkillSource } from './services/skill-market.service'
import { getKnowledgeService, KnowledgeService } from './services/knowledge'
import type { KnowledgeSettings, SearchOptions, AddDocumentOptions, ModelTier } from './services/knowledge/types'
import {
  decrypt
} from './services/knowledge/crypto'
import type { TerminalState, CommandExecution } from './services/terminal-state.service'
import type { TerminalAwareness } from './services/terminal-awareness'
import { initScreenContentService } from './services/screen-content.service'
import {
  initScreenshotCaptureService,
  isScreenshotCapturing,
  unregisterScreenshotGlobalShortcut,
  updateScreenshotGlobalShortcut,
} from './services/screenshot-capture.service'
import { initBrowserBridgeService, getBrowserBridgeService } from './services/browser-bridge/browser-bridge.service'
import {
  COMPUTER_USE_SKILL_ID,
  getCuaOverviewStatus,
  setCuaWorkMode,
  setCuaDisableThinking,
  setCuaShowSubtitle,
  setCuaShowThinkingSubtitle,
  setCuaBannerOpacity,
  getCuaBannerOpacity,
  installCuaDriver,
  installFromArchive as installCuaDriverFromArchive,
  uninstallCuaDriverAndStop,
  checkCuaPermissions,
  openCuaPermissionSettings,
  cuaMcpClient,
  cuaOverlayService,
} from './services/cua'
import type { BrowserBridgeBrowser } from '@shared/types/browser-bridge'
import { menuService } from './services/menu.service'
import { t, errMsg, setConfigService as setMainI18nConfig, updateLocale as updateMainI18nLocale } from './i18n/main-i18n'
import { attentionService } from './services/attention.service'
import { getAiDebugService } from './services/ai-debug.service'
import { getLlmBenchService } from './services/llm-bench'
import type { CreateTaskParams } from './services/scheduler.service'
import { getSchedulerStore } from './services/scheduler.store'
import type { SensorService } from './services/sensor'
import type { WatchService } from './services/watch/watch.service'
import type { SchedulerService } from './services/scheduler.service'
import { getBondService } from './services/bond.service'
import { splitPaneBridge } from './services/split-pane-bridge.service'
import { workbenchBridge } from './services/workbench-bridge.service'
import type { CreateWatchParams } from './services/watch/types'
import type { WebChatService } from './services/web-chat.service'
import { getMigrationRunner } from './migrations'
import { runTodoMdAgentMigrationIfNeeded } from './services/agent/skills/todo/migrate-legacy'
import { runContactsMdAgentMigrationIfNeeded } from './services/agent/skills/contact/migrate-legacy'
import { runMcpWhenToUseNoticeIfNeeded } from './services/agent/mcp-when-to-use-notice'
import {
  addTodoSource,
  appendTodoJournal,
  updateTodoJournal,
  removeTodoJournal,
  completeTodo,
  countOverdueTodos,
  createTodo,
  deleteTodo,
  listTodos,
  updateTodo,
  type TodoCreateInput,
  type TodoJournalInput,
  type TodoListFilter,
  type TodoSourceInput,
  type TodoUpdatePatch,
} from './services/agent/skills/todo/api'
import { onTodoStoreChanged } from './services/agent/skills/todo/store'
import { onContactStoreChanged } from './services/agent/skills/contact/store'
import { getContactBook } from './services/agent/skills/contact/contact-book'
import type { ContactAddOptions, ContactCreateInput, ContactUpdatePatch } from '@shared/types'
import type { GatewayConfig } from './services/gateway.service'
import type { GatewayService } from './services/gateway.service'
import { generateGatewayToken } from './services/gateway-token'
import { BastionService } from './services/bastion.service'
import type { IMService } from './services/im/im.service'
import type { DingTalkConfig, FeishuConfig, SlackConfig, TelegramConfig, WeComConfig, IMPlatform } from './services/im/types'
import { getWorkspacePath, ensureAgentWorkspaceDirs, cleanupScratch } from './services/agent/tools/file'
import { deletePastedImage, savePastedImage } from './services/agent/pasted-image'
import { initUserDataGuard } from './services/agent/command-audit/userdata-guard'
import { getContextKnowledgeService } from './services/knowledge/context-knowledge'
import {
  DEFAULT_CONTEXT_KNOWLEDGE_MAX_CHARS,
  MAX_CONTEXT_KNOWLEDGE_MAX_CHARS,
  MIN_CONTEXT_KNOWLEDGE_MAX_CHARS,
} from './services/knowledge/context-knowledge-budget'
import {
  ensureAgentRuntime,
  getAgentRuntimeOrNull,
  disposeAgentRuntimeIfLoaded,
  registerSftpWindowGetter,
  ensureSftpProgressBridge,
  setTerminalEventSender,
  type AgentRuntimeDeps,
} from './services/startup-registry'
import {
  getEmailCredential, setEmailCredential, deleteEmailCredential,
  getCalendarCredential, setCalendarCredential, deleteCalendarCredential,
  setSkillEnv, deleteSkillEnv, listSkillEnvNames,
  getDefaultCredentialService
} from './services/credential.service'
import { getServerConfig, closeSession as closeEmailSession } from './services/agent/skills/email/session'
import { setEmailAccounts } from './services/agent/skills/email/executor'
import { closeSession as closeCalendarSession } from './services/agent/skills/calendar/session'
import { setCalendarAccounts } from './services/agent/skills/calendar/executor'
import { getCalendarService } from './services/agent/skills/calendar/service'
import type {
  CalendarCreateEventInput,
  CalendarDeleteEventInput,
  CalendarListEventsParams,
  CalendarUpdateEventInput,
  TodoScheduledJournalPatch,
} from '@sailfish/shared-types'
import { buildPersonaSystemPrompt, readIdentityFile, readSoulFile, readHeartbeatFile, getMbtiStylePrompt } from './services/agent/prompt-builder'
import { getEventBus } from './services/sensor/event-bus'
import { randomUUID } from 'crypto'
import { COMPANION_AGENT_KEY } from '@shared/types'
import { appendProactiveContext } from './services/agent/proactive-store'
import {
  buildMascotCueCandidates,
  formatAppUpdateForMascot,
  formatSensorEventForMascot,
  formatTimeLabel,
  formatTrustLabel,
  generateWelcomeMascotLine,
  getTimePeriod,
  makeSensorEventKey,
  markSpotlightTipShown,
  pickActiveVersionSpotlightTips,
  pickRecentSensorEventItemForMascot,
  pickRecentWatchFailures,
  pickWeightedMascotCue,
  reconcileMascotVersionState,
  type ClickCategory,
  type MascotCueItem,
  type MascotVersionState,
  type MascotWatchFailure,
  type WelcomeMascotTrigger,
} from './services/welcome-mascot-bubble'
import { startFeishuOAuth, revokeFeishuOAuth, getFeishuOAuthStatus } from './services/agent/skills/feishu/oauth'

// 禁用 GPU 加速可能导致的问题（可选）
// app.disableHardwareAcceleration()

// 禁用开发模式下的安全警告（CSP unsafe-eval 是 Vite 热更新所需）
// 打包后的生产版本不会有这个警告
if (process.env.VITE_DEV_SERVER_URL) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true'
}

// 捕获未处理的异常，防止 EPIPE 等错误导致崩溃
process.on('uncaughtException', (error) => {
  // 忽略 EPIPE 错误（管道关闭时的正常错误）
  if (error.message?.includes('EPIPE') || error.message?.includes('read EPIPE')) {
    return
  }
  log.error('Uncaught exception:', error)
  // 兼记崩溃事件：只写日志无法统计，用户也交不出可归类的证据
  recordMainProcessError('main-uncaught', error.stack || error.message || String(error))
})

process.on('unhandledRejection', (reason) => {
  // 忽略 EPIPE 相关的 Promise 拒绝
  if (String(reason).includes('EPIPE')) {
    return
  }
  log.error('Unhandled rejection:', reason)
  recordMainProcessError('main-unhandled', String(reason))
})

const log = createLogger('Main')

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let fileManagerWindow: BrowserWindow | null = null  // 文件管理器独立窗口
let calendarWindow: BrowserWindow | null = null  // 日程与待办独立窗口
let calendarWindowInitialView: 'schedule' | 'todos' | null = null
let fileManagerParams: {  // 文件管理器窗口初始化参数
  sessionId?: string
  sftpConfig?: SftpConfig
  initialLocalPath?: string
  initialRemotePath?: string
} | null = null
let forceQuit = false  // 是否强制退出（跳过确认）
let isQuitting = false  // 是否正在退出应用（Cmd+Q 触发，区分于 Cmd+W 关闭窗口）

// macOS ⌘Q 防误触：无终端时首次按下展示提示，2 秒内再次按下才真正退出
let quitConfirmTimer: ReturnType<typeof setTimeout> | null = null
// 是否需要防误触（仅 Cmd+Q 首次按下，托盘/Dock 退出不需要）
let quitNeedsAntiMistouch = false

function sendQuitToast(show: boolean): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('quit:toast', { show })
    }
  } catch { /* ignore */ }
}

/** 请求渲染进程返回终端数量，并启动超时兜底 */
function requestTerminalCountForQuit(): void {
  try {
    beginQuitTerminalCountRequest()
    mainWindow?.webContents.send('window:requestTerminalCount')
  } catch (e) {
    clearQuitTerminalCountWatchdog()
    forceQuit = true
    app.quit()
  }
}

function handleQuitAttempt(): void {
  // 已进入退出流程（终端计数/对话框期间），忽略后续按键
  if (isQuitting) return

  if (quitConfirmTimer) {
    // 防误触二次确认：2 秒内再次按下，直接退出
    clearTimeout(quitConfirmTimer)
    quitConfirmTimer = null
    sendQuitToast(false)
    forceQuit = true
    app.quit()
    return
  }

  // 首次按下：直接检测终端数量
  isQuitting = true
  quitNeedsAntiMistouch = true
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (process.platform === 'darwin') app.dock?.show()
    mainWindow.show()
  }
  requestTerminalCountForQuit()
}

// Cmd+Q 退出确认：若渲染进程未及时回复终端数量，避免主窗口 close 永久被 preventDefault 卡住
let quitTerminalCountTimer: ReturnType<typeof setTimeout> | null = null
let quitTerminalCountHandled = false

// ==================== 核心服务（启动期同步加载，无重型原生模块） ====================

const configService = new ConfigService()
setConfigServiceInstance(configService)

function readUiZoomFactor(): number {
  return clampUiZoomFactor(configService.get('uiZoomFactor'))
}

function applyUiZoomToAllWindows(factor: number): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.setZoomFactor(factor)
    } catch {
      /* 窗口尚未就绪 */
    }
  }
}

function broadcastUiZoomChanged(factor: number): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('ui-zoom:changed', factor)
    }
  }
}

function commitUiZoomFactor(factor: number): number {
  const next = clampUiZoomFactor(factor)
  if (configService.get('uiZoomFactor') !== next) {
    configService.set('uiZoomFactor', next)
  }
  applyUiZoomToAllWindows(next)
  broadcastUiZoomChanged(next)
  return next
}

function handleUiZoomAction(action: 'in' | 'out' | 'reset'): void {
  if (action === 'reset') {
    commitUiZoomFactor(UI_ZOOM_DEFAULT)
    return
  }
  commitUiZoomFactor(stepUiZoomFactor(readUiZoomFactor(), action === 'in' ? 1 : -1))
}

function attachUiZoom(win: BrowserWindow): void {
  const apply = () => {
    try {
      win.webContents.setZoomFactor(readUiZoomFactor())
    } catch {
      /* 窗口尚未就绪 */
    }
  }
  win.webContents.on('did-finish-load', apply)
  apply()
}

const aiService = new AiService(configService)
getLlmBenchService().setDependencies({ ai: aiService, config: configService })
// 指定 AI 配置失效并回退时，通知所有窗口弹 toast（Agent 步骤流另有订阅）
aiService.onProfileFallback((notice) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('ai:profile-fallback', notice)
    }
  }
})
setMainI18nConfig(configService)
initLogging(configService.getLogLevel())
log[systemCaNote.level](systemCaNote.message)

// 崩溃提示：崩溃后主动找用户，而不是等他翻设置页（没人会去点）
const crashNotifier = new CrashNotifier({
  isEnabled: () => configService.getCrashNotifyEnabled(),
  setEnabled: (enabled) => configService.setCrashNotifyEnabled(enabled),
  getSummaryText: () => getDiagnosticsService().getCrashSummaryText(),
})
crashNotifier.start()

let postStartupDiagnosticsDone = false
/** 首屏之后的诊断收尾。都排在界面出来以后，不与首屏抢资源 */
function runPostStartupDiagnostics(): void {
  if (postStartupDiagnosticsDone) return
  postStartupDiagnosticsDone = true

  // 崩溃转储只增不减会占满磁盘，反倒加剧「崩溃体验」
  setTimeout(() => {
    void getDiagnosticsService().pruneOldDumps()
  }, 10000)

  // 上次崩溃只能等界面出来后补报——崩的那一刻主进程已经死了，什么也弹不出来。
  // 再延后几秒，别让用户刚进来就被弹窗糊脸
  const verdict = getCrashRecorder()?.getSummary()
  if (!verdict?.lastExitWasCrash) return
  setTimeout(() => {
    void crashNotifier.notifyPreviousCrash(verdict)
  }, 4000)
}
// Early phase migrations（仅需 ConfigService）
getMigrationRunner().run('early', {
  configService,
  userDataPath: app.getPath('userData'),
}).catch(err => log.error('Early migration failed:', err))

const xshellImportService = new XshellImportService()
const hostProfileService = new HostProfileService()
const mcpService = new McpService()
const mcpAutoReconnect = new McpAutoReconnectCoordinator({
  getEnabledServers: () => configService.getEnabledMcpServers(),
  getServerStatuses: () => mcpService.getServerStatuses(),
  isConnected: (serverId) => mcpService.isConnected(serverId),
  connectSilent: (server) => mcpService.ensureConnected(server, { interactiveAuth: false }),
  isOnline: () => net.isOnline(),
  onRecovered: (recovered) => {
    mainWindow?.webContents.send('mcp:autoRecovered', recovered)
  },
})
const historyService = new HistoryService()
const localFsService = new LocalFsService()

// 插件系统（配置读取，loadAll 仍在 backend init）
import { createPluginRegistry } from './services/plugin/registry'
import { PluginRuntimeSync } from './services/plugin/runtime-sync'
const pluginRegistry = createPluginRegistry({
  enabled: configService.get('pluginsEnabled'),
  allow: configService.get('pluginsAllow'),
  deny: configService.get('pluginsDeny'),
  loadPaths: configService.get('pluginsLoadPaths'),
  entries: configService.get('pluginsEntries'),
  userDataPath: app.getPath('userData')
})

// 插件注册物到外部服务（Ai/Gateway/TTS/IM）的装配与撤销。
// registry 不直接依赖这些服务（装配方向归 main.ts），这里注入真实实现。
let ttsModulePromise: Promise<typeof import('./services/tts')> | null = null
function loadTts(): Promise<typeof import('./services/tts')> {
  if (!ttsModulePromise) ttsModulePromise = import('./services/tts')
  return ttsModulePromise
}

const pluginRuntimeSync = new PluginRuntimeSync({
  setPluginProviders: (providers) => aiService.setPluginProviders(providers),
  registerPluginRoutes: async (routes) => {
    if (gatewayService) {
      gatewayService.registerPluginRoutes(routes)
    } else if (routes.length > 0) {
      // 与安装路径旧行为一致：有路由要装配且 Gateway 尚未创建时才拉起远程栈
      const { gateway } = await ensureRemoteSessionStack()
      gateway.registerPluginRoutes(routes)
    }
  },
  registerTtsProvider: async (provider) => {
    ;(await loadTts()).registerProvider(provider)
  },
  removeTtsProvider: async (id) => {
    ;(await loadTts()).removeProvider(id)
  },
  isBuiltinTtsProvider: async (id) => {
    return (await loadTts()).isBuiltinProvider(id)
  },
  registerImAdapter: (adapter) => {
    // IM 服务未初始化时返回 false：不纳入跟踪，后续 enable 同步会重新装配
    if (!imService) return false
    return imService.registerAdapter(adapter)
  },
  unregisterImAdapter: async (adapter) => {
    // 与注册侧对称：IM 服务未初始化时 adapter 从未真正注册过，直接跳过，
    // 不能为了撤销去拉起整个远程栈（尤其退出路径）
    if (!imService) return
    await imService.unregisterAdapter(adapter)
  },
  getChannelConfig: (channelId) => {
    return configService.get('pluginsEntries')?.[channelId]?.config || {}
  }
})

/**
 * 把插件 registry 当前快照同步到各外部服务。
 * enable/disable/install/uninstall 后都必须调用：空快照同样同步，
 * 否则禁用最后一个插件时服务里的旧快照不会被清空。
 * 返回失败段列表（空数组 = 全部成功），段落失败的明细已由 sync 内部记录日志。
 */
async function syncPluginRuntimeServices(context?: string): Promise<string[]> {
  try {
    return await pluginRuntimeSync.sync(pluginRegistry, context)
  } catch (e) {
    log.error('插件运行时同步失败:', e)
    return ['sync-error']
  }
}

const bondService = getBondService()

// Agent / 终端 / SSH / SFTP：首次 IPC 或 backend init 时 lazy load（见 startup-registry.ts）
function agentRuntimeDeps(): AgentRuntimeDeps {
  return {
    aiService,
    hostProfileService,
    mcpService,
    configService,
    historyService,
    pluginRegistry,
    appStartTime: APP_START_TIME,
    uiCallbacksFor: (agentKey) =>
      mainWindow && !mainWindow.isDestroyed()
        ? createRendererAgentCallbacks(mainWindow.webContents, agentKey)
        : undefined,
  }
}

/** 懒加载 Agent + 终端运行时（node-pty / ssh2） */
const rt = () => ensureAgentRuntime(agentRuntimeDeps())

let skillsChangedWired = false
async function ensureSkillsChangedBridge(): Promise<void> {
  if (skillsChangedWired) return
  skillsChangedWired = true
  const { agentService } = await rt()
  agentService.onSkillsChanged((agentKey, skills) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agent:skillsChanged', { agentId: agentKey, skills })
    }
  })
}

const imSvc = async () => (await ensureRemoteSessionStack()).im
const remoteWebChat = async () => (await ensureRemoteSessionStack()).webChat

async function sftpRt() {
  await ensureSftpProgressBridge(agentRuntimeDeps())
  return (await rt()).sftpService
}

async function docParser() {
  const { getDocumentParserService } = await import('./services/document-parser.service')
  return getDocumentParserService()
}

// 关切 / 传感器 / 调度：backend init 或首次 IPC 时加载
let schedulerService: SchedulerService | null = null
let sensorService: SensorService | null = null
let watchService: WatchService | null = null

async function ensureSchedulerService(): Promise<SchedulerService> {
  if (!schedulerService) {
    const { getSchedulerService } = await import('./services/scheduler.service')
    schedulerService = getSchedulerService()
  }
  return schedulerService
}

async function ensureSensorService(): Promise<SensorService> {
  if (!sensorService) {
    const { getSensorService } = await import('./services/sensor')
    sensorService = getSensorService()
  }
  return sensorService
}

async function ensureWatchService(): Promise<WatchService> {
  if (!watchService) {
    const { getWatchService } = await import('./services/watch/watch.service')
    watchService = getWatchService()
  }
  return watchService
}

// 远程会话 / Gateway / IM：backend init 或首次 IPC 时加载
let webChatService: WebChatService | null = null
let gatewayService: GatewayService | null = null
let imService: IMService | null = null

async function ensureRemoteSessionStack(): Promise<{
  webChat: WebChatService
  gateway: GatewayService
  im: IMService
}> {
  const { agentService, sftpService } = await rt()
  if (!webChatService) {
    const { getWebChatService } = await import('./services/web-chat.service')
    webChatService = getWebChatService()
    webChatService.setDependencies({
      agentService,
      configService,
      sftpService,
      mainWindow: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
    })
  }
  if (!gatewayService) {
    const { getGatewayService } = await import('./services/gateway.service')
    gatewayService = getGatewayService()
    gatewayService.setDependencies({
      webChatService,
      mainWindow: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
    })
  }
  if (!imService) {
    const { getIMService } = await import('./services/im/im.service')
    imService = getIMService()
    imService.setDependencies({
      agentService,
      mainWindow: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
    })
    const shared = imApprovalFromStored(
      configService.get('imExecutionMode'),
      configService.get('imAutoApprovalReview'),
    )
    const sharedStored = storedFromImApproval(shared)
    imService.setExecutionMode(sharedStored.executionMode)
    imService.setAutoApprovalReview(sharedStored.autoApprovalReview)
    const savedImProcessMode = configService.get('imProcessMode') as string | undefined
    if (savedImProcessMode && ['final', 'messages', 'all'].includes(savedImProcessMode)) {
      imService.setProcessMode(savedImProcessMode as IMProcessMode)
    } else {
      // 隐式迁移：旧 imSendProcessMessages=false → 'final'，旧 true 或未设置 → 'messages'
      const legacySendProcess = configService.get('imSendProcessMessages')
      const migrated: IMProcessMode = legacySendProcess === false ? 'final' : 'messages'
      imService.setProcessMode(migrated)
      configService.set('imProcessMode', migrated)
    }
    const savedImSendThinking = configService.get('imSendThinkingProcess')
    if (savedImSendThinking === true) {
      imService.setSendThinkingProcess(true)
    }
  }
  return { webChat: webChatService!, gateway: gatewayService!, im: imService! }
}

registerSftpWindowGetter(() => ({
  main: mainWindow && !mainWindow.isDestroyed() ? mainWindow : null,
  fileManager: fileManagerWindow && !fileManagerWindow.isDestroyed() ? fileManagerWindow : null,
}))

setTerminalEventSender({
  sendTerminalCwdChange: (event) => {
    mainWindow?.webContents.send('terminal:cwdChange', event)
  },
  sendCommandExecution: (event) => {
    mainWindow?.webContents.send('terminal:commandExecution', event)
  },
})

function clearQuitTerminalCountWatchdog(): void {
  if (quitTerminalCountTimer !== null) {
    clearTimeout(quitTerminalCountTimer)
    quitTerminalCountTimer = null
  }
}

function beginQuitTerminalCountRequest(): void {
  clearQuitTerminalCountWatchdog()
  quitTerminalCountHandled = false
  quitTerminalCountTimer = setTimeout(() => {
    quitTerminalCountTimer = null
    const loaded = getAgentRuntimeOrNull()
    const terminals = (loaded?.ptyService.getActiveInstanceCount() ?? 0)
      + (loaded?.sshService.getActiveInstanceCount() ?? 0)
    log.warn('[Quit] 渲染进程未及时返回数量，终端数用主进程会话数兜底:', terminals)
    void proceedQuitAfterCount({ terminals, runningTasks: 0 })
  }, 2500)
}

async function proceedQuitAfterCount(counts: QuitConfirmCounts): Promise<void> {
  if (quitTerminalCountHandled) {
    return
  }
  quitTerminalCountHandled = true
  clearQuitTerminalCountWatchdog()

  const messageBoxOptions = menuService.getQuitConfirmDialogOptions(counts)

  if (counts.terminals > 0 || counts.runningTasks > 0) {
    // 有终端没关或有任务在跑：弹确认对话框，用户确认后直接退出
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const result = parent
      ? await dialog.showMessageBox(parent, messageBoxOptions)
      : await dialog.showMessageBox(messageBoxOptions)

    if (result.response === 1) {
      forceQuit = true
      app.quit()
    } else {
      isQuitting = false
      quitNeedsAntiMistouch = false
    }
  } else if (quitNeedsAntiMistouch) {
    // 无终端无任务 + Cmd+Q 首次：进入防误触等待
    isQuitting = false
    quitNeedsAntiMistouch = false
    sendQuitToast(true)
    quitConfirmTimer = setTimeout(() => {
      quitConfirmTimer = null
      sendQuitToast(false)
    }, 2000)
  } else {
    // 无终端无任务 + 托盘/Dock 退出：直接退出
    forceQuit = true
    app.quit()
  }
}

// ==================== 首次启动引导向导延迟初始化 ====================
//
// 问题：Windows 首次启动时，Setup Wizard 出现后 ~500ms，initKnowledgeService()
// 开始加载 @lancedb/lancedb（Rust 编译的大型原生 .node 模块）。Windows Defender
// 等安全扫描在 LoadLibrary() 上同步阻塞 Node.js 主线程 5~30 秒，期间所有 IPC
// 消息无法处理，UI 完全卡死。
//
// 解决方案：首次启动（setupCompleted = false）时，把知识库和后端服务的重量级
// 初始化推迟到向导完成后再执行，向导期间主线程保持轻负载以保证 IPC 响应正常。
let resolveSetupDone: (() => void) | null = null
// 默认立即 resolve（非首次启动路径直接跳过等待）
let setupDonePromise: Promise<void> = Promise.resolve()

// 知识库服务（延迟初始化，需要其他服务已就绪）
let knowledgeService: KnowledgeService | null = null

// 知识库加载状态
let knowledgeReady = false
let knowledgeReadyResolve: (() => void) | null = null
const knowledgeReadyPromise = new Promise<void>(resolve => {
  knowledgeReadyResolve = resolve
})

function getKnowledge(): KnowledgeService {
  if (!knowledgeService) {
    knowledgeService = getKnowledgeService(configService, aiService, mcpService)
    if (!knowledgeService) {
      throw new Error('Failed to initialize KnowledgeService')
    }
  }
  return knowledgeService
}

/**
 * 等待知识库就绪
 */
async function waitForKnowledge(): Promise<void> {
  if (knowledgeReady) return
  await knowledgeReadyPromise
}

/**
 * 检查知识库是否就绪
 */
function isKnowledgeReady(): boolean {
  return knowledgeReady
}

// 在应用启动时初始化知识库服务（确保 Agent 可以访问）
async function initKnowledgeService(): Promise<void> {
  try {
    knowledgeService = getKnowledgeService(configService, aiService, mcpService)
    
    // 如果知识库已启用，初始化服务（加载向量数据）
    if (knowledgeService && knowledgeService.isEnabled()) {
      // 监听模型升级事件（维度变化导致索引重建）
      knowledgeService.once('indexCleared', ({ reason, oldDimensions, newDimensions }) => {
        log.info(`知识库模型升级: ${reason} (${oldDimensions} -> ${newDimensions})`)
      })

      // 监听重建开始事件（任何原因：模型升级/数据损坏/索引缺失等）
      // 这是前端进度条出现的统一入口——indexCleared 只覆盖维度变化一种情况，
      // 数据损坏/索引缺失场景此前没有触发 upgrading 导致用户感觉 UI 纯卡住。
      knowledgeService.on('rebuildStarted', (
        { total, libraryTotal, reason, cause }:
        { total: number; libraryTotal?: number; reason: string; cause?: 'dimension_mismatch' | 'data_corrupted' | 'missing' }
      ) => {
        log.info(`知识库开始重建: reason=${reason}, cause=${cause || 'missing'}, total=${total}, libraryTotal=${libraryTotal ?? 'n/a'}`)
        mainWindow?.webContents.send('knowledge:upgrading', {
          reason,
          cause: cause || 'missing',
          total,
          libraryTotal,
        })
      })

      // 监听重建进度（仅在升级时通知前端）
      knowledgeService.on('rebuildProgress', (progress: { current: number; total: number; filename: string }) => {
        mainWindow?.webContents.send('knowledge:rebuildProgress', progress)
      })

      // 监听增量修复进度
      knowledgeService.on('repairStarted', (data: { total: number }) => {
        mainWindow?.webContents.send('knowledge:repairStarted', data)
      })
      knowledgeService.on('repairProgress', (progress: { current: number; total: number; filename: string }) => {
        mainWindow?.webContents.send('knowledge:repairProgress', progress)
      })
      knowledgeService.on('repairCompleted', (data: { added: number; checked: number; durationMs: number }) => {
        mainWindow?.webContents.send('knowledge:repairCompleted', data)
      })

      // 监听备份进度（启动时自动备份 + 手动备份）
      knowledgeService.on('backupStarted', (data: { automatic: boolean }) => {
        mainWindow?.webContents.send('knowledge:backupStarted', data)
      })
      knowledgeService.on('backupCompleted', (data: { success: boolean; backupPath?: string; error?: string; skipped?: boolean }) => {
        mainWindow?.webContents.send('knowledge:backupCompleted', data)
      })

      // 监听恢复进度（恢复后会接着触发 initialize 的 rebuild/repair 进度）
      knowledgeService.on('restoreStarted', (data: { backupPath?: string }) => {
        mainWindow?.webContents.send('knowledge:restoreStarted', data)
      })
      knowledgeService.on('restoreCompleted', (data: { success: boolean; backupPath?: string; error?: string }) => {
        mainWindow?.webContents.send('knowledge:restoreCompleted', data)
      })
      
      await knowledgeService.initialize()

      // 预热 embedding 推理（条件触发 + 空闲延后执行）
      //
      // ONNX 模型第一次推理需要 JIT 编译，会比较慢，提前预热可以加速首次 Agent
      // 对话响应。但 onnxruntime-node@1.14 的推理跑在主进程主线程，启动期 BFC
      // arena 还在快速扩张时再叠加一次 forward，曾在 macOS 上把 BFC arena 推到
      // 2GB 边界触发 libsystem_malloc 的 SIGTRAP（EXC_BREAKPOINT brk 0）。
      //
      // 收紧策略：
      // 1) 知识库为空 → 直接跳过预热（首次 Agent 对话才会按需加载，差几百 ms 不影响体验）
      // 2) 非空 → 延后 8 秒再跑，让启动期所有重活儿（rebuild、IM 启动、邮箱/日历同步等）
      //    都跑完，BFC arena 进入稳态后再做这一次额外推理
      const docCount = knowledgeService.getDocuments().length
      if (docCount > 0) {
        // unref：暖机仅为加速首次推理，绝不可阻塞进程退出。如果用户在 8 秒
        // 之内就退出 app，这个 timer 不会把事件循环 keep alive
        const warmupTimer = setTimeout(() => {
          knowledgeService?.search('预热', { limit: 1 }).catch(() => {
            // 忽略预热错误（可能知识库为空 / 模型未就绪）
          })
          log.info('Embedding 预热推理已启动（延后 8s）')
        }, 8000)
        warmupTimer.unref?.()
      } else {
        log.info('知识库为空，跳过 embedding 预热')
      }

      // L3 对话索引回填（后台执行，不阻塞启动）
      backfillConversationIndexAsync(knowledgeService).catch(err => {
        log.warn('对话索引回填失败:', err)
      })
    }
  } catch (e) {
    log.error('Failed to initialize KnowledgeService:', e)
  } finally {
    // 无论成功与否，都标记为就绪（避免无限等待）
    knowledgeReady = true
    knowledgeReadyResolve?.()
    // 通知前端知识库已就绪
    mainWindow?.webContents.send('knowledge:ready')
    log.info('知识库服务初始化完成')
  }
}

/**
 * L3 对话索引后台回填：将已有的历史 AgentRecord 索引到向量库
 * 只在首次启用时运行（通过标记文件判断，避免重复执行）
 */
async function backfillConversationIndexAsync(ks: KnowledgeService): Promise<void> {
  const { app } = await import('electron')
  const fs = await import('fs')
  const pathModule = await import('path')
  const markerPath = pathModule.join(app.getPath('userData'), 'knowledge', '.conversation-index-backfilled')

  if (fs.existsSync(markerPath)) return

  const records = historyService.getAgentRecords()
  if (records.length === 0) {
    fs.mkdirSync(pathModule.dirname(markerPath), { recursive: true })
    fs.writeFileSync(markerPath, new Date().toISOString(), 'utf-8')
    return
  }

  log.info(`开始对话索引回填: ${records.length} 条历史记录`)

  const result = await ks.backfillConversationIndex(
    records.map(r => ({
      id: r.id,
      userTask: r.userTask,
      finalResult: r.finalResult,
      status: r.status,
      timestamp: r.timestamp,
      hostId: undefined
    }))
  )

  // 回填完成后写入标记文件
  fs.mkdirSync(pathModule.dirname(markerPath), { recursive: true })
  fs.writeFileSync(markerPath, new Date().toISOString(), 'utf-8')

  log.info(`对话索引回填完成: indexed=${result.indexed}, skipped=${result.skipped}, failed=${result.failed}`)
}

// MCP 服务事件转发
mcpService.on('connected', (serverId: string) => {
  mcpAutoReconnect.syncPendingState()
  try {
    sensorService?.appLifecycle.clearConnectionFailureState('mcp', serverId)
  } catch { /* ignore */ }
  mainWindow?.webContents.send('mcp:connected', serverId)
})
mcpService.on('disconnected', (serverId: string) => {
  mainWindow?.webContents.send('mcp:disconnected', serverId)
})
mcpService.on('error', (data: { serverId: string; error?: string }) => {
  mcpAutoReconnect.scheduleIfNeeded()
  try {
    const server = configService.getMcpServers().find(s => s.id === data.serverId)
    sensorService?.appLifecycle.notifyConnectionFailed({
      channel: 'mcp',
      id: data.serverId,
      name: server?.name?.trim() || data.serverId,
      reason: data.error,
    })
  } catch { /* ignore */ }
  mainWindow?.webContents.send('mcp:error', data)
})
mcpService.on('refreshed', (serverId: string) => {
  mainWindow?.webContents.send('mcp:refreshed', serverId)
})

// 系统从休眠唤醒后触发 MCP 网络恢复重连检查
app.whenReady().then(() => {
  powerMonitor.on('resume', () => {
    mcpAutoReconnect.notifyNetworkOnline()
  })

  // 订阅传感器实时事件：已觉醒时转发给首页旗鱼气泡
  getEventBus().on((event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (!configService.get('agentAwakened')) return
    const language = configService.getLanguage() || 'zh-CN'
    const formatted = formatSensorEventForMascot(event, language)
    if (!formatted) return
    mainWindow.webContents.send('welcome:mascotEvent', formatted)
  })
})

// MCP Roots：向支持的 MCP Server 声明当前用户主目录
mcpService.setRootsProvider(() => {
  try {
    const home = os.homedir()
    if (!home) return []
    return [{ uri: pathToFileURL(home).toString(), name: 'Home' }]
  } catch {
    return []
  }
})

// MCP OAuth 2.1：复用 CredentialService 加密保存 Token，系统浏览器完成登录
mcpService.configureOAuth({
  store: getDefaultCredentialService(),
  openExternal: (url: string) => shell.openExternal(url)
})

// MCP Elicitation：将 Server 的授权/表单询问路由到桌面端全局弹窗
const pendingMcpElicitations = new Map<
  string,
  {
    resolve: (res: import('@shared/types').McpElicitationResponse) => void
    url?: string
    mode: 'form' | 'url'
  }
>()

mcpService.setElicitationHandler((request, signal) => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve({ action: 'decline' })
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      if (pendingMcpElicitations.delete(request.requestId)) {
        mainWindow?.webContents.send('mcp:elicitationCancel', request.requestId)
        resolve({ action: 'cancel' })
      }
    }
    if (signal?.aborted) {
      resolve({ action: 'cancel' })
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    pendingMcpElicitations.set(request.requestId, {
      mode: request.mode,
      url: request.url,
      resolve: (res) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(res)
      }
    })
    mainWindow?.webContents.send('mcp:elicitationRequest', request)
  })
})

// ==================== 系统托盘 ====================

function resourceFile(name: string): string {
  const resDir = app.isPackaged ? process.resourcesPath : join(__dirname, '../resources')
  return join(resDir, name)
}

function customIconFile(relative: string | null): string | null {
  if (!relative || app.isPackaged) return null
  const abs = path.isAbsolute(relative) ? relative : join(process.cwd(), relative)
  return fs.existsSync(abs) ? abs : null
}

function createTray() {
  if (tray) return

  // dev 模式从项目 resources/ 读取，打包后从 app Resources/ 读取。
  // 厂商图标在打包时写进安装包，开发时直接读配置里的文件。
  const trayIconPath = process.platform === 'darwin'
    ? (customIconFile(oemResolved.icons.tray) ?? resourceFile('icon_trayTemplate.png'))
    : (customIconFile(oemResolved.icons.app) ?? resourceFile('icon.png'))

  const icon = nativeImage.createFromPath(trayIconPath)
  if (process.platform === 'darwin') {
    icon.setTemplateImage(true)
  }

  tray = new Tray(icon)
  tray.setToolTip(getAppName())
  updateTrayMenu()

  tray.on('click', () => {
    showMainWindow()
  })
}

function updateTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate(
    menuService.buildTrayContextMenu({
      onShowWindow: () => showMainWindow(),
      onQuit: () => app.quit(),
    })
  ))
}

function showMainWindow() {
  if (process.platform === 'darwin') {
    app.dock?.show()
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
    if (process.platform === 'win32') {
      // Windows 防焦点抢占：短暂置顶确保窗口前台显示
      mainWindow.setAlwaysOnTop(true)
      mainWindow.setAlwaysOnTop(false)
      // Windows 上 BrowserWindow.focus() 不一定让 webContents 获得键盘输入
      // 必须显式调用 webContents.focus() 确保键盘事件路由到渲染进程
      mainWindow.webContents.focus()
    }
  } else {
    createWindow()
    setupWindowServices()
  }
}

/**
 * 设置/更新各服务对 mainWindow 的引用和 did-finish-load 事件
 * 在首次创建窗口和窗口重建时调用
 */
function setupWindowServices() {
  if (!mainWindow) return

  webChatService?.setMainWindow(mainWindow)
  gatewayService?.setMainWindow(mainWindow)
  imService?.setMainWindow(mainWindow)
  menuService.setMainWindow(mainWindow)
  menuService.setZoomHandler(handleUiZoomAction)
  menuService.setCloseTabInterceptor(() => {
    const focused = BrowserWindow.getFocusedWindow()
    if (calendarWindow && !calendarWindow.isDestroyed() && focused === calendarWindow) {
      calendarWindow.close()
      return true
    }
    if (fileManagerWindow && !fileManagerWindow.isDestroyed()) {
      fileManagerWindow.close()
      return true
    }
    if (aiDebugWindow && !aiDebugWindow.isDestroyed()) {
      aiDebugWindow.close()
      return true
    }
    if (llmBenchWindow && !llmBenchWindow.isDestroyed()) {
      llmBenchWindow.close()
      return true
    }
    return false
  })
  if (process.platform === 'darwin') {
    menuService.setQuitHandler(handleQuitAttempt)
  }
  attentionService.setMainWindow(mainWindow)
  getBrowserBridgeService().setMainWindow(mainWindow)
  // macOS 一次性触发通知权限请求，让 dock badge 在打包版上能正常显示
  attentionService.ensurePermission()

  const lang = configService?.getLanguage() || 'zh-CN'
  menuService.setLanguage(lang)
  const shortcuts = configService?.getKeyboardShortcuts()
  if (shortcuts) {
    menuService.setShortcuts(shortcuts)
  }
  menuService.applyMenu()
}

/**
 * 退出时清理所有后端服务和连接
 */
let shuttingDown = false
let cleanupPromise: Promise<void> | null = null

async function cleanupAllServices(): Promise<void> {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    // 先同步阻断新任务/定时触发，再并行停止各网络与插件服务，避免某个慢服务
    // 串联耗时把知识库 disposeAsync 挤出退出超时预算。
    if (watchService) watchService.stop()
    if (schedulerService) schedulerService.stop()
    disposeAgentRuntimeIfLoaded()
    mcpAutoReconnect.dispose()
    mcpService.disconnectAll()
    // 杀掉 assistant 模式 exec 工具留下的后台子进程。
    // beforeExit 在 Electron app.quit() 时不会触发，必须在这里显式调用，
    // 否则用户退出 SailFish 后，npm install / 长 build / 服务进程 仍挂着。
    try {
      const { getExecManager } = await import('./services/agent/tools/exec-manager')
      getExecManager().killAllOnShutdown()
    } catch (e) {
      log.warn('exec-manager shutdown 失败:', e)
    }

    // 并行收尾插件与网络服务（先停 IM adapter 阻断新消息，再触发插件 onUnload）
    await Promise.allSettled([
      (async () => {
        try {
          await pluginRuntimeSync.dispose()
        } catch (e) {
          log.warn('插件 IM adapter 收尾失败:', e)
        }
        try {
          await pluginRegistry.shutdown()
        } catch (e) {
          log.warn('插件 onUnload 收尾失败:', e)
        }
      })(),
      sensorService ? sensorService.stop().catch(() => {}) : Promise.resolve(),
      gatewayService ? gatewayService.stop().catch(() => {}) : Promise.resolve(),
      imService ? imService.stopAll().catch(() => {}) : Promise.resolve(),
      webChatService ? webChatService.dispose().catch(() => {}) : Promise.resolve(),
    ])

    // 主动释放知识库资源：让 embedding / LanceDB worker 收到 dispose 后干净退出，
    // 避免被 OS SIGTERM 或 Windows NSIS 安装器强杀时正好打断 LanceDB transaction /
    // ORT session 释放，留下 "manifest 已落盘但 .lance 数据文件未落盘" 的损坏状态
    // （曾导致 hybridSearch 整天反复报 LanceError(IO): Not found: …lance）。
    // 给 worker 最多 3s 优雅退出预算（含 LanceDB compact + embedding dispose）。
    try {
      await knowledgeService?.disposeAsync(3000)
    } catch (e) {
      log.warn('Knowledge dispose 失败:', e)
    }
  })()
  return cleanupPromise
}

const quitCoordinator = new QuitCoordinator({
  onBeforeCleanup: () => {
    // 确认退出后立刻隐藏所有窗口，让界面零延迟消失；后端在后台安静排干收尾再退进程
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.hide()
      }
    }
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }
  },
  cleanup: () => cleanupAllServices(),
  tryInstallPendingUpdate: () => installPendingUpdateOnQuitVisible(),
  quit: () => app.quit(),
  timeoutMs: 6000,
  onTimeout: (ms) => {
    log.warn(`退出收尾超过 ${ms}ms 仍未完成，强制放行退出以免卡死`)
  },
})

/** dev Ctrl+C / 系统 SIGTERM 时尽量优雅收尾，避免 LanceDB transaction 半截退出 */
function registerGracefulShutdownSignals(): void {
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log.info(`收到 ${signal}，正在优雅关闭后端服务...`)
    forceQuit = true
    isQuitting = true
    quitCoordinator.waitForCleanup()
      .catch(err => log.warn('优雅关闭失败:', err))
      .finally(() => {
        if (app.isReady()) {
          app.quit()
        } else {
          markCleanExit()
          process.exit(0)
        }
      })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

/**
 * dev 主进程热重载：vite-plugin-electron 默认 treeKillSync 先杀 LanceDB worker，
 * 容易在 table.add / compact 半截时留下损坏的 .lance 文件。
 * 在 vite 重启 Electron 前先收 graceful-shutdown，跑完 disposeAsync 再退出。
 */
function registerDevHotReloadGracefulShutdown(): void {
  if (!process.env.VITE_DEV_SERVER_URL) return
  process.on('message', (msg: unknown) => {
    const type = typeof msg === 'object' && msg !== null && 'type' in msg
      ? (msg as { type?: string }).type
      : undefined
    if (type !== 'graceful-shutdown') return
    if (shuttingDown) return
    shuttingDown = true
    forceQuit = true
    log.info('dev 热重载：收到 graceful-shutdown，正在释放知识库 worker...')
    quitCoordinator.waitForCleanup()
      .catch(err => log.warn('dev graceful-shutdown 失败:', err))
      .finally(() => {
        markCleanExit()
        process.exit(0)
      })
  })
}

// ==================== 主窗口 ====================

function platformWindowIcon(): string {
  return customIconFile(oemResolved.icons.app)
    ?? (process.platform === 'darwin'
      ? join(__dirname, '../resources/icon.icns')
      : process.platform === 'win32'
        ? join(__dirname, '../resources/icon.ico')
        : join(__dirname, '../resources/icon.png'))
}

function createWindow() {
  const iconPath = platformWindowIcon()

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    center: true, // 首次启动在当前屏幕工作区居中，避免默认策略下贴近屏幕上沿
    title: getAppTitle(),
    icon: iconPath,
    frame: process.platform !== 'win32', // Windows 使用无边框 + 完全自绘标题栏（min/max/close）
    // macOS: 隐藏原生标题栏但保留红绿灯按钮（浮在内容上）
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      // y 与 22px 侧栏开关垂直居中：顶栏 38px（border-box，含 1px 底边）内容区中线约 18.5，
      // 红绿灯视觉中心对齐该中线。按 (38-12)/2=13 会略偏低。
      trafficLightPosition: { x: 8, y: 11 }
    } : {}),
    // Windows: 完全无边框（不用 titleBarOverlay，因为系统按钮区无法被应用 DOM 覆盖，
    // 全屏模态时会和模态自身关闭按钮挤一起）。改由渲染端 WindowControls.vue 自绘三按钮，
    // 模态打开时按钮被模态全屏遮挡，体验最干净。
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden' as const,
    } : {}),
    show: false, // 先不显示，等待 ready-to-show 或兜底超时（见下方）
    backgroundColor: '#181818', // 与 :root --bg-primary 一致，避免显示瞬间黑/白闪烁
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 产出物面板 HTML 预览使用 <webview>（独立渲染进程，支持截图反馈与 live URL）
      webviewTag: true,
      zoomFactor: readUiZoomFactor(),
      // Windows：托盘恢复白屏修复需要关闭节流（81296d0b）。
      // macOS/Linux：保持默认 true，保留遮挡/后台帧率节流，避免渲染进程空闲空转。
      ...(process.platform === 'win32' ? { backgroundThrottling: false } : {})
    }
  })

  // 窗口显示控制：
  // - 旧逻辑（ready-to-show 触发立即 show）：ready-to-show 在首帧 paint 时就触发，
  //   此时 Vue 还没 mount（src/main.ts 之前 await IPC 拉主题阻塞了 mount），
  //   用户会看到一段"dark 背景但 #app 内 boot-splash 还隐着"的黑屏。
  // - 现在：等渲染端 Vue mount 完成（IPC 'app:mounted'）再 show，确保窗口出现
  //   时就是真实 UI；2s 兜底防止极端情况（首次启动 / 低配 Win）渲染端长时间
  //   不 mount，超时后 show 出窗口让 boot-splash 顶上。
  let mainWindowShown = false
  let showFallbackTimer: NodeJS.Timeout | null = null
  const showMainWindowOnce = (reason: string) => {
    if (mainWindowShown || !mainWindow || mainWindow.isDestroyed()) return
    mainWindowShown = true
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer)
      showFallbackTimer = null
    }
    log.info(`[startup] showing main window (${reason}, +${Date.now() - APP_START_TIME}ms)`)
    mainWindow.show()
    if (process.platform === 'win32') {
      // Windows 上 show() 可能仅闪烁任务栏而不前台显示（系统防焦点抢占）
      // 通过短暂置顶强制前台显示
      mainWindow.setAlwaysOnTop(true)
      mainWindow.setAlwaysOnTop(false)
      mainWindow.webContents.focus()
    }
  }
  // 'app:mounted' IPC 由 src/main.ts 在 Vue mount 完成后立即发出
  // 这是首选 show 时机：窗口出现 = 真实 UI 出现，不会有黑屏中转
  // 用 removeAllListeners + on 的组合（而不是 once）以支持窗口重建场景
  const onAppMounted = () => {
    showMainWindowOnce('vue-mounted')
    runPostStartupDiagnostics()
  }
  ipcMain.removeAllListeners('app:mounted')
  ipcMain.on('app:mounted', onAppMounted)
  // 兜底：2s 后无论 'app:mounted' 是否到达都强制 show
  // 高配机器 Vue mount 通常 <500ms，此 setTimeout 实际上不会生效；
  // 低配 Win 上 webContents 首屏 5~10s，超时后 boot-splash 接管显示
  showFallbackTimer = setTimeout(() => showMainWindowOnce('timeout-fallback'), 2000)
  // 窗口销毁时清理兜底 timer 和 IPC listener
  mainWindow.once('closed', () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer)
      showFallbackTimer = null
    }
    ipcMain.removeListener('app:mounted', onAppMounted)
    splitPaneBridge.detachWindow()
    workbenchBridge.detachWindow()
  })

  // 分屏 / 工作台反向 IPC 桥接
  splitPaneBridge.init(mainWindow)
  workbenchBridge.init(mainWindow)
  attachUiZoom(mainWindow)

  // Windows 上窗口获得焦点时，确保 webContents 也获得键盘输入路由
  // 防止 setAlwaysOnTop 切换或通知交互后出现"窗口在前台但无法输入"的僵死状态
  if (process.platform === 'win32') {
    mainWindow.on('focus', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.focus()
      }
    })
  }

  // 全屏状态变化通知：macOS 下全屏会隐藏红绿灯按钮，渲染端需要取消左侧保留空间
  mainWindow.on('enter-full-screen', () => {
    mainWindow?.webContents.send('window:fullscreenChange', true)
  })
  mainWindow.on('leave-full-screen', () => {
    mainWindow?.webContents.send('window:fullscreenChange', false)
  })

  // Windows 最大化状态变化：渲染端的自绘 Max/Restore 按钮要据此切换图标
  // （非 Windows 平台不依赖此事件，发了也无副作用）
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximizeChange', true)
  })
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximizeChange', false)
  })

  // 开发环境加载本地服务器
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
    mainWindow.webContents.openDevTools()
  } else {
    // 生产环境加载打包后的文件
    mainWindow.loadFile(join(__dirname, '../dist/index.html'))
  }

  // 在浏览器中打开外部链接
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  keepNavigationInApp(mainWindow.webContents)

  mainWindow.on('closed', () => {
    // macOS 上 window-all-closed 不会调用 app.quit()，需在确认退出并关闭主窗口后主动退出（先 quit 再置空，避免 quit 流程中读到窗口）
    if (process.platform === 'darwin' && isQuitting) {
      app.quit()
    }
    mainWindow = null
  })

  mainWindow.on('close', async (event) => {
    if (forceQuit) {
      return
    }

    if (isQuitting) {
      // 正在退出流程中（等待终端计数/对话框），阻止窗口关闭
      event.preventDefault()
      return
    }

    // Cmd+W 关闭窗口：隐藏到托盘，服务继续运行
    event.preventDefault()
    mainWindow?.hide()
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }
  })
}

/**
 * 创建文件管理器独立窗口
 */
function createFileManagerWindow(params?: {
  sessionId?: string
  sftpConfig?: SftpConfig
  initialLocalPath?: string
  initialRemotePath?: string
}): void {
  // 如果窗口已存在，聚焦并更新参数
  if (fileManagerWindow && !fileManagerWindow.isDestroyed()) {
    fileManagerWindow.focus()
    if (params) {
      fileManagerParams = params
      fileManagerWindow.webContents.send('fileManager:paramsUpdate', params)
    }
    return
  }

  // 保存初始化参数
  fileManagerParams = params || null

  const iconPath = platformWindowIcon()

  fileManagerWindow = new BrowserWindow({
    width: 1200,
    height: 750,
    minWidth: 900,
    minHeight: 500,
    title: t('window.fileManager'),
    icon: iconPath,
    frame: true,
    show: false,
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      zoomFactor: readUiZoomFactor()
    }
  })
  attachUiZoom(fileManagerWindow)

  // 窗口准备好后显示
  fileManagerWindow.once('ready-to-show', () => {
    fileManagerWindow?.show()
  })

  // 加载文件管理器页面
  if (process.env.VITE_DEV_SERVER_URL) {
    fileManagerWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}file-manager.html`)
    // 开发环境可以打开开发者工具
    // fileManagerWindow.webContents.openDevTools()
  } else {
    fileManagerWindow.loadFile(join(__dirname, '../dist/file-manager.html'))
  }

  // 在浏览器中打开外部链接
  fileManagerWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  keepNavigationInApp(fileManagerWindow.webContents)

  fileManagerWindow.on('closed', () => {
    fileManagerWindow = null
    fileManagerParams = null
  })
}

/**
 * 创建日程与待办独立窗口（单实例：已存在则前置聚焦并切换目标视图）
 */
function createCalendarWindow(initialView?: 'schedule' | 'todos'): void {
  if (calendarWindow && !calendarWindow.isDestroyed()) {
    if (calendarWindow.isMinimized()) calendarWindow.restore()
    calendarWindow.show()
    calendarWindow.focus()
    if (initialView) {
      calendarWindowInitialView = initialView
      calendarWindow.webContents.send('calendarWindow:viewChange', initialView)
    }
    return
  }

  calendarWindowInitialView = initialView ?? 'schedule'
  const iconPath = platformWindowIcon()

  calendarWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 860,
    minHeight: 560,
    center: true,
    title: getAppTitle(),
    icon: iconPath,
    frame: true,
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 8, y: 11 }
    } : {}),
    show: false,
    backgroundColor: '#181818',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      zoomFactor: readUiZoomFactor()
    }
  })
  attachUiZoom(calendarWindow)

  calendarWindow.on('enter-full-screen', () => {
    calendarWindow?.webContents.send('window:fullscreenChange', true)
  })
  calendarWindow.on('leave-full-screen', () => {
    calendarWindow?.webContents.send('window:fullscreenChange', false)
  })

  calendarWindow.once('ready-to-show', () => {
    calendarWindow?.show()
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    calendarWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}calendar.html`)
  } else {
    calendarWindow.loadFile(join(__dirname, '../dist/calendar.html'))
  }

  calendarWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  keepNavigationInApp(calendarWindow.webContents)

  calendarWindow.on('closed', () => {
    calendarWindow = null
    calendarWindowInitialView = null
  })
}

function focusMainWindowForHandoff(): BrowserWindow | null {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
  }
  if (!mainWindow || mainWindow.isDestroyed()) return null
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  return mainWindow
}

// AI Debug 窗口
let aiDebugWindow: BrowserWindow | null = null

/**
 * 创建 AI Debug 窗口
 * 用于显示 AI 请求和响应的实时流水
 */
function createAiDebugWindow(): void {
  // 如果窗口已存在，聚焦
  if (aiDebugWindow && !aiDebugWindow.isDestroyed()) {
    aiDebugWindow.focus()
    return
  }

  const iconPath = platformWindowIcon()

  aiDebugWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 600,
    minHeight: 400,
    title: t('window.aiDebug'),
    icon: iconPath,
    frame: true,
    show: false,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      zoomFactor: readUiZoomFactor()
    }
  })
  attachUiZoom(aiDebugWindow)

  // 窗口准备好后显示
  aiDebugWindow.once('ready-to-show', () => {
    aiDebugWindow?.show()
  })

  // 加载 AI Debug 页面
  if (process.env.VITE_DEV_SERVER_URL) {
    aiDebugWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}ai-debug.html`)
    // 开发环境可以打开开发者工具
    // aiDebugWindow.webContents.openDevTools()
  } else {
    aiDebugWindow.loadFile(join(__dirname, '../dist/ai-debug.html'))
  }

  getAiDebugService().setDebugWindow(aiDebugWindow)

  // 在浏览器中打开外部链接
  aiDebugWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  keepNavigationInApp(aiDebugWindow.webContents)

  aiDebugWindow.on('closed', () => {
    aiDebugWindow = null
    getAiDebugService().setDebugWindow(null)
  })
}

let llmBenchWindow: BrowserWindow | null = null

function createLlmBenchWindow(): void {
  if (llmBenchWindow && !llmBenchWindow.isDestroyed()) {
    llmBenchWindow.focus()
    return
  }

  const iconPath = platformWindowIcon()

  llmBenchWindow = new BrowserWindow({
    width: 920,
    height: 720,
    minWidth: 640,
    minHeight: 420,
    title: t('window.llmBench'),
    icon: iconPath,
    frame: true,
    show: false,
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      zoomFactor: readUiZoomFactor()
    }
  })
  attachUiZoom(llmBenchWindow)

  llmBenchWindow.once('ready-to-show', () => {
    llmBenchWindow?.show()
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    llmBenchWindow.loadURL(`${process.env.VITE_DEV_SERVER_URL}llm-bench.html`)
  } else {
    llmBenchWindow.loadFile(join(__dirname, '../dist/llm-bench.html'))
  }

  getLlmBenchService().setWindow(llmBenchWindow)

  llmBenchWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  keepNavigationInApp(llmBenchWindow.webContents)

  llmBenchWindow.on('closed', () => {
    llmBenchWindow = null
    getLlmBenchService().setWindow(null)
  })
}

// 应用准备就绪
app.whenReady().then(async () => {
  log.info(`[startup] app.whenReady fired (+${Date.now() - APP_START_TIME}ms)`)

  ensureAgentWorkspaceDirs()
  initUserDataGuard()
  cleanupScratch(configService.get('scratchCleanupMaxAgeDays'))
  cuaOverlayService.setBannerOpacity(getCuaBannerOpacity(configService))

  // shell-ast WASM 预热（命令审计首条 shell 命令不卡顿）
  void import('./services/agent/command-audit/parser').then(({ ensureShellAstReady }) =>
    ensureShellAstReady().catch(err => log.warn('[startup] shell-ast preload failed:', err))
  )
  // PowerShell 官方 AST 预热（Windows 默认 shell）
  if (process.platform === 'win32') {
    void import('./services/agent/command-audit/extract-pwsh-calls').then(({ ensurePwshAstReady }) =>
      ensurePwshAstReady().catch(err => log.warn('[startup] pwsh-ast preload failed:', err))
    )
  }

  // 数据目录迁移 / 完整恢复：必须在创建窗口、初始化 sensor/watch/agent 等一切重活之前执行。
  // 此刻源目录无任何运行时写入，复制数据保证一致；完成后会自动重启。
  const migrated = await runStartupMigrationIfNeeded()
  if (migrated) return // 已触发重启，停止后续初始化
  const restored = await runStartupRestoreIfNeeded()
  if (restored) return

  // Agent 历史格式迁移（v5）：拆分旧日文件为按会话单文件，带进度窗
  try {
    const startupMigrations = await getMigrationRunner().run('startup', {
      configService,
      userDataPath: app.getPath('userData'),
    })
    if (startupMigrations > 0) {
      historyService.rebuildAgentIndex()
    }
  } catch (e) {
    log.error('Startup migration failed:', e)
  }

  // sft-local:// 协议处理器：安全代理 userData/history/images/ 目录下的截图文件
  // URL 格式：sft-local://history-image/{dateStr}/{sessionId}/{filename}
  // 只允许访问 history/images/ 子目录，防止路径穿越
  protocol.handle('sft-local', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.host !== 'history-image') {
        return new Response('Not found', { status: 404 })
      }
      const segments = url.pathname.split('/').filter(Boolean)
      const imagesBase = path.join(app.getPath('userData'), 'history', 'images')
      const filePath = path.join(imagesBase, ...segments)
      // 安全检查：确保解析后路径仍在 images 目录内（防路径穿越）
      if (!filePath.startsWith(imagesBase + path.sep) && filePath !== imagesBase) {
        return new Response('Forbidden', { status: 403 })
      }
      const upstream = await net.fetch(pathToFileURL(filePath).href)
      const headers = new Headers(upstream.headers)
      headers.set('Access-Control-Allow-Origin', '*')
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      })
    } catch {
      return new Response('Bad request', { status: 400 })
    }
  })

  // sailfish-artifact:// 协议处理器 + 预览内容缓存/截图 IPC（产出物面板 webview 预览）
  initArtifactPreviewService()

  // 设置媒体设备权限处理器（用于语音识别等功能）
  // Windows 上必须显式授权麦克风访问，否则会报 "Requested device not found"
  // 自家界面（主窗、文件管理器、登录窗等）能拿到的权限。麦克风走 'media'
  // （'microphone' / 'audioCapture' 不是 Electron 的权限名，永远不会命中，留着只是历史包袱）。
  // ⚠️ 写剪贴板的权限名是 clipboard-sanitized-write，不是看起来更顺眼的 clipboard-write
  // （后者同样不是合法权限名，写错等于没授权）。授权漏了不会报错、不会抛异常，只是前端
  // 每次 navigator.clipboard.writeText 都被拒 —— 全应用的「复制」静静失效。
  const APP_PERMISSIONS = ['media', 'microphone', 'audioCapture', 'clipboard-read', 'clipboard-sanitized-write']
  // 产出物预览的 <webview> 与主界面共用同一个会话，但里面可能是用户打开的任意外部网页，
  // 不能让它借这条通道读走剪贴板或打开麦克风/摄像头。写剪贴板仍然放行——预览里（含我们
  // 自己生成的 HTML 产出物）的「复制」按钮要能用，且浏览器本身就要求用户手势才给写。
  const WEBVIEW_PERMISSIONS = ['clipboard-sanitized-write']
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const from = webContents?.getType?.() ?? 'unknown'
    const granted = from === 'webview'
      ? WEBVIEW_PERMISSIONS.includes(permission)
      : from === 'window' && APP_PERMISSIONS.includes(permission)
    // 留痕带上来源：否则下一个「某个按钮点了没反应」还得从头查一遍
    if (!granted) {
      log.info(`[permission] denied: ${permission} (from ${from} ${details?.requestingUrl ?? ''})`)
    }
    callback(granted)
  })

  // 设置设备权限检查（用于 navigator.mediaDevices.enumerateDevices 等）
  session.defaultSession.setDevicePermissionHandler((details) => {
    // 允许音频输入设备访问
    if (details.deviceType === 'hid' || details.deviceType === 'serial') {
      return false
    }
    return true
  })

  // 初始化屏幕内容服务（轻量，可以同步初始化）
  initScreenContentService()

  // 聊天截图服务（全局快捷键 + 框选页 + 冻结帧 + 裁剪）
  initScreenshotCaptureService(
    () => mainWindow,
    () => configService?.getLanguage() || 'zh-CN',
    configService?.getKeyboardShortcuts().captureScreenshot ?? DEFAULT_KEYBOARD_SHORTCUTS.captureScreenshot,
  )
  app.once('will-quit', () => {
    unregisterScreenshotGlobalShortcut()
    cuaOverlayService.dispose()
    void cuaMcpClient.dispose()
  })

  // 浏览器助手：只 start gateway（轻量）；install 延后到 runBackendInit，避免同步拷贝/reg 堵主进程
  initBrowserBridgeService().catch((e) => log.warn('Browser bridge init failed:', e))
  createWindow()
  setupWindowServices()
  createTray()
  if (getReviewLane() && process.platform === 'darwin') app.dock?.setBadge(t('window.reviewBadge'))
  log.info(`[startup] window created & tray ready (+${Date.now() - APP_START_TIME}ms)`)

  // ⚠️ 勿删：macOS 本地网络 TCC 探测（见 utils/local-network-permission.ts）。
  // 窗口就绪后再触发，便于系统对话框（若弹出）挂在前台 App 上。
  requestLocalNetworkAccess('startup')

  // 首次启动检测：向导未完成时推迟重量级初始化（LanceDB / ONNX DLL 加载），
  // 防止 Windows 安全扫描同步阻塞主线程，导致向导界面卡死。
  // Steam 版无向导，视为已完成。
  const isFirstLaunch = !configService.getSetupCompleted() && !IS_STEAM_BUILD
  if (isFirstLaunch) {
    log.info('[startup] 首次启动：重量级初始化将在向导完成后执行，避免 Windows 上 UI 卡死')
    setupDonePromise = new Promise<void>(resolve => {
      resolveSetupDone = resolve
    })
  }

  // webContents 加载完成日志：观测渲染端首屏 paint 完成时间（重要的低配机器诊断点）
  mainWindow?.webContents.once('did-finish-load', () => {
    log.info(`[startup] webContents did-finish-load (+${Date.now() - APP_START_TIME}ms)`)
  })

  // 知识库需要等前端 Vue 组件挂载，优先走 did-finish-load
  let knowledgeInitDone = false
  mainWindow?.webContents.on('did-finish-load', () => {
    log.info('mainWindow did-finish-load fired')
    if (!knowledgeInitDone) {
      knowledgeInitDone = true
      const startKnowledge = async () => {
        if (isFirstLaunch) {
          // 首次启动：等向导完成后再加载重量级原生模块（LanceDB），
          // 避免 Windows 安全扫描同步阻塞主线程冻结向导 UI。
          log.info('[startup] 首次启动：等待向导完成后再初始化知识库')
          await setupDonePromise
          // 让 config:setSetupCompleted IPC 先返回渲染端，再开始重量级工作
          await new Promise<void>(r => setImmediate(r))
          await new Promise<void>(r => setTimeout(r, 500))
          log.info(`[startup] 首次启动：知识库初始化开始 (+${Date.now() - APP_START_TIME}ms)`)
        } else {
          await new Promise<void>(r => setTimeout(r, 500))
        }
        initKnowledgeService().catch(e => {
          log.error('知识库服务初始化失败:', e)
        })
      }
      startKnowledge()
    }
  })
  // 兜底：如果 did-finish-load 10s 内未触发，强制初始化（首次启动时同样等待向导完成）
  setTimeout(async () => {
    if (!knowledgeInitDone) {
      knowledgeInitDone = true
      log.warn('did-finish-load 未触发，兜底初始化知识库')
      if (isFirstLaunch) {
        await setupDonePromise
        await new Promise<void>(r => setImmediate(r))
      }
      initKnowledgeService().catch(e => {
        log.error('知识库服务初始化失败:', e)
      })
    }
  }, 10_000)

  // 后端服务初始化推迟启动：低配 Windows 上 webContents 首屏 paint 可能要 5~10s，
  // 后台同时启动 plugin/Watch/Sensor/IM/Gateway/邮箱日历/MCP 会严重抢占 CPU，
  // 把首屏渲染从"窗口出来后白屏 10+ 秒"恶化成"窗口都出不来"。
  //
  // 调度策略：
  // - 优先：窗口 ready-to-show 后再延迟 800ms 启动（高配 ~1.3s，给前端首屏 paint 留 CPU）
  // - 兜底：6s 内必启动（防止极端情况 ready-to-show 一直不触发，导致后端服务永不启动）
  let backendInitStarted = false
  let backendReadyTimer: NodeJS.Timeout | null = null
  let backendFallbackTimer: NodeJS.Timeout | null = null
  const clearBackendTimers = () => {
    if (backendReadyTimer) { clearTimeout(backendReadyTimer); backendReadyTimer = null }
    if (backendFallbackTimer) { clearTimeout(backendFallbackTimer); backendFallbackTimer = null }
  }
  const startBackendInit = (reason: string) => {
    if (backendInitStarted) return
    backendInitStarted = true
    clearBackendTimers()
    log.info(`[startup] backend init triggered (${reason}, +${Date.now() - APP_START_TIME}ms)`)
    const doBackendInit = async () => {
      if (isFirstLaunch) {
        // 首次启动：等向导完成后再启动后端服务（Watch/Sensor/IM/MCP 等），
        // 避免原生模块加载同步阻塞主线程冻结向导 UI。
        log.info('[startup] 首次启动：等待向导完成后再初始化后端服务')
        await setupDonePromise
        // 让 config:setSetupCompleted IPC 先返回渲染端，再开始重量级工作
        await new Promise<void>(r => setImmediate(r))
        await new Promise<void>(r => setTimeout(r, 1000))
        log.info(`[startup] 首次启动：后端服务初始化开始 (+${Date.now() - APP_START_TIME}ms)`)
      }
      runBackendInit().catch(e => {
        log.error('后端服务初始化失败:', e)
      })
    }
    doBackendInit()
  }
  mainWindow?.once('ready-to-show', () => {
    backendReadyTimer = setTimeout(() => startBackendInit('ready-to-show+800ms'), 800)
  })
  backendFallbackTimer = setTimeout(() => startBackendInit('timeout-fallback'), 6000)
  // 应用退出时清理未触发的 timer，避免 shutdown 期间启动后端服务
  app.once('before-quit', clearBackendTimers)

  /** 向渲染进程发送启动进度事件，用于诊断 Windows 无响应时卡在哪个阶段 */
  function sendStartupProgress(stage: string): void {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('startup:progress', { stage })
      }
    } catch { /* ignore */ }
  }

  /**
   * 在窗口首次获得焦点后执行回调（一次性）；用户一直不聚焦则超时兜底执行。
   * 用于把「启动期会弹系统通知 / 打断用户」的任务移出启动窗口期——
   * Windows 上启动窗口期的通知交互会把窗口激活态打坏（输入框点不出光标）。
   */
  function runAfterFirstWindowFocus(fn: () => void, timeoutMs = 10 * 60_000): void {
    const win = mainWindow
    if (!win || win.isDestroyed() || win.isFocused()) {
      fn()
      return
    }
    let done = false
    const run = (reason: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      log.info(`[startup] deferred task runs after window focus (${reason}, +${Date.now() - APP_START_TIME}ms)`)
      fn()
    }
    const timer = setTimeout(() => run('timeout'), timeoutMs)
    win.once('focus', () => run('focus'))
    win.once('closed', () => clearTimeout(timer))
  }

  async function runBackendInit() {
    log.info(`开始初始化后端服务 (+${Date.now() - APP_START_TIME}ms)`)

    // 浏览器助手组件安装（异步；已安装则 skip 全量拷贝）— 必须在首屏后，不堵窗口消息泵
    sendStartupProgress('browserBridge')
    try {
      await getBrowserBridgeService().installIfNeeded()
    } catch (e) {
      log.warn('Browser bridge deferred install failed:', e)
    }

    // 语音模型：若安装目录仍有旧版随包模型，后台迁到 userData（不阻塞）
    try {
      const speech = await import('./services/speech')
      speech.scheduleSpeechPackMigration()
    } catch (e) {
      log.warn('Speech pack migration schedule failed:', e)
    }

    // SSO：尽早恢复落盘会话（features.sso=false 时 no-op）
    try {
      const { getAuthService } = await import('./services/auth/auth.service')
      await getAuthService().restoreSession()
    } catch (e) {
      log.warn('SSO restoreSession failed:', e)
    }

    void refreshOemModels()

    // 觉醒页里旧的用户画像并入记忆「用户」（只在旧文件还在时动手）
    void import('./services/knowledge/user-profile-consolidation')
      .then(m => m.scheduleUserProfileConsolidation({
        chat: async (messages, maxOutputTokens) => {
          const result = await aiService.chatWithTools(messages, [], undefined, undefined, { toolChoice: 'none', maxOutputTokens })
          return {
            text: result.content ?? '',
            complete: result.finish_reason !== 'length' && !result.thinkingOnly,
          }
        },
        getOutputLimit: () => {
          const { profile } = resolveAiProfile(configService.getAiProfiles(), configService.getActiveAiProfile())
          return resolveRequestBudget(profile).outputTokens
        },
      }))
      .catch(e => log.warn('旧用户画像整合未能安排:', e))

    // 后端 init 才加载 Agent/终端原生模块与远程会话栈（首屏不触发）
    const { ptyService, sshService, agentService } = await rt()
    void wireGoalUpdates()
    await ensureSftpProgressBridge(agentRuntimeDeps())
    schedulerService = await ensureSchedulerService()
    sensorService = await ensureSensorService()
    watchService = await ensureWatchService()
    await ensureRemoteSessionStack()
    if (mainWindow) setupWindowServices()

    // 初始化插件系统
    sendStartupProgress('plugins')
    try {
      await pluginRegistry.loadAll()
      // 把 provider/TTS/route/IM channel 装配到各外部服务（空快照同样同步）
      await syncPluginRuntimeServices('startup')
      log.info('插件系统初始化完成')
    } catch (e) {
      log.error('插件系统初始化失败:', e)
    }

    // 初始化 Web 搜索服务
    sendStartupProgress('webSearch')
    try {
      const webSearch = await import('./services/web-search/index')
      const webSearchSettings = configService.get('webSearchSettings')
      await webSearch.initWebSearch(webSearchSettings)
      log.info('Web search service initialized')
    } catch (e) {
      log.error('Web search service initialization failed:', e)
    }

    // 初始化定时任务调度服务
    sendStartupProgress('scheduler')
    try {
      schedulerService.init({
        ptyService,
        sshService,
        configService,
        agentService,
        mainWindow
      })
      schedulerService.start().catch(e => {
        log.error('定时任务调度服务启动失败:', e)
      })
    } catch (e) {
      log.error('定时任务调度服务初始化失败:', e)
    }

    // 初始化 Watch & Sensor 服务（感知层）
    sendStartupProgress('watchSensor')
    try {
      watchService.init({
        configService,
        agentService,
        aiService,
        sensorService,
        historyService,
        mainWindow
      })
      watchService.start().catch(e => {
        log.error('Watch 服务启动失败:', e)
      })

      // Services phase migrations（需要后端服务就绪）
      sendStartupProgress('migration')
      const schemaBeforeServices = configService.getSchemaVersion()
      try {
        await getMigrationRunner().run('services', {
          configService,
          userDataPath: app.getPath('userData'),
          hostProfileService,
          knowledgeService,
          watchService,
          schedulerStore: getSchedulerStore(),
          schedulerService,
        })
      } catch (e) {
        log.error('Services migration failed:', e)
      }
      const schemaAfterServices = configService.getSchemaVersion()
      const crossedV10ThisBoot = schemaBeforeServices < 10 && schemaAfterServices >= 10

      // v9 deferred：旧 TODO.md → 联络 companion 征询迁移（contextHint SOP；不阻塞启动）
      // v11 接在后面：同一联络，避免两场征询抢会话。待办标记仍 pending 时联系人再让一轮。
      runTodoMdAgentMigrationIfNeeded(agentService)
        .catch(e => {
          log.error('Deferred TODO.md Agent migration failed:', e)
        })
        .then(() => runContactsMdAgentMigrationIfNeeded(agentService))
        .catch(e => {
          log.error('Deferred CONTACTS.md Agent migration failed:', e)
        })

      // v10 one-shot：缺 whenToUse 的 MCP → 联络通知（无 marker；仅本启跨过 v10 时）
      // 延迟到窗口首次聚焦后触发：启动窗口期弹系统通知会在 Windows 上打坏窗口
      // 激活态（所有输入框点不出光标），且联络 Agent 也会加剧启动 CPU 争抢
      runAfterFirstWindowFocus(() => {
        runMcpWhenToUseNoticeIfNeeded(agentService, crossedV10ThisBoot).catch(e => {
          log.error('Deferred MCP whenToUse notice failed:', e)
        })
      })

      const awakenFeatureEnabled = isOemFeatureEnabled('awaken')
      const awakened = awakenFeatureEnabled && (configService.get('agentAwakened') as boolean ?? false)
      const heartbeatInterval = configService.get('watchHeartbeatInterval') as number ?? 30

      // 修复配置不同步：agentAwakened 与 watchHeartbeatEnabled 应保持一致
      // OEM 关闭 awaken 时强制不启用心跳（配置可仍为 true，运行时覆盖）
      if (!awakenFeatureEnabled) {
        configService.set('watchHeartbeatEnabled', false)
      } else if (awakened !== (configService.get('watchHeartbeatEnabled') as boolean ?? false)) {
        configService.set('watchHeartbeatEnabled', awakened)
      }

      // 启动传感器前，先把已保存的邮箱/日历账户注入传感器，否则 shouldAutoStart() 会因为 accounts 为空而跳过
      sensorService.email.setStatePath(app.getPath('userData'))
      try {
        const emailAccounts = (configService.get('emailAccounts' as any) || []) as Array<{
          id: string; email: string; provider: string; imapHost?: string; imapPort?: number; rejectUnauthorized?: boolean
        }>
        if (emailAccounts.length > 0) {
          const sensorAccounts = emailAccounts.map(a => {
            const server = getServerConfig(a.provider, { imapHost: a.imapHost, imapPort: a.imapPort })
            return { accountId: a.id, email: a.email, provider: a.provider, imapHost: server.imapHost, imapPort: server.imapPort, rejectUnauthorized: a.rejectUnauthorized }
          }).filter(a => a.imapHost)
          await sensorService.email.configureAccounts(sensorAccounts, (id) => getEmailCredential(id))
          log.info(`Email sensor: loaded ${sensorAccounts.length} account(s) from config`)
        }
      } catch (e) {
        log.error('Email sensor 账户加载失败:', e)
      }

      try {
        const savedSyncInterval = configService.get('calendarSyncIntervalMinutes' as any)
        if (typeof savedSyncInterval === 'number' && Number.isFinite(savedSyncInterval) && savedSyncInterval >= 0) {
          sensorService.calendar.setSyncIntervalMinutes(savedSyncInterval)
        }
        const calendarAccounts = (configService.get('calendarAccounts' as any) || []) as Array<{
          id: string; name: string; provider: string; username: string; serverUrl?: string
        }>
        if (calendarAccounts.length > 0) {
          const sensorAccounts = calendarAccounts.map(a => ({
            accountId: a.id, name: a.name, provider: a.provider, username: a.username, serverUrl: a.serverUrl
          }))
          await sensorService.calendar.configureAccounts(sensorAccounts, (id) => getCalendarCredential(id))
          log.info(`Calendar sensor: loaded ${sensorAccounts.length} account(s) from config`)
        }
      } catch (e) {
        log.error('Calendar sensor 账户加载失败:', e)
      }

      sendStartupProgress('sensors')
      const sensors = sensorService
      sensors.start({
        heartbeatEnabled: awakened,
        heartbeatIntervalMinutes: heartbeatInterval
      }).then(async () => {
        // 安全保障：如果觉醒模式开启但心跳未启动，强制启动
        if (awakened && !sensors.heartbeat.running) {
          log.warn('觉醒模式已开启但心跳未启动，强制启动心跳')
          sensors.heartbeat.setInterval(heartbeatInterval)
          await sensors.heartbeat.start()
        }
      }).catch(e => {
        log.error('Sensor 服务启动失败:', e)
      })

      // AppLifecycleSensor.start() 是同步的，在 sensorService.start() 的 for 循环中已完成
      // 不能放在 .then() 里，因为 EmailSensor 的 IDLE 循环会阻塞 Promise.allSettled
      sensors.appLifecycle.notifyAppStarted()

      // 觉醒模式：确保内置「唤醒」关切存在
      if (awakened) {
        try { watchService.ensureWakeup() } catch (e) {
          log.error('唤醒关切创建失败:', e)
        }
      }

      // 系统电源事件：休眠恢复
      const appLifecycle = sensors.appLifecycle
      powerMonitor.on('resume', () => {
        appLifecycle.notifyResumed()
      })
    } catch (e) {
      log.error('Watch/Sensor 服务初始化失败:', e)
    }

    // 后端服务初始化完成
    sendStartupProgress('done')
    log.info(`后端服务初始化完成 (+${Date.now() - APP_START_TIME}ms)`)

    // Gateway 远程访问自动启动（带上落盘的 Token 哈希，重启后 Token 不变；
    // 哈希缺失 / 损坏时服务会现场生成新 Token，下方回写把新哈希落盘）
    if (configService.get('gatewayAutoStart') && gatewayService) {
      const port = configService.get('gatewayPort') || 3721
      const host = configService.get('gatewayHost') || '0.0.0.0'
      const tokenHash = configService.get('gatewayApiTokenHash') || ''
      gatewayService.start({ enabled: true, port, host, apiToken: '', apiTokenHash: tokenHash }).then(result => {
        if (result.success) {
          persistGatewayTokenHash(gatewayService!)
          log.info(`Gateway auto-started on ${host}:${port}`)
        } else {
          log.error('Gateway auto-start failed:', result.error)
        }
      }).catch(e => {
        log.error('Gateway auto-start error:', e)
      })
    }

    // IM 集成自动连接（每平台独立控制）
    // IM secret/token 走 credential.service（g1: 加密），config 里只保留非敏感字段
    // （clientId / appId / botId / autoConnect / baseUrl 等）
    const credentialSvc = getDefaultCredentialService()
    if (configService.get('imDingTalkAutoConnect')) {
      const dtClientId = configService.get('imDingTalkClientId') as string
      const dtClientSecret = (await credentialSvc.getCredential('im:dingtalk:clientSecret')) || ''
      if (dtClientId && dtClientSecret) {
        (await imSvc()).startDingTalk({ enabled: true, clientId: dtClientId, clientSecret: dtClientSecret }).then(result => {
          if (result.success) {
            log.info('IM: DingTalk auto-connect started')
          } else {
            log.error('IM: DingTalk auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: DingTalk auto-connect error:', e))
      }
    }
    if (configService.get('imFeishuAutoConnect')) {
      const fsAppId = configService.get('imFeishuAppId') as string
      const fsAppSecret = (await credentialSvc.getCredential('im:feishu:appSecret')) || ''
      if (fsAppId && fsAppSecret) {
        (await imSvc()).startFeishu({ enabled: true, appId: fsAppId, appSecret: fsAppSecret }).then(result => {
          if (result.success) {
            log.info('IM: Feishu auto-connect started')
          } else {
            log.error('IM: Feishu auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: Feishu auto-connect error:', e))
      }
    }
    if (configService.get('imSlackAutoConnect')) {
      const slackBotToken = (await credentialSvc.getCredential('im:slack:botToken')) || ''
      const slackAppToken = (await credentialSvc.getCredential('im:slack:appToken')) || ''
      if (slackBotToken && slackAppToken) {
        (await imSvc()).startSlack({ enabled: true, botToken: slackBotToken, appToken: slackAppToken }).then(result => {
          if (result.success) {
            log.info('IM: Slack auto-connect started')
          } else {
            log.error('IM: Slack auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: Slack auto-connect error:', e))
      }
    }
    if (configService.get('imTelegramAutoConnect')) {
      const tgBotToken = (await credentialSvc.getCredential('im:telegram:botToken')) || ''
      if (tgBotToken) {
        (await imSvc()).startTelegram({ enabled: true, botToken: tgBotToken }).then(result => {
          if (result.success) {
            log.info('IM: Telegram auto-connect started')
          } else {
            log.error('IM: Telegram auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: Telegram auto-connect error:', e))
      }
    }
    if (configService.get('imWeComAutoConnect')) {
      const wcBotId = (configService.get('imWeComBotId') as string) || ''
      const wcSecret = (await credentialSvc.getCredential('im:wecom:secret')) || ''
      if (wcBotId && wcSecret) {
        (await imSvc()).startWeCom({ enabled: true, botId: wcBotId, secret: wcSecret }).then(result => {
          if (result.success) {
            log.info('IM: WeCom auto-connect started')
          } else {
            log.error('IM: WeCom auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: WeCom auto-connect error:', e))
      }
    }
    if (configService.get('imWeChatAutoConnect')) {
      const wxToken = (await credentialSvc.getCredential('im:wechat:token')) || ''
      const wxBaseUrl = (configService.get('imWeChatBaseUrl') as string) || ''
      if (wxToken) {
        (await imSvc()).startWeChat({ enabled: true, token: wxToken, baseUrl: wxBaseUrl }).then(result => {
          if (result.success) {
            log.info('IM: WeChat auto-connect started')
          } else {
            log.error('IM: WeChat auto-connect failed:', result.error)
          }
        }).catch(e => log.error('IM: WeChat auto-connect error:', e))
      }
    }
    log.info(`[startup] backend init finished (+${Date.now() - APP_START_TIME}ms)`)
  } // end of runBackendInit

  // 启动自动检查更新
  scheduleAutoUpdateCheck()

  // 按配置应用「开机启动」登录项（仅打包态）
  applyLoginItemSettings()

  // 处理缓存的深链 URL 队列（窗口就绪前收到的）
  mainWindow?.webContents.once('dom-ready', () => {
    if (pendingDeepLinkUrls.length > 0) {
      const urls = pendingDeepLinkUrls.splice(0)
      setTimeout(() => {
        urls.forEach(url => handleDeepLink(url))
      }, 300)
    }
  })

  app.on('activate', () => {
    // 后台全局快捷键截图及收尾期间不因 overlay 激活应用而误弹主窗口
    if (isScreenshotCapturing()) return
    showMainWindow()
  })

  // Windows/Linux: 第二个实例通过 argv 传递 URL
  app.on('second-instance', (_event, argv) => {
    showMainWindow()
    const deepLinkUrl = argv.find(arg => {
      try {
        return arg.startsWith(`${APP_PROTOCOL}://`) || decodeURIComponent(arg).startsWith(`${APP_PROTOCOL}://`)
      } catch {
        return false
      }
    })
    if (deepLinkUrl) {
      handleDeepLink(deepLinkUrl)
    }
  })
})

// 处理托盘/Dock 退出
app.on('before-quit', (event) => {
  if (forceQuit) {
    // 确认退出后先同步拦截一次，等知识库（LanceDB compact + 停 worker）与后端服务
    // 优雅收尾完成，再由 quitCoordinator 拉起待装更新或再次 app.quit() 放行退出。
    quitCoordinator.handleBeforeQuitWhenForced(event)
    return
  }

  if (isQuitting) {
    // 已在退出流程中（Cmd+Q 已触发），阻止重复
    event.preventDefault()
    return
  }

  // 托盘/Dock 退出：走终端确认逻辑（不需要防误触）
  isQuitting = true
  quitNeedsAntiMistouch = false
  event.preventDefault()

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (process.platform === 'darwin') {
      app.dock?.show()
    }
    mainWindow.show()
  }
  requestTerminalCountForQuit()
})

// 所有窗口关闭时的处理
// macOS 上 Cmd+W 只隐藏窗口不触发此事件；真正退出时由 before-quit 驱动（含统一异步收尾）
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// ==================== IPC 处理器 ====================

// PTY 相关
ipcMain.handle('pty:create', async (_event, options) => {
  await waitForPath()
  const { ptyService } = await rt()
  return ptyService.create(options)
})

ipcMain.handle('pty:write', async (_event, id: string, data: string) => {
  const { ptyService } = await rt()
  ptyService.write(id, data)
})

ipcMain.handle('pty:resize', async (_event, id: string, cols: number, rows: number) => {
  const { ptyService } = await rt()
  ptyService.resize(id, cols, rows)
})

ipcMain.handle('pty:executeInTerminal', async (_event, id: string, command: string, timeout?: number) => {
  const { ptyService } = await rt()
  return ptyService.executeInTerminal(id, command, timeout)
})

ipcMain.handle('pty:dispose', async (_event, id: string) => {
  const { ptyService } = await rt()
  ptyService.dispose(id)
})

ipcMain.handle('pty:getAvailableShells', async () => {
  const { ptyService } = await rt()
  return ptyService.getAvailableShells()
})

// PTY 数据订阅的取消函数存储（防止重复订阅导致数据多次发送）
const ptyDataUnsubscribes = new Map<string, () => void>()

// PTY 数据输出 - 转发到渲染进程
ipcMain.on('pty:subscribe', (event, id: string) => {
  void (async () => {
    const { ptyService, terminalAwarenessService } = await rt()
    const oldUnsubscribe = ptyDataUnsubscribes.get(id)
    if (oldUnsubscribe) {
      oldUnsubscribe()
      ptyDataUnsubscribes.delete(id)
    }

    const coalescer = createTerminalDataCoalescer((data: string) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send(`pty:data:${id}`, data)
        }
        const lineCount = (data.match(/[\n\r]/g) || []).length
        terminalAwarenessService.trackOutput(id, lineCount, data.length)
      } catch {
        // 忽略发送错误（窗口可能已关闭）
      }
    })

    const unsubscribe = ptyService.onData(id, (data: string) => {
      try {
        coalescer.push(data)
      } catch {
        // 忽略发送错误（窗口可能已关闭）
      }
    })
    ptyDataUnsubscribes.set(id, () => {
      unsubscribe()
      coalescer.dispose()
    })
  })()
})

// SSH 相关
ipcMain.handle('ssh:connect', async (_event, config, options?: { reuseId?: string; attemptId?: string }) => {
  try {
    const { sshService } = await rt()
    return await sshService.connect(config, options)
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err))
  }
})

ipcMain.handle('ssh:acceptChangedHostKey', async (_event, host: string, port: number) => {
  const { getSshHostKeyStore } = await import('./services/ssh-host-key')
  if (typeof host !== 'string' || typeof port !== 'number') return false
  return getSshHostKeyStore().acceptChanged(host, port)
})

// 用户放弃连接：掐断仍在握手中的尝试（会话 id 此时还不存在，按 attemptId 定位）
ipcMain.handle('ssh:cancelConnect', async (_event, attemptId: string) => {
  const { sshService } = await rt()
  return sshService.cancelConnect(attemptId)
})

ipcMain.handle('ssh:write', async (_event, id: string, data: string) => {
  const { sshService } = await rt()
  sshService.write(id, data)
})

ipcMain.handle('ssh:resize', async (_event, id: string, cols: number, rows: number) => {
  const { sshService } = await rt()
  sshService.resize(id, cols, rows)
})

ipcMain.handle('ssh:disconnect', async (_event, id: string) => {
  const unsubscribe = sshDataUnsubscribes.get(id)
  if (unsubscribe) {
    unsubscribe()
    sshDataUnsubscribes.delete(id)
  }
  const disconnectUnsub = sshDisconnectUnsubscribes.get(id)
  if (disconnectUnsub) {
    disconnectUnsub()
    sshDisconnectUnsubscribes.delete(id)
  }
  const { sshService } = await rt()
  sshService.disconnect(id)
})

// SSH 数据订阅的取消函数存储
const sshDataUnsubscribes = new Map<string, () => void>()
// SSH 断开连接订阅的取消函数存储
const sshDisconnectUnsubscribes = new Map<string, () => void>()

ipcMain.on('ssh:subscribe', (event, id: string) => {
  void (async () => {
    const { sshService, terminalAwarenessService } = await rt()
    const oldDataUnsubscribe = sshDataUnsubscribes.get(id)
    if (oldDataUnsubscribe) {
      oldDataUnsubscribe()
      sshDataUnsubscribes.delete(id)
    }
    const oldDisconnectUnsubscribe = sshDisconnectUnsubscribes.get(id)
    if (oldDisconnectUnsubscribe) {
      oldDisconnectUnsubscribe()
      sshDisconnectUnsubscribes.delete(id)
    }

    const coalescer = createTerminalDataCoalescer((data: string) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send(`ssh:data:${id}`, data)
        }
        const lineCount = (data.match(/[\n\r]/g) || []).length
        terminalAwarenessService.trackOutput(id, lineCount, data.length)
      } catch {
        // 忽略发送错误
      }
    })

    const dataUnsubscribe = sshService.onData(id, (data: string) => {
      try {
        coalescer.push(data)
      } catch {
        // 忽略发送错误
      }
    })
    sshDataUnsubscribes.set(id, () => {
      dataUnsubscribe()
      coalescer.dispose()
    })

    const disconnectUnsubscribe = sshService.onDisconnect(id, (disconnectEvent) => {
      coalescer.flush()
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send(`ssh:disconnected:${id}`, {
            reason: disconnectEvent.reason,
            error: disconnectEvent.error?.message
          })
        }
      } catch {
        // 忽略发送错误
      }
      sshDataUnsubscribes.delete(id)
      sshDisconnectUnsubscribes.delete(id)
    })
    sshDisconnectUnsubscribes.set(id, disconnectUnsubscribe)
  })()
})

// SSH 取消订阅
ipcMain.on('ssh:unsubscribe', (_event, id: string) => {
  const dataUnsubscribe = sshDataUnsubscribes.get(id)
  if (dataUnsubscribe) {
    dataUnsubscribe()
    sshDataUnsubscribes.delete(id)
  }
  const disconnectUnsubscribe = sshDisconnectUnsubscribes.get(id)
  if (disconnectUnsubscribe) {
    disconnectUnsubscribe()
    sshDisconnectUnsubscribes.delete(id)
  }
})

// ==================== 终端状态服务 ====================

ipcMain.handle('terminalState:init', async (_event, id: string, type: 'local' | 'ssh', initialCwd?: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.initTerminal(id, type, initialCwd)
})

ipcMain.handle('terminalState:remove', async (_event, id: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.removeTerminal(id)
})

ipcMain.handle('terminalState:get', async (_event, id: string): Promise<TerminalState | undefined> => {
  const { terminalStateService } = await rt()
  return terminalStateService.getState(id)
})

ipcMain.handle('terminalState:getCwd', async (_event, id: string): Promise<string> => {
  const { terminalStateService } = await rt()
  return terminalStateService.getCwd(id)
})

ipcMain.handle('terminalState:refreshCwd', async (_event, id: string): Promise<string> => {
  const { terminalStateService } = await rt()
  return terminalStateService.refreshCwd(id, 'command')
})

ipcMain.handle('terminalState:updateCwd', async (_event, id: string, newCwd: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.updateCwd(id, newCwd)
})

ipcMain.handle('terminalState:handleInput', async (_event, id: string, input: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.handleInput(id, input)
})

ipcMain.handle('terminalState:getIdleState', async (_event, id: string): Promise<boolean> => {
  const { terminalStateService } = await rt()
  const state = terminalStateService.getState(id)
  return state?.isIdle ?? true
})

// ==================== 命令执行追踪 ====================

ipcMain.handle('terminalState:startExecution', async (
  _event,
  id: string,
  command: string,
  options?: { source?: 'user' | 'agent'; agentStepTitle?: string }
): Promise<CommandExecution | null> => {
  const { terminalStateService } = await rt()
  return terminalStateService.startCommandExecution(id, command, options)
})

ipcMain.handle('terminalState:appendOutput', async (_event, id: string, output: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.appendCommandOutput(id, output)
})

ipcMain.handle('terminalState:completeExecution', async (
  _event,
  id: string,
  exitCode?: number,
  status?: 'completed' | 'failed' | 'timeout' | 'cancelled'
): Promise<CommandExecution | null> => {
  const { terminalStateService } = await rt()
  return terminalStateService.completeCommandExecution(id, exitCode, status)
})

ipcMain.handle('terminalState:getCurrentExecution', async (_event, id: string): Promise<CommandExecution | undefined> => {
  const { terminalStateService } = await rt()
  return terminalStateService.getCurrentExecution(id)
})

ipcMain.handle('terminalState:getExecutionHistory', async (_event, id: string, limit?: number): Promise<CommandExecution[]> => {
  const { terminalStateService } = await rt()
  return terminalStateService.getExecutionHistory(id, limit)
})

ipcMain.handle('terminalState:getLastExecution', async (_event, id: string): Promise<CommandExecution | undefined> => {
  const { terminalStateService } = await rt()
  return terminalStateService.getLastExecution(id)
})

ipcMain.handle('terminalState:clearExecutionHistory', async (_event, id: string) => {
  const { terminalStateService } = await rt()
  terminalStateService.clearExecutionHistory(id)
})

// ==================== 终端感知服务 ====================

ipcMain.handle('terminalAwareness:getAwareness', async (_event, ptyId: string): Promise<TerminalAwareness> => {
  const { terminalAwarenessService } = await rt()
  return terminalAwarenessService.getAwareness(ptyId)
})

ipcMain.handle('terminalAwareness:trackOutput', async (_event, ptyId: string, lineCount: number) => {
  const { terminalAwarenessService } = await rt()
  terminalAwarenessService.trackOutput(ptyId, lineCount)
})

ipcMain.handle('terminalAwareness:getVisibleContent', async (_event, ptyId: string): Promise<string[] | null> => {
  const { terminalAwarenessService } = await rt()
  return terminalAwarenessService.getVisibleContent(ptyId)
})

ipcMain.handle('terminalAwareness:canExecute', async (_event, ptyId: string): Promise<boolean> => {
  const { terminalAwarenessService } = await rt()
  return terminalAwarenessService.canExecute(ptyId)
})

ipcMain.handle('terminalAwareness:getPreExecutionAdvice', async (_event, ptyId: string, command: string) => {
  const { terminalAwarenessService } = await rt()
  return terminalAwarenessService.getPreExecutionAdvice(ptyId, command)
})

ipcMain.handle('terminalAwareness:clear', async (_event, ptyId: string) => {
  const { terminalAwarenessService } = await rt()
  terminalAwarenessService.clearTerminal(ptyId)
})

// AI 相关
ipcMain.handle('ai:chat', async (_event, messages, profileId?: string) => {
  return aiService.chat(messages, profileId)
})

ipcMain.handle('ai:testApiKey', async (_event, profile) => {
  return aiService.testApiKey(profile)
})

ipcMain.handle('ai:fetchModels', async (_event, profile) => {
  return aiService.fetchModels(profile)
})

ipcMain.handle('ai:chatStream', async (event, messages, profileId?: string, requestId?: string) => {
  // 使用传入的 requestId 或生成新的 streamId
  const streamId = requestId || Date.now().toString()
  aiService.chatStream(
    messages,
    (chunk: string) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(`ai:stream:${streamId}`, { chunk })
      }
    },
    () => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(`ai:stream:${streamId}`, { done: true })
      }
    },
    (error: string) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(`ai:stream:${streamId}`, { error })
      }
    },
    profileId,
    streamId  // 传递 requestId 给 AI 服务
  )
  return streamId
})

ipcMain.handle('ai:abort', async (_event, requestId?: string) => {
  aiService.abort(requestId)
})

// 应用信息
ipcMain.handle('app:getVersion', async () => {
  return APP_VERSION
})

ipcMain.handle('app:getReviewLane', async () => {
  return getReviewLane()
})

ipcMain.handle('app:getMessagingDocsPath', async () => {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'docs', 'messaging')
  }
  return path.join(__dirname, '..', 'docs', 'messaging')
})

// 打开路径（文件或目录）
// resolveOpenablePath: 展开 `~` + 反转义 shell 转义符（如 `Application\ Support`）
// Agent 工具卡片可能传入这两种形式，Electron shell.openPath 都不直接支持
ipcMain.handle('shell:openPath', async (_event, targetPath: string) => {
  return shell.openPath(resolveOpenablePath(targetPath))
})

// 在文件管理器中显示文件（文件不存在时 fallback 到打开父目录）
ipcMain.handle('shell:showItemInFolder', async (_event, fullPath: string) => {
  const resolved = resolveOpenablePath(fullPath)
  if (fs.existsSync(resolved)) {
    shell.showItemInFolder(resolved)
  } else {
    const dir = path.dirname(resolved)
    if (dir && fs.existsSync(dir)) {
      await shell.openPath(dir)
    }
  }
})

// 弹原生"保存为"对话框写入图片到磁盘。
// 由前端预先把图片渲染成多种格式的 buffer/text 一起传过来；
// 用户在原生对话框里选格式（PNG/JPG/SVG），主进程按选定的扩展名挑对应数据写盘。
//
// 入参契约：
//   defaultName: 不带扩展名的默认文件名，如 'chart-1730000000000'
//   filters: 文件类型选项数组（顺序 = 优先级，第一项默认）
//     每项 { label: 'PNG (推荐)', extensions: ['png'] }
//   buffers: { png?: ArrayBuffer, jpg?: ArrayBuffer, svg?: string, ... }
//     key 必须等于对应 extensions[0]（jpeg 统一用 jpg）
//
// 返回 { saved: boolean, filePath?, filename? }；用户取消时 saved=false。
ipcMain.handle('image:saveWithDialog', async (event, payload: {
  defaultName: string
  filters: Array<{ label: string; extensions: string[] }>
  buffers: Record<string, ArrayBuffer | Uint8Array | string>
}) => {
  const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow
  if (!win) throw new Error('image:saveWithDialog: no parent window')
  if (!payload.filters?.length) throw new Error('image:saveWithDialog: filters required')

  const defaultExt = payload.filters[0].extensions[0]
  const result = await dialog.showSaveDialog(win, {
    defaultPath: `${payload.defaultName}.${defaultExt}`,
    filters: payload.filters.map(f => ({ name: f.label, extensions: f.extensions }))
  })
  if (result.canceled || !result.filePath) return { saved: false }

  // jpeg → jpg 归一，方便用 buffers 字典查找；若系统对话框未附带扩展名，则按默认扩展名补齐
  const rawExt = path.extname(result.filePath).toLowerCase().replace('.', '')
  const normalizedExt = rawExt === 'jpeg' ? 'jpg' : rawExt
  const ext = normalizedExt || defaultExt
  const targetPath = normalizedExt ? result.filePath : `${result.filePath}.${defaultExt}`
  const data = payload.buffers[ext]
  if (data === undefined) {
    throw new Error(`image:saveWithDialog: no buffer provided for extension ".${rawExt}"`)
  }

  let bytes: Buffer
  if (typeof data === 'string') {
    bytes = Buffer.from(data, 'utf-8')
  } else if (Buffer.isBuffer(data)) {
    bytes = data
  } else if (data instanceof Uint8Array) {
    bytes = Buffer.from(data)
  } else {
    bytes = Buffer.from(new Uint8Array(data))
  }

  await fs.promises.writeFile(targetPath, bytes)
  return { saved: true, filePath: targetPath, filename: path.basename(targetPath) }
})

// 写入图片到系统剪贴板。
// 静态图由前端转成 PNG buffer 传入，动图 GIF 由前端直传原始 GIF buffer（保留动画帧）；
// 走 Electron 原生 clipboard 模块——绕开浏览器 navigator.clipboard.write
// 在 document focus / Permissions Policy 上的各种限制（Cmd+C 触发时常报
// "Write permission denied"）。
ipcMain.handle('clipboard:writeImage', async (_event, payload: ArrayBuffer | Uint8Array) => {
  await writeImageBufferToClipboard(payload, {
    clipboard,
    ClipboardItem,
    nativeImage,
    tempDir: app.getPath('temp'),
  })
})

// PATH 环境变量状态
ipcMain.handle('path:isReady', async () => {
  return isPathReady()
})

ipcMain.handle('path:waitReady', async () => {
  await waitForPath()
  return true
})

// 关闭当前窗口
ipcMain.handle('window:close', async () => {
  mainWindow?.close()
})

// 查询当前窗口是否处于全屏（用于渲染端初始化时读取状态）
ipcMain.handle('window:isFullScreen', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  return mainWindow.isFullScreen()
})

// 响应终端数量查询，决定是否需要确认退出
ipcMain.on('window:terminalCountResponse', (_event, counts: Partial<QuitConfirmCounts> | undefined) => {
  const safe = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)
  void proceedQuitAfterCount({ terminals: safe(counts?.terminals), runningTasks: safe(counts?.runningTasks) })
})

// 强制退出（跳过确认）
ipcMain.handle('window:forceQuit', async () => {
  forceQuit = true
  mainWindow?.close()
})

// Windows 焦点恢复：渲染进程检测到输入元素无法接收键盘事件时，主动请求 webContents 获得焦点
ipcMain.on('window:focusWebContents', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const windowFocused = mainWindow.isFocused()
  // 诊断日志：下次再收到"输入框点不出光标"反馈时，日志可直接区分
  // 窗口级焦点丢失（激活态损坏）与渲染端 DOM 焦点丢失
  log.info(`[focus] focusWebContents requested (windowFocused=${windowFocused})`)
  if (!windowFocused) {
    // 窗口级焦点都丢了时仅 webContents.focus() 不够，先恢复窗口焦点
    mainWindow.focus()
  }
  mainWindow.webContents.focus()
})

// ==================== Windows 自绘标题栏控制 ====================
// frame:false 后窗口没有原生 min/max/close，渲染端 WindowControls 通过这些 IPC 操作窗口。
// macOS / Linux 走原生标题栏，不会调用这些 IPC，调到了也安全（仅作用于 mainWindow）。

ipcMain.on('window:minimize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.minimize()
})

ipcMain.on('window:toggleMaximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow.maximize()
  }
})

// 渲染端初始化时查询当前最大化状态，避免按钮图标错位
ipcMain.handle('window:isMaximized', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  return mainWindow.isMaximized()
})

// frame:false 下 Electron 不会绘制原生菜单栏，渲染端的汉堡按钮通过此 IPC
// 唤起 menuService 注册的应用菜单（role/accelerator/勾选状态全部由 Electron 处理）。
// 坐标 x/y 是渲染端按钮在窗口客户区内的坐标，由前端通过 getBoundingClientRect 提供。
ipcMain.on('window:popupAppMenu', (_event, position?: { x: number; y: number }) => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const menu = Menu.getApplicationMenu()
  if (!menu) return
  // 不传坐标时让 Electron 在鼠标位置弹出（兼容键盘快捷键唤起场景）
  if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
    menu.popup({ window: mainWindow, x: Math.round(position.x), y: Math.round(position.y) })
  } else {
    menu.popup({ window: mainWindow })
  }
})

// ==================== 自动更新 ====================

// 配置自动更新
autoUpdater.autoDownload = false
autoUpdater.autoInstallOnAppQuit = false

// 更新源定义
type UpdateSource = import('@shared/types').UpdateSource

function githubFeed(): GithubOptions | null {
  const github = oemResolved.distribution.github
  if (!github) return null
  return { provider: 'github', owner: github.owner, repo: github.repo }
}

function ossFeed(): GenericServerOptions | null {
  const url = oemResolved.distribution.updateRoot
  if (!url) return null
  return {
    provider: 'generic',
    url,
    channel: 'latest',
    // 阿里云 OSS 不支持 multipart Range（多段只回第一段），开着会导致差分校验失败并回退全量
    useMultipleRangeRequest: false,
  }
}

function updateSourceEnabled(source: UpdateSource): boolean {
  return source === 'github' ? Boolean(githubFeed()) : Boolean(ossFeed())
}

const UPDATE_SOURCE_LABELS: Record<UpdateSource, { zh: string; en: string }> = {
  github: { zh: 'GitHub（国际）', en: 'GitHub (Global)' },
  oss: { zh: '阿里云（国内加速）', en: 'Alibaba Cloud (China)' },
}

const CHINA_TIMEZONES = new Set([
  'Asia/Shanghai', 'Asia/Chongqing', 'Asia/Urumqi', 'Asia/Harbin',
  'Asia/Hong_Kong', 'Asia/Macau',
])

function isLikelyChinaTimezone(): boolean {
  try {
    return CHINA_TIMEZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone)
  } catch {
    return false
  }
}

async function measureLatency(url: string, timeoutMs = 5000): Promise<number> {
  const { net } = await import('electron')
  return new Promise<number>((resolve) => {
    const start = Date.now()
    const request = net.request({ url, method: 'HEAD' })
    const timer = setTimeout(() => { request.abort(); resolve(Infinity) }, timeoutMs)
    request.on('response', () => { clearTimeout(timer); resolve(Date.now() - start) })
    request.on('error', () => { clearTimeout(timer); resolve(Infinity) })
    request.end()
  })
}

const LATENCY_FILE = process.platform === 'darwin' ? 'latest-mac.yml'
  : process.platform === 'win32' ? 'latest.yml'
  : 'latest-linux.yml'

async function selectFastestSource(): Promise<{ recommended: UpdateSource; latency: Record<UpdateSource, number> }> {
  const github = oemResolved.distribution.github
  const updateRoot = oemResolved.distribution.updateRoot
  const [githubLatency, ossLatency] = await Promise.all([
    github
      ? measureLatency(`https://github.com/${github.owner}/${github.repo}/releases/latest/download/${LATENCY_FILE}`)
      : Promise.resolve(Infinity),
    updateRoot
      ? measureLatency(`${updateRoot}${LATENCY_FILE}`)
      : Promise.resolve(Infinity),
  ])

  log.info(`AutoUpdater: 测速 — GitHub: ${githubLatency}ms, OSS: ${ossLatency}ms`)

  const latency: Record<UpdateSource, number> = { github: githubLatency, oss: ossLatency }

  if (!updateSourceEnabled('github')) return { recommended: 'oss', latency }
  if (!updateSourceEnabled('oss')) return { recommended: 'github', latency }

  if (ossLatency === Infinity && githubLatency === Infinity) {
    return { recommended: isLikelyChinaTimezone() ? 'oss' : 'github', latency }
  }
  if (ossLatency === Infinity) return { recommended: 'github', latency }
  if (githubLatency === Infinity) return { recommended: 'oss', latency }

  const recommended: UpdateSource = ossLatency < githubLatency * 0.8 ? 'oss'
    : githubLatency < ossLatency * 0.8 ? 'github'
    : isLikelyChinaTimezone() ? 'oss' : 'github'

  return { recommended, latency }
}

function applyUpdateSource(source: UpdateSource) {
  const feed = source === 'oss' ? ossFeed() : githubFeed()
  if (!feed) return
  autoUpdater.setFeedURL(feed)
  log.info(`AutoUpdater: 使用更新源: ${source}`)
}

let currentUpdateSource: UpdateSource = 'github'
let lastSpeedTestResult: { recommended: UpdateSource; latency: Record<UpdateSource, number> } | null = null
/** 用户选择「退出时安装」后为 true；真正退出时再非静默拉起 NSIS（可见进度） */
let pendingInstallOnQuit = false

function syncAutoInstallOnAppQuit(): void {
  // electron-updater 内置 autoInstallOnAppQuit 固定 /S 静默，看不到进度；
  // 始终关掉，改由 before-quit（forceQuit）里非静默 quitAndInstall。
  autoUpdater.autoInstallOnAppQuit = false
}

// 「开机启动」：配置只存用户意图，这里把意图应用到 OS 登录项。
// 仅打包态生效（开发态不污染系统登录项）；每次启动重放，Windows 更新后 exe 路径漂移可自愈。
function applyLoginItemSettings(): void {
  if (!app.isPackaged) return
  const openAtLogin = configService?.get('launchAtLogin') ?? false
  try {
    if (app.getLoginItemSettings().openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({ openAtLogin })
      log.info(`LoginItem: 开机启动已${openAtLogin ? '开启' : '关闭'}`)
    }
  } catch (e) {
    log.warn('LoginItem: 应用开机启动设置失败:', e)
  }
}

function resetPendingInstallOnQuit(): void {
  pendingInstallOnQuit = false
  syncAutoInstallOnAppQuit()
}

/** 退出流程中若已安排「退出时安装」，拉起带进度的 NSIS（非 /S）；实际已拉起返回 true */
function installPendingUpdateOnQuitVisible(): boolean {
  const installOnQuitEnabled = configService?.get('installUpdateOnQuit') ?? true
  if (!pendingInstallOnQuit || !installOnQuitEnabled) return false
  if (updateStatus.status !== 'downloaded') return false
  pendingInstallOnQuit = false
  try {
    // 非静默：展示 NSIS 进度；安装后是否拉起由 autoRunAppAfterInstall（默认 true）决定
    autoUpdater.quitAndInstall(false)
    return true
  } catch (e) {
    log.warn('AutoUpdater: 退出时安装失败:', e)
    return false
  }
}

// 更新状态
let updateStatus: {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  info?: {
    version?: string
    releaseNotes?: string
    releaseDate?: string
  }
  progress?: {
    percent: number
    bytesPerSecond: number
    total: number
    transferred: number
  }
  error?: string
  sources?: {
    current: UpdateSource
    recommended: UpdateSource
    latency: Record<UpdateSource, number>
    labels: Record<UpdateSource, { zh: string; en: string }>
  }
} = { status: 'idle' }

/** 手动/自动开始下载时立即切到 downloading，避免首个 progress 到来前 UI 仍停在 available 灰态 */
function emitDownloadingStarted(options?: { resetProgress?: boolean }): void {
  updateStatus = {
    status: 'downloading',
    info: updateStatus.info,
    sources: updateStatus.sources,
    progress: options?.resetProgress
      ? { percent: 0, bytesPerSecond: 0, total: 0, transferred: 0 }
      : (updateStatus.progress ?? {
          percent: 0,
          bytesPerSecond: 0,
          total: 0,
          transferred: 0,
        }),
  }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('downloading')
}

// 自动更新事件处理
autoUpdater.on('checking-for-update', () => {
  log.info('AutoUpdater: 正在检查更新...')
  updateStatus = { status: 'checking' }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('checking')
})

autoUpdater.on('update-available', (info) => {
  log.info('AutoUpdater: 发现新版本:', info.version)
  resetPendingInstallOnQuit()
  updateStatus = {
    status: 'available',
    info: {
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      releaseDate: info.releaseDate
    },
    ...(lastSpeedTestResult && {
      sources: {
        current: currentUpdateSource,
        recommended: lastSpeedTestResult.recommended,
        latency: lastSpeedTestResult.latency,
        labels: UPDATE_SOURCE_LABELS,
      }
    })
  }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('available')

  // 静默自动更新：自动下载
  if (configService?.get('autoDownloadUpdate')) {
    log.info('AutoUpdater: 静默模式，自动开始下载')
    emitDownloadingStarted()
    autoUpdater.downloadUpdate().catch(err => {
      log.warn('AutoUpdater: 自动下载失败:', err)
    })
  } else {
    emitUpdateMascotEvent('available', updateStatus.info)
  }
})

autoUpdater.on('update-not-available', () => {
  log.info('AutoUpdater: 当前已是最新版本')
  updateStatus = { status: 'not-available' }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('not-available')
})

autoUpdater.on('download-progress', (progress) => {
  log.info(`AutoUpdater: 下载进度: ${progress.percent.toFixed(1)}%`)
  // 必须保留 info.version：前端 handleStatus 无 version 会直接 return，下载中角标卡出不来
  updateStatus = {
    status: 'downloading',
    info: updateStatus.info,
    sources: updateStatus.sources,
    progress: {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      total: progress.total,
      transferred: progress.transferred
    }
  }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('downloading')
})

autoUpdater.on('update-downloaded', (info) => {
  log.info('AutoUpdater: 更新下载完成:', info.version)
  resetPendingInstallOnQuit()
  updateStatus = {
    status: 'downloaded',
    info: {
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      releaseDate: info.releaseDate
    }
  }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('downloaded')
  emitUpdateMascotEvent('downloaded', updateStatus.info)
})

autoUpdater.on('error', (error) => {
  log.error('AutoUpdater: 更新错误:', error)
  updateStatus = {
    status: 'error',
    // 保留更新信息：首选源下载失败后会换源重试，随后的进度广播靠 info.version 认出是同一个更新
    info: updateStatus.info,
    sources: updateStatus.sources,
    error: error.message || t('error.unknown')
  }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('error')
})

// 检查更新核心逻辑（含测速选源），供 IPC handler 和自动检查共用
async function performUpdateCheck(): Promise<{ success: boolean; updateInfo?: any; error?: string }> {
  if (!oemResolved.inAppUpdateEnabled) {
    log.info('AutoUpdater: 未配置更新地址，跳过检查')
    return { success: true }
  }
  if (!app.isPackaged) {
    log.info('AutoUpdater: 开发模式，跳过检查')
    return { success: true }
  }

  updateStatus = { status: 'checking' }
  mainWindow?.webContents.send('updater:status-changed', updateStatus)
  menuService.setUpdateStatus('checking')

  const speedResult = await selectFastestSource()
  lastSpeedTestResult = speedResult
  currentUpdateSource = speedResult.recommended
  applyUpdateSource(currentUpdateSource)

  const result = await autoUpdater.checkForUpdates()
  return { success: true, updateInfo: result?.updateInfo }
}

// IPC: 手动检查更新
ipcMain.handle('updater:checkForUpdates', async () => {
  try {
    if (!oemResolved.inAppUpdateEnabled) {
      return { success: true, status: updateStatus }
    }
    if (!app.isPackaged) {
      log.info('AutoUpdater: 开发模式，模拟检查更新')
      updateStatus = { status: 'checking' }
      mainWindow?.webContents.send('updater:status-changed', updateStatus)
      menuService.setUpdateStatus('checking')
      await new Promise(resolve => setTimeout(resolve, 1500))
      updateStatus = { status: 'not-available' }
      mainWindow?.webContents.send('updater:status-changed', updateStatus)
      menuService.setUpdateStatus('not-available')
      return { success: true, status: updateStatus }
    }
    return await performUpdateCheck()
  } catch (error) {
    log.error('AutoUpdater: 检查更新失败:', error)
    return { success: false, error: errMsg(error, 'error.checkUpdateFailed') }
  }
})

// 自动检查更新：启动后延迟检查 + 每 12 小时定期检查
const AUTO_CHECK_DELAY_MS = 60_000
const AUTO_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000

function scheduleAutoUpdateCheck() {
  if (IS_STEAM_BUILD || !app.isPackaged || !oemResolved.inAppUpdateEnabled) return

  const enabled = configService?.get('autoCheckUpdate') ?? true
  if (!enabled) {
    log.info('AutoUpdater: 自动检查更新已禁用')
    return
  }

  setTimeout(async () => {
    try {
      log.info('AutoUpdater: 启动后自动检查更新')
      await performUpdateCheck()
    } catch (error) {
      log.warn('AutoUpdater: 自动检查更新失败:', error)
    }
  }, AUTO_CHECK_DELAY_MS)

  setInterval(async () => {
    const stillEnabled = configService?.get('autoCheckUpdate') ?? true
    if (!stillEnabled) return
    if (updateStatus.status === 'downloading' || updateStatus.status === 'downloaded') return

    try {
      log.info('AutoUpdater: 定期自动检查更新')
      await performUpdateCheck()
    } catch (error) {
      log.warn('AutoUpdater: 定期检查更新失败:', error)
    }
  }, AUTO_CHECK_INTERVAL_MS)
}

// 切换更新源（用户手动选择）
ipcMain.handle('updater:setSource', async (_event, source: UpdateSource) => {
  if (source !== 'github' && source !== 'oss') return { success: false, error: t('error.invalidSource') }
  currentUpdateSource = source
  applyUpdateSource(source)
  if (updateStatus.sources) {
    updateStatus.sources.current = source
    mainWindow?.webContents.send('updater:status-changed', updateStatus)
  }
  return { success: true }
})

// 下载更新（支持指定源，失败自动回退到另一个源）
ipcMain.handle('updater:downloadUpdate', async (_event, preferredSource?: UpdateSource) => {
  try {
    if (!app.isPackaged) {
      log.info('AutoUpdater: 开发模式，模拟下载更新')
      return { success: false, error: t('error.devModeNoDownload') }
    }

    if (preferredSource && (preferredSource === 'github' || preferredSource === 'oss')) {
      currentUpdateSource = preferredSource
      applyUpdateSource(preferredSource)
    }

    emitDownloadingStarted()

    try {
      await autoUpdater.downloadUpdate()
      return { success: true, source: currentUpdateSource }
    } catch (primaryError) {
      const fallback: UpdateSource = currentUpdateSource === 'oss' ? 'github' : 'oss'
      if (!updateSourceEnabled(fallback)) throw primaryError
      log.warn(`AutoUpdater: ${currentUpdateSource} 下载失败，回退到 ${fallback}:`, primaryError)
      currentUpdateSource = fallback
      applyUpdateSource(fallback)

      if (updateStatus.sources) {
        updateStatus.sources.current = fallback
        mainWindow?.webContents.send('updater:status-changed', updateStatus)
      }

      emitDownloadingStarted({ resetProgress: true })
      await autoUpdater.downloadUpdate()
      return { success: true, source: fallback }
    }
  } catch (error) {
    log.error('AutoUpdater: 下载更新失败:', error)
    return { success: false, error: errMsg(error, 'error.downloadUpdateFailed') }
  }
})

// 安装更新并重启
// 不做安装前备份：NSIS 不覆盖 userData；schema 变更由启动时 migration 的 pre-migration 备份兜底
ipcMain.handle('updater:quitAndInstall', async () => {
  try {
    resetPendingInstallOnQuit()
    // 跳过托盘退出确认，直接进入安装
    forceQuit = true
    isQuitting = true
    // 先优雅释放知识库（LanceDB compact + 停 worker）及所有后端服务，再拉起 NSIS 安装器，
    // 避免安装器或 OS 在写入/压实半截强杀 worker 导致下次启动向量库损坏。
    await quitCoordinator.prepareQuitAndInstall(() => {
      // 非静默：展示 NSIS 安装进度（不带 /S）。isForceRunAfter 在非静默时被忽略，
      // 安装结束后是否拉起应用由 autoRunAppAfterInstall（默认 true）决定。
      autoUpdater.quitAndInstall(false)
    })
    return { success: true }
  } catch (error) {
    log.error('AutoUpdater: 安装更新失败:', error)
    return { success: false, error: errMsg(error, 'error.installUpdateFailed') }
  }
})

// 用户选择「退出时安装」：退出应用时再安装，不打断当前操作
ipcMain.handle('updater:deferInstall', async () => {
  if (updateStatus.status !== 'downloaded') {
    return { success: false, error: t('error.noDownloadedUpdate') }
  }
  pendingInstallOnQuit = true
  syncAutoInstallOnAppQuit()
  log.info('AutoUpdater: 已安排在退出时安装', updateStatus.info?.version)
  return { success: true }
})

ipcMain.handle('updater:isInstallDeferred', async () => ({
  deferred: pendingInstallOnQuit,
  version: updateStatus.info?.version,
}))

// 获取当前更新状态
ipcMain.handle('updater:getStatus', async () => {
  return updateStatus
})

// 配置相关
ipcMain.handle('config:get', async (_event, key: string) => {
  return configService.get(key as keyof typeof configService extends { get(key: infer K): unknown } ? K : never)
})

ipcMain.handle('config:set', async (_event, key: string, value: unknown) => {
  if (key === 'commandRiskPolicy') {
    // 经专用 setter 校验档位（禁止 safe），再广播到运行中 Agent
    configService.setCommandRiskPolicy(value as import('@shared/types').CommandRiskPolicy)
    try {
      const { agentService } = await rt()
      agentService.broadcastCommandRiskPolicy(configService.getCommandRiskPolicy())
    } catch (err) {
      log.warn('Failed to broadcast commandRiskPolicy to agents:', err)
    }
    return
  }
  if (key === 'uiZoomFactor') {
    if (typeof value === 'number' && Number.isFinite(value)) {
      commitUiZoomFactor(value)
    }
    return
  }
  if (key === 'logLevel') {
    if (isLogLevel(value)) {
      configService.setLogLevel(value)
      setBackendLogLevel(value)
    }
    return
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configService.set(key as any, value as any)
  if (key === 'installUpdateOnQuit' && value === false) {
    syncAutoInstallOnAppQuit()
  }
  if (key === 'launchAtLogin') {
    applyLoginItemSettings()
  }
})

ipcMain.handle('config:getAll', async () => {
  return configService.getAll()
})

ipcMain.handle('config:getRecoveryNotice', async () => {
  return configService.peekRecoveryNotice()
})

ipcMain.handle('config:dismissRecoveryNotice', async () => {
  configService.dismissRecoveryNotice()
})

// AI 配置
ipcMain.handle('config:getAiProfiles', async () => {
  return configService.getAiProfiles()
})

ipcMain.handle('config:setAiProfiles', async (_event, profiles) => {
  configService.setAiProfiles(profiles)
})

ipcMain.handle('config:getActiveAiProfile', async () => {
  return configService.getActiveAiProfile()
})

ipcMain.handle('config:setActiveAiProfile', async (_event, profileId: string) => {
  configService.setActiveAiProfile(profileId)
})

ipcMain.handle('config:hasVisionCapability', async () => {
  return configService.hasVisionCapability()
})

// SSH 会话配置
ipcMain.handle('config:getSshSessions', async () => {
  return configService.getSshSessions()
})

ipcMain.handle('config:setSshSessions', async (_event, sessions) => {
  configService.setSshSessions(sessions)
})

// 会话分组配置
ipcMain.handle('config:getSessionGroups', async () => {
  return configService.getSessionGroups()
})

ipcMain.handle('config:setSessionGroups', async (_event, groups) => {
  configService.setSessionGroups(groups)
})

// 主题配置
ipcMain.handle('config:getTheme', async () => {
  return configService.getTheme()
})

ipcMain.handle('config:setTheme', async (_event, theme: string) => {
  configService.setTheme(theme)
})

// UI 主题配置
ipcMain.handle('config:getUiTheme', async () => {
  return configService.getUiTheme()
})

ipcMain.handle('config:setUiTheme', async (_event, theme: string) => {
  configService.setUiTheme(theme as UiThemeName)
})

// UI 主题模式（manual / auto），auto 模式下跟随系统外观
ipcMain.handle('config:getUiThemeMode', async () => {
  return configService.getUiThemeMode()
})

ipcMain.handle('config:setUiThemeMode', async (_event, mode: string) => {
  configService.setUiThemeMode(mode as UiThemeMode)
})

// 系统当前外观（dark/light），用于 auto 模式下解析实际生效的主题
ipcMain.handle('system:getColorScheme', async () => {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
})

// 系统外观切换时广播给所有渲染进程
nativeTheme.on('updated', () => {
  const scheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('system:colorSchemeChanged', scheme)
    }
  }
})

// Agent MBTI 配置
ipcMain.handle('config:getAgentMbti', async () => {
  return configService.getAgentMbti()
})

ipcMain.handle('config:setAgentMbti', async (_event, mbti: string | null) => {
  configService.setAgentMbti(mbti as import('./services/config.service').AgentMbtiType)
})

// Agent 调试模式
ipcMain.handle('config:getAgentDebugMode', async () => {
  return configService.getAgentDebugMode()
})

ipcMain.handle('config:setAgentDebugMode', async (_event, enabled: boolean) => {
  configService.setAgentDebugMode(enabled)
})

// AI Debug 窗口
// 先移除可能已存在的 handlers（ai-debug.service.ts 中已注册了一些）
try { ipcMain.removeHandler('aiDebug:openWindow') } catch { /* ignore */ }
try { ipcMain.removeHandler('aiDebug:closeWindow') } catch { /* ignore */ }

ipcMain.handle('aiDebug:openWindow', async () => {
  createAiDebugWindow()
})

ipcMain.handle('aiDebug:closeWindow', async () => {
  if (aiDebugWindow && !aiDebugWindow.isDestroyed()) {
    aiDebugWindow.close()
    return { closed: true }
  }
  return { closed: false }
})

try { ipcMain.removeHandler('llmBench:openWindow') } catch { /* ignore */ }
ipcMain.handle('llmBench:openWindow', async () => {
  createLlmBenchWindow()
})

// 注意: aiDebug:isWindowOpen 已在 ai-debug.service.ts 中注册，这里不重复注册

// 首次设置向导
ipcMain.handle('config:getSetupCompleted', async () => {
  return configService.getSetupCompleted()
})

ipcMain.handle('config:setSetupCompleted', async (_event, completed: boolean) => {
  configService.setSetupCompleted(completed)
  // 首次启动：向导完成后触发延迟的重量级初始化（LanceDB / 后端服务）。
  // 用 setImmediate 让本次 IPC 先返回渲染端，再开始可能阻塞主线程的原生模块加载，
  // 保证渲染端能收到响应并继续执行 initializeApp()，不会在 await 处死等。
  if (completed && resolveSetupDone) {
    const trigger = resolveSetupDone
    resolveSetupDone = null
    log.info('[startup] 引导向导完成，将在下一 tick 触发延迟初始化')
    setImmediate(trigger)
  }
})

// Agent 诞生引导
ipcMain.handle('config:getAgentOnboardingCompleted', async () => {
  return configService.getAgentOnboardingCompleted()
})

// 语言设置
ipcMain.handle('config:getLanguage', async () => {
  return configService.getLanguage()
})

ipcMain.handle('config:setLanguage', async (_event, language: string) => {
  configService.setLanguage(language as import('./services/config.service').LocaleType)
  // 更新窗口标题以反映语言变化
  if (mainWindow) {
    mainWindow.setTitle(getAppTitle(language))
  }
  // 更新菜单栏语言
  menuService.updateMenu(language)
  updateMainI18nLocale(language.startsWith('zh') ? 'zh-CN' : 'en-US')
  updateTrayMenu()
})

// 快捷键变更时重建菜单
ipcMain.handle('config:setKeyboardShortcuts', async (_event, shortcuts: KeyboardShortcuts) => {
  if (!shortcuts || typeof shortcuts !== 'object') return
  const defaults = DEFAULT_KEYBOARD_SHORTCUTS
  const validKeys = Object.keys(defaults) as (keyof KeyboardShortcuts)[]
  const sanitized: KeyboardShortcuts = { ...defaults }
  for (const key of validKeys) {
    sanitized[key] = typeof shortcuts[key] === 'string' ? shortcuts[key] : defaults[key]
  }
  configService.set('keyboardShortcuts', sanitized)
  menuService.updateMenu(undefined, sanitized)
  updateScreenshotGlobalShortcut(sanitized.captureScreenshot)
})

ipcMain.on('menu:setTerminalState', (_event, hasTerminal: boolean) => {
  menuService.setHasTerminal(Boolean(hasTerminal))
})

ipcMain.on('menu:setAiPanelState', (_event, available: boolean) => {
  menuService.setHasAiPanel(Boolean(available))
})

ipcMain.handle('config:getSponsorStatus', async () => {
  return configService.getSponsorStatus()
})

ipcMain.handle('config:setSponsorStatus', async (_event, status: boolean) => {
  configService.setSponsorStatus(status)
})

// 排序设置
ipcMain.handle('config:getSessionSortBy', async () => {
  return configService.getSessionSortBy()
})

ipcMain.handle('config:setSessionSortBy', async (_event, sortBy: string) => {
  configService.setSessionSortBy(sortBy as import('./services/config.service').SessionSortBy)
})

ipcMain.handle('config:getDefaultGroupSortOrder', async () => {
  return configService.getDefaultGroupSortOrder()
})

ipcMain.handle('config:setDefaultGroupSortOrder', async (_event, order: number) => {
  configService.setDefaultGroupSortOrder(order)
})

// 文件书签相关
ipcMain.handle('config:getFileBookmarks', async () => {
  return configService.getFileBookmarks()
})

ipcMain.handle('config:setFileBookmarks', async (_event, bookmarks) => {
  configService.setFileBookmarks(bookmarks)
})

ipcMain.handle('config:addFileBookmark', async (_event, bookmark) => {
  configService.addFileBookmark(bookmark)
})

ipcMain.handle('config:updateFileBookmark', async (_event, bookmark) => {
  configService.updateFileBookmark(bookmark)
})

ipcMain.handle('config:deleteFileBookmark', async (_event, id: string) => {
  configService.deleteFileBookmark(id)
})

ipcMain.handle('config:getLocalBookmarks', async () => {
  return configService.getLocalBookmarks()
})

ipcMain.handle('config:getRemoteBookmarks', async (_event, hostId?: string) => {
  return configService.getRemoteBookmarks(hostId)
})

// AI Rules 相关
ipcMain.handle('config:getAiRules', async () => {
  return configService.getAiRules()
})

ipcMain.handle('config:setAiRules', async (_event, rules: string) => {
  configService.setAiRules(rules)
})

// Agent 个性描述（legacy，保留兼容）
ipcMain.handle('config:getAgentPersonalityText', async () => {
  return configService.getAgentPersonalityText()
})

ipcMain.handle('config:setAgentPersonalityText', async (_event, text: string) => {
  configService.setAgentPersonalityText(text)
})

// Agent 身份文件（IDENTITY.md / SOUL.md / HEARTBEAT.md）
ipcMain.handle('workspace:savePastedImage', async (_event, dataUrl: string, suggestedName?: string, maxBytes?: number) => {
  try {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      return { success: false, error: 'invalid data url' }
    }
    const filePath = savePastedImage(
      dataUrl,
      typeof suggestedName === 'string' ? suggestedName : undefined,
      typeof maxBytes === 'number' ? maxBytes : undefined,
    )
    return { success: true, filePath }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'save failed' }
  }
})

ipcMain.handle('workspace:deletePastedImage', async (_event, filePath: string) => {
  if (typeof filePath !== 'string') return { success: false }
  return { success: deletePastedImage(filePath) }
})

ipcMain.handle('agent:readIdentityFile', async (_event, filename: string) => {
  switch (filename) {
    case 'IDENTITY.md': return readIdentityFile()
    case 'SOUL.md': return readSoulFile()
    case 'HEARTBEAT.md': return readHeartbeatFile()
    default: return ''
  }
})

ipcMain.handle('agent:writeIdentityFile', async (_event, filename: string, content: string) => {
  const workspace = getWorkspacePath()
  fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, filename), content, 'utf-8')
})

// AI 名字
ipcMain.handle('config:getAgentName', async () => {
  return configService.getAgentName()
})

ipcMain.handle('config:setAgentName', async (_event, name: string) => {
  configService.setAgentName(name)
})

// AI 头像
ipcMain.handle('config:getAgentAvatar', async () => {
  return configService.getAgentAvatar()
})

ipcMain.handle('config:setAgentAvatar', async (_event, dataUrl: string) => {
  configService.setAgentAvatar(dataUrl)
})

// 日志级别
ipcMain.handle('config:getLogLevel', async () => {
  return configService.getLogLevel()
})

ipcMain.handle('config:setLogLevel', async (_event, level: string) => {
  if (!isLogLevel(level)) return
  configService.setLogLevel(level)
  setBackendLogLevel(level)
})

ipcMain.handle('config:getLogDir', async () => {
  return getLogDir()
})

ipcMain.handle('config:openLogDir', async () => {
  const logDir = getLogDir()
  if (logDir) {
    const { shell } = require('electron')
    shell.openPath(logDir)
  }
})

// ==================== 崩溃诊断 ====================

ipcMain.handle('diagnostics:getCrashSummary', async () => {
  return getDiagnosticsService().getCrashSummary()
})

ipcMain.handle('diagnostics:getCrashSummaryText', async () => {
  return getDiagnosticsService().getCrashSummaryText()
})

ipcMain.handle('diagnostics:createPackage', async (_event, options?: { chooseLocation?: boolean }) => {
  let targetPath: string | undefined
  if (options?.chooseLocation) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const result = await dialog.showSaveDialog({
      defaultPath: `sailfish-diagnostics-${stamp}.zip`,
      filters: [{ name: 'Zip', extensions: ['zip'] }],
    })
    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true }
    }
    targetPath = result.filePath
  }
  return getDiagnosticsService().createPackage(targetPath)
})

ipcMain.handle('diagnostics:revealPackage', async (_event, filePath: string) => {
  shell.showItemInFolder(filePath)
})

ipcMain.handle('diagnostics:getNotifyEnabled', async () => {
  return configService.getCrashNotifyEnabled()
})

ipcMain.handle('diagnostics:setNotifyEnabled', async (_event, enabled: boolean) => {
  configService.setCrashNotifyEnabled(enabled)
})

// ==================== 应用内问题反馈 ====================

let feedbackServiceInstance: FeedbackService | null = null
function getFeedbackService(): FeedbackService {
  if (!feedbackServiceInstance) {
    feedbackServiceInstance = new FeedbackService({
      diagnostics: getDiagnosticsService(),
    })
  }
  return feedbackServiceInstance
}

ipcMain.handle('feedback:getDiagnosticsPreview', async () => {
  return getFeedbackService().getDiagnosticsPreview()
})

ipcMain.handle('feedback:submit', async (_event, request: import('@sailfish/shared-types').FeedbackSubmitRequest) => {
  return getFeedbackService().submit(request)
})

ipcMain.handle('feedback:exportOfflinePackage', async (_event, request: import('@sailfish/shared-types').FeedbackSubmitRequest) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const result = await dialog.showSaveDialog({
    defaultPath: `sailfish-feedback-${stamp}.zip`,
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  })
  if (result.canceled || !result.filePath) {
    return { success: false, canceled: true }
  }
  return getFeedbackService().exportOfflinePackage(request, result.filePath)
})

ipcMain.handle('feedback:revealFile', async (_event, filePath: string) => {
  if (filePath) shell.showItemInFolder(filePath)
})

// ==================== 定时任务调度相关 ====================

ipcMain.handle('scheduler:getTasks', async () => {
  return (await ensureSchedulerService()).getTasks()
})

ipcMain.handle('scheduler:getTask', async (_event, id: string) => {
  return (await ensureSchedulerService()).getTask(id)
})

ipcMain.handle('scheduler:createTask', async (_event, params: CreateTaskParams) => {
  return (await ensureSchedulerService()).createTask(params)
})

ipcMain.handle('scheduler:updateTask', async (_event, id: string, updates: Partial<CreateTaskParams>) => {
  return (await ensureSchedulerService()).updateTask(id, updates)
})

ipcMain.handle('scheduler:deleteTask', async (_event, id: string) => {
  return (await ensureSchedulerService()).deleteTask(id)
})

ipcMain.handle('scheduler:toggleTask', async (_event, id: string) => {
  return (await ensureSchedulerService()).toggleTask(id)
})

ipcMain.handle('scheduler:runTask', async (_event, id: string) => {
  return (await ensureSchedulerService()).runTask(id)
})

ipcMain.handle('scheduler:getHistory', async (_event, taskId?: string, limit?: number) => {
  return (await ensureSchedulerService()).getHistory(taskId, limit)
})

ipcMain.handle('scheduler:clearHistory', async (_event, taskId?: string) => {
  return (await ensureSchedulerService()).clearHistory(taskId)
})

ipcMain.handle('scheduler:getSshSessions', async () => {
  return (await ensureSchedulerService()).getSshSessions()
})

ipcMain.handle('scheduler:isTaskRunning', async (_event, taskId: string) => {
  return (await ensureSchedulerService()).isTaskRunning(taskId)
})

ipcMain.handle('scheduler:getRunningTasks', async () => {
  return (await ensureSchedulerService()).getRunningTasks()
})

// ==================== Local Todo IPC（面板；与 Agent todo_* 共用 store）====================

function broadcastTodoChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('todo:changed')
      }
    } catch (e) {
      log.warn('todo:changed broadcast failed:', e)
    }
  }
}

onTodoStoreChanged(broadcastTodoChanged)

ipcMain.handle('todo:list', async (_event, filter?: TodoListFilter) => {
  return listTodos(filter ?? {})
})

ipcMain.handle('todo:create', async (_event, input: TodoCreateInput) => {
  return createTodo(input)
})

ipcMain.handle('todo:update', async (_event, id: string, patch: TodoUpdatePatch) => {
  return updateTodo(id, patch)
})

ipcMain.handle('todo:complete', async (_event, id: string) => {
  return completeTodo(id)
})

ipcMain.handle('todo:delete', async (_event, id: string) => {
  return deleteTodo(id)
})

ipcMain.handle('todo:countOverdue', async () => {
  return countOverdueTodos()
})

ipcMain.handle('todo:appendJournal', async (_event, id: string, entry: TodoJournalInput) => {
  return appendTodoJournal(id, entry)
})

ipcMain.handle('todo:updateJournal', async (_event, id: string, entryId: string, patch: TodoScheduledJournalPatch) => {
  return updateTodoJournal(id, entryId, patch)
})

ipcMain.handle('todo:removeJournal', async (_event, id: string, entryId: string) => {
  return removeTodoJournal(id, entryId)
})

ipcMain.handle('todo:addSource', async (_event, id: string, source: TodoSourceInput) => {
  return addTodoSource(id, source)
})

ipcMain.handle('todo:buildHandoffPrompt', async (_event, id: string, kind: 'handle' | 'schedule', minutes?: number) => {
  const items = listTodos({ status: 'all', includeDone: true })
  const item = items.find(t => t.id === id)
  if (!item) return null
  const { buildTodoHandoffPrompt } = await import('./services/agent/skills/todo/handoff')
  const { getConfigService } = await import('./services/config.service')
  return buildTodoHandoffPrompt(item, kind, {
    minutes,
    locale: getConfigService().getLanguage(),
  })
})

// ==================== Local Contact IPC（面板；与 Agent contact_* 共用 store）====================

function broadcastContactChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('contact:changed')
      }
    } catch (e) {
      log.warn('contact:changed broadcast failed:', e)
    }
  }
}

onContactStoreChanged(broadcastContactChanged)

ipcMain.handle('contact:list', async () => {
  return getContactBook().list()
})

ipcMain.handle('contact:search', async (_event, query: string) => {
  return getContactBook().search(query)
})

ipcMain.handle('contact:create', async (_event, input: ContactCreateInput, options?: ContactAddOptions) => {
  return getContactBook().add(input, options)
})

ipcMain.handle('contact:update', async (_event, id: string, patch: ContactUpdatePatch) => {
  return getContactBook().update(id, patch)
})

ipcMain.handle('contact:delete', async (_event, id: string) => {
  return getContactBook().remove(id)
})

// ==================== Watch & Sensor IPC ====================

ipcMain.handle('watch:getAll', async () => {
  return (await ensureWatchService()).getAll()
})

ipcMain.handle('watch:get', async (_event, id: string) => {
  return (await ensureWatchService()).get(id)
})

ipcMain.handle('watch:create', async (_event, params: CreateWatchParams) => {
  return (await ensureWatchService()).create(params)
})

ipcMain.handle('watch:update', async (_event, id: string, updates: Partial<CreateWatchParams>) => {
  return (await ensureWatchService()).update(id, updates)
})

ipcMain.handle('watch:delete', async (_event, id: string) => {
  return (await ensureWatchService()).delete(id)
})

ipcMain.handle('watch:toggle', async (_event, id: string) => {
  return (await ensureWatchService()).toggle(id)
})

ipcMain.handle('watch:trigger', async (_event, id: string) => {
  void (await ensureWatchService()).triggerWatch(id).catch(e => {
    log.error('Watch trigger failed:', e)
  })
  return { triggered: true }
})

ipcMain.handle('watch:getHistory', async (_event, watchId?: string, limit?: number) => {
  return (await ensureWatchService()).getHistory(watchId, limit)
})

ipcMain.handle('watch:clearHistory', async (_event, watchId?: string) => {
  return (await ensureWatchService()).clearHistory(watchId)
})

ipcMain.handle('watch:isRunning', async (_event, id: string) => {
  return (await ensureWatchService()).isWatchRunning(id)
})

ipcMain.handle('watch:getRunning', async () => {
  return (await ensureWatchService()).getRunningWatches()
})

ipcMain.handle('watch:cancel', async (_event, id: string) => {
  return (await ensureWatchService()).cancelRunningWatch(id)
})

ipcMain.handle('watch:getSshSessions', async () => {
  return (await ensureWatchService()).getSshSessions()
})

ipcMain.handle('sensor:getStatus', async () => {
  return (await ensureSensorService()).getSensorStatus()
})

ipcMain.handle('sensor:getStatusDetailed', async () => {
  try {
    return (await ensureSensorService()).getSensorStatusDetailed()
  } catch (error) {
    log.error('sensor:getStatusDetailed', error)
    return (await ensureSensorService()).getSensorStatus()
  }
})

ipcMain.handle('sensor:getRecentEvents', async (_event, limit?: number) => {
  return (await ensureSensorService()).getRecentEvents(limit)
})

type AwakenedApplyResult = { awakened: boolean; intervalMinutes: number }

async function applyAwakenedState(awakened: boolean, intervalMinutes?: number): Promise<AwakenedApplyResult> {
  if (awakened && !isOemFeatureEnabled('awaken')) {
    log.info('applyAwakenedState: awaken feature disabled, forcing off')
    awakened = false
  }
  const sensor = await ensureSensorService()
  const watch = await ensureWatchService()
  const validInterval = (intervalMinutes && intervalMinutes > 0 && intervalMinutes <= 1440)
    ? intervalMinutes
    : undefined

  configService.set('agentAwakened', awakened)
  configService.set('watchHeartbeatEnabled', awakened)
  if (validInterval) {
    configService.set('watchHeartbeatInterval', validInterval)
  }

  if (awakened) {
    if (validInterval) {
      sensor.heartbeat.setInterval(validInterval)
    }
    await sensor.heartbeat.start()
    if (sensor.email.shouldAutoStart() && !sensor.email.running) {
      await sensor.email.start()
    }
    if (sensor.calendar.shouldAutoStart() && !sensor.calendar.running) {
      await sensor.calendar.start()
    }
    watch.ensureWakeup()
  } else {
    await sensor.heartbeat.stop()
    await sensor.email.stop()
    await sensor.calendar.stop()
    watch.removeWakeup()
  }

  sensor.appLifecycle.notifyAwakeningChanged(awakened)
  return { awakened, intervalMinutes: sensor.heartbeat.getIntervalMinutes() }
}

let awakenedApplyChain: Promise<AwakenedApplyResult> = Promise.resolve({
  awakened: configService.get('agentAwakened') as boolean ?? false,
  intervalMinutes: configService.get('watchHeartbeatInterval') as number ?? 30,
})

function enqueueAwakenedApply(awakened: boolean, intervalMinutes?: number): Promise<AwakenedApplyResult> {
  const task = () => applyAwakenedState(awakened, intervalMinutes)
  awakenedApplyChain = awakenedApplyChain.then(task, task)
  return awakenedApplyChain
}


// ==================== Auth / SSO（features.sso，默认关闭）====================
ipcMain.handle('auth:getSession', async () => {
  const { getAuthService } = await import('./services/auth/auth.service')
  const auth = getAuthService()
  await auth.restoreSession()
  return auth.getPublicSession()
})

ipcMain.handle('auth:getAccessToken', async () => {
  const { getAuthService } = await import('./services/auth/auth.service')
  const auth = getAuthService()
  await auth.restoreSession()
  return auth.getAccessToken()
})

ipcMain.handle('auth:getGateMode', async () => {
  const { getAuthService } = await import('./services/auth/auth.service')
  return getAuthService().getGateMode()
})

/** 公司模型清单：启动后、以及登录成功后再取一次。没配地址时什么都不做。 */
async function refreshOemModels(): Promise<void> {
  try {
    const { syncOemModelCatalog } = await import('./services/oem-model-catalog.service')
    const { notifyFrontendConfigChanged } = await import('./services/agent/skills/config/executor')
    const changed = await syncOemModelCatalog(configService)
    if (changed) notifyFrontendConfigChanged()
  } catch (e) {
    log.warn('OEM model catalog sync failed:', e)
  }
}

/** 一条龙登录：弹窗 + 换 token + 落盘，返回脱敏会话 */
ipcMain.handle('auth:startLogin', async () => {
  const { getAuthService } = await import('./services/auth/auth.service')
  const session = await getAuthService().login()
  void refreshOemModels()
  return session
})

ipcMain.handle('auth:completeLogin', async (_event, code: string, state: string) => {
  const { getAuthService } = await import('./services/auth/auth.service')
  const session = await getAuthService().completeLogin(code, state)
  void refreshOemModels()
  return session
})

ipcMain.handle('auth:logout', async () => {
  const { getAuthService } = await import('./services/auth/auth.service')
  await getAuthService().logout()
})

ipcMain.handle('sensor:setAwakened', async (_event, awakened: boolean, intervalMinutes?: number) => {
  return enqueueAwakenedApply(awakened, intervalMinutes)
})

// 向后兼容：旧的 setHeartbeat IPC，内部转发到 setAwakened 逻辑
ipcMain.handle('sensor:setHeartbeat', async (_event, enabled: boolean, intervalMinutes?: number) => {
  log.warn('[DEPRECATED] sensor:setHeartbeat 已废弃，请使用 sensor:setAwakened')
  return enqueueAwakenedApply(enabled, intervalMinutes)
})

ipcMain.handle('sensor:triggerHeartbeat', async () => {
  (await ensureSensorService()).heartbeat.beat()
  return { success: true }
})

// 羁绊系统
ipcMain.handle('bond:getMetrics', async () => {
  return bondService.calculate()
})

ipcMain.handle('bond:getMilestones', async () => {
  return bondService.getAllMilestones()
})

// 首页旗鱼头像对话气泡：三层内容源 + 连点递进 + 版本新功能优先曝光
const recentWelcomeMascotLines: string[] = []
const MAX_RECENT_MASCOT_LINES = 16
const recentWelcomeClickCategories: ClickCategory[] = []
const MAX_RECENT_CLICK_CATEGORIES = 4
/** 已在首页主动冒泡（open）提醒过的线索键集合（关切异常 / 待办 / 提示）：每条只主动说一次，不反复打扰 */
const surfacedWelcomeOpenCueKeys = new Set<string>()
/** 首页主动点击头像（click）当前轮换周期内已提过的线索键集合（含 open 刚提过的）：全轮完一圈后再回绕 */
const surfacedWelcomeClickCueKeys = new Set<string>()
/** 最近一次通过首页气泡说出的线索键，用于在 click 回绕开启新一轮时避开刚说过的那条 */
let lastSurfacedWelcomeCueKey: string | undefined
/** 本次会话是否已完成首次进入首页的开场气泡（首次必迎一句，之后切回首页启用分层发言克制概率） */
let hasCompletedWelcomeOpen = false
/** 已在首页气泡主动说过的传感器事件（key = event.id），跨场景永久去重，避免 30 分钟缓冲内重复念同一条 */
const surfacedWelcomeSensorEventKeys = new Set<string>()
const MAX_SURFACED_SENSOR_EVENT_KEYS = 200

function markSensorEventSurfaced(key: string): void {
  if (!key) return
  surfacedWelcomeSensorEventKeys.add(key)
  if (surfacedWelcomeSensorEventKeys.size > MAX_SURFACED_SENSOR_EVENT_KEYS) {
    const oldest = surfacedWelcomeSensorEventKeys.values().next().value
    if (oldest !== undefined) surfacedWelcomeSensorEventKeys.delete(oldest)
  }
}
/** 本次进程内已通过首页气泡轻提过的新版本更新（key = `${stage}:${version}`），同版本不重复提 */
const announcedUpdateMascotKeys = new Set<string>()
const BUILTIN_WATCH_IDS = new Set(['__wakeup__', '__daily_patrol__'])

let cachedMascotVersionState: MascotVersionState | null = null

function getMascotVersionStatePath(): string {
  return join(app.getPath('userData'), 'welcome-mascot-state.json')
}

function loadAndReconcileMascotVersionState(nowMs: number): MascotVersionState {
  if (!cachedMascotVersionState) {
    try {
      const filePath = getMascotVersionStatePath()
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as MascotVersionState
        if (parsed && typeof parsed.lastSeenVersion === 'string') {
          cachedMascotVersionState = parsed
        }
      }
    } catch { /* ignore */ }
  }
  const next = reconcileMascotVersionState(cachedMascotVersionState, APP_VERSION, nowMs)
  if (next !== cachedMascotVersionState) {
    cachedMascotVersionState = next
    saveMascotVersionState(next)
  }
  return next
}

function saveMascotVersionState(state: MascotVersionState): void {
  try {
    fs.writeFileSync(getMascotVersionStatePath(), JSON.stringify(state, null, 2), 'utf-8')
  } catch { /* ignore */ }
}

function emitUpdateMascotEvent(
  stage: 'available' | 'downloaded',
  info?: { version?: string; releaseNotes?: string }
): void {
  try {
    if (!configService?.get('agentAwakened')) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    const version = (info?.version || '').trim()
    if (!version) return
    const key = `${stage}:${version}`
    if (announcedUpdateMascotKeys.has(key)) return
    const language = configService.getLanguage() || 'zh-CN'
    const formatted = formatAppUpdateForMascot(stage, info ?? {}, language)
    if (!formatted) return
    announcedUpdateMascotKeys.add(key)
    mainWindow.webContents.send('welcome:mascotEvent', formatted)
  } catch { /* ignore */ }
}

ipcMain.handle(
  'welcome:generateMascotLine',
  async (
    _event,
    params?: {
      trigger?: WelcomeMascotTrigger
      eventSummary?: string
      tipHint?: string
      clickStreak?: number
    }
  ) => {
    if (!configService.get('agentAwakened')) {
      return { success: false, skipped: true }
    }
    if (!net.isOnline()) {
      return { success: false, skipped: true }
    }
    if (configService.getAiProfiles().length === 0) {
      return { success: false, skipped: true }
    }

    const language = configService.getLanguage() || 'zh-CN'
    const trigger: WelcomeMascotTrigger =
      params?.trigger === 'click' || params?.trigger === 'event' ? params.trigger : 'open'
    const mbti = configService.getAgentMbti() || null
    const bond = bondService.calculate()

    const now = new Date()
    let activeWatchCount = 0
    let watchAnomalyCount = 0
    let watchFailures: MascotWatchFailure[] = []
    try {
      const watches = watchService ? watchService.getAll() : []
      const enabledUserWatches = watches.filter(
        w => !BUILTIN_WATCH_IDS.has(w.id) && w.enabled
      )
      activeWatchCount = enabledUserWatches.length
      watchAnomalyCount = enabledUserWatches.filter(
        w => w.lastRun?.status === 'failed' || w.lastRun?.status === 'timeout'
      ).length
      watchFailures = pickRecentWatchFailures(
        enabledUserWatches,
        now.getTime(),
        undefined,
        undefined,
        6
      )
    } catch { /* ignore */ }

    let connectedMcpCount = 0
    try {
      connectedMcpCount = mcpService.getServerStatuses().filter(s => s.connected).length
    } catch { /* ignore */ }

    const sessionHours = Math.floor(process.uptime() / 3600)

    const recentBusEvents = (() => {
      try {
        return getEventBus().recentEvents(12)
      } catch {
        return []
      }
    })()

    const explicitTip = typeof params?.tipHint === 'string' ? params.tipHint.trim().slice(0, 100) : ''
    const liveEventSummary = typeof params?.eventSummary === 'string' ? params.eventSummary.trim().slice(0, 200) : ''
    const clickStreak =
      typeof params?.clickStreak === 'number' && Number.isFinite(params.clickStreak) && params.clickStreak >= 1
        ? Math.floor(params.clickStreak)
        : undefined

    let pickedRecentEvent: { key: string; summary: string } | undefined
    let selectedCue: MascotCueItem | undefined
    let cueWrappedAround = false

    if (trigger === 'event') {
      if (liveEventSummary) {
        const isEn = language.toLowerCase().startsWith('en')
        selectedCue = {
          kind: 'live_event',
          key: `live:${liveEventSummary}`,
          weight: 1,
          promptLine: isEn ? `Live event: ${liveEventSummary}` : `刚发生的动态：${liveEventSummary}`,
          contextHint: liveEventSummary,
        }
      }
    } else {
      try {
        pickedRecentEvent = pickRecentSensorEventItemForMascot(
          recentBusEvents,
          language,
          now.getTime(),
          undefined,
          surfacedWelcomeSensorEventKeys
        )
      } catch { /* ignore */ }

      const openTodos = (() => {
        try {
          return listTodos()
        } catch {
          return []
        }
      })()

      const cueCandidates = buildMascotCueCandidates({
        language,
        now,
        recentEvent: pickedRecentEvent,
        watchFailures,
        todos: openTodos,
        tipHint: explicitTip || undefined,
      })

      const cueSelection = pickWeightedMascotCue(cueCandidates, {
        excludeKeys: trigger === 'open' ? surfacedWelcomeOpenCueKeys : surfacedWelcomeClickCueKeys,
        lastKey: lastSurfacedWelcomeCueKey,
        allowWrapAround: trigger === 'click',
      })
      selectedCue = cueSelection.picked
      cueWrappedAround = cueSelection.wrappedAround
    }

    const agentName = configService.getAgentName() || ''
    const personaSystemPrompt = buildPersonaSystemPrompt({
      agentName,
      mbtiType: mbti,
      bondContext: bondService.getBondContext(),
      aiRules: configService.getAiRules(),
    })

    const versionState = loadAndReconcileMascotVersionState(now.getTime())
    const versionSpotlightTips = pickActiveVersionSpotlightTips(language, versionState, now.getTime())

    const result = await generateWelcomeMascotLine(
      (messages) => aiService.chat(messages),
      {
        trigger,
        language,
        agentName,
        personaSystemPrompt,
        mbti,
        timeLabel: formatTimeLabel(now, language),
        timePeriod: getTimePeriod(now),
        daysTogether: bond.daysTogether,
        trustLabel: formatTrustLabel(bond.trustLevel, language),
        activeWatchCount,
        watchAnomalyCount,
        connectedMcpCount,
        sessionHours,
        selectedCue,
        recentLines: [...recentWelcomeMascotLines],
        clickStreak,
        recentClickCategories: [...recentWelcomeClickCategories],
        versionSpotlightTips,
        isFirstOpen: trigger === 'open' ? !hasCompletedWelcomeOpen : undefined,
      }
    )

    if (result.success && result.text) {
      if (trigger === 'open') {
        hasCompletedWelcomeOpen = true
      }
      recentWelcomeMascotLines.push(result.text)
      if (recentWelcomeMascotLines.length > MAX_RECENT_MASCOT_LINES) {
        recentWelcomeMascotLines.shift()
      }
      if (result.category === 'version_spotlight') {
        const updated = markSpotlightTipShown(versionState, result.spotlightTipText || result.text)
        if (updated !== versionState) {
          cachedMascotVersionState = updated
          saveMascotVersionState(updated)
        }
      }
      if (trigger === 'event') {
        if (liveEventSummary) {
          for (let i = recentBusEvents.length - 1; i >= 0; i--) {
            const evt = recentBusEvents[i]
            if (!evt) continue
            const formatted = formatSensorEventForMascot(evt, language)
            if (formatted?.summary === liveEventSummary) {
              markSensorEventSurfaced(makeSensorEventKey(evt))
              break
            }
          }
        }
      } else if (result.category === 'cues' && selectedCue) {
        if (selectedCue.kind === 'recent_event' && pickedRecentEvent) {
          markSensorEventSurfaced(pickedRecentEvent.key)
        } else {
          surfacedWelcomeOpenCueKeys.add(selectedCue.key)
          if (trigger === 'click' && cueWrappedAround) {
            surfacedWelcomeClickCueKeys.clear()
          }
          surfacedWelcomeClickCueKeys.add(selectedCue.key)
        }
        lastSurfacedWelcomeCueKey = selectedCue.key
      }
      if (
        trigger === 'click' &&
        (result.category === 'cues' ||
          result.category === 'status' ||
          result.category === 'tip' ||
          result.category === 'banter')
      ) {
        recentWelcomeClickCategories.push(result.category)
        if (recentWelcomeClickCategories.length > MAX_RECENT_CLICK_CATEGORIES) {
          recentWelcomeClickCategories.shift()
        }
      }
    }
    return result
  }
)

// 首页旗鱼气泡被用户点击回复进入「联络」时：
// 1. 往联络历史落一条原生 proactive_notice（左侧旗鱼消息，重启后可见）
// 2. 把内部出处（contextHint）写入 proactive-store，供紧接着发出的用户消息隐形注入给模型
ipcMain.handle(
  'welcome:recordMascotReply',
  async (
    _event,
    params?: { quoteText?: string; contextHint?: string }
  ) => {
    const quoteText = typeof params?.quoteText === 'string' ? params.quoteText.trim().slice(0, 200) : ''
    if (!quoteText) return { success: false }
    const contextHint = typeof params?.contextHint === 'string' ? params.contextHint.trim().slice(0, 300) : ''
    const ts = Date.now()
    const uid = `mascot-${ts}-${randomUUID()}`

    try {
      historyService.saveAgentRecord({
        id: `${uid}-session`,
        timestamp: ts,
        terminalId: '',
        agentKey: COMPANION_AGENT_KEY,
        terminalType: 'assistant',
        userTask: '__proactive__',
        steps: [
          { id: `${uid}-notice`, type: 'proactive_notice', content: quoteText, timestamp: ts },
        ],
        finalResult: quoteText,
        duration: 0,
        status: 'completed',
      })
    } catch (e) {
      log.debug('welcome:recordMascotReply 保存历史失败:', e)
    }

    const contextLines = contextHint
      ? `你在首页对用户说过：「${quoteText}」\n当时依据的背景信息：${contextHint}`
      : `你在首页对用户说过：「${quoteText}」`
    appendProactiveContext(COMPANION_AGENT_KEY, contextLines)

    return { success: true, noticeId: `${uid}-notice`, timestamp: ts }
  }
)

ipcMain.handle('bond:recalculate', async () => {
  const newMilestones = bondService.recalculate()
  return { metrics: bondService.calculate(), newMilestones }
})

// Watch 模板
ipcMain.handle('watch:getTemplates', async () => {
  return (await ensureWatchService()).getTemplates().map(t => ({
    id: t.id,
    name: t.name,
    nameEn: t.nameEn,
    description: t.description,
    descriptionEn: t.descriptionEn,
    category: t.category,
    icon: t.icon
  }))
})

ipcMain.handle('watch:getTemplateCategories', async () => {
  return (await ensureWatchService()).getTemplateCategories()
})

ipcMain.handle('watch:createFromTemplate', async (_event, templateId: string, options?: Record<string, unknown>) => {
  return (await ensureWatchService()).createFromTemplate(templateId, options)
})

ipcMain.handle('watch:resetHeartbeat', async () => {
  return (await ensureWatchService()).resetHeartbeatFile()
})

// Xshell 导入相关
ipcMain.handle('xshell:selectFiles', async () => {
  const result = await dialog.showOpenDialog({
    title: t('dialog.selectXshellFile'),
    filters: [
      { name: t('filter.xshellFiles'), extensions: ['xsh'] },
      { name: t('filter.allFiles'), extensions: ['*'] }
    ],
    properties: ['openFile', 'multiSelections']
  })
  
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, filePaths: [] }
  }
  
  return { canceled: false, filePaths: result.filePaths }
})

ipcMain.handle('xshell:selectDirectory', async () => {
  const result = await dialog.showOpenDialog({
    title: t('dialog.selectXshellDir'),
    properties: ['openDirectory']
  })
  
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, dirPath: '' }
  }
  
  return { canceled: false, dirPath: result.filePaths[0] }
})

ipcMain.handle('xshell:importFiles', async (_event, filePaths: string[]) => {
  return xshellImportService.importFiles(filePaths)
})

ipcMain.handle('xshell:importDirectory', async (_event, dirPath: string) => {
  return xshellImportService.importFromDirectory(dirPath)
})

ipcMain.handle('xshell:importDirectories', async (_event, dirPaths: string[]) => {
  return xshellImportService.importFromDirectories(dirPaths)
})

ipcMain.handle('xshell:scanDefaultPaths', async () => {
  return xshellImportService.scanDefaultPaths()
})

// ==================== Agent 相关 ====================

/**
 * 构建确认通知的 body 文本。
 * 优先用 displayName（已人类可读），否则从 toolArgs 提取关键内容字段，
 * 最后 fallback 到 toolName。
 */
function buildConfirmNotifBody(
  toolName: string,
  toolArgs: Record<string, unknown>,
  displayName?: string
): string {
  if (displayName) return displayName
  // 命令类工具：显示实际命令
  const cmd = typeof toolArgs.command === 'string' ? toolArgs.command : null
  if (cmd) return cmd.length > 80 ? cmd.slice(0, 80) + '…' : cmd
  // 文件类工具：显示路径
  const filePath = typeof toolArgs.path === 'string' ? toolArgs.path : (typeof toolArgs.file_path === 'string' ? toolArgs.file_path : null)
  if (filePath) return filePath
  return toolName
}

/** 远程 Web 会话那场的镜像：桌面上跑的同时把过程推给 Web 端 */
interface RemoteRunMirror {
  onAgentStep(step: AgentStep): void
  onAgentComplete(result: string): void
  onAgentError(error: string): void
}

/**
 * 把一轮 Agent 的事件转发到发起它的渲染进程（每轮独立，多场并发不互相覆盖）。
 * agentId / ptyId 都填这场对话的 agentKey，前端按它路由到对应 tab；对象经 JSON 往返保证可序列化。
 */
function createRendererAgentCallbacks(
  sender: Electron.WebContents,
  agentKey: string,
  mirror?: RemoteRunMirror
): AgentCallbacks {
  const send = (channel: string, payload: Record<string, unknown>) => {
    if (!sender.isDestroyed()) sender.send(channel, { agentId: agentKey, ptyId: agentKey, ...payload })
  }
  return {
    onStep: (_runId: string, step: AgentStep) => {
      const serializedStep = serializeAgentStepForIpc(step)
      if (serializedStep) send('agent:step', { step: serializedStep })
      mirror?.onAgentStep(step)
    },
    onStart: (_runId, userTask, session) => {
      send('agent:running', { userTask, ...session })
    },
    onStepRemoved: (_runId: string, stepId: string) => {
      send('agent:stepRemoved', { stepId })
    },
    onContextBar: (_runId: string, contextBar: import('@shared/types').AgentContextBar) => {
      send('agent:contextBar', { contextBar: JSON.parse(JSON.stringify(contextBar)) })
    },
    onModelFailover: (_runId: string, notice: import('./services/ai.service').AiModelFailoverNotice) => {
      send('agent:modelFailover', { notice: JSON.parse(JSON.stringify(notice)) })
    },
    onNeedConfirm: (confirmation: PendingConfirmation) => {
      // 只发送可序列化的字段，不包含 resolve 函数
      send('agent:needConfirm', {
        toolCallId: confirmation.toolCallId,
        toolName: confirmation.toolName,
        toolArgs: JSON.parse(JSON.stringify(confirmation.toolArgs)),
        riskLevel: confirmation.riskLevel,
        displayName: confirmation.displayName,
        reasons: confirmation.reasons,
        ...(confirmation.remoteAccess ? { remoteAccess: confirmation.remoteAccess } : {})
      })
      // 任务栏/Dock 提醒 + 系统通知（仅在窗口不在前台时触发）
      const riskEmoji = confirmation.riskLevel === 'dangerous' ? '⚠️ ' : ''
      attentionService.request({
        title: `${riskEmoji}${t('notification.confirmRequired', { appName: getAppName() })}`,
        body: buildConfirmNotifBody(confirmation.toolName, confirmation.toolArgs, confirmation.displayName)
      })
    },
    onConfirmDismissed: () => {
      send('agent:confirmResolved', {})
    },
    onNeedSecureInput: (request: import('./services/agent/types').PendingSecureInputInternal) => {
      send('agent:needSecureInput', {
        requestId: request.requestId,
        skillId: request.skillId,
        envName: request.envName,
        prompt: request.prompt,
        isUpdate: request.isUpdate
      })
      attentionService.request({
        title: t('notification.apiKeyRequired', { appName: getAppName() }),
        body: t('notification.skillEnvBody', { envName: request.envName })
      })
    },
    onComplete: (_runId: string, result: string, pendingUserMessages?: Array<string | PendingUserHandoff>, extra?: { aborted?: boolean; ledBy?: import('@shared/types').AssignedBy }) => {
      const newBondMilestones = sensorService?.appLifecycle.notifyConversationCompleted()
      send('agent:complete', {
        result,
        pendingUserMessages,
        aborted: extra?.aborted === true,
        ...(extra?.ledBy ? { ledBy: extra.ledBy } : {}),
        newBondMilestones,
        bondMetrics: bondService.calculate(),
      })
      mirror?.onAgentComplete(result)
      // 远程会话由 Web 端用户在用，联络派出的轮次走回执送回联络，均不应打扰任务侧提醒
      if (!mirror && extra?.ledBy !== 'companion') attentionService.request()
    },
    onError: (_runId: string, error: string, extra?: { aborted?: boolean; ledBy?: import('@shared/types').AssignedBy }) => {
      const safe = toSafeErrorMessage(error)
      send('agent:error', {
        error: safe,
        aborted: extra?.aborted === true,
        ...(extra?.ledBy ? { ledBy: extra.ledBy } : {}),
      })
      mirror?.onAgentError(safe)
      if (!mirror && extra?.ledBy !== 'companion') attentionService.request()
    }
  }
}

/** 界面发起的一轮：过程推回发起它的窗口；远程 Web 会话那场同时镜像给 Web 端 */
async function rendererRunCallbacks(
  sender: Electron.WebContents,
  agentKey: string,
  surface: 'assistant' | 'terminal'
): Promise<{ callbacks: AgentCallbacks; mirror?: RemoteRunMirror }> {
  let mirror: RemoteRunMirror | undefined
  if (surface === 'assistant') {
    const { webChat } = await ensureRemoteSessionStack()
    if (agentKey === webChat.getAgentId()) mirror = webChat
  }
  return { callbacks: createRendererAgentCallbacks(sender, agentKey, mirror), mirror }
}

// 往一场对话里说一句：正在跑就补进这一轮，否则开新一轮——由那场对话自己决定，界面按返回结果显示
/**
 * 将 context.images 中已外化为 sft-local://history-image/... 的历史截图在主进程直接读回 data URL，
 * 供模型视觉 API 使用（绕开渲染进程 CSP/CORS 限制，零网络开销）。
 */
async function resolveLocalHistoryImageDataUrls(images?: string[]): Promise<string[] | undefined> {
  if (!images || images.length === 0) return images
  if (!images.some(u => typeof u === 'string' && u.startsWith('sft-local://history-image/'))) {
    return images
  }
  const imagesBase = path.join(app.getPath('userData'), 'history', 'images')
  const mimeByExt: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
  }
  const resolved: string[] = []
  for (const img of images) {
    if (!img) continue
    if (!img.startsWith('sft-local://history-image/')) {
      resolved.push(img)
      continue
    }
    try {
      const url = new URL(img)
      const segments = url.pathname.split('/').filter(Boolean)
      const filePath = path.join(imagesBase, ...segments)
      if (!filePath.startsWith(imagesBase + path.sep) && filePath !== imagesBase) continue
      const buf = await fs.promises.readFile(filePath)
      const ext = path.extname(filePath).slice(1).toLowerCase()
      const mime = mimeByExt[ext] || 'image/png'
      resolved.push(`data:${mime};base64,${buf.toString('base64')}`)
    } catch (err) {
      log.warn('主进程读取历史图片失败，已跳过:', img, err)
    }
  }
  return resolved
}

ipcMain.handle('agent:say', async (event, { agentKey, surface, message, context, config, profileId, thinkingMode }: {
  /** 终端形态 = tabId；助手形态 = 前端的 agentId */
  agentKey: string
  surface: 'assistant' | 'terminal'
  message: string
  context: AgentContext
  config?: Partial<import('./services/agent/types').AgentConfig>
  profileId?: string
  thinkingMode?: import('@shared/types').ThinkingMode | null
}): Promise<SayResult> => {
  await ensureSkillsChangedBridge()
  const fullConfig = { ...config, debugMode: configService.getAgentDebugMode() }
  const { agentService } = await rt()
  const { callbacks, mirror } = await rendererRunCallbacks(event.sender, agentKey, surface)

  try {
    const resolvedImages = await resolveLocalHistoryImageDataUrls(context?.images)
    const effectiveContext = resolvedImages !== context?.images
      ? { ...context, images: resolvedImages }
      : context
    const said = await agentService.say(agentKey, message, effectiveContext, {
      surface,
      config: fullConfig,
      profileId,
      ...(thinkingMode !== undefined ? { thinkingMode } : {}),
      callbacks,
    })
    return said.outcome === 'supplemented'
      ? { success: true, outcome: 'supplemented' }
      : { success: true, outcome: 'ran', result: said.result }
  } catch (error) {
    const raw = error instanceof Error ? error.message : 'Unknown error'
    const safe = toSafeErrorMessage(raw)
    mirror?.onAgentError(safe)
    return { success: false, error: safe, aborted: raw === 'User aborted Agent execution' }
  }
})

// 中止 Agent（改用 ptyId）
ipcMain.handle('agent:abort', async (_event, ptyId: string) => {
  const { agentService } = await rt()
  return agentService.abort(ptyId)
})

ipcMain.handle('agent:compactContext', async (event, params: {
  agentKey: string
  sessionId?: string
  sessionStartTime?: number
  terminalType: import('@shared/types').TerminalType
  sshHost?: string
  hint?: string
}) => {
  const { agentService } = await rt()
  const { agentKey } = params
  return agentService.compactContext({
    ...params,
    callbacks: {
      onStep: (_runId, step) => {
        if (!event.sender.isDestroyed()) {
          const serializedStep = serializeAgentStepForIpc(step)
          if (serializedStep) {
            event.sender.send('agent:step', { agentId: agentKey, ptyId: agentKey, step: serializedStep })
          }
        }
      },
      onStepRemoved: (_runId, stepId) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('agent:stepRemoved', { agentId: agentKey, ptyId: agentKey, stepId })
        }
      },
      onContextBar: (_runId, contextBar) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('agent:contextBar', {
            agentId: agentKey,
            ptyId: agentKey,
            contextBar: JSON.parse(JSON.stringify(contextBar)),
          })
        }
      },
    },
  })
})

ipcMain.handle('agent:clearHistory', async (_event, ptyId: string) => {
  const { agentService } = await rt()
  agentService.resetSession(ptyId)
})

ipcMain.handle('agent:confirm', async (_event, { ptyId, toolCallId, approved, modifiedArgs, alwaysAllow }: {
  ptyId: string
  toolCallId: string
  approved: boolean
  modifiedArgs?: Record<string, unknown>
  alwaysAllow?: boolean
}) => {
  const { agentService } = await rt()
  return agentService.confirmToolCall(ptyId, toolCallId, approved, modifiedArgs, alwaysAllow)
})

ipcMain.handle('allowlist:getBuiltInRules', async () => {
  const { getBuiltInRulesView } = await import('./services/agent/command-audit/built-in-rules-view')
  return getBuiltInRulesView()
})

ipcMain.handle('commandRules:list', async () => {
  const { getUserCommandRules } = await import('./services/agent/command-audit/user-command-rules')
  await getUserCommandRules().load()
  return getUserCommandRules().list()
})

ipcMain.handle('commandRules:upsert', async (_event, payload: {
  cmd: string
  baseLevel: import('@shared/types/agent').RiskLevel
  writesTo?: boolean
  pathMode?: 'all' | 'fixed' | 'none'
  safeFlags?: string | string[]
}) => {
  const { getUserCommandRules } = await import('./services/agent/command-audit/user-command-rules')
  return getUserCommandRules().upsert(payload ?? { cmd: '', baseLevel: 'moderate' })
})

ipcMain.handle('commandRules:remove', async (_event, cmd: string) => {
  const { getUserCommandRules } = await import('./services/agent/command-audit/user-command-rules')
  return getUserCommandRules().remove(typeof cmd === 'string' ? cmd : '')
})

ipcMain.handle('commandRules:clear', async () => {
  const { getUserCommandRules } = await import('./services/agent/command-audit/user-command-rules')
  await getUserCommandRules().clear()
  return true
})

ipcMain.handle('agent:resolveSecureInput', async (_event, {
  ptyId, requestId, value, cancelled
}: {
  ptyId: string
  requestId: string
  value?: string
  cancelled?: boolean
}) => {
  const { agentService } = await rt()
  if (cancelled || !value) {
    return agentService.resolveSecureInput(ptyId, requestId, false)
  }
  const pending = agentService.getPendingSecureInput(ptyId)
  if (pending && pending.requestId === requestId) {
    await setSkillEnv(pending.skillId, pending.envName, value)
  }
  return agentService.resolveSecureInput(ptyId, requestId, true)
})

// ==================== 技能 env key 管理 IPC ====================

ipcMain.handle('skill:setEnv', async (_event, skillId: string, envName: string, value: string) => {
  await setSkillEnv(skillId, envName, value)
  return { success: true }
})

ipcMain.handle('skill:getEnvNames', async (_event, skillId: string) => {
  return listSkillEnvNames(skillId)
})

ipcMain.handle('skill:deleteEnv', async (_event, skillId: string, envName: string) => {
  const removed = await deleteSkillEnv(skillId, envName)
  return { success: removed }
})

ipcMain.handle('skill:getEnvStatus', async (_event, skillId: string) => {
  const { getUserSkillService } = await import('./services/user-skill.service')
  return getUserSkillService().getSkillEnvStatus(skillId)
})

// 获取 Agent 状态（改用 ptyId）
ipcMain.handle('agent:getStatus', async (_event, ptyId: string) => {
  const { agentService } = await rt()
  return agentService.getRunStatus(ptyId)
})

ipcMain.handle('agent:getExecutionPhase', async (_event, ptyId: string) => {
  const { agentService } = await rt()
  return agentService.getExecutionPhase(ptyId)
})

ipcMain.handle('agent:cleanup', async (_event, ptyId: string) => {
  const { agentService } = await rt()
  agentService.cleanupAgent(ptyId)
})

ipcMain.handle('agent:pinSkill', async (_event, agentKey: string, skillId: string) => {
  await ensureSkillsChangedBridge()
  const { agentService } = await rt()
  return agentService.pinSkill(agentKey, skillId)
})

ipcMain.handle('agent:unpinSkill', async (_event, agentKey: string, skillId: string) => {
  await ensureSkillsChangedBridge()
  const { agentService } = await rt()
  return agentService.unpinSkill(agentKey, skillId)
})

ipcMain.handle('agent:hydrateSkills', async (_event, agentKey: string, loadedSkills?: string[], userDismissedSkills?: string[]) => {
  await ensureSkillsChangedBridge()
  const { agentService } = await rt()
  return agentService.hydrateSkills(agentKey, loadedSkills, userDismissedSkills)
})

ipcMain.handle('agent:getVisibleSkills', async (_event, agentKey: string) => {
  await ensureSkillsChangedBridge()
  const { agentService } = await rt()
  return agentService.getVisibleSkills(agentKey)
})

let goalUpdatesWired = false
async function wireGoalUpdates() {
  if (goalUpdatesWired) return
  const { agentService } = await rt()
  agentService.onGoalUpdated((payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('goal:updated', payload)
    }
  })
  goalUpdatesWired = true
}

ipcMain.handle('goal:get', async (_event, agentKey: string, sessionId?: string) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  return agentService.getGoal(agentKey, sessionId) ?? null
})

ipcMain.handle('goal:set', async (_event, input: {
  agentKey: string
  objective: string
  terminalType: TerminalType
  sessionId?: string
  sshHost?: string
  tokenBudget?: number
  replace?: boolean
}) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  return agentService.setGoal(input)
})

ipcMain.handle('goal:pause', async (_event, input: { agentKey: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  return agentService.pauseGoal(input)
})

ipcMain.handle('goal:resume', async (event, input: {
  agentKey: string
  sessionId?: string
  terminalType?: TerminalType
  sshHost?: string
  context?: import('./services/agent/types').AgentContext
  profileId?: string
}) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  // 重新推进的那一轮和用户亲手发的一轮一样，过程要推回界面；重启后点开的历史会话没有上一轮留下的回调
  const { callbacks } = await rendererRunCallbacks(
    event.sender,
    input.agentKey,
    input.terminalType === 'assistant' ? 'assistant' : 'terminal'
  )
  return agentService.resumeGoal({ ...input, callbacks })
})

ipcMain.handle('goal:clear', async (_event, input: { agentKey: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  return agentService.clearGoal(input)
})

ipcMain.handle('goal:edit', async (_event, input: { agentKey: string; objective: string; sessionId?: string; terminalType?: TerminalType; sshHost?: string }) => {
  await wireGoalUpdates()
  const { agentService } = await rt()
  return agentService.editGoal(input)
})

ipcMain.handle('agent:fork', async (_event, opts: {
  sourceAgentKey: string
  newAgentId: string
  untilTaskCount?: number
  targetMode?: 'assistant'
  titleSuffix?: string
  sourceSessionId?: string
}) => {
  const { agentService } = await rt()
  return await agentService.forkAgent(opts)
})

ipcMain.handle('agent:forkTask', async (_event, opts: {
  sourceAgentKey: string
  newAgentId: string
  untilTaskCount?: number
  titleSuffix?: string
  sourceSessionId?: string
}) => {
  const { agentService } = await rt()
  return await agentService.forkTask(opts)
})

ipcMain.handle('agent:truncateBeforeStep', async (_event, opts: {
  agentKey: string
  stepId: string
  sessionId?: string
  surface: 'assistant' | 'terminal'
}) => {
  const { agentService } = await rt()
  const res = await agentService.truncateBeforeStep(opts)
  if (!res.success) return res
  const steps = res.steps
    .map(step => serializeAgentStepForIpc(step))
    .filter((step): step is NonNullable<typeof step> => step !== null)
  return {
    success: true as const,
    sessionId: res.sessionId,
    steps
  }
})

ipcMain.handle('agent:extractTaskFromCompanion', async (event, opts: {
  newAgentId: string
  anchorTaskIndex?: number
  anchorTaskStepId?: string
  titleSuffix?: string
  sourceSteps?: import('@shared/types').AgentStepRecord[]
}) => {
  const { agentService } = await rt()
  return await agentService.extractTaskFromCompanion(opts, {
    onThinking: (text) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('agent:extractTaskThinking', { text, anchorTaskStepId: opts.anchorTaskStepId })
      }
    }
  })
})

ipcMain.handle('agent:updateConfig', async (_event, ptyId: string, config: { executionMode?: ExecutionMode; autoApprovalReview?: boolean; commandTimeout?: number; profileId?: string; thinkingMode?: import('@shared/types').ThinkingMode | null }) => {
  const { agentService } = await rt()
  return agentService.updateConfig(ptyId, config)
})

/** 终端重连后同步运行中 Agent 的默认操作 ptyId（旧实例 → 新实例） */
ipcMain.handle('agent:remapPtyId', async (_event, agentKey: string, oldPtyId: string, newPtyId: string) => {
  const { agentService } = await rt()
  return agentService.remapPtyId(agentKey, oldPtyId, newPtyId)
})

ipcMain.handle('agent:adoptPane', async (_event, agentKey: string, ptyId: string) => {
  const { agentService } = await rt()
  return agentService.adoptPane(agentKey, ptyId)
})

ipcMain.handle('agent:addMessage', async (_event, ptyId: string, message: string, attachments?: AttachmentInfo[], documentContext?: string, images?: string[], workbenchContext?: import('@shared/types').WorkbenchContext, silent?: boolean) => {
  const { agentService } = await rt()
  return agentService.addUserMessage(ptyId, message, attachments, documentContext, images, workbenchContext, silent)
})

// 后台助手会话快照：联络交办的任务 tab 以 activate:false 创建、AiPanel 未挂载期间
// agent:step 事件无人接收；用户从「最近对话」侧栏打开 tab 时，前端由此回填
// 步骤 / 运行态 / 会话 ID（续聊必须带 sessionId，否则后端会另开 session 断链）。
ipcMain.handle('agent:getSessionSnapshot', async (_event, agentId: string) => {
  const { agentService } = await rt()
  const agent = agentService.getAgent(agentId)
  if (!agent) return null
  const steps = agent.getSessionStepsSnapshot()
    .map(step => serializeAgentStepForIpc(step))
    .filter((s): s is NonNullable<typeof s> => !!s)
  const status = agent.getRunStatus()
  return {
    steps,
    isRunning: status?.isRunning ?? false,
    sessionId: agent.getSessionId(),
    approval: agent.getApproval()
  }
})

/** 界面下拉框改眼前这场的审批方式（只改这一场） */
ipcMain.handle('agent:setApproval', async (_event, agentKey: string, approval: unknown, surface: 'assistant' | 'terminal') => {
  if (!agentKey || !isApprovalMode(approval)) return false
  const { agentService } = await rt()
  agentService.setApproval(agentKey, approval, surface === 'assistant' ? 'assistant' : 'terminal')
  return true
})

// ==================== Gateway 远程访问 ====================

/**
 * 把 Gateway 当前的 Token 哈希落盘（只存哈希，明文不落盘）。
 * 首次生成 / 哈希损坏后重新生成 / 重新生成 Token 时，哈希都会变，统一在此回写。
 */
function persistGatewayTokenHash(gateway: GatewayService): void {
  const hash = gateway.getApiTokenHash()
  if (hash && hash !== configService.get('gatewayApiTokenHash')) {
    configService.set('gatewayApiTokenHash', hash)
  }
}

ipcMain.handle('gateway:start', async (_event, config: GatewayConfig) => {
  const { gateway } = await ensureRemoteSessionStack()
  // 渲染层不持有 Token：未显式给明文时，用落盘哈希恢复校验基准（重启后 Token 不变）
  const startConfig: GatewayConfig = config.apiToken
    ? config
    : { ...config, apiTokenHash: configService.get('gatewayApiTokenHash') || '' }
  const result = await gateway.start(startConfig)
  if (result.success) {
    // 保存端口和监听地址到配置
    configService.set('gatewayPort', config.port || 3721)
    configService.set('gatewayHost', config.host || '0.0.0.0')
    persistGatewayTokenHash(gateway)
  }
  return result
})

ipcMain.handle('gateway:stop', async () => {
  const { gateway } = await ensureRemoteSessionStack()
  await gateway.stop()
  return { success: true }
})

ipcMain.handle('gateway:getConfig', async () => {
  const { gateway } = await ensureRemoteSessionStack()
  return gateway.getConfig()
})

ipcMain.handle('gateway:getApiTokenState', async () => {
  const { gateway } = await ensureRemoteSessionStack()
  return {
    // 本进程刚生成 / 重新生成时才有明文；重启后只有哈希，明文不可恢复
    token: gateway.getApiTokenPlaintext(),
    tokenSet: Boolean(
      gateway.getApiTokenPlaintext() ||
      gateway.getApiTokenHash() ||
      configService.get('gatewayApiTokenHash')
    )
  }
})

ipcMain.handle('gateway:regenerateToken', async () => {
  const { gateway } = await ensureRemoteSessionStack()
  const token = generateGatewayToken()
  // 旧 Token 立即失效，已建立的客户端连接一并断开（在 setApiToken 内完成）
  gateway.setApiToken(token)
  persistGatewayTokenHash(gateway)
  return { token }
})

ipcMain.handle('gateway:isRunning', async () => {
  const { gateway } = await ensureRemoteSessionStack()
  return gateway.isRunning()
})

ipcMain.handle('gateway:getAutoStart', async () => {
  return configService.get('gatewayAutoStart')
})

ipcMain.handle('gateway:setAutoStart', async (_event, enabled: boolean) => {
  configService.set('gatewayAutoStart', enabled)
})

ipcMain.handle('gateway:getAuditLog', async (_event, limit?: number) => {
  const { gateway } = await ensureRemoteSessionStack()
  return gateway.getAuditLog(limit)
})

// ==================== IM 集成服务 ====================

ipcMain.handle('im:startDingTalk', async (_event, config: DingTalkConfig) => {
  configService.set('imDingTalkClientId', config.clientId)
  // secret 走 credential.service（g1: 加密）
  if (config.clientSecret) {
    await getDefaultCredentialService().setCredential('im:dingtalk:clientSecret', config.clientSecret)
  } else {
    await getDefaultCredentialService().deleteCredential('im:dingtalk:clientSecret')
  }
  const { im } = await ensureRemoteSessionStack()
  return await im.startDingTalk(config)
})

ipcMain.handle('im:stopDingTalk', async () => {
  await (await imSvc()).stopDingTalk()
  return { success: true }
})

ipcMain.handle('im:startFeishu', async (_event, config: FeishuConfig) => {
  // 保存配置：非敏感字段进 config，secret 进 credential
  configService.set('imFeishuAppId', config.appId)
  if (config.appSecret) {
    await getDefaultCredentialService().setCredential('im:feishu:appSecret', config.appSecret)
  } else {
    await getDefaultCredentialService().deleteCredential('im:feishu:appSecret')
  }
  return await (await imSvc()).startFeishu(config)
})

ipcMain.handle('im:stopFeishu', async () => {
  await (await imSvc()).stopFeishu()
  return { success: true }
})

// ==================== 飞书 OAuth 用户授权 ====================

ipcMain.handle('feishu:startOAuth', async () => {
  try {
    return await startFeishuOAuth()
  } catch (err: any) {
    return { authorized: false, error: err.message || String(err) }
  }
})

ipcMain.handle('feishu:revokeOAuth', async () => {
  try {
    await revokeFeishuOAuth()
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err.message || String(err) }
  }
})

ipcMain.handle('feishu:getOAuthStatus', async () => {
  try {
    return await getFeishuOAuthStatus()
  } catch {
    return { authorized: false }
  }
})

ipcMain.handle('im:startSlack', async (_event, config: SlackConfig) => {
  if (config.botToken) {
    await getDefaultCredentialService().setCredential('im:slack:botToken', config.botToken)
  } else {
    await getDefaultCredentialService().deleteCredential('im:slack:botToken')
  }
  if (config.appToken) {
    await getDefaultCredentialService().setCredential('im:slack:appToken', config.appToken)
  } else {
    await getDefaultCredentialService().deleteCredential('im:slack:appToken')
  }
  return await (await imSvc()).startSlack(config)
})

ipcMain.handle('im:stopSlack', async () => {
  await (await imSvc()).stopSlack()
  return { success: true }
})

ipcMain.handle('im:startTelegram', async (_event, config: TelegramConfig) => {
  if (config.botToken) {
    await getDefaultCredentialService().setCredential('im:telegram:botToken', config.botToken)
  } else {
    await getDefaultCredentialService().deleteCredential('im:telegram:botToken')
  }
  return await (await imSvc()).startTelegram(config)
})

ipcMain.handle('im:stopTelegram', async () => {
  await (await imSvc()).stopTelegram()
  return { success: true }
})

ipcMain.handle('im:startWeCom', async (_event, config: WeComConfig) => {
  configService.set('imWeComBotId', config.botId)
  if (config.secret) {
    await getDefaultCredentialService().setCredential('im:wecom:secret', config.secret)
  } else {
    await getDefaultCredentialService().deleteCredential('im:wecom:secret')
  }
  return await (await imSvc()).startWeCom(config)
})

ipcMain.handle('im:stopWeCom', async () => {
  await (await imSvc()).stopWeCom()
  return { success: true }
})

ipcMain.handle('im:wechatLogin', async () => {
  // loginWeChat 拿到二维码后即返回；token 在扫码确认时通过 onCredentials 到达（仅一次）。
  // 必须在回调里落盘——旧版把落盘写在回调内是对的；改 credential.service 时误改成
  // 「invoke 返回后读 captured」，时序错了导致新扫码永不落盘。
  return await (await imSvc()).loginWeChat(async (creds) => {
    if (!creds.token) {
      await getDefaultCredentialService().deleteCredential('im:wechat:token')
      configService.set('imWeChatBaseUrl', '')
      log.warn('WeChat QR confirmed but token empty; credentials cleared')
      return
    }
    // 先写非敏感配置，最后写 token（token 是重启重连的必要条件）
    configService.set('imWeChatBaseUrl', creds.baseUrl || '')
    configService.set('imWeChatAutoConnect', true)
    await getDefaultCredentialService().setCredential('im:wechat:token', creds.token)
    log.info('WeChat credentials persisted after QR confirmation')
  })
})

ipcMain.handle('im:cancelWeChatLogin', async () => {
  await (await imSvc()).cancelWeChatLogin()
  return { success: true }
})

ipcMain.handle('im:startWeChat', async () => {
  const token = (await getDefaultCredentialService().getCredential('im:wechat:token')) || ''
  const baseUrl = (configService.get('imWeChatBaseUrl') as string) || ''
  return await (await imSvc()).startWeChat({ enabled: true, token, baseUrl })
})

ipcMain.handle('im:stopWeChat', async () => {
  await (await imSvc()).stopWeChat()
  return { success: true }
})

ipcMain.handle('im:wechatLogout', async () => {
  await (await imSvc()).stopWeChat()
  await getDefaultCredentialService().deleteCredential('im:wechat:token')
  configService.set('imWeChatBaseUrl', '')
  configService.set('imWeChatAutoConnect', false)
  return { success: true }
})

ipcMain.handle('im:getStatus', async () => {
  return (await imSvc()).getStatus()
})

ipcMain.handle('im:getConfig', async () => {
  // secret/token 从 credential.service 读取（g1: 加密），其余从 config 读
  const credentialSvc = getDefaultCredentialService()
  return {
    dingtalk: {
      clientId: (configService.get('imDingTalkClientId') as string) || '',
      clientSecret: (await credentialSvc.getCredential('im:dingtalk:clientSecret')) || '',
      autoConnect: configService.get('imDingTalkAutoConnect') || false,
    },
    feishu: {
      appId: (configService.get('imFeishuAppId') as string) || '',
      appSecret: (await credentialSvc.getCredential('im:feishu:appSecret')) || '',
      autoConnect: configService.get('imFeishuAutoConnect') || false,
    },
    slack: {
      botToken: (await credentialSvc.getCredential('im:slack:botToken')) || '',
      appToken: (await credentialSvc.getCredential('im:slack:appToken')) || '',
      autoConnect: configService.get('imSlackAutoConnect') || false,
    },
    telegram: {
      botToken: (await credentialSvc.getCredential('im:telegram:botToken')) || '',
      autoConnect: configService.get('imTelegramAutoConnect') || false,
    },
    wecom: {
      botId: (configService.get('imWeComBotId') as string) || '',
      secret: (await credentialSvc.getCredential('im:wecom:secret')) || '',
      autoConnect: configService.get('imWeComAutoConnect') || false,
    },
    wechat: {
      hasToken: !!(await credentialSvc.getCredential('im:wechat:token')),
      // 默认 true：扫码渠道期望开机重连；用户显式关掉则为 false
      autoConnect: configService.get('imWeChatAutoConnect') !== false,
    },
    executionMode: imApprovalFromStored(
      configService.get('imExecutionMode'),
      configService.get('imAutoApprovalReview'),
    ),
    processMode: (() => {
      const saved = configService.get('imProcessMode') as string | undefined
      if (saved && ['final', 'messages', 'all'].includes(saved)) return saved
      // 隐式迁移：旧 imSendProcessMessages=false → 'final'，旧 true 或未设置 → 'messages'
      // 写回新字段，与启动迁移逻辑保持一致，下次直接命中新字段分支
      const legacySendProcess = configService.get('imSendProcessMessages')
      const migrated: IMProcessMode = legacySendProcess === false ? 'final' : 'messages'
      configService.set('imProcessMode', migrated)
      return migrated
    })(),
    sendThinkingProcess: configService.get('imSendThinkingProcess') === true,
  }
})

ipcMain.handle('im:setAutoConnect', async (_event, platform: string, enabled: boolean) => {
  if (platform === 'dingtalk') {
    configService.set('imDingTalkAutoConnect', enabled)
  } else if (platform === 'feishu') {
    configService.set('imFeishuAutoConnect', enabled)
  } else if (platform === 'slack') {
    configService.set('imSlackAutoConnect', enabled)
  } else if (platform === 'telegram') {
    configService.set('imTelegramAutoConnect', enabled)
  } else if (platform === 'wecom') {
    configService.set('imWeComAutoConnect', enabled)
  } else if (platform === 'wechat') {
    configService.set('imWeChatAutoConnect', enabled)
  }
})

ipcMain.handle('im:setExecutionMode', async (_event, mode: unknown) => {
  if (!isApprovalMode(mode)) return
  persistSharedApproval((key, value) => configService.set(key as never, value as never), mode)
  const stored = storedFromImApproval(mode)
  const im = await imSvc()
  im.setExecutionMode(stored.executionMode)
  im.setAutoApprovalReview(stored.autoApprovalReview)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('config:changed')
  }
})

ipcMain.handle('im:setProcessMode', async (_event, mode: IMProcessMode) => {
  configService.set('imProcessMode', mode);
  (await imSvc()).setProcessMode(mode)
})

ipcMain.handle('im:setSendThinkingProcess', async (_event, enabled: boolean) => {
  configService.set('imSendThinkingProcess', enabled);
  (await imSvc()).setSendThinkingProcess(enabled)
})

// 更新远程 Agent 运行时执行模式（仅运行时，不持久化，用于 tab 界面手动切换）
ipcMain.handle('web-chat:setExecutionMode', async (_event, mode: ExecutionMode) => {
  if (!['strict', 'relaxed', 'free'].includes(mode)) return
  ;(await remoteWebChat()).executionMode = mode
})

ipcMain.handle('im:sendNotification', async (_event, text: string, options?: { markdown?: boolean; title?: string }) => {
  return await (await imSvc()).sendNotification(text, options)
})

// 产出物「发送到手机」：按指定渠道直发文件 / 查询各渠道可发状态
ipcMain.handle('im:sendFileToChannel', async (_event, platform: IMPlatform, filePath: string, fileName?: string) => {
  return await (await imSvc()).sendFileToChannel(platform, filePath, fileName)
})

ipcMain.handle('im:getChannelSendTargets', async () => {
  return (await imSvc()).getChannelSendTargets()
})

// ==================== 堡垒机（JumpServer）集成 ====================

const bastionService = new BastionService(configService)

const getBastionConfig = async () => ({
  url: (configService.get('bastionUrl') as string) || '',
  username: (configService.get('bastionUsername') as string) || '',
  password: (await getDefaultCredentialService().getCredential('bastion:password')) || '',
  autoJumpHost: configService.get('bastionAutoJumpHost') ?? true,
  jumpHostPort: configService.get('bastionJumpHostPort') || 2222,
  rejectUnauthorized: configService.get('bastionRejectUnauthorized') ?? true
})

ipcMain.handle('bastion:getConfig', async () => getBastionConfig())

ipcMain.handle('bastion:saveConfig', async (_event, config: { url: string; username: string; password: string; autoJumpHost: boolean; jumpHostPort: number; rejectUnauthorized: boolean }) => {
  configService.set('bastionUrl', config.url)
  configService.set('bastionUsername', config.username)
  // 密码走 credential.service（g1: 加密），不再明文存 config.json
  if (config.password) {
    await getDefaultCredentialService().setCredential('bastion:password', config.password)
  } else {
    await getDefaultCredentialService().deleteCredential('bastion:password')
  }
  configService.set('bastionAutoJumpHost', config.autoJumpHost)
  configService.set('bastionJumpHostPort', config.jumpHostPort)
  configService.set('bastionRejectUnauthorized', config.rejectUnauthorized)
})

ipcMain.handle('bastion:testConnection', async (_event, config: { url: string; username: string; password: string; rejectUnauthorized: boolean }) => {
  return bastionService.testConnection({ ...config, autoJumpHost: true, jumpHostPort: 2222 })
})

ipcMain.handle('bastion:syncAssets', async () => {
  return bastionService.syncAssets(await getBastionConfig())
})

// ==================== 智能巡检协调器相关 ====================

// 初始化协调器服务依赖
// 记录终端类型（用于 Worker Agent 获取正确的上下文）
const terminalTypes = new Map<string, 'local' | 'ssh'>()

async function getOrchestratorService() {
  const { orchestratorService } = await import('./services/agent/orchestrator')
  const { ptyService, sshService, agentService, terminalStateService } = await rt()
  orchestratorService.setServices({
    aiService,
    getSshSessions: () => configService.getSshSessions(),
    createLocalTerminal: async () => {
      const { id } = ptyService.create({})
      terminalTypes.set(id, 'local')
      terminalStateService.initTerminal(id, 'local')
      return id
    },
    createSshTerminal: async (sshConfig) => {
      const config = sshConfig as {
        host: string
        port: number
        username: string
        password?: string
        privateKey?: string
      }
      const tabId = await sshService.connect({
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        privateKey: config.privateKey
      })
      terminalTypes.set(tabId, 'ssh')
      terminalStateService.initTerminal(tabId, 'ssh')
      return tabId
    },
    closeTerminal: async (terminalId) => {
      const type = terminalTypes.get(terminalId)
      if (type === 'local') {
        ptyService.dispose(terminalId)
      } else {
        sshService.disconnect(terminalId)
      }
      terminalTypes.delete(terminalId)
      terminalStateService.removeTerminal(terminalId)
      agentService.cleanupAgent(terminalId)
    },
    getTerminalType: (terminalId) => {
      return terminalTypes.get(terminalId) || 'ssh'
    },
    runWorkerAgent: async (ptyId, task, workerOptions) => {
      const type = terminalTypes.get(ptyId) || 'ssh'
      const context: AgentContext = {
        ptyId,
        terminalOutput: [],
        systemInfo: {
          os: type === 'local' ? process.platform : 'linux',
          shell: type === 'local' ? getDefaultShell() : 'bash'
        },
        terminalType: type
      }
      return agentService.run(ptyId, task, context, { executionMode: 'strict' }, undefined, workerOptions)
    }
  })
  return orchestratorService
}

ipcMain.handle('orchestrator:start', async (_event, task: string, config?: Partial<OrchestratorConfig>) => {
  const orchestratorService = await getOrchestratorService()
  return orchestratorService.startTask(task, config)
})

// 停止智能巡检任务
ipcMain.handle('orchestrator:stop', async (_event, orchestratorId: string) => {
  const orchestratorService = await getOrchestratorService()
  return orchestratorService.stopTask(orchestratorId)
})

// 获取可用主机列表（直接从 configService 获取，不依赖协调器初始化）
ipcMain.handle('orchestrator:listHosts', async () => {
  const sessions = configService.getSshSessions()
  return sessions.map(session => ({
    hostId: session.id,
    name: session.name,
    host: session.host,
    port: session.port,
    username: session.username,
    group: session.group,
    groupId: session.groupId
  }))
})

// 响应批量确认
ipcMain.handle('orchestrator:batchConfirmResponse', async (
  _event,
  orchestratorId: string,
  action: 'cancel' | 'current' | 'all',
  selectedTerminals?: string[]
) => {
  const orchestratorService = await getOrchestratorService()
  orchestratorService.respondBatchConfirm(orchestratorId, action, selectedTerminals)
})

ipcMain.handle('orchestrator:getStatus', async (_event, orchestratorId: string) => {
  const orchestratorService = await getOrchestratorService()
  const status = orchestratorService.getStatus(orchestratorId)
  if (!status) return null
  // 序列化 Map 为数组
  return {
    ...status,
    workers: Array.from(status.workers.values())
  }
})

// ==================== 历史记录相关 ====================

// 保存 Agent 记录
ipcMain.handle('history:saveAgentRecord', async (_event, record: AgentRecord) => {
  historyService.saveAgentRecord(record)
})

// 保存（更新）产出物面板清单
ipcMain.handle('history:saveArtifacts', async (_event, recordId: string, artifacts: AgentRecord['artifacts']) => {
  historyService.saveArtifacts(recordId, artifacts ?? [])
})

// 会话读侧 IPC 统一走 ConversationManager（读侧权威）：list/search/get/delete + kind 策略过滤
// 都收口到 Manager，不再在各 handler 里散布 agentKey 字面量过滤。
// Manager 在 setHistoryService（启动早期、IPC 注册前）必装配，故此处缺失属配置错误——
// 宁可显式抛错（前端可见的失败），也不静默退化到丢 filter/参数的 historyService 调用（会返回错误结果）。
const conv = async () => {
  const { agentService } = await rt()
  const manager = agentService.getConversationManager()
  if (!manager) throw new Error('ConversationManager not initialized (setHistoryService must run before IPC)')
  return manager
}

/** 前端渲染/列表读取历史时跳过后端模型上下文专用大字段，避免无谓读盘和跨 IPC 拷贝。 */
const UI_HISTORY_READ_OPTIONS = {
  omitMessages: true,
  omitArchives: true,
  omitWorkingContext: true,
} as const

ipcMain.handle('history:getAgentRecords', async (_event, startDate?: string, endDate?: string) => {
  return (await conv()).byDateRange(startDate, endDate, UI_HISTORY_READ_OPTIONS)
})

ipcMain.handle('history:getRecentAgentRecords', async (_event, limit?: number, excludeWakeup?: boolean) => {
  return (await conv()).recentRecords(limit ?? 5, excludeWakeup ?? false, UI_HISTORY_READ_OPTIONS)
})

ipcMain.handle('history:listAgentSummaries', async (_event, excludeWakeup?: boolean) => {
  return (await conv()).listSummaries(excludeWakeup)
})

ipcMain.handle(
  'history:exportHugeJsonlLine',
  async (event, payload: { sourceFile: string; sourceLine: number }) => {
    const sourceFile = typeof payload?.sourceFile === 'string' ? payload.sourceFile : ''
    const sourceLine = payload?.sourceLine
    if (!sourceFile || typeof sourceLine !== 'number' || sourceLine < 0 || !Number.isInteger(sourceLine)) {
      return { success: false, error: 'invalid arguments' }
    }
    const historyRoot = path.resolve(app.getPath('userData'), 'history')
    const resolved = path.resolve(sourceFile)
    const rel = path.relative(historyRoot, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { success: false, error: 'invalid path' }
    }
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow
    if (!win) {
      return { success: false, error: t('error.windowNotReady') }
    }
    const result = await dialog.showSaveDialog(win, {
      defaultPath: `tool-output-${Date.now()}.txt`,
    })
    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true }
    }
    const { exportJsonlLineToFile } = await import('./services/history/jsonl-bounded-read')
    const exported = await exportJsonlLineToFile(resolved, sourceLine, result.filePath)
    return { success: true, bytes: exported.bytes, path: result.filePath }
  },
)

/** 手动 / 程序设置会话展示标题（写入会话自身，非 config 旁路） */
ipcMain.handle(
  'history:setConversationTitle',
  async (_event, sessionId: string, title: string, options?: { locked?: boolean }) => {
    const { agentService } = await rt()
    return agentService.setConversationTitleBySessionId(sessionId, title, options)
  }
)

/** 每个渲染进程同时只跑一次全文扫描；换词 / 再搜 / 关搜索会停掉上一次。 */
const historySearchAbortBySender = new Map<number, AbortController>()

function abortHistorySearchForSender(senderId: number): void {
  const prev = historySearchAbortBySender.get(senderId)
  if (!prev) return
  prev.abort()
  historySearchAbortBySender.delete(senderId)
}

ipcMain.handle(
  'history:searchAgentRecords',
  async (
    event,
    options: {
      keyword?: string
      startDate?: string
      endDate?: string
      limit?: number
      excludeWakeup?: boolean
      titleOnly?: boolean
      requestId?: string
    }
  ) => {
    abortHistorySearchForSender(event.sender.id)
    const ac = new AbortController()
    historySearchAbortBySender.set(event.sender.id, ac)
    const onDestroyed = () => {
      if (historySearchAbortBySender.get(event.sender.id) === ac) {
        ac.abort()
        historySearchAbortBySender.delete(event.sender.id)
      }
    }
    event.sender.once('destroyed', onDestroyed)
    const requestId = options.requestId
    try {
      return await (await conv()).search({
        keyword: options.keyword,
        startDate: options.startDate,
        endDate: options.endDate,
        limit: options.limit,
        excludeWakeup: options.excludeWakeup,
        titleOnly: options.titleOnly,
        signal: ac.signal,
        onMatch: requestId
          ? (record) => {
              if (event.sender.isDestroyed()) return
              event.sender.send('history:searchMatch', {
                requestId,
                summary: {
                  id: record.id,
                  timestamp: record.timestamp,
                  duration: record.duration,
                  userTask: record.userTask,
                  title: record.title,
                  terminalType: record.terminalType,
                  agentKey: record.agentKey,
                  kind: record.kind,
                  sshHost: record.sshHost,
                  terminalId: record.terminalId,
                  status: record.status,
                },
              })
            }
          : undefined,
      })
    } catch (error) {
      if (isAbortError(error)) {
        return { records: [], totalMatched: 0, hasMore: false }
      }
      throw error
    } finally {
      if (!event.sender.isDestroyed()) {
        event.sender.removeListener('destroyed', onDestroyed)
      }
      if (historySearchAbortBySender.get(event.sender.id) === ac) {
        historySearchAbortBySender.delete(event.sender.id)
      }
    }
  }
)

ipcMain.handle('history:abortSearchAgentRecords', (event) => {
  abortHistorySearchForSender(event.sender.id)
})

ipcMain.handle('history:getAgentRecordById', async (_event, id: string, options?: { omitSteps?: boolean }) => {
  const readOptions = options?.omitSteps
    ? { ...UI_HISTORY_READ_OPTIONS, omitSteps: true }
    : UI_HISTORY_READ_OPTIONS
  return (await conv()).getRecordAsync(id, readOptions)
})

ipcMain.handle('history:getRecentByAgentKey', async (_event, agentKey: string, limit?: number) => {
  return (await conv()).recentByAgentKey(agentKey, limit ?? 10, UI_HISTORY_READ_OPTIONS)
})

// 联络（companion）tab 重启后恢复历史展示：返回最近 N 条 companion record 的合并视图。
// 合并逻辑的真相源在后端 `Companion.getMergedViewRecord`，前端不再复制一份等价实现。
ipcMain.handle('history:getCompanionMergedView', async () => {
  const { agentService } = await rt()
  const merged = agentService.getCompanionMergedViewRecord()
  if (!merged) return undefined
  // 剥离前端用不到的模型原始上下文与压缩归档，减小跨 IPC Structured Clone 体积
  const { messages: _m, compressedArchives: _a, workingContext: _w, ...uiView } = merged
  return uiView
})

ipcMain.handle('history:readTeamArtifacts', async (_event, sessionId: string, team: import('@shared/types').TeamArtifactSource) => {
  if (typeof sessionId !== 'string' || !team || typeof team !== 'object' || !('member' in team ? typeof team.member === 'string' : typeof team.name === 'string' && (team.owner === undefined || typeof team.owner === 'string'))) throw new Error('Invalid team identity')
  const { readTeamArtifacts } = await import('./services/history/team-artifacts')
  return readTeamArtifacts(historyService.getAgentRecordStore().subAgents, sessionId, team)
})

ipcMain.handle('history:readTeamMember', async (_event, sessionId: string, name: string) => {
  if (typeof sessionId !== 'string' || typeof name !== 'string') throw new Error('Invalid member identity')
  const { readTeamMember } = await import('./services/history/team-member')
  return readTeamMember(historyService.getAgentRecordStore().subAgents, sessionId, name)
})

ipcMain.handle('history:readExpertTeamChat', async (_event, file: string, cursor?: import('@shared/types').ExpertTeamChatCursor) => {
  return historyService.getAgentRecordStore().expertTeamChats.read(file, cursor ?? {})
})

ipcMain.handle('history:deleteAgentRecord', async (_event, id: string) => {
  const ok = (await conv()).delete(id)
  // 列表只等记录删掉。知识库里这场对话的检索条目在旁边收，不挡住界面。
  if (ok && knowledgeService) {
    void knowledgeService.removeConversation(id).catch(err => {
      log.warn('Failed to remove conversation knowledge index:', err)
    })
  }
  return ok
})

// 获取数据目录路径
ipcMain.handle('history:getDataPath', async () => {
  return historyService.getDataPath()
})

// ==================== 数据目录自定义 / 迁移 ====================

// 获取数据目录信息（当前 / 默认 / 是否自定义 / 上次迁移错误）
ipcMain.handle('dataDir:getInfo', async () => {
  return getDataDirInfo()
})

// 是否有 Agent 正在运行（迁移前提示用户重启会中断任务）
ipcMain.handle('dataDir:hasRunningAgents', async () => {
  const loaded = getAgentRuntimeOrNull()
  if (!loaded) return false
  return loaded.agentService.hasRunningAgents()
})

// 选择目标目录（返回所选路径 + 是否非空，供前端确认）
ipcMain.handle('dataDir:pickTarget', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: getAppName(),
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true }
  }
  const target = result.filePaths[0]
  return { canceled: false, target, nonEmpty: isTargetNonEmpty(target) }
})

// 确认迁移到指定目录：写入待迁移标记并重启
ipcMain.handle('dataDir:migrate', async (_e, target: string) => {
  const res = requestDataDirMigration(target)
  if (!res.ok) return res
  setTimeout(() => { app.relaunch(); app.exit(0) }, 150)
  return { ok: true }
})

// ==================== Shell CLI（sailfish 命令） ====================

ipcMain.handle('shellCli:status', async () => {
  const { getShellCliStatus } = await import('./services/shell-cli.service')
  return getShellCliStatus()
})

ipcMain.handle('shellCli:install', async () => {
  const { installShellCli } = await import('./services/shell-cli.service')
  return installShellCli()
})

ipcMain.handle('shellCli:uninstall', async () => {
  const { uninstallShellCli } = await import('./services/shell-cli.service')
  return uninstallShellCli()
})

// 恢复到默认数据目录：写入待迁移标记并重启
ipcMain.handle('dataDir:reset', async () => {
  const res = requestDataDirReset()
  if (!res.ok) return res
  setTimeout(() => { app.relaunch(); app.exit(0) }, 150)
  return { ok: true }
})

// 获取存储统计
ipcMain.handle('history:getStorageStats', async () => {
  return historyService.getStorageStats()
})

// 获取 Token 用量统计
ipcMain.handle('history:getTokenUsageStats', async () => {
  return historyService.getTokenUsageStats()
})

// ==================== 完整数据备份 / 恢复 ====================

type DataBackupPhase = 'idle' | 'preparing' | 'running'

interface DataBackupProgress {
  pct: number
  file: string
  bytes: number
  totalBytes: number
}

interface DataBackupOutcome {
  id: number
  success: boolean
  canceled?: boolean
  cancelReason?: 'dialog' | 'overwrite' | 'export'
  path?: string
  files?: number
  totalBytes?: number
  skippedUnreadable?: number
  error?: string
}

let dataBackupCancelRequested = false
let dataBackupPhase: DataBackupPhase = 'idle'
let dataBackupEpoch = 0
let dataBackupProgress: DataBackupProgress | null = null
/** 面板关掉时没人收结果；留到数据页再打开补一次提示，界面确认后清掉 */
let dataBackupPendingOutcome: DataBackupOutcome | null = null
let dataBackupOutcomeSeq = 0

function dataBackupSnapshot(): {
  epoch: number
  phase: DataBackupPhase
  progress: DataBackupProgress | null
  pendingOutcome: DataBackupOutcome | null
} {
  return {
    epoch: dataBackupEpoch,
    phase: dataBackupPhase,
    progress: dataBackupPhase === 'running' ? dataBackupProgress : null,
    pendingOutcome: dataBackupPendingOutcome,
  }
}

function emitDataBackupState(): void {
  dataBackupEpoch++
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dataBackup:state', dataBackupSnapshot())
  }
}

function sendDataBackupProgress(payload: DataBackupProgress): void {
  // 打包结束前后，压缩库还可能再甩来一次进度；这时再推，会把已经收起的进度条又打开
  if (dataBackupPhase !== 'running') return
  dataBackupProgress = payload
  dataBackupEpoch++
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dataBackup:progress', { epoch: dataBackupEpoch, ...payload })
  }
}

function publishDataBackupOutcome(outcome: Omit<DataBackupOutcome, 'id'>): DataBackupOutcome {
  const published: DataBackupOutcome = { id: ++dataBackupOutcomeSeq, ...outcome }
  dataBackupPendingOutcome = published
  dataBackupPhase = 'idle'
  dataBackupProgress = null
  dataBackupCancelRequested = false
  emitDataBackupState()
  return published
}

ipcMain.handle('dataBackup:status', () => dataBackupSnapshot())

ipcMain.handle('dataBackup:ackOutcome', (_event, id: unknown) => {
  if (typeof id === 'number' && dataBackupPendingOutcome?.id === id) {
    dataBackupPendingOutcome = null
  }
  return { ok: true }
})

ipcMain.handle('dataBackup:export', async () => {
  if (dataBackupPhase !== 'idle') {
    return { success: false, error: 'busy' }
  }
  dataBackupPhase = 'preparing'
  emitDataBackupState()
  try {
    if (!mainWindow) {
      return { success: false, error: t('error.windowNotReady') }
    }
    const date = new Date().toISOString().split('T')[0]
    const result = await dialog.showSaveDialog(mainWindow, {
      title: t('dialog.saveBackupArchive'),
      defaultPath: `sfterm-full-backup-${date}.zip`,
      buttonLabel: t('dialog.saveBackup'),
      filters: [
        { name: t('dialog.backupArchiveFilter'), extensions: ['zip'] },
      ],
    })
    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true, cancelReason: 'dialog' as const }
    }

    const pathFromDialog = result.filePath
    let exportPath = pathFromDialog
    let appendedZipExt = false
    if (!exportPath.toLowerCase().endsWith('.zip')) {
      exportPath += '.zip'
      appendedZipExt = true
    }
    // 系统另存为在选中已有 .zip 时通常已提示覆盖；仅补扩展名撞名时再确认
    if (appendedZipExt && fs.existsSync(exportPath)) {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: [t('dialog.backupOverwrite'), t('dialog.backupOverwriteCancel')],
        defaultId: 1,
        cancelId: 1,
        title: t('dialog.backupOverwriteTitle'),
        message: t('dialog.backupOverwriteMessage', { name: path.basename(exportPath) }),
        noLink: true,
      })
      if (response !== 0) {
        return { success: false, canceled: true, cancelReason: 'overwrite' as const }
      }
    }

    dataBackupPhase = 'running'
    dataBackupCancelRequested = false
    dataBackupProgress = null
    dataBackupPendingOutcome = null
    emitDataBackupState()
    // 选路完成，通知前端进入打包态（显示进度与取消）
    sendDataBackupProgress({ pct: 0, file: '', bytes: 0, totalBytes: 0 })
    const source = app.getPath('userData')
    try {
      const stats = await exportUserData({
        source,
        target: exportPath,
        shouldCancel: () => dataBackupCancelRequested,
        onProgress: async (p) => {
          sendDataBackupProgress({
            pct: p.pct,
            file: p.file,
            bytes: p.bytes,
            totalBytes: p.totalBytes,
          })
        },
      })
      return publishDataBackupOutcome({
        success: true,
        path: exportPath,
        files: stats.files,
        totalBytes: stats.totalBytes,
        skippedUnreadable: stats.skippedUnreadable,
      })
    } catch (e) {
      if (e instanceof CopyCanceledError) {
        return publishDataBackupOutcome({ success: false, canceled: true, cancelReason: 'export' })
      }
      throw e
    }
  } catch (error) {
    log.error('完整备份失败:', error)
    if (dataBackupPhase === 'running') {
      return publishDataBackupOutcome({ success: false, error: errMsg(error, 'error.exportFailed') })
    }
    return { success: false, error: errMsg(error, 'error.exportFailed') }
  } finally {
    if (dataBackupPhase === 'preparing') {
      dataBackupPhase = 'idle'
      emitDataBackupState()
    }
  }
})

ipcMain.handle('dataBackup:cancel', async () => {
  if (dataBackupPhase === 'running') {
    dataBackupCancelRequested = true
  }
  return { ok: true }
})

ipcMain.handle('dataBackup:requestRestore', async () => {
  try {
    if (!mainWindow) {
      return { success: false, error: t('error.windowNotReady') }
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: t('dialog.selectBackupArchive'),
      properties: ['openFile'],
      buttonLabel: t('dialog.selectBackupFile'),
      filters: [
        { name: t('dialog.backupArchiveFilter'), extensions: ['zip'] },
      ],
    })
    if (result.canceled || !result.filePaths[0]) {
      return { success: false, canceled: true }
    }
    const backupPath = result.filePaths[0]

    // 先校验再确认，避免对无效文件二次确认
    const validated = await validateBackupArchive(backupPath)
    if (!validated.ok) {
      return { success: false, error: validated.error }
    }

    const marker = validated.marker
    let createdAt = '—'
    try {
      createdAt = new Date(marker.createdAt).toLocaleString()
    } catch { /* ignore */ }
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: [t('dialog.restoreConfirmOk'), t('dialog.restoreConfirmCancel')],
      defaultId: 1,
      cancelId: 1,
      title: t('dialog.restoreConfirmTitle'),
      message: t('dialog.restoreConfirmMessage', { name: path.basename(backupPath) }),
      detail: t('dialog.restoreConfirmDetail', {
        appVersion: marker.appVersion || '—',
        createdAt,
      }),
      noLink: true,
    })
    if (response !== 0) {
      return { success: false, canceled: true }
    }
    const res = await requestFullRestore(backupPath)
    if (!res.ok) {
      return { success: false, error: res.error }
    }
    setTimeout(() => { app.relaunch(); app.exit(0) }, 150)
    return { success: true }
  } catch (error) {
    log.error('请求完整恢复失败:', error)
    return { success: false, error: errMsg(error, 'error.importFailed') }
  }
})

// 清理旧记录
ipcMain.handle('history:cleanup', async (_event, daysToKeep: number) => {
  return historyService.cleanupOldRecords(daysToKeep)
})

// 在文件管理器中打开数据目录
ipcMain.handle('history:openDataFolder', async () => {
  const dataPath = historyService.getDataPath()
  shell.openPath(dataPath)
})

// ==================== 主机档案相关 ====================

// 获取主机档案
ipcMain.handle('hostProfile:get', async (_event, hostId: string) => {
  return hostProfileService.getProfile(hostId)
})

// 获取所有主机档案
ipcMain.handle('hostProfile:getAll', async () => {
  return hostProfileService.getAllProfiles()
})

// 更新主机档案
ipcMain.handle('hostProfile:update', async (_event, hostId: string, updates: Partial<HostProfile>) => {
  return hostProfileService.updateProfile(hostId, updates)
})

// 添加笔记
ipcMain.handle('hostProfile:addNote', async (_event, hostId: string, note: string) => {
  hostProfileService.addNote(hostId, note)
})

// 删除主机档案
ipcMain.handle('hostProfile:delete', async (_event, hostId: string) => {
  hostProfileService.deleteProfile(hostId)
})

// 获取探测命令
ipcMain.handle('hostProfile:getProbeCommands', async (_event, os: string) => {
  return hostProfileService.getProbeCommands(os)
})

// 解析探测结果
ipcMain.handle('hostProfile:parseProbeOutput', async (_event, output: string, hostId?: string) => {
  const existingProfile = hostId ? hostProfileService.getProfile(hostId) : null
  return hostProfileService.parseProbeOutput(output, existingProfile)
})

// 生成主机 ID
ipcMain.handle('hostProfile:generateHostId', async (_event, type: 'local' | 'ssh', sshHost?: string, sshUser?: string) => {
  return hostProfileService.generateHostId(type, sshHost, sshUser)
})

// 检查是否需要探测
ipcMain.handle('hostProfile:needsProbe', async (_event, hostId: string) => {
  return hostProfileService.needsProbe(hostId)
})

// 后台探测本地主机（不在终端显示）
ipcMain.handle('hostProfile:probeLocal', async () => {
  return hostProfileService.probeAndUpdateLocal()
})

// 生成主机上下文（用于 System Prompt）
ipcMain.handle('hostProfile:generateContext', async (_event, hostId: string) => {
  return hostProfileService.generateHostContext(hostId)
})

// SSH 主机探测
ipcMain.handle('hostProfile:probeSsh', async (_event, sshId: string, hostId: string) => {
  try {
    // 通过 SSH 执行探测命令
    const { sshService } = await rt()
    const probeOutput = await sshService.probe(sshId)
    
    // 解析探测结果
    const existingProfile = hostProfileService.getProfile(hostId)
    const probeResult = hostProfileService.parseProbeOutput(probeOutput, existingProfile)
    
    // 更新档案
    const updatedProfile = hostProfileService.updateProfile(hostId, {
      ...probeResult,
      lastProbed: Date.now()
    })
    
    return updatedProfile
  } catch (error) {
    log.error('SSH Probe 探测失败:', error)
    return null
  }
})

// ==================== 文档解析相关 ====================

// 选择文件对话框
ipcMain.handle('document:selectFiles', async () => {
  const result = await dialog.showOpenDialog({
    title: t('dialog.selectFile'),
    filters: [
      { name: t('filter.allFiles'), extensions: ['*'] }
    ],
    properties: ['openFile', 'multiSelections']
  })
  
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, files: [] }
  }
  
  // 获取文件信息
  const files: UploadedFile[] = result.filePaths.map(filePath => {
    const stats = fs.statSync(filePath)
    return {
      name: path.basename(filePath),
      path: filePath,
      size: stats.size
    }
  })
  
  return { canceled: false, files }
})

// 解析单个文档（extractImages 由后端根据视觉模型配置自动决定）
ipcMain.handle('document:parse', async (_event, file: UploadedFile, options?: ParseOptions) => {
  const extractImages = options?.extractImages ?? configService.hasVisionCapability()
  return (await docParser()).parseDocument(file, { ...options, extractImages })
})

ipcMain.handle('document:parseMultiple', async (event, files: UploadedFile[], options?: ParseOptions) => {
  const extractImages = options?.extractImages ?? configService.hasVisionCapability()
  const requestId = options?.requestId || `doc_parse_${Date.now()}`
  const sendProgress = (progress: DocumentParseProgress) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('document:parseProgress', progress)
    }
  }
  return (await docParser()).parseDocuments(files, { ...options, requestId, extractImages, onProgress: sendProgress })
})

ipcMain.handle('document:formatAsContext', async (_event, docs: ParsedDocument[]) => {
  return (await docParser()).formatAsContext(docs)
})

ipcMain.handle('document:generateSummary', async (_event, doc: ParsedDocument) => {
  return (await docParser()).generateSummary(doc)
})

ipcMain.handle('document:checkCapabilities', async () => {
  return (await docParser()).checkCapabilities()
})

ipcMain.handle('document:getSupportedTypes', async () => {
  return (await docParser()).getSupportedTypes()
})

// ==================== PPT 预览修复（历史 HTML 去 CDN + 内联 echarts） ====================

ipcMain.handle('ppt:sanitizePreview', async (_event, html: unknown) => {
  const { sanitizePreviewHtml } = await import('./services/agent/skills/ppt/preview')
  return sanitizePreviewHtml(typeof html === 'string' ? html : '')
})

// ==================== 本地文件系统相关 ====================

// 获取主目录
ipcMain.handle('localFs:getHomeDir', async () => {
  return localFsService.getHomeDir()
})

// 获取驱动器列表
ipcMain.handle('localFs:getDrives', async () => {
  return localFsService.getDrives()
})

// 列出目录内容
ipcMain.handle('localFs:list', async (_event, dirPath: string) => {
  try {
    const files = await localFsService.list(dirPath)
    return { success: true, data: files }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.listDirFailed') 
    }
  }
})

// 获取文件信息
ipcMain.handle('localFs:stat', async (_event, filePath: string) => {
  try {
    const stat = await localFsService.stat(filePath)
    return { success: true, data: stat }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.getFileInfoFailed') 
    }
  }
})

// 检查路径是否存在
ipcMain.handle('localFs:exists', async (_event, filePath: string) => {
  try {
    const exists = await localFsService.exists(filePath)
    return { success: true, data: exists }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.checkPathFailed') 
    }
  }
})

// 创建目录
ipcMain.handle('localFs:mkdir', async (_event, dirPath: string) => {
  try {
    await localFsService.mkdir(dirPath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.createDirFailed') 
    }
  }
})

// 删除文件
ipcMain.handle('localFs:delete', async (_event, filePath: string) => {
  try {
    await localFsService.delete(filePath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.deleteFileFailed') 
    }
  }
})

// 删除目录
ipcMain.handle('localFs:rmdir', async (_event, dirPath: string) => {
  try {
    await localFsService.rmdir(dirPath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.deleteDirFailed') 
    }
  }
})

// 重命名/移动
ipcMain.handle('localFs:rename', async (_event, oldPath: string, newPath: string) => {
  try {
    await localFsService.rename(oldPath, newPath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.renameFailed') 
    }
  }
})

// 复制文件
ipcMain.handle('localFs:copyFile', async (_event, src: string, dest: string) => {
  try {
    await localFsService.copyFile(src, dest)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.copyFileFailed') 
    }
  }
})

// 复制目录
ipcMain.handle('localFs:copyDir', async (_event, src: string, dest: string) => {
  try {
    await localFsService.copyDir(src, dest)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.copyDirFailed') 
    }
  }
})

// 读取文本文件
ipcMain.handle('localFs:readFile', async (_event, filePath: string) => {
  try {
    const content = await localFsService.readFile(filePath)
    return { success: true, data: content }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.readFileFailed') 
    }
  }
})

// 产出物预览重建（Word/Excel/md/html 从磁盘再生 HTML/文本）
ipcMain.handle('localFs:previewArtifact', async (_event, filePath: string, renderer: string) => {
  try {
    const { tryPreviewArtifactFromFile } = await import('./services/artifact-preview.service')
    const data = await tryPreviewArtifactFromFile(filePath, renderer as import('@shared/types').CanvasRendererType)
    if (data == null) {
      return { success: false, error: 'Preview generation failed' }
    }
    return { success: true, data }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.readFileFailed') }
  }
})

// Word / WPS 内置审阅模式：列出与接受/拒绝原生修订（w:ins / w:del）
const WORD_REVIEW_EXTS = new Set(['.docx', '.wps', '.wpt'])
const WORD_REVIEW_TARGET_RE = /^\/revision(?:\[[^\]]+\])?$/

ipcMain.handle('wordReview:list', async (_event, filePath: string) => {
  try {
    if (typeof filePath !== 'string' || !WORD_REVIEW_EXTS.has(path.extname(filePath).toLowerCase()) || !fs.existsSync(filePath)) {
      return { success: false, revisions: [], error: 'Unsupported or missing document' }
    }
    const { OfficeCli } = await import('./services/office/officecli')
    if (!OfficeCli.locate()) {
      return { success: false, revisions: [], error: 'officecli unavailable' }
    }
    const revisions = await OfficeCli.create().listRevisions(filePath)
    return { success: true, revisions }
  } catch (error) {
    return { success: false, revisions: [], error: error instanceof Error ? error.message : 'Failed to list revisions' }
  }
})

ipcMain.handle('wordReview:apply', async (_event, filePath: string, target: string, action: 'accept' | 'reject') => {
  try {
    if (typeof filePath !== 'string' || !WORD_REVIEW_EXTS.has(path.extname(filePath).toLowerCase()) || !fs.existsSync(filePath)) {
      return { success: false, revisions: [], error: 'Unsupported or missing document' }
    }
    if (typeof target !== 'string' || !WORD_REVIEW_TARGET_RE.test(target.trim())) {
      return { success: false, revisions: [], error: 'Invalid revision target' }
    }
    if (action !== 'accept' && action !== 'reject') {
      return { success: false, revisions: [], error: 'Invalid revision action' }
    }
    const { OfficeCli } = await import('./services/office/officecli')
    if (!OfficeCli.locate()) {
      return { success: false, revisions: [], error: 'officecli unavailable' }
    }
    // 审阅接受/拒绝不可逆：首次落盘前自动在旁保留 .bak 原件
    const { snapshotOfficeFileBeforeOverwrite } = await import('./services/agent/skills/office-file-backup')
    snapshotOfficeFileBeforeOverwrite(filePath, 'word-review-ui')
    const result = await OfficeCli.create().reviewRevisions(filePath, target.trim(), action)
    return { success: true, previewHtml: result.previewHtml, revisions: result.revisions }
  } catch (error) {
    return { success: false, revisions: [], error: error instanceof Error ? error.message : 'Failed to review revisions' }
  }
})

// 在系统浏览器打开外部 URL（仅 http/https，防协议滥用）
ipcMain.handle('localFs:openExternal', async (_event, url: string) => {
  try {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { success: false, error: 'Only http/https URLs are allowed' }
    }
    await shell.openExternal(url)
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'openExternal failed' }
  }
})

// 写入文本文件
ipcMain.handle('localFs:writeFile', async (_event, filePath: string, content: string) => {
  try {
    await localFsService.writeFile(filePath, content)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.writeFileFailed') 
    }
  }
})

// 获取上级目录
ipcMain.handle('localFs:getParentDir', async (_event, filePath: string) => {
  return localFsService.getParentDir(filePath)
})

// 拼接路径
ipcMain.handle('localFs:joinPath', async (_event, ...parts: string[]) => {
  return localFsService.joinPath(...parts)
})

// 远程条目的名字落到所选目录里；会写到外面时返回 null
ipcMain.handle('localFs:destinationInside', async (_event, localDir: string, entryName: string) => {
  if (typeof localDir !== 'string' || typeof entryName !== 'string') return null
  return localFsService.destinationInside(localDir, entryName)
})

// 获取路径分隔符
ipcMain.handle('localFs:getSeparator', async () => {
  return localFsService.getSeparator()
})

// 获取常用目录
ipcMain.handle('localFs:getSpecialFolders', async () => {
  return localFsService.getSpecialFolders()
})

// 在系统文件管理器中显示
ipcMain.handle('localFs:showInExplorer', async (_event, filePath: string) => {
  return localFsService.showInExplorer(filePath)
})

// 用系统默认程序打开
ipcMain.handle('localFs:openFile', async (_event, filePath: string) => {
  return localFsService.openFile(filePath)
})

const fileIconByExt = new Map<string, string>()

/** 文件不在磁盘上时，按扩展名放一个空样本再取系统图标。不存在的路径在 macOS 上经常只给一张白纸。 */
async function fileIconTarget(resolved: string): Promise<string> {
  try {
    await fs.promises.access(resolved)
    return resolved
  } catch {
    /* 接着用扩展名样本 */
  }
  const ext = path.extname(resolved).toLowerCase()
  if (!/^\.[a-z0-9]{1,12}$/.test(ext)) return resolved
  const dir = path.join(app.getPath('userData'), 'file-icon-stubs')
  await fs.promises.mkdir(dir, { recursive: true })
  const stub = path.join(dir, `sample${ext}`)
  try {
    await fs.promises.access(stub)
  } catch {
    await fs.promises.writeFile(stub, Buffer.alloc(0))
  }
  return stub
}

ipcMain.handle('localFs:getFileIcon', async (_event, filePath: string) => {
  if (!filePath || typeof filePath !== 'string') {
    return { success: false, error: 'invalid path' }
  }
  const resolved = expandTildePath(filePath)
  const ext = path.extname(resolved).toLowerCase()
  const cached = ext ? fileIconByExt.get(ext) : undefined
  if (cached) return { success: true, dataUrl: cached }
  try {
    const target = await fileIconTarget(resolved)
    const image = await app.getFileIcon(target, { size: 'normal' })
    const dataUrl = image.toDataURL()
    if (ext) fileIconByExt.set(ext, dataUrl)
    return { success: true, dataUrl }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

// ==================== 文件管理器窗口相关 ====================

// 打开文件管理器窗口
ipcMain.handle('fileManager:open', async (_event, config: {
  sessionId?: string
  sftpConfig?: SftpConfig
  initialLocalPath?: string
  initialRemotePath?: string
}) => {
  createFileManagerWindow(config)
  return { success: true }
})

// 关闭文件管理器窗口
ipcMain.handle('fileManager:close', async () => {
  if (fileManagerWindow && !fileManagerWindow.isDestroyed()) {
    fileManagerWindow.close()
    return { closed: true }
  }
  return { closed: false }
})

// 获取窗口初始化参数
ipcMain.handle('fileManager:getInitParams', async () => {
  return fileManagerParams
})

// ==================== SFTP 相关 ====================

ipcMain.handle('sftp:connect', async (_event, sessionId: string, config: SftpConfig) => {
  try {
    await (await sftpRt()).connect(sessionId, config)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.connectFailed') 
    }
  }
})

// 断开 SFTP 连接
ipcMain.handle('sftp:disconnect', async (_event, sessionId: string) => {
  await (await sftpRt()).disconnect(sessionId)
})

// 检查连接是否存在
ipcMain.handle('sftp:hasSession', async (_event, sessionId: string) => {
  return (await sftpRt()).hasSession(sessionId)
})

// 列出目录内容
ipcMain.handle('sftp:list', async (_event, sessionId: string, remotePath: string) => {
  log.info(`SFTP list 请求: sessionId=${sessionId}, remotePath=${remotePath}`)
  try {
    const { files, resolvedPath } = await (await sftpRt()).list(sessionId, remotePath)
    log.info(`SFTP list 结果: resolvedPath=${resolvedPath}, 文件数=${files.length}`)
    return { success: true, data: files, resolvedPath }
  } catch (error) {
    log.error('SFTP list 失败:', error)
    return {
      success: false,
      error: errMsg(error, 'error.listDirFailed')
    }
  }
})

// 获取当前工作目录
ipcMain.handle('sftp:pwd', async (_event, sessionId: string) => {
  try {
    const cwd = await (await sftpRt()).pwd(sessionId)
    return { success: true, data: cwd }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.getCwdFailed') 
    }
  }
})

// 检查路径是否存在
ipcMain.handle('sftp:exists', async (_event, sessionId: string, remotePath: string) => {
  try {
    const result = await (await sftpRt()).exists(sessionId, remotePath)
    return { success: true, data: result }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.checkPathFailed') 
    }
  }
})

// 获取文件/目录信息
ipcMain.handle('sftp:stat', async (_event, sessionId: string, remotePath: string) => {
  try {
    const stats = await (await sftpRt()).stat(sessionId, remotePath)
    return { success: true, data: stats }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.getFileInfoFailed') 
    }
  }
})

// 上传文件
ipcMain.handle('sftp:upload', async (_event, sessionId: string, localPath: string, remotePath: string, transferId: string) => {
  try {
    await (await sftpRt()).upload(sessionId, localPath, remotePath, transferId)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.uploadFailed') 
    }
  }
})

// 下载文件
ipcMain.handle('sftp:download', async (_event, sessionId: string, remotePath: string, localPath: string, transferId: string) => {
  try {
    await (await sftpRt()).download(sessionId, remotePath, localPath, transferId)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.downloadFailed') 
    }
  }
})

// 上传目录
ipcMain.handle('sftp:uploadDir', async (_event, sessionId: string, localDir: string, remoteDir: string) => {
  try {
    await (await sftpRt()).uploadDir(sessionId, localDir, remoteDir)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.uploadDirFailed') 
    }
  }
})

// 下载目录
ipcMain.handle('sftp:downloadDir', async (_event, sessionId: string, remoteDir: string, localDir: string) => {
  try {
    await (await sftpRt()).downloadDir(sessionId, remoteDir, localDir)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.downloadDirFailed') 
    }
  }
})

// 创建目录
ipcMain.handle('sftp:mkdir', async (_event, sessionId: string, remotePath: string) => {
  try {
    await (await sftpRt()).mkdir(sessionId, remotePath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.createDirFailed') 
    }
  }
})

// 删除文件
ipcMain.handle('sftp:delete', async (_event, sessionId: string, remotePath: string) => {
  try {
    await (await sftpRt()).delete(sessionId, remotePath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.deleteFileFailed') 
    }
  }
})

// 删除目录
ipcMain.handle('sftp:rmdir', async (_event, sessionId: string, remotePath: string) => {
  try {
    await (await sftpRt()).rmdir(sessionId, remotePath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.deleteDirFailed') 
    }
  }
})

// 重命名/移动
ipcMain.handle('sftp:rename', async (_event, sessionId: string, oldPath: string, newPath: string) => {
  try {
    await (await sftpRt()).rename(sessionId, oldPath, newPath)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.renameFailed') 
    }
  }
})

// 修改权限
ipcMain.handle('sftp:chmod', async (_event, sessionId: string, remotePath: string, mode: string | number) => {
  try {
    await (await sftpRt()).chmod(sessionId, remotePath, mode)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.chmodFailed') 
    }
  }
})

// 读取文本文件
ipcMain.handle('sftp:readFile', async (_event, sessionId: string, remotePath: string) => {
  try {
    const content = await (await sftpRt()).readFile(sessionId, remotePath)
    return { success: true, data: content }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.readFileFailed') 
    }
  }
})

// 写入文本文件
ipcMain.handle('sftp:writeFile', async (_event, sessionId: string, remotePath: string, content: string) => {
  try {
    await (await sftpRt()).writeFile(sessionId, remotePath, content)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.writeFileFailed') 
    }
  }
})

// 获取当前传输列表
ipcMain.handle('sftp:getTransfers', async () => {
  return (await sftpRt()).getTransfers()
})

// 取消传输
ipcMain.handle('sftp:cancelTransfer', async (_event, transferId: string) => {
  try {
    const cancelled = (await sftpRt()).cancelTransfer(transferId)
    return { success: cancelled }
  } catch (error) {
    return {
      success: false,
      error: errMsg(error, 'error.cancelFailed')
    }
  }
})

// 选择本地文件（用于上传）
ipcMain.handle('sftp:selectLocalFiles', async () => {
  const result = await dialog.showOpenDialog({
    title: t('dialog.selectUploadFiles'),
    properties: ['openFile', 'multiSelections']
  })
  
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, files: [] }
  }
  
  const files = result.filePaths.map(filePath => {
    const stats = fs.statSync(filePath)
    return {
      name: path.basename(filePath),
      path: filePath,
      size: stats.size,
      isDirectory: stats.isDirectory()
    }
  })
  
  return { canceled: false, files }
})

// 选择本地目录（用于上传或保存下载）
ipcMain.handle('sftp:selectLocalDirectory', async (_event, options?: { title?: string; forSave?: boolean }) => {
  const dialogOptions: Electron.OpenDialogOptions = {
    title: options?.title || t('dialog.selectDir'),
    properties: ['openDirectory']
  }
  
  // macOS 上允许创建新目录
  if (process.platform === 'darwin') {
    dialogOptions.properties!.push('createDirectory')
  }
  
  const result = await dialog.showOpenDialog(dialogOptions)
  
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, path: '' }
  }
  
  return { canceled: false, path: result.filePaths[0] }
})

// 选择保存文件路径
ipcMain.handle('sftp:selectSavePath', async (_event, defaultName: string) => {
  const result = await dialog.showSaveDialog({
    title: t('dialog.saveFile'),
    defaultPath: defaultName,
    properties: ['createDirectory', 'showOverwriteConfirmation']
  })
  
  if (result.canceled || !result.filePath) {
    return { canceled: true, path: '' }
  }
  
  return { canceled: false, path: result.filePath }
})

// ==================== MCP 相关 ====================

// 获取 MCP 服务器配置列表
ipcMain.handle('mcp:getServers', async () => {
  return configService.getMcpServers()
})

// 保存 MCP 服务器配置列表
ipcMain.handle('mcp:setServers', async (_event, servers: McpServerConfig[]) => {
  configService.setMcpServers(servers)
})

// 添加 MCP 服务器
ipcMain.handle('mcp:addServer', async (_event, server: McpServerConfig) => {
  if (server.enabled && !(server.whenToUse || '').trim()) {
    throw new Error('Enabled MCP connector requires non-empty whenToUse')
  }
  configService.addMcpServer(server)
})

// 更新 MCP 服务器
ipcMain.handle('mcp:updateServer', async (_event, server: McpServerConfig) => {
  const existing = configService.getMcpServers().find(s => s.id === server.id)
  const enabling = server.enabled && !(existing?.enabled)
  if (server.enabled && !(server.whenToUse || '').trim()) {
    // 新启用必须有 whenToUse；已启用旧配置允许缺省（升级兼容）
    if (enabling || !existing) {
      throw new Error('Enabled MCP connector requires non-empty whenToUse')
    }
  }
  configService.updateMcpServer(server)
  mcpService.patchConnectedConfig(server)
  mcpAutoReconnect.syncPendingState()
})

// 删除 MCP 服务器
ipcMain.handle('mcp:deleteServer', async (_event, id: string) => {
  // 先断开连接
  await mcpService.disconnect(id)
  configService.deleteMcpServer(id)
  mcpAutoReconnect.syncPendingState()
})

// 连接到 MCP 服务器
ipcMain.handle('mcp:connect', async (_event, config: McpServerConfig) => {
  try {
    await mcpService.connect(config)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.connectFailed') 
    }
  }
})

// 断开 MCP 服务器连接
ipcMain.handle('mcp:disconnect', async (_event, serverId: string) => {
  await mcpService.disconnect(serverId)
})

// 测试 MCP 服务器连接
ipcMain.handle('mcp:testConnection', async (_event, config: McpServerConfig) => {
  return mcpService.testConnection(config)
})

// AI 生成 whenToUse 草稿（用户确认后才应写入配置）
ipcMain.handle(
  'mcp:suggestWhenToUse',
  async (
    _event,
    input: { name: string; tools: Array<{ name: string; title?: string; description?: string }> }
  ) => {
    const { suggestMcpWhenToUse } = await import('./services/mcp-when-to-use')
    return suggestMcpWhenToUse((messages) => aiService.chat(messages), input)
  }
)

// 获取所有已连接服务器的状态
ipcMain.handle('mcp:getServerStatuses', async () => {
  return mcpService.getServerStatuses()
})

// 获取所有可用工具
ipcMain.handle('mcp:getAllTools', async () => {
  return mcpService.getAllTools()
})

// 获取所有可用资源
ipcMain.handle('mcp:getAllResources', async () => {
  return mcpService.getAllResources()
})

// 获取所有可用提示模板
ipcMain.handle('mcp:getAllPrompts', async () => {
  return mcpService.getAllPrompts()
})

// 调用 MCP 工具
ipcMain.handle('mcp:callTool', async (_event, serverId: string, toolName: string, args: Record<string, unknown>) => {
  return mcpService.callTool(serverId, toolName, args)
})

// 读取 MCP 资源
ipcMain.handle('mcp:readResource', async (_event, serverId: string, uri: string) => {
  return mcpService.readResource(serverId, uri)
})

// 获取 MCP 提示模板
ipcMain.handle('mcp:getPrompt', async (_event, serverId: string, promptName: string, args?: Record<string, string>) => {
  return mcpService.getPrompt(serverId, promptName, args)
})

// 刷新服务器的工具/资源/提示列表
ipcMain.handle('mcp:refreshServer', async (_event, serverId: string) => {
  try {
    await mcpService.refreshServer(serverId)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.refreshFailed') 
    }
  }
})

// 检查服务器是否已连接
ipcMain.handle('mcp:isConnected', async (_event, serverId: string) => {
  return mcpService.isConnected(serverId)
})

// 连接所有启用的 MCP 服务器（启动时静默并发连接：已有 OAuth token 自动续期，缺 token 不主动弹浏览器）
ipcMain.handle('mcp:connectEnabledServers', async () => {
  const servers = configService.getEnabledMcpServers()
  const results = await Promise.all(
    servers.map(async (server) => {
      try {
        await mcpService.ensureConnected(server, { interactiveAuth: false })
        return { id: server.id, name: server.name, success: true }
      } catch (error) {
        const status = mcpService.getServerStatuses().find(s => s.id === server.id)
        const classified = classifyMcpConnectError(error)
        return {
          id: server.id,
          name: server.name,
          success: false,
          error: status?.error || classified.message || errMsg(error, 'error.connectFailed'),
          errorKind: status?.errorKind ?? classified.kind,
        }
      }
    })
  )

  mcpAutoReconnect.scheduleIfNeeded()
  return results
})

// 渲染进程感知到网络恢复时通知主进程，立即尝试重连因网络中断未连上的 MCP 连接器
ipcMain.handle('mcp:notifyNetworkOnline', () => {
  mcpAutoReconnect.notifyNetworkOnline()
})

// 断开所有 MCP 连接
ipcMain.handle('mcp:disconnectAll', async () => {
  await mcpService.disconnectAll()
})

// 查询 MCP 服务器是否已保存 OAuth 授权凭据
ipcMain.handle('mcp:hasOAuthTokens', async (_event, serverId: string) => {
  return mcpService.hasOAuthTokens(serverId)
})

// 清除 MCP 服务器的 OAuth 授权凭据
ipcMain.handle('mcp:clearOAuthCredentials', async (_event, serverId: string) => {
  await mcpService.clearOAuthCredentials(serverId)
  return { success: true }
})

// 响应 MCP Server 的 Elicitation 请求
ipcMain.handle(
  'mcp:respondElicitation',
  async (
    _event,
    requestId: string,
    response: import('@shared/types').McpElicitationResponse
  ) => {
    const entry = pendingMcpElicitations.get(requestId)
    if (!entry) return { success: false }
    pendingMcpElicitations.delete(requestId)
    if (entry.mode === 'url' && response.action === 'accept' && entry.url) {
      try {
        const parsed = new URL(entry.url)
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          await shell.openExternal(entry.url)
        }
      } catch (err) {
        log.warn('Failed to open MCP elicitation URL:', err)
      }
    }
    entry.resolve(response)
    return { success: true }
  }
)

// ==================== 插件系统相关 ====================

import { installPlugin, uninstallPlugin, updatePlugin, resolveInstalledPluginDir, readPackageNameFromDir, isNpmInstalledPluginDir, packageNameMatchesDir } from './services/plugin/installer'
import { loadManifest } from './services/plugin/loader'

ipcMain.handle('plugin:list', async () => {
  return pluginRegistry.listAll()
})

ipcMain.handle('plugin:enable', async (_event, id: string) => {
  const success = await pluginRegistry.enablePlugin(id)
  if (success) {
    // 装配此前未注入外部服务的注册物（provider/TTS/route/IM channel）
    await syncPluginRuntimeServices(`plugin:enable ${id}`)
    const entries = configService.get('pluginsEntries') || {}
    entries[id] = { ...entries[id], enabled: true }
    configService.set('pluginsEntries', entries)
  }
  return success
})

ipcMain.handle('plugin:disable', async (_event, id: string) => {
  const success = pluginRegistry.disablePlugin(id)
  if (success) {
    // 立即撤销已注入外部服务的注册物，完成本会话内的安全边界收缩
    await syncPluginRuntimeServices(`plugin:disable ${id}`)
    const entries = configService.get('pluginsEntries') || {}
    entries[id] = { ...entries[id], enabled: false }
    configService.set('pluginsEntries', entries)
  }
  return success
})

ipcMain.handle('plugin:install', async (_event, spec: string) => {
  const result = await installPlugin(spec, app.getPath('userData'))
  if (result.success) {
    await pluginRegistry.loadAll()
    await syncPluginRuntimeServices(`plugin:install ${spec}`)
  }
  return result
})

/**
 * 运行时卸载：撤销外部注册物 -> 调用 onUnload。
 * npm uninstall 只负责文件包管理，不能代替运行时卸载；撤销失败不回滚、不阻塞，
 * 但破坏性操作前必须把「能力可能仍残留」显式记录下来。
 */
async function runtimeUnloadPlugin(pluginId: string): Promise<void> {
  pluginRegistry.disablePlugin(pluginId)
  // 先记成关闭。删包失败时文件还在，重启也不能再自动打开。
  const entries = configService.get('pluginsEntries') || {}
  entries[pluginId] = { ...entries[pluginId], enabled: false }
  configService.set('pluginsEntries', entries)
  pluginRegistry.updateConfig({ entries })

  const syncFailures = await syncPluginRuntimeServices(`plugin:uninstall ${pluginId}`)
  if (syncFailures.length > 0) {
    log.warn(
      `插件 "${pluginId}" 存在未完全撤销的注册物（${syncFailures.join(', ')}），仍将继续删除安装包；` +
      `重启后保持关闭`
    )
  }
  const unload = await pluginRegistry.unloadPlugin(pluginId)
  if (!unload.success) {
    log.warn(`插件 "${pluginId}" 运行时卸载未完全成功: ${unload.error}`)
  }
  // 上面这次同步和摘掉 registry 之间，插件可能又被打开并重新挂上。再同步一次，快照里已经没有它。
  const afterUnload = await syncPluginRuntimeServices(`plugin:uninstall ${pluginId} after-unload`)
  if (afterUnload.length > 0) {
    log.warn(
      `插件 "${pluginId}" 卸载后仍有未撤销的注册物（${afterUnload.join(', ')}），重启后保持关闭`
    )
  }
}

ipcMain.handle('plugin:uninstall', async (_event, pluginId: string) => {
  const userDataPath = app.getPath('userData')
  // 渲染层（插件列表）传的是 manifest id；manifest id 与 npm 包名没有相等契约
  // （scoped 包、改名包），npm 包名必须从插件目录 package.json 解析
  let packageName = pluginId

  const loaded = pluginRegistry.get(pluginId)
  if (loaded) {
    if (!isNpmInstalledPluginDir(loaded.rootDir, userDataPath)) {
      // 手动放置的插件不归 npm 管：运行时已可加载，但文件删除只能手动（见 plugin-dev-guide）
      return { success: false, error: `手动安装的插件请直接删除其目录（${loaded.rootDir}）后重启` }
    }
    packageName = readPackageNameFromDir(loaded.rootDir) ?? pluginId
    // 一致性校验早退：package.json 的 name 必须回环解析到同一目录，
    // 防止被篡改/不规范的 name 把 npm uninstall 指向其他包（此时不动运行时、不动文件）
    if (!packageNameMatchesDir(packageName, loaded.rootDir, userDataPath)) {
      log.error(`插件 "${pluginId}" 目录 package.json 的 name "${packageName}" 与实际目录不一致，拒绝 npm 卸载`)
      return { success: false, error: `插件目录 package.json 的 name（${packageName}）与实际目录不一致，已拒绝卸载，请检查插件目录` }
    }
    await runtimeUnloadPlugin(pluginId)
  } else {
    // 未加载（安装失败/被 allow 拒绝）：兼容按 npm 包名调用的路径，尝试定位并运行时卸载
    const pluginDir = resolveInstalledPluginDir(pluginId, userDataPath)
    if (pluginDir) {
      const manifest = loadManifest(pluginDir)
      const byManifest = manifest ? pluginRegistry.get(manifest.id) : undefined
      if (manifest && byManifest && byManifest.rootDir === pluginDir) {
        packageName = readPackageNameFromDir(pluginDir) ?? pluginId
        if (!packageNameMatchesDir(packageName, pluginDir, userDataPath)) {
          log.error(`插件 "${manifest.id}" 目录 package.json 的 name "${packageName}" 与实际目录不一致，拒绝 npm 卸载`)
          return { success: false, error: `插件目录 package.json 的 name（${packageName}）与实际目录不一致，已拒绝卸载，请检查插件目录` }
        }
        await runtimeUnloadPlugin(manifest.id)
      } else if (byManifest) {
        log.warn(
          `插件 "${manifest?.id}" 存在多个来源（registry: ${byManifest.rootDir}, npm: ${pluginDir}），跳过运行时卸载`
        )
      }
    }
  }
  return uninstallPlugin(packageName, userDataPath)
})

ipcMain.handle('plugin:update', async (_event, packageName: string) => {
  return updatePlugin(packageName, app.getPath('userData'))
})

ipcMain.handle('plugin:getConfig', async (_event, id: string) => {
  const entries = configService.get('pluginsEntries') || {}
  return entries[id]?.config || {}
})

ipcMain.handle('plugin:setConfig', async (_event, id: string, config: Record<string, unknown>) => {
  const entries = configService.get('pluginsEntries') || {}
  entries[id] = { ...entries[id], enabled: entries[id]?.enabled ?? true, config }
  configService.set('pluginsEntries', entries)
})

// ==================== 浏览器助手（扩展桥接） ====================

ipcMain.handle('browserBridge:getStatus', async () => {
  return getBrowserBridgeService().getStatus()
})

ipcMain.handle('browserBridge:install', async () => {
  return getBrowserBridgeService().install({ forceCopy: true })
})

ipcMain.handle('browserBridge:uninstall', async () => {
  return getBrowserBridgeService().uninstall()
})

ipcMain.handle('browserBridge:openExtensionGuide', async (_event, browser: BrowserBridgeBrowser) => {
  await getBrowserBridgeService().openExtensionGuide(browser)
})

// ==================== 操作电脑（Computer Use / CUA） ====================

ipcMain.handle('cua:getStatus', async () => {
  return getCuaOverviewStatus(configService)
})

ipcMain.handle('cua:setEnabled', async (_event, enabled: boolean) => {
  try {
    new BuiltinSkillEnablement(configService).setEnabled(COMPUTER_USE_SKILL_ID, Boolean(enabled))
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use enabled:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:setWorkMode', async (_event, mode: 'background' | 'foreground') => {
  try {
    setCuaWorkMode(configService, mode === 'foreground' ? 'foreground' : 'background')
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use work mode:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:setDisableThinking', async (_event, disable: boolean) => {
  try {
    setCuaDisableThinking(configService, Boolean(disable))
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use disableThinking:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:setShowSubtitle', async (_event, enabled: boolean) => {
  try {
    setCuaShowSubtitle(configService, Boolean(enabled))
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use showSubtitle:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:setShowThinkingSubtitle', async (_event, enabled: boolean) => {
  try {
    setCuaShowThinkingSubtitle(configService, Boolean(enabled))
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use showThinkingSubtitle:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:setBannerOpacity', async (_event, opacity: number) => {
  try {
    const normalized = setCuaBannerOpacity(configService, Number(opacity))
    cuaOverlayService.setBannerOpacity(normalized)
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to set computer-use bannerOpacity:', error)
    return { success: false, error: msg }
  }
})

ipcMain.handle('cua:install', async () => {
  try {
    await installCuaDriver()
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to install cua-driver:', error)
    return { success: false, error: msg, status: getCuaOverviewStatus(configService) }
  }
})

ipcMain.handle('cua:importLocal', async () => {
  try {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow
    const result = await dialog.showOpenDialog(win ?? undefined as any, {
      title: '选择操作电脑驱动压缩包',
      properties: ['openFile'],
      filters: [
        { name: '驱动压缩包', extensions: ['gz', 'tgz', 'zip'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true }
    }
    await installCuaDriverFromArchive(result.filePaths[0])
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to import cua-driver:', error)
    return { success: false, error: msg, status: getCuaOverviewStatus(configService) }
  }
})

ipcMain.handle('cua:uninstall', async () => {
  try {
    await uninstallCuaDriverAndStop()
    return { success: true, status: getCuaOverviewStatus(configService) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    log.error('Failed to uninstall cua-driver:', error)
    return { success: false, error: msg, status: getCuaOverviewStatus(configService) }
  }
})

ipcMain.handle('cua:checkPermissions', async () => {
  return checkCuaPermissions()
})

ipcMain.handle('cua:openPermissionSettings', async (_event, kind: 'screen' | 'accessibility') => {
  return openCuaPermissionSettings(kind)
})

// ==================== 内置技能相关 ====================

ipcMain.handle('builtinSkill:list', async () => {
  return new BuiltinSkillEnablement(configService).listForSettings()
})

ipcMain.handle('builtinSkill:toggle', async (_event, skillId: string, enabled: boolean) => {
  if (!skillId || typeof skillId !== 'string') return false
  try {
    new BuiltinSkillEnablement(configService).setEnabled(skillId, enabled)
    return true
  } catch (error) {
    log.error('Failed to toggle builtin skill:', error)
    return false
  }
})

// ==================== 用户技能相关 ====================

// 获取所有用户技能列表
ipcMain.handle('userSkill:list', async (): Promise<UserSkill[]> => {
  return getUserSkillService().getAllSkills()
})

// 刷新技能列表
ipcMain.handle('userSkill:refresh', async (): Promise<UserSkill[]> => {
  return getUserSkillService().refresh()
})

// 启用/禁用技能
ipcMain.handle('userSkill:toggle', async (_event, skillId: string, enabled: boolean): Promise<boolean> => {
  return getUserSkillService().toggleSkill(skillId, enabled)
})

// 打开技能目录
ipcMain.handle('userSkill:openFolder', async (): Promise<void> => {
  await getUserSkillService().openSkillsFolder()
})

// 获取技能完整内容
ipcMain.handle('userSkill:getContent', async (_event, skillId: string): Promise<string | null> => {
  return getUserSkillService().getSkillContent(skillId)
})

// 获取技能目录路径
ipcMain.handle('userSkill:getSkillsDir', async (): Promise<string> => {
  return getUserSkillService().getSkillsDir()
})

// ==================== 技能市场相关 ====================

function getMarketService() {
  return getSkillMarketService(configService, getUserSkillService())
}

ipcMain.handle('skillMarket:list', async (_event, force?: boolean): Promise<MarketSkillItem[]> => {
  return getMarketService().listSkills(force)
})

ipcMain.handle('skillMarket:search', async (_event, query: string): Promise<MarketSkillItem[]> => {
  return getMarketService().searchSkills(query)
})

ipcMain.handle('skillMarket:install', async (_event, skillId: string): Promise<SkillOperationResult> => {
  return getMarketService().installSkill(skillId)
})

ipcMain.handle('skillMarket:uninstall', async (_event, skillId: string): Promise<SkillOperationResult> => {
  return getMarketService().uninstallSkill(skillId)
})

ipcMain.handle('skillMarket:update', async (_event, skillId: string): Promise<SkillOperationResult> => {
  return getMarketService().updateSkill(skillId)
})

ipcMain.handle('skillMarket:getRegistryUrl', async (): Promise<string> => {
  return getMarketService().getRegistryUrl()
})

ipcMain.handle('skillMarket:setRegistryUrl', async (_event, url: string): Promise<void> => {
  getMarketService().setRegistryUrl(url)
})

ipcMain.handle('skillMarket:fetchRegistry', async (_event, force?: boolean): Promise<SkillRegistry> => {
  return getMarketService().fetchRegistry(force)
})

ipcMain.handle('skillMarket:preview', async (_event, skillId: string, source: SkillSource): Promise<SkillPreviewResult> => {
  return getMarketService().previewSkill(skillId, source)
})

ipcMain.handle('skillMarket:searchClawHub', async (_event, query: string): Promise<MarketSkill[]> => {
  return getMarketService().searchClawHub(query)
})

// ==================== 知识库相关 ====================

// 初始化知识库服务
ipcMain.handle('knowledge:initialize', async () => {
  try {
    const service = getKnowledge()
    await service.initialize()
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.initFailed') 
    }
  }
})

// 获取知识库设置
ipcMain.handle('knowledge:getSettings', async () => {
  return getKnowledge().getSettings()
})

// 更新知识库设置
ipcMain.handle('knowledge:updateSettings', async (_event, settings: Partial<KnowledgeSettings>) => {
  try {
    await getKnowledge().updateSettings(settings)
    return { success: true }
  } catch (error) {
    log.error('Knowledge 更新设置失败:', error)
    return { 
      success: false, 
      error: errMsg(error, 'error.updateSettingsFailed') 
    }
  }
})

// 添加文档到知识库
ipcMain.handle('knowledge:addDocument', async (_event, doc: ParsedDocument, options?: AddDocumentOptions) => {
  try {
    const knowledgeService = getKnowledge()
    
    // 先检查是否重复
    const duplicateCheck = knowledgeService.isDuplicate(doc.content)
    if (duplicateCheck.isDuplicate && duplicateCheck.existingDoc) {
      return { 
        success: true, 
        docId: duplicateCheck.existingDoc.id,
        duplicate: true,
        existingFilename: duplicateCheck.existingDoc.filename
      }
    }
    
    const docId = await knowledgeService.addDocument(doc, options)
    return { success: true, docId, duplicate: false }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.addDocFailed') 
    }
  }
})

ipcMain.handle('knowledge:updateCard', async (_event, docId: string, summary: string) => {
  try {
    const ok = await getKnowledge().updateCardText(docId, summary)
    return { success: ok }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

ipcMain.handle('knowledge:confirmCard', async (_event, docId: string) => {
  try {
    const ok = await getKnowledge().confirmCardCurrent(docId)
    return { success: ok }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

ipcMain.handle('knowledge:moveDocument', async (_event, docId: string, folder: string) => {
  try {
    const ok = await getKnowledge().moveLibraryDocument(docId, folder)
    return { success: ok, error: ok ? undefined : '同目录下已有同名文档' }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

// 删除文档
ipcMain.handle('knowledge:removeDocument', async (_event, docId: string) => {
  try {
    const result = await getKnowledge().removeDocument(docId)
    return { success: result }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.deleteDocFailed') 
    }
  }
})

// 批量删除文档
ipcMain.handle('knowledge:removeDocuments', async (_event, docIds: string[]) => {
  try {
    const result = await getKnowledge().removeDocuments(docIds)
    // 只有全部删除成功才返回 success: true
    return { 
      success: result.failed === 0, 
      deleted: result.success, 
      failed: result.failed,
      error: result.failed > 0 ? t('error.docsDeletePartialFailed', { count: result.failed }) : undefined
    }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.batchDeleteDocFailed') 
    }
  }
})

// 搜索知识库
ipcMain.handle('knowledge:search', async (_event, query: string, options?: Partial<SearchOptions>) => {
  try {
    const results = await getKnowledge().search(query, options)
    return { success: true, results }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.searchFailed'),
      results: []
    }
  }
})

// 获取主机相关知识
ipcMain.handle('knowledge:getHostKnowledge', async (_event, hostId: string) => {
  try {
    const results = await getKnowledge().getHostKnowledge(hostId)
    return { success: true, results }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.getKnowledgeFailed'),
      results: []
    }
  }
})

// 构建 AI 上下文
ipcMain.handle('knowledge:buildContext', async (_event, query: string, options?: { hostId?: string; maxTokens?: number }) => {
  try {
    const context = await getKnowledge().buildContext(query, options)
    return { success: true, context }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.buildContextFailed'),
      context: ''
    }
  }
})

// 获取所有文档
ipcMain.handle('knowledge:listFolders', async () => {
  return getKnowledge().listFolders()
})

ipcMain.handle('knowledge:createFolder', async (_event, folder: string) => {
  try {
    const created = getKnowledge().createFolder(folder)
    return { success: true, folder: created }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

ipcMain.handle('knowledge:renameFolder', async (_event, from: string, to: string) => {
  try {
    const renamed = getKnowledge().renameFolder(from, to)
    return { success: true, folder: renamed }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

ipcMain.handle('knowledge:deleteFolder', async (_event, folder: string) => {
  try {
    const removed = await getKnowledge().deleteFolder(folder)
    return { success: true, removed }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.addDocFailed') }
  }
})

ipcMain.handle('knowledge:getDocuments', async () => {
  const docs = getKnowledge().getDocuments()
  // 解密主机记忆内容（用于前端显示）
  return docs.map(doc => {
    if (doc.fileType === 'host-memory') {
      return {
        ...doc,
        content: decrypt(doc.content)
      }
    }
    return doc
  })
})

// 获取指定文档
ipcMain.handle('knowledge:getDocument', async (_event, docId: string) => {
  return getKnowledge().getDocument(docId)
})

// 获取统计信息
ipcMain.handle('knowledge:getStats', async () => {
  try {
    const stats = await getKnowledge().getStats()
    return { success: true, stats }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.getStatsFailed') 
    }
  }
})

// 清空知识库
ipcMain.handle('knowledge:clear', async () => {
  try {
    await getKnowledge().clear()
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.clearFailed') 
    }
  }
})

// 把知识库整包存到用户选的目录（与本机备份同一份格式）
ipcMain.handle('knowledge:saveBackupTo', async () => {
  try {
    const { dialog } = require('electron')
    const result = await dialog.showOpenDialog({
      title: t('dialog.selectKnowledgeSaveDir'),
      properties: ['openDirectory', 'createDirectory']
    })

    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true }
    }

    await waitForKnowledge()
    const saved = await getKnowledge().saveBackupTo(result.filePaths[0])
    return { ...saved, path: saved.backupPath }
  } catch (error) {
    return {
      success: false,
      error: errMsg(error, 'error.exportFailed')
    }
  }
})

// 从用户选的文件夹按备份恢复
ipcMain.handle('knowledge:restoreFromFolder', async () => {
  try {
    const { dialog } = require('electron')
    const result = await dialog.showOpenDialog({
      title: t('dialog.selectKnowledgeSnapshotDir'),
      properties: ['openDirectory']
    })

    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true }
    }

    await waitForKnowledge()
    const snapshot = getKnowledge().resolveKnowledgeSnapshot(result.filePaths[0])
    if (!snapshot) {
      return { success: false, error: t('error.notKnowledgeSnapshot') }
    }
    return await getKnowledge().restoreBackup(snapshot)
  } catch (error) {
    return {
      success: false,
      error: errMsg(error, 'error.importFailed')
    }
  }
})

// 导出知识库数据
ipcMain.handle('knowledge:exportData', async () => {
  try {
    const { dialog } = require('electron')
    const result = await dialog.showOpenDialog({
      title: t('dialog.selectExportDir'),
      properties: ['openDirectory', 'createDirectory']
    })
    
    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true }
    }
    
    const path = require('path')
    const exportPath = path.join(result.filePaths[0], `knowledge-backup-${Date.now()}`)
    const exportResult = await getKnowledge().exportData(exportPath)
    
    return { ...exportResult, path: exportPath }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.exportFailed') 
    }
  }
})

// 导入知识库数据
ipcMain.handle('knowledge:importData', async () => {
  try {
    const { dialog } = require('electron')
    const result = await dialog.showOpenDialog({
      title: t('dialog.selectKnowledgeBackupDir'),
      properties: ['openDirectory']
    })
    
    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true }
    }
    
    return await getKnowledge().importData(result.filePaths[0])
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.importFailed') 
    }
  }
})

// 检查服务状态
// 检查知识库初始化是否完成
ipcMain.handle('knowledge:isInitialized', async () => {
  return isKnowledgeReady()
})

// 等待知识库初始化完成
ipcMain.handle('knowledge:waitInitialized', async () => {
  await waitForKnowledge()
  return true
})

ipcMain.handle('knowledge:isReady', async () => {
  try {
    return getKnowledge().isReady()
  } catch {
    return false
  }
})

// 检查服务是否启用
ipcMain.handle('knowledge:isEnabled', async () => {
  try {
    return getKnowledge().isEnabled()
  } catch {
    return false
  }
})

// 增量修复索引（只补充缺失文档，不清空已有数据）
ipcMain.handle('knowledge:repairIndex', async () => {
  try {
    await waitForKnowledge()
    const result = await getKnowledge().repairIndex()
    return { success: true, ...result }
  } catch (error) {
    log.error('knowledge:repairIndex failed:', error)
    return { success: false, error: (error as Error).message }
  }
})

// ==================== 知识库备份 / 恢复 ====================

// 创建备份（手动触发，不受时间间隔限制）
ipcMain.handle('knowledge:createBackup', async () => {
  try {
    await waitForKnowledge()
    const result = await getKnowledge().createBackup()
    return result
  } catch (error) {
    log.error('knowledge:createBackup failed:', error)
    return { success: false, error: (error as Error).message }
  }
})

// 列出所有备份
ipcMain.handle('knowledge:listBackups', async () => {
  try {
    await waitForKnowledge()
    const backups = getKnowledge().listBackups()
    return { success: true, backups }
  } catch (error) {
    log.error('knowledge:listBackups failed:', error)
    return { success: false, backups: [], error: (error as Error).message }
  }
})

// 从备份恢复（恢复后自动增量补差集）
ipcMain.handle('knowledge:restoreBackup', async (_event, backupPath?: string) => {
  try {
    await waitForKnowledge()
    const result = await getKnowledge().restoreBackup(backupPath)
    return result
  } catch (error) {
    log.error('knowledge:restoreBackup failed:', error)
    return { success: false, error: (error as Error).message }
  }
})

// 删除指定备份
ipcMain.handle('knowledge:deleteBackup', async (_event, backupPath: string) => {
  try {
    await waitForKnowledge()
    const ok = getKnowledge().deleteBackup(backupPath)
    return { success: ok }
  } catch (error) {
    log.error('knowledge:deleteBackup failed:', error)
    return { success: false, error: (error as Error).message }
  }
})

// ==================== 模型管理相关 ====================

// 获取所有模型
ipcMain.handle('knowledge:getModels', async () => {
  return getKnowledge().getModels()
})

// 获取模型状态
ipcMain.handle('knowledge:getModelStatuses', async () => {
  return getKnowledge().getModelStatuses()
})

// 下载模型
ipcMain.handle('knowledge:downloadModel', async (event, modelId: ModelTier) => {
  try {
    await getKnowledge().downloadModel(modelId, (percent, downloaded, total) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('knowledge:downloadProgress', { modelId, percent, downloaded, total })
      }
    })
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.downloadFailed') 
    }
  }
})

// 切换模型
ipcMain.handle('knowledge:switchModel', async (_event, modelId: ModelTier) => {
  try {
    await getKnowledge().switchModel(modelId)
    return { success: true }
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.switchModelFailed') 
    }
  }
})

// ==================== 知识文档（L2 Context Knowledge） ====================

ipcMain.handle('contextKnowledge:list', async () => {
  try {
    const service = getContextKnowledgeService()
    const ids = service.listContextIds()
    const items = ids.map(id => ({
      contextId: id,
      content: service.getDocument(id),
      updatedAt: service.getUpdatedAt(id),
    }))
    return {
      success: true,
      items,
      maxDocChars: service.getMaxDocChars(),
      minDocChars: MIN_CONTEXT_KNOWLEDGE_MAX_CHARS,
      maxDocCharsLimit: MAX_CONTEXT_KNOWLEDGE_MAX_CHARS,
    }
  } catch (error) {
    return {
      success: false,
      error: errMsg(error, 'error.getListFailed'),
      items: [],
      maxDocChars: DEFAULT_CONTEXT_KNOWLEDGE_MAX_CHARS,
      minDocChars: MIN_CONTEXT_KNOWLEDGE_MAX_CHARS,
      maxDocCharsLimit: MAX_CONTEXT_KNOWLEDGE_MAX_CHARS,
    }
  }
})

ipcMain.handle('contextKnowledge:get', async (_event, contextId: string) => {
  try {
    return { success: true, content: getContextKnowledgeService().getDocument(contextId) }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.getDocFailed'), content: '' }
  }
})

ipcMain.handle('contextKnowledge:set', async (_event, contextId: string, content: string, base?: string) => {
  try {
    // base：界面打开这份记忆时看到的内容；之后被改过就不覆盖，把最新的交回界面让用户选
    const result = getContextKnowledgeService().setDocumentIfUnchanged(contextId, content, base)
    if (result.conflict) return { success: false, conflict: true, latest: result.latest }
    return { success: true }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.saveDocFailed') }
  }
})

ipcMain.handle('contextKnowledge:delete', async (_event, contextId: string) => {
  try {
    getContextKnowledgeService().deleteDocument(contextId)
    return { success: true }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.deleteDocFailed') }
  }
})

ipcMain.handle('contextKnowledge:setMaxDocChars', async (_event, chars: unknown) => {
  try {
    const maxDocChars = getContextKnowledgeService().setMaxDocChars(chars)
    configService.set('contextKnowledgeMaxChars', maxDocChars)
    return { success: true, maxDocChars }
  } catch (error) {
    return { success: false, error: errMsg(error, 'error.saveDocFailed'), maxDocChars: DEFAULT_CONTEXT_KNOWLEDGE_MAX_CHARS }
  }
})

// ==================== 邮箱相关 ====================

// 设置邮箱凭据
ipcMain.handle('email:setCredential', async (_event, accountId: string, credential: string) => {
  await setEmailCredential(accountId, credential)
  // 密码更新后关闭技能侧旧连接，并通知已运行的 EmailSensor 热重连该账户
  await closeEmailSession(accountId).catch(() => {})
  try {
    const sensorSvc = await ensureSensorService()
    if (sensorSvc.email.running) {
      void sensorSvc.email.reconnectAccount(accountId).catch(err => {
        log.warn(`EmailSensor reconnect after credential update failed (${accountId}):`, err)
      })
    }
  } catch { /* ignore */ }
})

// 删除邮箱凭据
ipcMain.handle('email:deleteCredential', async (_event, accountId: string) => {
  await closeEmailSession(accountId).catch(() => {})
  return await deleteEmailCredential(accountId)
})

// 同步邮箱账户配置到 email skill + email sensor
ipcMain.handle('email:syncAccounts', async (_event, accounts: Array<{
  id: string
  name: string
  email: string
  provider: string
  authType: 'password' | 'oauth2'
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  rejectUnauthorized?: boolean
}>) => {
  setEmailAccounts(accounts)

  // 同步到 EmailSensor（利用 email skill 的 getServerConfig 填充 IMAP host/port）
  try {

    const sensorAccounts = accounts.map(a => {
      const server = getServerConfig(a.provider, {
        imapHost: a.imapHost,
        imapPort: a.imapPort
      })
      return {
        accountId: a.id,
        email: a.email,
        provider: a.provider,
        imapHost: server.imapHost,
        imapPort: server.imapPort,
        rejectUnauthorized: a.rejectUnauthorized
      }
    }).filter(a => a.imapHost)

    const sensorSvc = await ensureSensorService()
    await sensorSvc.email.configureAccounts(
      sensorAccounts,
      (accountId) => getEmailCredential(accountId)
    )
    if (sensorSvc.running) {
      if (sensorSvc.email.shouldAutoStart() && !sensorSvc.email.running) {
        void sensorSvc.email.start().catch(err => {
          log.error('Email: Failed to start sensor after account sync:', err)
        })
      } else if (!sensorSvc.email.shouldAutoStart() && sensorSvc.email.running) {
        await sensorSvc.email.stop()
      }
    }

    log.info(`Email: Synced ${accounts.length} account(s) to skill + ${sensorAccounts.length} to sensor`)
  } catch (err) {
    log.error('Email: Failed to sync accounts to sensor:', err)
  }
})

// 测试邮箱连接
ipcMain.handle('email:testConnection', async (_event, config: {
  email: string
  password: string
  provider?: string
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  rejectUnauthorized?: boolean
}) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let imapClient: any = null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let smtpTransporter: any = null
  try {
    const serverConfig = getServerConfig(config.provider || 'gmail', {
      imapHost: config.imapHost,
      imapPort: config.imapPort,
      smtpHost: config.smtpHost,
      smtpPort: config.smtpPort,
      smtpSecure: config.smtpSecure
    })

    // 1) 验证 IMAP（收信）
    const { ImapFlow } = await import('imapflow')
    imapClient = new ImapFlow({
      host: serverConfig.imapHost,
      port: serverConfig.imapPort,
      secure: true,
      auth: {
        user: config.email,
        pass: config.password
      },
      logger: false,
      tls: {
        rejectUnauthorized: config.rejectUnauthorized !== false
      }
    })

    try {
      await imapClient.connect()
    } catch (err) {
      return {
        success: false,
        message: t('error.emailImapFailed') + ': ' + errMsg(err, 'error.connectFailed')
      }
    }

    // 2) 验证 SMTP（发信）：IMAP 通过后立即 logout，再单独验证 SMTP
    try { await imapClient.logout() } catch { /* ignore */ }
    imapClient = null

    const nodemailer = await import('nodemailer')
    smtpTransporter = nodemailer.createTransport({
      host: serverConfig.smtpHost,
      port: serverConfig.smtpPort,
      secure: serverConfig.smtpSecure,
      auth: {
        user: config.email,
        pass: config.password
      },
      tls: {
        rejectUnauthorized: config.rejectUnauthorized !== false
      }
    })

    try {
      await smtpTransporter.verify()
    } catch (err) {
      return {
        success: false,
        message: t('error.emailSmtpFailed') + ': ' + errMsg(err, 'error.connectFailed')
      }
    } finally {
      try { smtpTransporter.close() } catch { /* ignore */ }
      smtpTransporter = null
    }

    return { success: true, message: t('msg.emailBothOk') }
  } catch (error) {
    return {
      success: false,
      message: errMsg(error, 'error.connectFailed')
    }
  } finally {
    try { await imapClient?.logout() } catch { /* ignore */ }
    try { smtpTransporter?.close() } catch { /* ignore */ }
  }
})

// 验证已保存的邮箱账户（从 keychain 读取密码）
ipcMain.handle('email:verifyAccount', async (_event, account: {
  id: string
  email: string
  provider?: string
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  rejectUnauthorized?: boolean
}) => {
  if (!account.id || !account.email) {
    return { success: false, message: t('error.invalidAccount') }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let imapClient: any = null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let smtpTransporter: any = null
  try {
    const password = await getEmailCredential(account.id)
    if (!password) {
      return { success: false, message: t('error.credentialsNotFound') }
    }

    const serverConfig = getServerConfig(account.provider || 'gmail', {
      imapHost: account.imapHost,
      imapPort: account.imapPort,
      smtpHost: account.smtpHost,
      smtpPort: account.smtpPort,
      smtpSecure: account.smtpSecure
    })

    // 1) 验证 IMAP（收信）
    const { ImapFlow } = await import('imapflow')
    imapClient = new ImapFlow({
      host: serverConfig.imapHost,
      port: serverConfig.imapPort,
      secure: true,
      auth: {
        user: account.email,
        pass: password
      },
      logger: false,
      tls: {
        rejectUnauthorized: account.rejectUnauthorized !== false
      }
    })

    try {
      await imapClient.connect()
    } catch (err) {
      return {
        success: false,
        message: t('error.emailImapFailed') + ': ' + errMsg(err, 'error.connectFailed')
      }
    }

    // 2) 验证 SMTP（发信）--IMAP 通过后立即 logout，再单独验证 SMTP
    try { await imapClient.logout() } catch { /* ignore */ }
    imapClient = null

    const nodemailer = await import('nodemailer')
    smtpTransporter = nodemailer.createTransport({
      host: serverConfig.smtpHost,
      port: serverConfig.smtpPort,
      secure: serverConfig.smtpSecure,
      auth: {
        user: account.email,
        pass: password
      },
      tls: {
        rejectUnauthorized: account.rejectUnauthorized !== false
      }
    })

    try {
      await smtpTransporter.verify()
    } catch (err) {
      return {
        success: false,
        message: t('error.emailSmtpFailed') + ': ' + errMsg(err, 'error.connectFailed')
      }
    } finally {
      try { smtpTransporter.close() } catch { /* ignore */ }
      smtpTransporter = null
    }

    return { success: true, message: t('msg.emailBothOk') }
  } catch (error) {
    return {
      success: false,
      message: errMsg(error, 'error.connectFailed')
    }
  } finally {
    try { await imapClient?.logout() } catch { /* ignore */ }
    try { smtpTransporter?.close() } catch { /* ignore */ }
  }
})

// ==================== 日历相关 ====================

// 设置日历凭据
ipcMain.handle('calendar:setCredential', async (_event, accountId: string, credential: string) => {
  await setCalendarCredential(accountId, credential)
  // 密码更新后关闭技能侧旧连接，并通知已运行的 CalendarSensor 热重连该账户
  await closeCalendarSession(accountId).catch(() => {})
  try {
    const sensorSvc = await ensureSensorService()
    if (sensorSvc.calendar.running) {
      void sensorSvc.calendar.reconnectAccount(accountId).catch(err => {
        log.warn(`CalendarSensor reconnect after credential update failed (${accountId}):`, err)
      })
    }
  } catch { /* ignore */ }
})

// 删除日历凭据
ipcMain.handle('calendar:deleteCredential', async (_event, accountId: string) => {
  await closeCalendarSession(accountId).catch(() => {})
  return await deleteCalendarCredential(accountId)
})

// 同步日历账户配置到 calendar skill + calendar sensor
ipcMain.handle('calendar:syncAccounts', async (_event, accounts: Array<{
  id: string
  name: string
  provider: string
  username: string
  serverUrl?: string
}>) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setCalendarAccounts(accounts as any)

  // 同步到 CalendarSensor
  try {
    const sensorAccounts = accounts.map(a => ({
      accountId: a.id,
      name: a.name,
      provider: a.provider,
      username: a.username,
      serverUrl: a.serverUrl
    }))

    const sensorSvc = await ensureSensorService()
    await sensorSvc.calendar.configureAccounts(
      sensorAccounts,
      (accountId) => getCalendarCredential(accountId)
    )
    if (sensorSvc.running) {
      if (sensorSvc.calendar.shouldAutoStart() && !sensorSvc.calendar.running) {
        void sensorSvc.calendar.start().catch(err => {
          log.error('Calendar: Failed to start sensor after account sync:', err)
        })
      } else if (!sensorSvc.calendar.shouldAutoStart() && sensorSvc.calendar.running) {
        await sensorSvc.calendar.stop()
      }
    }

    log.info(`Calendar: Synced ${accounts.length} account(s) to skill + sensor`)
  } catch (err) {
    log.error('Calendar: Failed to sync accounts to sensor:', err)
  }
})

ipcMain.handle('calendar:getSyncStatus', async () => {
  const sensor = (await ensureSensorService()).calendar
  const saved = configService.get('calendarSyncIntervalMinutes' as any)
  const intervalMinutes = typeof saved === 'number' && Number.isFinite(saved) && saved >= 0
    ? saved
    : sensor.getSyncIntervalMinutes()
  return {
    intervalMinutes,
    lastSyncedAt: sensor.getLastSyncedAt()
  }
})

ipcMain.handle('calendar:setSyncInterval', async (_event, minutes: number) => {
  const normalized = Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : 15
  configService.set('calendarSyncIntervalMinutes' as any, normalized)
  const sensor = (await ensureSensorService()).calendar
  sensor.setSyncIntervalMinutes(normalized)
  return { intervalMinutes: normalized }
})

ipcMain.handle('calendar:syncNow', async () => {
  const sensor = (await ensureSensorService()).calendar
  const res = await sensor.syncNow()
  broadcastCalendarChanged()
  return res
})

function broadcastCalendarChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('calendar:changed')
      }
    } catch (e) {
      log.warn('calendar:changed broadcast failed:', e)
    }
  }
}

getCalendarService().onChanged(broadcastCalendarChanged)

ipcMain.handle('calendar:listAccounts', async () => {
  return getCalendarService().listAccounts()
})

ipcMain.handle('calendar:listEvents', async (_event, params: CalendarListEventsParams) => {
  return await getCalendarService().listEvents(params)
})

ipcMain.handle('calendar:createEvent', async (_event, input: CalendarCreateEventInput) => {
  return await getCalendarService().createEvent(input)
})

ipcMain.handle('calendar:updateEvent', async (_event, input: CalendarUpdateEventInput) => {
  return await getCalendarService().updateEvent(input)
})

ipcMain.handle('calendar:deleteEvent', async (_event, input: CalendarDeleteEventInput) => {
  return await getCalendarService().deleteEvent(input)
})

ipcMain.handle('calendar:openWindow', async (_event, params?: { view?: 'schedule' | 'todos' }) => {
  createCalendarWindow(params?.view)
  return { ok: true }
})

ipcMain.handle('calendar:getWindowInitView', async () => {
  const view = calendarWindowInitialView
  calendarWindowInitialView = null
  return view
})

ipcMain.handle('calendar:openSettingsInMain', async (_event, params?: { tab?: string; section?: string }) => {
  const target = focusMainWindowForHandoff()
  if (target && !target.webContents.isDestroyed()) {
    target.webContents.send('calendarWindow:openSettings', params ?? {})
    return { ok: true }
  }
  return { ok: false }
})

ipcMain.handle('calendar:handoffToMain', async (_event, params: {
  kind: 'assistant' | 'companion'
  title?: string
  initialMessage?: string
}) => {
  const target = focusMainWindowForHandoff()
  if (target && !target.webContents.isDestroyed()) {
    target.webContents.send('calendarWindow:handoff', params)
    return { ok: true }
  }
  return { ok: false }
})

// 测试日历连接
ipcMain.handle('calendar:testConnection', async (_event, config: {
  username: string
  password: string
  provider?: string
  serverUrl?: string
}) => {
  try {
    const tsdav = await import('tsdav')
    
    const client = new tsdav.DAVClient({
      serverUrl: config.serverUrl || 'https://caldav.wecom.work',
      credentials: {
        username: config.username,
        password: config.password
      },
      authMethod: 'Basic',
      defaultAccountType: 'caldav'
    })

    await client.login()
    const calendars = await client.fetchCalendars()
    
    return { 
      success: true, 
      message: t('msg.calendarsConnectSuccess', { count: calendars.length }) 
    }
  } catch (error) {
    return { 
      success: false, 
      message: errMsg(error, 'error.connectFailed')
    }
  }
})

// 验证已保存的日历账户（从 keychain 读取密码）
ipcMain.handle('calendar:verifyAccount', async (_event, account: {
  id: string
  username: string
  provider?: string
  serverUrl?: string
}) => {
  if (!account.id || !account.username) {
    return { success: false, message: t('error.invalidAccount') }
  }

  try {
    const password = await getCalendarCredential(account.id)
    if (!password) {
      return { success: false, message: t('error.credentialsNotFound') }
    }

    const tsdav = await import('tsdav')
    const client = new tsdav.DAVClient({
      serverUrl: account.serverUrl || 'https://caldav.wecom.work',
      credentials: {
        username: account.username,
        password
      },
      authMethod: 'Basic',
      defaultAccountType: 'caldav'
    })

    await client.login()
    const calendars = await client.fetchCalendars()

    return {
      success: true,
      message: t('msg.calendarsConnectOk', { count: calendars.length })
    }
  } catch (error) {
    return {
      success: false,
      message: errMsg(error, 'error.connectFailed')
    }
  }
})

// ==================== 语音识别相关 ====================
// 使用 sherpa-onnx-node + Paraformer 模型（模型包按需安装）

// 获取语音识别状态
ipcMain.handle('speech:getStatus', async () => {
  const { getStatus } = await import('./services/speech')
  return getStatus()
})

// 获取模型信息
ipcMain.handle('speech:getModelInfo', async () => {
  const { getModelInfo } = await import('./services/speech')
  return getModelInfo()
})

ipcMain.handle('speech:getPackStatus', async () => {
  const { getPackStatus } = await import('./services/speech')
  return getPackStatus()
})

ipcMain.handle('speech:getPackDownloadUrls', async () => {
  const { getPackDownloadUrls } = await import('./services/speech')
  return getPackDownloadUrls()
})

ipcMain.handle('speech:installPack', async () => {
  try {
    const speech = await import('./services/speech')
    return { success: true, status: await speech.installPack() }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('speech:importPack', async () => {
  try {
    const win = BrowserWindow.getFocusedWindow() || mainWindow
    const dialogOpts = {
      title: '选择语音识别模型包',
      filters: [{ name: 'Speech Pack', extensions: ['zip'] }],
      properties: ['openFile' as const],
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts)
    if (result.canceled || !result.filePaths[0]) {
      return { success: false, cancelled: true }
    }
    const speech = await import('./services/speech')
    const status = await speech.importPackFromPath(result.filePaths[0])
    return { success: true, status }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('speech:uninstallPack', async () => {
  try {
    const speech = await import('./services/speech')
    speech.dispose()
    return { success: true, status: await speech.uninstallPack() }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

// 初始化语音识别服务
ipcMain.handle('speech:initialize', async () => {
  const { initialize } = await import('./services/speech')
  return initialize()
})

// 转录音频数据
ipcMain.handle('speech:transcribe', async (_event, audioData: number[], sampleRate: number = 16000) => {
  try {
    const { transcribe } = await import('./services/speech')
    const float32Data = new Float32Array(audioData)
    return await transcribe(float32Data, sampleRate)
  } catch (error) {
    return { 
      success: false, 
      error: errMsg(error, 'error.transcribeFailed') 
    }
  }
})

// 检查服务是否就绪
ipcMain.handle('speech:isReady', async () => {
  const { isReady } = await import('./services/speech')
  return isReady()
})

// ==================== TTS 语音合成 ====================

async function ensureTtsService() {
  const tts = await import('./services/tts')
  tts.ensureInitialized()
  const proxyGet = () => configService.getProxySettings()
  const { setProxyGetter } = await import('./services/tts/openai-provider')
  const { setVolcengineProxyGetter } = await import('./services/tts/volcengine-provider')
  const { setDashScopeProxyGetter } = await import('./services/tts/dashscope-provider')
  setProxyGetter(proxyGet)
  setVolcengineProxyGetter(proxyGet)
  setDashScopeProxyGetter(proxyGet)
  const settings = configService.get('ttsSettings')
  if (settings) tts.updateSettings(settings)
  return tts
}

ipcMain.handle('tts:synthesize', async (_event, text: string, options?: { voice?: string; model?: string; speed?: number }) => {
  try {
    const tts = await ensureTtsService()
    const result = await tts.synthesize(text, options)
    return {
      success: true,
      audio: result.audio.buffer.slice(result.audio.byteOffset, result.audio.byteOffset + result.audio.byteLength),
      format: result.format,
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
})

ipcMain.handle('tts:getVoices', async () => {
  try {
    const tts = await ensureTtsService()
    return await tts.getVoices()
  } catch {
    return []
  }
})

ipcMain.handle('tts:getProviders', async () => {
  try {
    const tts = await ensureTtsService()
    return tts.getProviders()
  } catch {
    return []
  }
})

ipcMain.handle('tts:stop', async () => {
  try {
    const tts = await import('./services/tts')
    tts.stopSynthesis()
  } catch { /* ignore */ }
})

// ==================== Web Search ====================

ipcMain.handle('webSearch:updateSettings', async (_event, settings: WebSearchSettings) => {
  configService.set('webSearchSettings', settings)
  const webSearch = await import('./services/web-search/index')
  webSearch.updateSettings(settings)
})

