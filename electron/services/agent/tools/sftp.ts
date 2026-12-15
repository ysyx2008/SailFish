/**
 * SFTP 文件传输工具（SSH 模式专用）
 *
 * sftp_put：本地文件 → 远程；sftp_get：远程文件 → 本地。
 * 与 write_remote_text_file 互补——后者把 AI 生成的文本字面值塞进 tool_args 直接落盘，
 * 适合短脚本/小配置；本工具走 SftpService.upload/download 流式通道，
 * 适合大文件、二进制、以及"远程文件 → 本地 workspace → 本地工具深度分析"的工作流。
 *
 * 注意：
 * - executor.isAborted() 在传输前检查；ssh2-sftp-client 不支持中途真正打断，
 *   只能通过 SftpService.cancelTransfer 标记。这里用一次性 abort 监听调 cancel，
 *   底层 step 回调读到 cancelled 标记后会跳过最终 progress 更新。
 * - 进度推送用节流（>=300ms 一次）避免高频 updateStep 刷屏与 i18n 渲染开销。
 */
import * as fs from 'fs'
import * as path from 'path'
import { t } from '../i18n'
import { formatFileSize } from './utils'
import {
  getWorkspacePath,
  getScratchPath,
  isAutoApproveWorkspacePath,
  assessFileWriteRisk,
} from './file'
import type { ToolExecutorConfig, AgentConfig, ToolResult } from './types'
import type { StepProgress } from '@shared/types'
import type { TransferProgress, ResumableUploadResult } from '../../sftp.service'
import { ResumableUploadError } from '../../sftp.service'
import { TOOL_EXECUTION_TIMEOUT_MS } from '../tool-timeout'
import { MAX_WAIT_SECONDS, type BackgroundWatch } from '../background-watch'
import { riskNeedsConfirm } from '../command-audit/confirm-policy'

/** 传输进度更新节流间隔（ms）——更短意义不大，渲染卡顿，prompt cache 也不喜欢 */
const PROGRESS_THROTTLE_MS = 300
/** sftp_put 默认前台短等秒数：超时或用户插话时自动转后台，避免阻塞对话 */
const DEFAULT_SFTP_WAIT_SECONDS = 15

/** sftp_put 超时估算用的保守速率：内网慢链路按下限取 512KB/s，宁可多给不要掐断 */
const SFTP_PUT_ASSUMED_BYTES_PER_SEC = 512 * 1024

/**
 * sftp_put 单次执行的等待上限估算（供工具 `_meta.executionTimeoutMs` 声明）：
 * 600 秒基础 + 文件大小按保守速率折算的传输时间。解析处统一封顶 4 小时。
 * 本地文件读不到/为空时返回 undefined，回落统一的 600 秒默认。
 */
export function estimateSftpPutTimeoutMs(args: Record<string, unknown>): number | undefined {
  const localPath = args.local_path
  if (typeof localPath !== 'string' || !localPath) return undefined
  let size: number
  try {
    size = fs.statSync(localPath).size
  } catch {
    return undefined
  }
  if (!Number.isFinite(size) || size <= 0) return undefined
  return TOOL_EXECUTION_TIMEOUT_MS + Math.ceil(size / SFTP_PUT_ASSUMED_BYTES_PER_SEC) * 1000
}

/** 半截文件未被续传的原因码 → i18n 键（类型收口，避免动态拼键） */
const RESTART_REASON_KEYS = {
  resume_disabled: 'sftp.restart_reason.resume_disabled',
  part_larger_than_local: 'sftp.restart_reason.part_larger_than_local',
  part_prefix_mismatch: 'sftp.restart_reason.part_prefix_mismatch',
  resume_write_unsupported: 'sftp.restart_reason.resume_write_unsupported'
} as const

/** 把续传结果拼成结构化事实文本（字段齐全，模型据此判断下一步） */
function formatResumableUploadFacts(result: ResumableUploadResult): string[] {
  const lines = [
    `bytes_total: ${result.totalBytes}`,
    `bytes_sent_this_time: ${result.sentBytes}`,
    `resumed_from: ${result.resumedFrom}`,
    `remote_temp_path: ${result.tempPath}`,
    `sha256_local: ${result.sha256Local ?? 'n/a'}`,
    `sha256_remote: ${result.sha256Remote ?? 'n/a'}`,
    `checksum_verified: ${result.checksumVerified}`,
    `duration_ms: ${result.durationMs}`
  ]
  if (result.checksumMethod) lines.push(`checksum_method: ${result.checksumMethod}`)
  return lines
}

/**
 * 生成临时 transferId，避免与前端 UI 上传任务的 ID 空间冲突。
 * 仅在工具内部使用，不暴露到 IPC，不需要全局唯一。
 */
function newTransferId(): string {
  return `agent-sftp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 解析 sftp_get 的 local_path：未指定时落到 scratch/，
 * 文件名取自 remote 的 basename。这样 AI 不必关心本地路径细节，
 * 后续 read_file 直接吃到 workspace 内的副本。
 */
function resolveLocalDownloadPath(remotePath: string, localPathArg: string | undefined): string {
  if (localPathArg && localPathArg.trim()) {
    if (path.isAbsolute(localPathArg)) return localPathArg
    return path.join(getWorkspacePath(), localPathArg)
  }
  const base = path.posix.basename(remotePath) || 'remote-file'
  return path.join(getScratchPath(), base)
}

/**
 * 确保 SFTP 会话已建立（懒连接）。复用 write_remote_text_file 的同款做法。
 * sshConfig 已在调用方校验过非空，此处直接使用。
 */
async function ensureSftpConnected(
  ptyId: string,
  executor: ToolExecutorConfig,
  toolName: string
): Promise<{ ok: true } | { ok: false; result: ToolResult }> {
  const sftpService = executor.getSftpService?.()
  const sshConfig = executor.getSshConfig?.(ptyId)
  if (!sftpService) {
    return { ok: false, result: { success: false, output: '', error: t('error.sftp_not_initialized') } }
  }
  if (!sshConfig) {
    return { ok: false, result: { success: false, output: '', error: t('error.ssh_config_unavailable') } }
  }
  if (!sftpService.hasSession(ptyId)) {
    executor.addStep({
      type: 'tool_result',
      content: t('file.establishing_sftp'),
      toolName,
      isStreaming: true
    })
    await sftpService.connect(ptyId, {
      host: sshConfig.host,
      port: sshConfig.port,
      username: sshConfig.username,
      password: sshConfig.password,
      privateKey: sshConfig.privateKey,
      privateKeyPath: sshConfig.privateKeyPath,
      passphrase: sshConfig.passphrase
    })
  }
  return { ok: true }
}

/**
 * 上传本地文件到远程主机
 */
export async function sftpPut(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const localPath = args.local_path as string
  const remotePath = args.remote_path as string
  const overwrite = args.overwrite === true
  const resume = args.resume !== false

  if (!localPath || !remotePath) {
    return { success: false, output: '', error: t('sftp.path_required') }
  }

  // 本地文件预检：必须存在且是文件，否则上传必失败，提前 bail 避免发起无意义连接
  let localStats: fs.Stats
  try {
    localStats = fs.statSync(localPath)
  } catch {
    return { success: false, output: '', error: t('sftp.local_not_exists', { path: localPath }) }
  }
  if (!localStats.isFile()) {
    return { success: false, output: '', error: t('sftp.local_not_file', { path: localPath }) }
  }
  const totalBytes = localStats.size
  const sizeDisplay = formatFileSize(totalBytes)
  const fileName = path.basename(localPath)

  // tool_call 卡：上传是写远程；/tmp 等自由区免确认，覆盖工作区外已有文件需确认
  const riskLevel = assessFileWriteRisk(remotePath, overwrite ? 'overwrite' : 'create', {
    fileExists: overwrite,
    extraFreeDirs: Array.isArray(config.commandRiskPolicy?.extraFreeDirs)
      ? config.commandRiskPolicy!.extraFreeDirs!
      : [],
  })
  {
    if (riskLevel === 'blocked') {
      executor.addStep({
        type: 'tool_call',
        content: `🚫 ${t('file.forbidden_path')}: ${remotePath}`,
        toolName: 'sftp_put',
        toolArgs: { local_path: localPath, remote_path: remotePath, ...(overwrite && { overwrite: true }), ...(!resume && { resume: false }) },
        riskLevel: 'blocked',
      })
      return { success: false, output: '', error: t('file.forbidden_path_error') }
    }
  }
  executor.addStep({
    type: 'tool_call',
    content: `${t('sftp.upload')} (${sizeDisplay}): ${fileName} → ${remotePath}`,
    toolName: 'sftp_put',
    toolArgs: { local_path: localPath, remote_path: remotePath, ...(overwrite && { overwrite: true }), ...(!resume && { resume: false }) },
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'sftp_put',
      { local_path: localPath, remote_path: remotePath, overwrite, resume },
      riskLevel
    )
    if (!approved) {
      return { success: false, output: '', error: t('sftp.user_rejected') }
    }
  }

  if (executor.isAborted()) {
    return { success: false, output: '', error: t('sftp.transfer_cancelled') }
  }

  const conn = await ensureSftpConnected(ptyId, executor, 'sftp_put')
  if (!conn.ok) return conn.result
  const sftpService = executor.getSftpService?.()!

  // 远程存在性检查：非 overwrite 模式下命中已存在路径直接报错，避免静默覆盖
  // exists() 返回 false / 'd' / '-' / 'l'；目录命中也报错（put 到目录会失败但报错信息混乱）
  if (!overwrite) {
    try {
      const remoteKind = await sftpService.exists(ptyId, remotePath)
      if (remoteKind !== false) {
        return { success: false, output: '', error: t('sftp.remote_exists_no_overwrite', { path: remotePath }) }
      }
    } catch {
      // exists 检查失败不阻断主流程——可能是父目录权限问题，让 upload 自身报真正的错
    }
  }

  const transferId = newTransferId()
  const waitSeconds = resolveSftpWaitSeconds(args.wait_seconds)
  const startedAt = Date.now()
  const state: UploadTrackState = {
    transferId,
    fileName,
    remotePath,
    totalBytes,
    sizeDisplay,
    transferredBytes: 0,
    percent: 0,
    phase: 'transferring',
    speedBytesPerSec: 0,
    startedAt,
    status: 'running',
  }

  const progressStep = executor.addStep({
    type: 'tool_result',
    content: `⏫ ${t('sftp.uploading', { name: fileName })} 0%`,
    toolName: 'sftp_put',
    isStreaming: true,
    progress: buildUploadStepProgress(state)
  })

  // 节流推送进度：前台与转入后台后均持续更新同一张进度条卡片，用户随时可见
  let lastUpdate = 0
  let lastSampleTime = startedAt
  let lastSampleBytes = 0
  const onProgress = (p: TransferProgress) => {
    if (p.transferId !== transferId) return
    const now = Date.now()
    state.transferredBytes = p.transferredBytes
    state.percent = p.percent
    state.phase = p.phase ?? 'transferring'
    const dtSec = (now - lastSampleTime) / 1000
    if (dtSec >= 0.4) {
      const delta = Math.max(0, p.transferredBytes - lastSampleBytes)
      state.speedBytesPerSec = delta / dtSec
      lastSampleTime = now
      lastSampleBytes = p.transferredBytes
    }
    const forcePhase = p.phase === 'hashing' || p.phase === 'verifying'
    if (!forcePhase && now - lastUpdate < PROGRESS_THROTTLE_MS) return
    lastUpdate = now
    executor.updateStep(progressStep.id, {
      content: formatProgressHeadline(state),
      progress: buildUploadStepProgress(state)
    })
  }
  sftpService.on('transfer-progress', onProgress)

  let backgrounded = false
  let settled = false
  let finishSuccess: ResumableUploadResult | null = null
  let finishError: unknown = null

  const notifyBackgroundDone = () => {
    if (!backgrounded || !executor.deliverBackgroundNotice) return
    if (finishSuccess) {
      const output = formatUploadSuccessOutput(fileName, remotePath, sizeDisplay, finishSuccess)
      executor.deliverBackgroundNotice(`[后台上传已完成] ${fileName} → ${remotePath}\n${output}`)
    } else if (finishError) {
      const failed = formatUploadFailureResult(finishError)
      const detail = failed.output ? `\n${failed.output}` : ''
      executor.deliverBackgroundNotice(`[后台上传失败] ${fileName} → ${remotePath}\n错误: ${failed.error}${detail}`)
    }
  }

  const uploadDone = sftpService
    .uploadResumable(ptyId, localPath, remotePath, transferId, { resume, overwrite })
    .then((result) => {
      settled = true
      finishSuccess = result
      state.status = 'completed'
      state.percent = 100
      state.transferredBytes = totalBytes
      const successMsg = t('sftp.upload_success', { name: fileName, path: remotePath, size: sizeDisplay })
      executor.updateStep(progressStep.id, {
        content: `✅ ${successMsg}`,
        isStreaming: false,
        success: true,
        progress: {
          value: 100,
          current: totalBytes,
          total: totalBytes,
          isIndeterminate: false,
          statusText: result.checksumVerified ? 'SHA-256 校验通过' : '已完成'
        }
      })
      sftpService.off('transfer-progress', onProgress)
      notifyBackgroundDone()
    })
    .catch((error) => {
      settled = true
      finishError = error
      const failed = formatUploadFailureResult(error)
      state.status = error instanceof ResumableUploadError && error.kind === 'cancelled' ? 'cancelled' : 'failed'
      state.errorMessage = failed.error
      executor.updateStep(progressStep.id, {
        content: `❌ ${failed.error}`,
        toolResult: failed.output || failed.error,
        isStreaming: false,
        success: false,
        progress: {
          value: state.percent,
          current: state.transferredBytes,
          total: state.totalBytes,
          isIndeterminate: false,
          statusText: state.status === 'cancelled' ? '已取消' : '上传失败'
        }
      })
      sftpService.off('transfer-progress', onProgress)
      notifyBackgroundDone()
    })

  // 短等赛跑：完成 / 用户按停 / 用户插话 / wait_seconds 到点转后台
  const waitReason = await raceSftpWait(uploadDone, waitSeconds, executor)

  if (waitReason === 'done' || settled) {
    if (finishSuccess) {
      return {
        success: true,
        output: formatUploadSuccessOutput(fileName, remotePath, sizeDisplay, finishSuccess)
      }
    }
    return formatUploadFailureResult(finishError)
  }

  if (waitReason === 'aborted') {
    sftpService.cancelTransfer(transferId)
    // 给底层一点收尾时间，不死等
    await Promise.race([uploadDone, new Promise(resolve => setTimeout(resolve, 500))])
    if (settled && finishError) {
      return formatUploadFailureResult(finishError)
    }
    state.status = 'cancelled'
    sftpService.off('transfer-progress', onProgress)
    executor.updateStep(progressStep.id, {
      content: `⏹️ ${t('sftp.transfer_cancelled')}`,
      isStreaming: false,
      success: false,
      progress: {
        value: state.percent,
        current: state.transferredBytes,
        total: state.totalBytes,
        isIndeterminate: false,
        statusText: '已取消'
      }
    })
    return { success: false, output: '', error: t('sftp.transfer_cancelled') }
  }

  // 超时或用户插话：转入后台继续上传，释放对话控制权，用户和 AI 可随时持续交流
  backgrounded = true
  const watch = new SftpUploadWatch(state, () => {
    sftpService.cancelTransfer(transferId)
  })
  executor.trackBackgroundWatch?.(watch)

  const progressText = formatProgressSummary(state)
  const reasonLine = waitReason === 'user_message'
    ? `用户有新消息，已将上传转入后台继续执行（不中断传输）。`
    : `上传已超过前台等待上限（${waitSeconds}s），已自动转入后台继续执行（不阻塞对话）。`
  const bgOutput = [
    reasonLine,
    `当前进度: ${progressText}`,
    `目标路径: ${remotePath}`,
    `后续: 传输完成或发生异常时系统会自动把结果（含 SHA-256 校验结论或报错详情）通知给你；期间可正常回复用户或处理其他事项。`
  ].join('\n')

  return {
    success: true,
    output: bgOutput,
    isRunning: true
  }
}

interface UploadTrackState {
  transferId: string
  fileName: string
  remotePath: string
  totalBytes: number
  sizeDisplay: string
  transferredBytes: number
  percent: number
  phase: 'hashing' | 'transferring' | 'verifying'
  speedBytesPerSec: number
  startedAt: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  errorMessage?: string
}

function resolveSftpWaitSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SFTP_WAIT_SECONDS
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, Math.floor(raw)))
}

function formatSpeed(bytesPerSec: number): string | undefined {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return undefined
  return `${formatFileSize(bytesPerSec)}/s`
}

function phaseLabel(phase: UploadTrackState['phase']): string {
  if (phase === 'hashing') return '计算本地 SHA-256...'
  if (phase === 'verifying') return '校验远程 SHA-256...'
  return '上传中'
}

function formatProgressHeadline(state: UploadTrackState): string {
  const speed = formatSpeed(state.speedBytesPerSec)
  const speedPart = speed ? ` · ${speed}` : ''
  if (state.phase === 'hashing') {
    return `⏫ ${t('sftp.uploading', { name: state.fileName })} 计算本地校验和...`
  }
  if (state.phase === 'verifying') {
    return `⏫ ${t('sftp.uploading', { name: state.fileName })} 100% · 正在校验 SHA-256...`
  }
  return `⏫ ${t('sftp.uploading', { name: state.fileName })} ${state.percent}% (${formatFileSize(state.transferredBytes)} / ${state.sizeDisplay}${speedPart})`
}

function buildUploadStepProgress(state: UploadTrackState): StepProgress {
  const speed = state.phase === 'transferring' ? formatSpeed(state.speedBytesPerSec) : undefined
  const statusText =
    state.phase === 'hashing'
      ? '计算本地校验和...'
      : state.phase === 'verifying'
        ? '校验远程 SHA-256...'
        : `${formatFileSize(state.transferredBytes)} / ${state.sizeDisplay}`
  return {
    value: Math.min(100, Math.max(0, state.percent)),
    current: state.transferredBytes,
    total: state.totalBytes,
    speed,
    isIndeterminate: state.phase === 'hashing' || state.phase === 'verifying',
    statusText
  }
}

function formatProgressSummary(state: UploadTrackState): string {
  const speed = formatSpeed(state.speedBytesPerSec)
  return `${state.percent}%（${formatFileSize(state.transferredBytes)} / ${state.sizeDisplay}${speed ? `，${speed}` : ''}，阶段：${phaseLabel(state.phase)}）`
}

function formatUploadSuccessOutput(
  fileName: string,
  remotePath: string,
  sizeDisplay: string,
  result: ResumableUploadResult
): string {
  const successMsg = t('sftp.upload_success', { name: fileName, path: remotePath, size: sizeDisplay })
  const lines = [successMsg, ...formatResumableUploadFacts(result)]
  if (result.mode === 'legacy') {
    lines.push(t('sftp.legacy_mode_note', { reason: result.checksumSkippedReason ?? '' }))
  }
  if (result.restartReason) {
    lines.push(t('sftp.restart_note', { reason: t(RESTART_REASON_KEYS[result.restartReason]) }))
  }
  return lines.join('\n')
}

function formatUploadFailureResult(error: unknown): ToolResult {
  if (error instanceof ResumableUploadError) {
    const headline = error.kind === 'cancelled'
      ? t('sftp.transfer_cancelled')
      : `${t('sftp.upload_failed')}: ${error.message}`
    const facts = [
      `bytes_total: ${error.totalBytes}`,
      `bytes_sent_this_time: ${error.sentBytes}`,
      `resumed_from: ${error.resumedFrom}`,
      `remote_temp_path: ${error.tempPath}`,
      `remote_temp_bytes: ${error.partBytes}`
    ].join('\n')
    const nextStep = error.partBytes > 0
      ? t('sftp.part_kept_resume', { path: error.tempPath, size: formatFileSize(error.partBytes) })
      : t('sftp.part_removed_restart')
    return { success: false, output: `${facts}\n${nextStep}`, error: headline }
  }
  const errorMsg = error instanceof Error ? error.message : t('sftp.upload_failed')
  return { success: false, output: '', error: `${t('sftp.upload_failed')}: ${errorMsg}` }
}

type SftpWaitReason = 'done' | 'timeout' | 'aborted' | 'user_message'

function raceSftpWait(
  uploadDone: Promise<void>,
  waitSeconds: number,
  executor: ToolExecutorConfig
): Promise<SftpWaitReason> {
  if (executor.isAborted()) return Promise.resolve('aborted')
  if (waitSeconds <= 0) {
    // 即使 wait_seconds=0，也先让已同步/微任务完成的上传直接返回 done
    return Promise.race([
      uploadDone.then(() => 'done' as const),
      new Promise<SftpWaitReason>(resolve => setTimeout(() => resolve('timeout'), 0))
    ])
  }

  return new Promise<SftpWaitReason>((resolve) => {
    let finished = false
    const abortSignal = executor.getAbortSignal?.()
    const userSpeechSignal = executor.getUserSpeechSignal?.()

    const onAbort = () => done('aborted')
    const onUserSpeech = () => {
      executor.acknowledgeUserSpeech?.()
      done('user_message')
    }

    const done = (reason: SftpWaitReason) => {
      if (finished) return
      finished = true
      clearTimeout(timeoutTimer)
      abortSignal?.removeEventListener('abort', onAbort)
      userSpeechSignal?.removeEventListener('abort', onUserSpeech)
      resolve(reason)
    }

    uploadDone.then(() => done('done'), () => done('done'))

    const timeoutTimer = setTimeout(() => done('timeout'), waitSeconds * 1000)
    timeoutTimer.unref?.()

    abortSignal?.addEventListener('abort', onAbort, { once: true })
    userSpeechSignal?.addEventListener('abort', onUserSpeech, { once: true })

    // 立即检查一次，防止注册前已触发
    if (abortSignal?.aborted || executor.isAborted()) {
      done('aborted')
    } else if (userSpeechSignal?.aborted || executor.hasPendingUserSpeech?.()) {
      done('user_message')
    }
  })
}

class SftpUploadWatch implements BackgroundWatch {
  readonly key: string
  private released = false

  constructor(
    private readonly state: UploadTrackState,
    private readonly cancelFn: () => void,
  ) {
    this.key = `sftp-upload-${state.transferId}`
  }

  isPending(): boolean {
    return !this.released && this.state.status === 'running'
  }

  holdStarted(): void {
    // 进度条已在原始 tool_result 步骤上实时更新，无需重复加占位步
  }

  holdEnded(_checkpoint: boolean): void {
    // no-op
  }

  checkpoint(): string | undefined {
    if (!this.isPending()) return undefined
    return `[后台上传进度] ${this.state.fileName} → ${this.state.remotePath}：${formatProgressSummary(this.state)}`
  }

  release(): void {
    this.released = true
  }

  stop(): (() => string) | undefined {
    if (!this.isPending()) return undefined
    this.released = true
    this.cancelFn()
    const snapshot = formatProgressSummary(this.state)
    return () => `已按你的要求停止后台上传 ${this.state.fileName} → ${this.state.remotePath}（停止前进度：${snapshot}；若远程保留了 .part 半截文件，下次上传可自动续传）。`
  }
}

/**
 * 从远程主机下载文件到本地
 */
export async function sftpGet(
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const remotePath = args.remote_path as string
  const localPathArg = args.local_path as string | undefined

  if (!remotePath) {
    return { success: false, output: '', error: t('sftp.remote_path_required') }
  }

  const localPath = resolveLocalDownloadPath(remotePath, localPathArg)
  const fileName = path.posix.basename(remotePath) || 'remote-file'

  // 风险评估：scratch 等免确认路径 = safe；其它 = moderate（可能覆盖用户文件）
  const inWorkspace = isAutoApproveWorkspacePath(localPath)
  const riskLevel = inWorkspace ? 'safe' : 'moderate'

  executor.addStep({
    type: 'tool_call',
    content: `${t('sftp.download')}: ${remotePath} → ${localPath}`,
    toolName: 'sftp_get',
    toolArgs: { remote_path: remotePath, local_path: localPath },
    riskLevel
  })

  if (riskNeedsConfirm(riskLevel, config.executionMode, config.commandRiskPolicy)) {
    const approved = await executor.waitForConfirmation(
      toolCallId,
      'sftp_get',
      { remote_path: remotePath, local_path: localPath },
      riskLevel
    )
    if (!approved) {
      return { success: false, output: '', error: t('sftp.user_rejected') }
    }
  }

  if (executor.isAborted()) {
    return { success: false, output: '', error: t('sftp.transfer_cancelled') }
  }

  const conn = await ensureSftpConnected(ptyId, executor, 'sftp_get')
  if (!conn.ok) return conn.result
  const sftpService = executor.getSftpService?.()!

  // 远程存在性 + 大小预检：sftp.download 内部也会 stat，但提前 stat 一次能拿到大小用于进度展示，
  // 也能在文件不存在时给出清晰错误（download 自己的错误信息含 ssh2 协议码不友好）
  let remoteSize = 0
  try {
    const stat = await sftpService.stat(ptyId, remotePath)
    if (!stat) {
      return { success: false, output: '', error: t('sftp.remote_not_exists', { path: remotePath }) }
    }
    remoteSize = stat.size
  } catch {
    return { success: false, output: '', error: t('sftp.remote_not_exists', { path: remotePath }) }
  }
  const sizeDisplay = formatFileSize(remoteSize)

  const transferId = newTransferId()
  const progressStep = executor.addStep({
    type: 'tool_result',
    content: `⏬ ${t('sftp.downloading', { name: fileName })} 0%`,
    toolName: 'sftp_get',
    isStreaming: true
  })

  let lastUpdate = 0
  const onProgress = (p: TransferProgress) => {
    if (p.transferId !== transferId) return
    const now = Date.now()
    if (now - lastUpdate < PROGRESS_THROTTLE_MS) return
    lastUpdate = now
    executor.updateStep(progressStep.id, {
      content: `⏬ ${t('sftp.downloading', { name: fileName })} ${p.percent}% (${formatFileSize(p.transferredBytes)} / ${sizeDisplay})`
    })
  }
  sftpService.on('transfer-progress', onProgress)

  try {
    await sftpService.download(ptyId, remotePath, localPath, transferId)
    const successMsg = t('sftp.download_success', { name: fileName, path: localPath, size: sizeDisplay })
    executor.updateStep(progressStep.id, {
      content: `✅ ${successMsg}`,
      isStreaming: false
    })
    return { success: true, output: successMsg }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('sftp.download_failed')
    executor.updateStep(progressStep.id, {
      content: `❌ ${t('sftp.download_failed')}: ${errorMsg}`,
      toolResult: errorMsg,
      isStreaming: false
    })
    return { success: false, output: '', error: `${t('sftp.download_failed')}: ${errorMsg}` }
  } finally {
    sftpService.off('transfer-progress', onProgress)
  }
}
