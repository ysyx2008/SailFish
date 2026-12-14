import SftpClient from 'ssh2-sftp-client'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { EventEmitter, once } from 'events'
import { Transform } from 'stream'
import type { Client as Ssh2Client } from 'ssh2'
import type { SftpConfig } from '@shared/types'
import { getSshErrorMessage } from './ssh-error'
import { hostKeyFailureError, makeHostVerifier } from './ssh-host-key'
import { requestLocalNetworkAccessIfDenied } from '../utils/local-network-permission'
import { createLogger } from '../utils/logger'
import { t } from '../i18n/main-i18n'
import { downloadDirTree } from './sftp-download-tree'

const log = createLogger('SFTP')

export type { SftpConfig }

export interface SftpFileInfo {
  name: string
  path: string
  size: number
  modifyTime: number
  accessTime: number
  isDirectory: boolean
  isSymlink: boolean
  permissions: {
    user: string
    group: string
    other: string
  }
  owner: number
  group: number
}

export interface TransferProgress {
  transferId: string
  filename: string
  localPath: string
  remotePath: string
  direction: 'upload' | 'download'
  totalBytes: number
  transferredBytes: number
  percent: number
  status: 'pending' | 'transferring' | 'completed' | 'failed' | 'cancelled'
  /** 续传上传的细化阶段（用于进度条文案区分：本地哈希 / 传输中 / 远程校验） */
  phase?: 'hashing' | 'transferring' | 'verifying'
  error?: string
  startTime: number
}

export interface TransferTask {
  id: string
  sessionId: string
  localPath: string
  remotePath: string
  direction: 'upload' | 'download'
  status: 'pending' | 'transferring' | 'completed' | 'failed' | 'cancelled'
  error?: string
}

export interface ResumableUploadOptions {
  /** 是否续传远程已有的 .part 半截文件（默认 true）；false = 删掉半截重新整传 */
  resume?: boolean
  /** 落名时目标已存在是否允许覆盖（与工具层的覆盖确认口径一致，动手前已确认过） */
  overwrite?: boolean
}

export interface ResumableUploadResult {
  /** resumable = 走了 .part 续传 + 校验 + 改名落名；legacy = 兼容直传（无续传无校验） */
  mode: 'resumable' | 'legacy'
  remotePath: string
  /** 临时文件路径（<remotePath>.part）；成功落名后该路径已不存在 */
  tempPath: string
  totalBytes: number
  /** 本次实际传输的字节数（续传时不含已有部分） */
  sentBytes: number
  /** 本次从哪个偏移续传（0 = 整传） */
  resumedFrom: number
  sha256Local: string | null
  sha256Remote: string | null
  checksumVerified: boolean
  /** 远程哈希的取得方式：exec = 远程 sha256sum/shasum；readback = SFTP 读回本地计算 */
  checksumMethod?: 'exec' | 'readback'
  /** legacy 模式下未做校验的原因（如实标注，不假装校验过） */
  checksumSkippedReason?: string
  /** 半截文件被判定不可续、删掉重传的原因 */
  restartReason?: 'resume_disabled' | 'part_larger_than_local' | 'part_prefix_mismatch' | 'resume_write_unsupported'
  /** 落名时 posixRename 不可用、走了「删目标 + 普通 rename」回退 */
  renameFallback?: boolean
  durationMs: number
}

export type ResumableUploadFailureKind = 'cancelled' | 'transfer' | 'verify' | 'checksum' | 'rename'

/**
 * 续传上传中途失败时抛出的错误，携带结构化现场：
 * .part 保留了多少字节、下次调用将从哪里续——调用方据此给模型结构化结果，
 * 而不是只给一句「上传失败」。
 */
export class ResumableUploadError extends Error {
  readonly kind: ResumableUploadFailureKind
  readonly tempPath: string
  readonly totalBytes: number
  readonly sentBytes: number
  readonly resumedFrom: number
  /** 失败时 .part 在远程的实际大小（stat 实测，下次续传的起点） */
  readonly partBytes: number

  constructor(
    kind: ResumableUploadFailureKind,
    message: string,
    info: { tempPath: string; totalBytes: number; sentBytes: number; resumedFrom: number; partBytes: number }
  ) {
    super(message)
    this.name = 'ResumableUploadError'
    this.kind = kind
    this.tempPath = info.tempPath
    this.totalBytes = info.totalBytes
    this.sentBytes = info.sentBytes
    this.resumedFrom = info.resumedFrom
    this.partBytes = info.partBytes
  }
}

/** 续传上传的分块大小（createWriteStream 回退路径使用） */
const RESUME_CHUNK_BYTES = 256 * 1024
/** 并发定位写分块大小（32KB，SFTP 协议单包最优载荷，免拆包） */
const RESUME_PIPE_CHUNK_BYTES = 32 * 1024
/** 并发定位写飞行窗口数（32 × 32KB = 1MB 在飞，兼顾局域网满速与小内存 VPS 稳定性） */
const RESUME_CONCURRENCY = 32
/** 续传通道的进度事件最小间隔（服务层粗节流，工具层另有 300ms 渲染节流） */
const RESUME_PROGRESS_EMIT_MS = 100
/** 前缀采样校验的单段大小 */
const PREFIX_SAMPLE_BYTES = 64 * 1024

/** 计算前缀采样段：文件头、中间、已有部分尾部各一段（小文件整段一段） */
function prefixSampleSegments(partSize: number): Array<{ start: number; length: number }> {
  if (partSize <= 0) return []
  if (partSize <= PREFIX_SAMPLE_BYTES * 2) return [{ start: 0, length: partSize }]
  return [
    { start: 0, length: PREFIX_SAMPLE_BYTES },
    { start: Math.floor(partSize / 2) - Math.floor(PREFIX_SAMPLE_BYTES / 2), length: PREFIX_SAMPLE_BYTES },
    { start: partSize - PREFIX_SAMPLE_BYTES, length: PREFIX_SAMPLE_BYTES }
  ]
}

/** POSIX shell 单引号转义：把路径安全地拼进远程命令 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export class SftpService extends EventEmitter {
  private sessions: Map<string, SftpClient> = new Map()
  private transfers: Map<string, TransferProgress> = new Map()
  private cancelledTransfers: Set<string> = new Set()
  /** 每会话的远程 exec/Unix 探测缓存（续传与校验的前置能力），断开时清除 */
  private unixExecProbe: Map<string, boolean> = new Map()

  /**
   * 创建 SFTP 连接
   */
  async connect(sessionId: string, config: SftpConfig): Promise<void> {
    // 如果已存在连接，先关闭
    if (this.sessions.has(sessionId)) {
      await this.disconnect(sessionId)
    }

    const sftp = new SftpClient()

    // 准备私钥
    let privateKey: string | Buffer | undefined = config.privateKey
    if (!privateKey && config.privateKeyPath) {
      try {
        privateKey = fs.readFileSync(config.privateKeyPath)
      } catch (err) {
        throw new Error(`无法读取私钥文件: ${config.privateKeyPath}`)
      }
    }

    const connectConfig = {
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: 30000,
      retries: 2,
      retry_factor: 2,
      retry_minTimeout: 2000,
      hostVerifier: makeHostVerifier(config.host, config.port),
    } as SftpClient.ConnectOptions

    if (privateKey) {
      connectConfig.privateKey = privateKey
      if (config.passphrase) {
        connectConfig.passphrase = config.passphrase
      }
    } else if (config.password) {
      connectConfig.password = config.password
    }

    try {
      await sftp.connect(connectConfig)
      this.sessions.set(sessionId, sftp)
    } catch (err) {
      const raw = err instanceof Error ? err : new Error(String(err))
      // ⚠️ 勿删：EHOSTUNREACH 时再触发本地网络授权探测（见 local-network-permission.ts）
      requestLocalNetworkAccessIfDenied(raw, 'sftp-connect')
      const hostKeyError = hostKeyFailureError(raw, config.host, config.port)
      if (hostKeyError) throw hostKeyError
      throw new Error(getSshErrorMessage(raw))
    }
  }

  /**
   * 断开 SFTP 连接
   */
  async disconnect(sessionId: string): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (sftp) {
      try {
        await sftp.end()
      } catch (e) {
        // 忽略关闭错误
      }
      this.sessions.delete(sessionId)
    }
    this.unixExecProbe.delete(sessionId)
  }

  /**
   * 断开所有连接
   */
  async disconnectAll(): Promise<void> {
    const promises = Array.from(this.sessions.keys()).map(id => this.disconnect(id))
    await Promise.all(promises)
  }

  /**
   * 检查连接是否存在
   */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /**
   * 列出目录内容
   */
  async list(sessionId: string, remotePath: string): Promise<{ files: SftpFileInfo[]; resolvedPath: string }> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    // 修复错误的路径格式（如 /~ 或 /~/xxx 应该是 ~ 或 ~/xxx）
    if (remotePath === '/~' || remotePath.startsWith('/~/')) {
      remotePath = remotePath.slice(1) // 移除开头的 /
      log.info(`修复路径格式: ${remotePath.slice(0, 1) === '~' ? '/~ -> ~' : '/~/ -> ~/'}`)
    }

    let resolvedPath = remotePath
    if (remotePath === '~' || remotePath.startsWith('~/')) {
      log.info(`开始解析 ~ 路径: ${remotePath}`)
      try {
        const homePath = await sftp.cwd()
        log.info(`sftp.cwd() 返回: ${homePath}`)
        
        if (remotePath === '~') {
          resolvedPath = homePath
        } else {
          resolvedPath = homePath + remotePath.slice(1)
        }
        log.info(`~ 路径解析: ${remotePath} -> ${resolvedPath}`)
      } catch (e) {
        log.error('sftp.cwd() 失败:', e)
        try {
          const realHome = await sftp.realPath('~')
          log.info(`sftp.realPath('~') 返回: ${realHome}`)
          if (remotePath === '~') {
            resolvedPath = realHome
          } else {
            resolvedPath = realHome + remotePath.slice(1)
          }
        } catch (e2) {
          log.error("sftp.realPath('~') 也失败:", e2)
          resolvedPath = remotePath === '~' ? '.' : '.' + remotePath.slice(1)
          log.info(`使用回退路径: ${resolvedPath}`)
        }
      }
    }

    const list = await sftp.list(resolvedPath)

    const files = list.map(item => ({
      name: item.name,
      path: path.posix.join(resolvedPath, item.name),
      size: item.size,
      modifyTime: item.modifyTime,
      accessTime: item.accessTime,
      isDirectory: item.type === 'd',
      isSymlink: item.type === 'l',
      permissions: {
        user: this.formatPermission((item.rights?.user as string) || ''),
        group: this.formatPermission((item.rights?.group as string) || ''),
        other: this.formatPermission((item.rights?.other as string) || '')
      },
      owner: item.owner,
      group: item.group
    })).sort((a, b) => {
      // 目录在前
      if (a.isDirectory && !b.isDirectory) return -1
      if (!a.isDirectory && b.isDirectory) return 1
      return a.name.localeCompare(b.name)
    })

    return { files, resolvedPath }
  }

  /**
   * 获取当前工作目录
   */
  async pwd(sessionId: string): Promise<string> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    return sftp.cwd()
  }

  /**
   * 获取文件/目录信息
   */
  async stat(sessionId: string, remotePath: string): Promise<SftpClient.FileStats | null> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    try {
      return await sftp.stat(remotePath)
    } catch {
      return null
    }
  }

  /**
   * 检查路径是否存在
   */
  async exists(sessionId: string, remotePath: string): Promise<false | 'd' | '-' | 'l'> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    return sftp.exists(remotePath)
  }

  /**
   * 上传文件
   */
  async upload(
    sessionId: string,
    localPath: string,
    remotePath: string,
    transferId: string
  ): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    // 检查本地文件是否存在和可读
    let stats: fs.Stats
    try {
      stats = fs.statSync(localPath)
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException
      if (nodeErr.code === 'ENOENT') {
        throw new Error(`文件不存在: ${localPath}`)
      } else if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
        throw new Error(`无权限读取文件: ${localPath}，请检查文件权限设置`)
      } else {
        throw new Error(`无法读取文件: ${localPath}，${nodeErr.message}`)
      }
    }

    // 检查是否有读取权限
    try {
      fs.accessSync(localPath, fs.constants.R_OK)
    } catch {
      throw new Error(`无权限读取文件: ${localPath}，请检查文件权限设置`)
    }

    const totalBytes = stats.size

    const progress: TransferProgress = {
      transferId,
      filename: path.basename(localPath),
      localPath,
      remotePath,
      direction: 'upload',
      totalBytes,
      transferredBytes: 0,
      percent: 0,
      status: 'transferring',
      startTime: Date.now()
    }
    this.transfers.set(transferId, progress)
    this.emit('transfer-start', { ...progress })

    try {
      await sftp.fastPut(localPath, remotePath, {
        step: (transferred: number, _chunk: number, total: number) => {
          // 检查是否已取消
          if (this.isTransferCancelled(transferId)) {
            return
          }
          progress.transferredBytes = transferred
          progress.percent = total > 0 ? Math.round((transferred / total) * 100) : 0
          this.emit('transfer-progress', { ...progress })
        }
      })

      // 检查是否在传输过程中被取消
      if (this.isTransferCancelled(transferId)) {
        this.clearCancelledTransfer(transferId)
        return
      }

      progress.status = 'completed'
      progress.percent = 100
      progress.transferredBytes = totalBytes
      this.emit('transfer-complete', { ...progress })
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException
      let errorMessage = '上传失败'

      // 处理本地文件读取权限错误
      if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
        errorMessage = `无权限读取文件: ${localPath}，请检查文件权限设置`
      } else if (nodeErr.code === 'ENOENT') {
        errorMessage = `文件不存在: ${localPath}`
      } else if (nodeErr.message) {
        // 检查是否是远程服务器权限错误
        if (nodeErr.message.includes('Permission denied') || nodeErr.message.includes('permission denied')) {
          errorMessage = `远程服务器拒绝写入: ${remotePath}，请检查目标目录权限`
        } else {
          errorMessage = nodeErr.message
        }
      }

      progress.status = 'failed'
      progress.error = errorMessage
      this.emit('transfer-error', { ...progress })
      throw new Error(errorMessage)
    } finally {
      this.transfers.delete(transferId)
    }
  }

  /**
   * 断点续传上传（单文件）：先写远程临时名 `<remotePath>.part`，按已有大小续传，
   * 传完做全量 SHA-256 校验，通过后改名落到目标路径——目标路径上永远不会出现半截文件。
   *
   * 续传与校验要求远程能走 exec 且是 Linux/Unix（要跑 uname 与 sha256sum）；
   * 探测不通过（Windows 远程、exec 通道受限）时回退到 fastPut 兼容直传，
   * 结果里 mode='legacy' 并注明未做校验，不假装支持。
   *
   * 中途失败抛 ResumableUploadError，携带 .part 的实测大小，下次以相同参数
   * 调用即从该处续传。
   */
  async uploadResumable(
    sessionId: string,
    localPath: string,
    remotePath: string,
    transferId: string,
    options: ResumableUploadOptions = {}
  ): Promise<ResumableUploadResult> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    // 本地文件预检（与 upload() 同口径）
    let stats: fs.Stats
    try {
      stats = fs.statSync(localPath)
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException
      if (nodeErr.code === 'ENOENT') {
        throw new Error(`文件不存在: ${localPath}`)
      } else if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
        throw new Error(`无权限读取文件: ${localPath}，请检查文件权限设置`)
      } else {
        throw new Error(`无法读取文件: ${localPath}，${nodeErr.message}`)
      }
    }
    try {
      fs.accessSync(localPath, fs.constants.R_OK)
    } catch {
      throw new Error(`无权限读取文件: ${localPath}，请检查文件权限设置`)
    }

    const totalBytes = stats.size
    const tempPath = `${remotePath}.part`
    const startedAt = Date.now()

    const progress: TransferProgress = {
      transferId,
      filename: path.basename(localPath),
      localPath,
      remotePath,
      direction: 'upload',
      totalBytes,
      transferredBytes: 0,
      percent: 0,
      status: 'transferring',
      startTime: startedAt
    }
    this.transfers.set(transferId, progress)
    this.emit('transfer-start', { ...progress })

    try {
      // ---- 能力探测：远程 exec + Unix 是续传/校验的前提 ----
      const unixReady = await this.probeUnixExec(sessionId)
      if (!unixReady) {
        await sftp.fastPut(localPath, remotePath, {
          step: (transferred: number, _chunk: number, total: number) => {
            if (this.isTransferCancelled(transferId)) return
            progress.transferredBytes = transferred
            progress.percent = total > 0 ? Math.round((transferred / total) * 100) : 0
            this.emit('transfer-progress', { ...progress })
          }
        })
        if (this.isTransferCancelled(transferId)) {
          this.clearCancelledTransfer(transferId)
          throw new Error('传输已取消')
        }
        progress.status = 'completed'
        progress.percent = 100
        progress.transferredBytes = totalBytes
        this.emit('transfer-complete', { ...progress })
        return {
          mode: 'legacy',
          remotePath,
          tempPath,
          totalBytes,
          sentBytes: totalBytes,
          resumedFrom: 0,
          sha256Local: null,
          sha256Remote: null,
          checksumVerified: false,
          checksumSkippedReason: '远程主机无法通过 exec 确认（Windows 远程或 exec 通道受限），本次未启用续传与 SHA-256 校验',
          durationMs: Date.now() - startedAt
        }
      }

      progress.phase = 'hashing'
      this.emit('transfer-progress', { ...progress })
      const sha256Local = await this.hashLocalFile(localPath, transferId)
      progress.phase = 'transferring'

      // ---- 续传判定：stat .part → 校验前缀 → 定续传起点 ----
      let restartReason: ResumableUploadResult['restartReason']
      let partSize = (await this.stat(sessionId, tempPath))?.size ?? 0
      if (partSize > 0 && options.resume === false) {
        await this.deleteQuiet(sessionId, tempPath)
        partSize = 0
        restartReason = 'resume_disabled'
      } else if (partSize > totalBytes) {
        // 半截比本地还大：不可能是本文件的前缀，删掉重传
        await this.deleteQuiet(sessionId, tempPath)
        partSize = 0
        restartReason = 'part_larger_than_local'
      } else if (partSize > 0) {
        const prefixOk = await this.verifyPartPrefix(sessionId, localPath, tempPath, partSize)
        if (!prefixOk) {
          await this.deleteQuiet(sessionId, tempPath)
          partSize = 0
          restartReason = 'part_prefix_mismatch'
        }
      }
      let resumedFrom = partSize

      // ---- 传输：从 resumedFrom 起定位写 ----
      let sentBytes = 0
      if (resumedFrom < totalBytes) {
        try {
          sentBytes = await this.writeLocalRange(sessionId, localPath, tempPath, resumedFrom, progress, transferId)
        } catch (firstErr) {
          if (firstErr instanceof ResumableUploadError && firstErr.kind === 'cancelled') throw firstErr
          if (resumedFrom > 0) {
            // 续传定位写没送出任何字节就失败（服务器不支持 'r+' 定位写等）：
            // 半截不可信，删掉整传一次；已经送出过字节的失败不走这条，避免掩盖真错误
            const sentBeforeFail = firstErr instanceof ResumableUploadError ? firstErr.sentBytes : -1
            if (sentBeforeFail === 0) {
              await this.deleteQuiet(sessionId, tempPath)
              restartReason = 'resume_write_unsupported'
              resumedFrom = 0
              sentBytes = await this.writeLocalRange(sessionId, localPath, tempPath, 0, progress, transferId)
            } else {
              throw firstErr
            }
          } else {
            throw firstErr
          }
        }
      } else if (totalBytes === 0 && (await this.exists(sessionId, tempPath)) === false) {
        // 空文件且无 .part：造一个空 .part，让后面的校验/改名流程统一
        await sftp.put(Buffer.alloc(0), tempPath)
      }

      // ---- 大小核对：.part 必须恰好等于本地大小 ----
      const afterStat = await this.stat(sessionId, tempPath)
      if (!afterStat || afterStat.size !== totalBytes) {
        throw new ResumableUploadError(
          'verify',
          `上传后大小不一致: 远程半截文件 ${afterStat?.size ?? 0} 字节，本地 ${totalBytes} 字节`,
          { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: afterStat?.size ?? 0 }
        )
      }

      // ---- 全量 SHA-256 校验：不一致不落名 ----
      progress.phase = 'verifying'
      progress.transferredBytes = totalBytes
      progress.percent = 100
      this.emit('transfer-progress', { ...progress })
      const remoteHash = await this.remoteSha256(sessionId, tempPath, transferId)
      if (!remoteHash) {
        throw new ResumableUploadError(
          'verify',
          '无法取得远程文件的 SHA-256（exec 与读回计算都失败），未落名',
          { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: totalBytes }
        )
      }
      if (remoteHash.hash !== sha256Local) {
        // 内容坏了的 .part 不能留作续传起点，删掉，下次整传
        await this.deleteQuiet(sessionId, tempPath)
        throw new ResumableUploadError(
          'checksum',
          `SHA-256 校验不一致（本地 ${sha256Local}，远程 ${remoteHash.hash}），文件未落名，半截文件已删除`,
          { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: 0 }
        )
      }

      // ---- 改名落名 ----
      if (!options.overwrite) {
        const existing = await this.exists(sessionId, remotePath)
        if (existing !== false) {
          throw new ResumableUploadError(
            'rename',
            `目标文件已存在: ${remotePath}（未覆盖，半截文件保留在 ${tempPath}）`,
            { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: totalBytes }
          )
        }
      }
      let renameFallback = false
      try {
        await sftp.posixRename(tempPath, remotePath)
      } catch {
        renameFallback = true
        // posix-rename 扩展不可用：回退「先删目标再 rename」（覆盖语义已在动手前确认）
        const existing = await this.exists(sessionId, remotePath)
        if (existing === 'd') {
          throw new ResumableUploadError(
            'rename',
            `目标路径是目录: ${remotePath}（半截文件保留在 ${tempPath}）`,
            { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: totalBytes }
          )
        }
        if (existing !== false) {
          await this.delete(sessionId, remotePath)
        }
        try {
          await sftp.rename(tempPath, remotePath)
        } catch (renameErr) {
          throw new ResumableUploadError(
            'rename',
            `改名落名失败: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}（半截文件保留在 ${tempPath}，再次调用可直接校验落名）`,
            { tempPath, totalBytes, sentBytes, resumedFrom, partBytes: totalBytes }
          )
        }
      }

      progress.status = 'completed'
      progress.percent = 100
      progress.transferredBytes = totalBytes
      this.emit('transfer-complete', { ...progress })
      return {
        mode: 'resumable',
        remotePath,
        tempPath,
        totalBytes,
        sentBytes,
        resumedFrom,
        sha256Local,
        sha256Remote: remoteHash.hash,
        checksumVerified: true,
        checksumMethod: remoteHash.method,
        restartReason,
        renameFallback,
        durationMs: Date.now() - startedAt
      }
    } catch (err) {
      progress.status = 'failed'
      progress.error = err instanceof Error ? err.message : '上传失败'
      this.emit('transfer-error', { ...progress })
      throw err
    } finally {
      this.transfers.delete(transferId)
    }
  }

  /**
   * 从本地文件的 offset 起，把剩余部分定位写到远程 tempPath。
   *
   * ⚠️ 续传写必须用 flags:'r+'（READ|WRITE，无 TRUNC）+ start 偏移：
   * ssh2 的 'w' 映射 TRUNC|CREAT|WRITE，用 'w'+start 会先把文件截断为 0
   * 再从偏移处写，半截文件前半段会变成空洞（评估实证，勿改回 'w'）。
   * 整传（offset=0）才用 'w'。
   *
   * 返回本次送出的字节数；失败抛 ResumableUploadError（partBytes 为 stat 实测）。
   */
  private async writeLocalRange(
    sessionId: string,
    localPath: string,
    tempPath: string,
    offset: number,
    progress: TransferProgress,
    transferId: string
  ): Promise<number> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const totalBytes = progress.totalBytes
    if (offset >= totalBytes) return 0

    // 真实 ssh2-sftp-client 暴露底层原生 SFTPWrapper（open/write/close）：
    // 用 32 并发 × 32KB 定位写流水线，既保留 r+ 断点续传，又恢复 fastPut 级别吞吐；
    // 单测桩或受限实现未暴露原生句柄 API 时平滑回退 createWriteStream。
    const rawSftp = (sftp as unknown as {
      sftp?: {
        open?: (filename: string, mode: string, cb: (err: Error | undefined, handle: Buffer) => void) => void
        write?: (handle: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (err: Error | undefined) => void) => void
        close?: (handle: Buffer, cb: (err: Error | undefined) => void) => void
      }
    }).sftp
    if (
      rawSftp &&
      typeof rawSftp.open === 'function' &&
      typeof rawSftp.write === 'function' &&
      typeof rawSftp.close === 'function'
    ) {
      return this.writeLocalRangeParallel(
        sessionId,
        rawSftp as {
          open: (filename: string, mode: string, cb: (err: Error | undefined, handle: Buffer) => void) => void
          write: (handle: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (err: Error | undefined) => void) => void
          close: (handle: Buffer, cb: (err: Error | undefined) => void) => void
        },
        localPath,
        tempPath,
        offset,
        progress,
        transferId
      )
    }

    const writeStream = offset > 0
      ? sftp.createWriteStream(tempPath, { flags: 'r+', start: offset })
      : sftp.createWriteStream(tempPath, { flags: 'w' })

    let sent = 0
    let lastEmit = 0
    const emitProgress = (force = false) => {
      const now = Date.now()
      if (!force && now - lastEmit < RESUME_PROGRESS_EMIT_MS) return
      lastEmit = now
      progress.transferredBytes = offset + sent
      progress.percent = totalBytes > 0 ? Math.round(((offset + sent) / totalBytes) * 100) : 100
      this.emit('transfer-progress', { ...progress })
    }

    let streamError: Error | null = null
    const errorSeen = new Promise<never>((_resolve, reject) => {
      writeStream.once('error', (err: Error) => {
        streamError = err
        reject(err)
      })
    })
    // 正常完成路径下这个 Promise 永远 pending；挂一个空 catch 防止迟到 reject 变未处理异常
    errorSeen.catch(() => {})

    try {
      const localStream = fs.createReadStream(localPath, {
        start: offset,
        highWaterMark: RESUME_CHUNK_BYTES
      })
      for await (const chunk of localStream) {
        if (streamError) throw streamError
        if (this.isTransferCancelled(transferId)) {
          this.clearCancelledTransfer(transferId)
          localStream.destroy()
          writeStream.destroy()
          const partNow = (await this.stat(sessionId, tempPath))?.size ?? offset + sent
          throw new ResumableUploadError('cancelled', '传输已取消', {
            tempPath, totalBytes, sentBytes: sent, resumedFrom: offset, partBytes: partNow
          })
        }
        const buf = chunk as Buffer
        sent += buf.length
        if (!writeStream.write(buf)) {
          await Promise.race([once(writeStream, 'drain'), errorSeen])
        }
        if (streamError) throw streamError
        emitProgress()
      }
      writeStream.end()
      await Promise.race([once(writeStream, 'finish'), errorSeen])
      emitProgress(true)
      return sent
    } catch (err) {
      if (err instanceof ResumableUploadError) throw err
      try { writeStream.destroy() } catch { /* 忽略 */ }
      const message = (streamError ?? (err instanceof Error ? err : null))?.message ?? '上传失败'
      const partNow = (await this.stat(sessionId, tempPath).catch(() => null))?.size ?? offset + sent
      throw new ResumableUploadError('transfer', `上传中断: ${message}`, {
        tempPath, totalBytes, sentBytes: sent, resumedFrom: offset, partBytes: partNow
      })
    }
  }

  /**
   * 并发定位写：用原生 ssh2 SFTPWrapper 的 open + 多并发 write(position) 流水线发送剩余字节。
   * 单包 32KB、32 并发在飞，在局域网/专线环境下可比单流 createWriteStream 快一个数量级。
   */
  private async writeLocalRangeParallel(
    sessionId: string,
    rawSftp: {
      open: (filename: string, mode: string, cb: (err: Error | undefined, handle: Buffer) => void) => void
      write: (handle: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (err: Error | undefined) => void) => void
      close: (handle: Buffer, cb: (err: Error | undefined) => void) => void
    },
    localPath: string,
    tempPath: string,
    offset: number,
    progress: TransferProgress,
    transferId: string
  ): Promise<number> {
    const totalBytes = progress.totalBytes
    const mode = offset > 0 ? 'r+' : 'w'
    const remoteHandle = await new Promise<Buffer>((resolve, reject) => {
      rawSftp.open(tempPath, mode, (err, handle) => {
        if (err) reject(err)
        else resolve(handle)
      })
    })
    const localHandle = await fs.promises.open(localPath, 'r')

    let sent = 0
    let nextPos = offset
    let lastEmit = 0
    let cancelled = false
    let firstError: Error | null = null

    const emitProgress = (force = false) => {
      const now = Date.now()
      if (!force && now - lastEmit < RESUME_PROGRESS_EMIT_MS) return
      lastEmit = now
      progress.phase = 'transferring'
      progress.transferredBytes = offset + sent
      progress.percent = totalBytes > 0 ? Math.round(((offset + sent) / totalBytes) * 100) : 100
      this.emit('transfer-progress', { ...progress })
    }

    let handlesClosed = false
    const closeHandles = async () => {
      if (handlesClosed) return
      handlesClosed = true
      await localHandle.close().catch(() => {})
      await new Promise<void>(resolve => {
        rawSftp.close(remoteHandle, () => resolve())
      })
    }

    try {
      const workerCount = Math.min(
        RESUME_CONCURRENCY,
        Math.max(1, Math.ceil((totalBytes - offset) / RESUME_PIPE_CHUNK_BYTES))
      )

      const worker = async () => {
        const buf = Buffer.allocUnsafe(RESUME_PIPE_CHUNK_BYTES)
        while (!firstError && !cancelled) {
          if (this.isTransferCancelled(transferId)) {
            cancelled = true
            return
          }
          const pos = nextPos
          if (pos >= totalBytes) return
          const want = Math.min(RESUME_PIPE_CHUNK_BYTES, totalBytes - pos)
          nextPos = pos + want

          const { bytesRead } = await localHandle.read(buf, 0, want, pos)
          if (bytesRead <= 0) return

          await new Promise<void>((resolve, reject) => {
            rawSftp.write(remoteHandle, buf, 0, bytesRead, pos, (err) => {
              if (err) reject(err)
              else resolve()
            })
          })
          sent += bytesRead
          emitProgress()
        }
      }

      const workers = Array.from({ length: workerCount }, () =>
        worker().catch((err) => {
          if (!firstError) {
            firstError = err instanceof Error ? err : new Error(String(err))
          }
        })
      )
      await Promise.all(workers)
      await closeHandles()

      if (cancelled || this.isTransferCancelled(transferId)) {
        this.clearCancelledTransfer(transferId)
        const partNow = (await this.stat(sessionId, tempPath).catch(() => null))?.size ?? offset + sent
        throw new ResumableUploadError('cancelled', '传输已取消', {
          tempPath, totalBytes, sentBytes: sent, resumedFrom: offset, partBytes: partNow
        })
      }
      if (firstError) {
        const errObj: Error = firstError
        const partNow = (await this.stat(sessionId, tempPath).catch(() => null))?.size ?? offset + sent
        throw new ResumableUploadError('transfer', `上传中断: ${errObj.message}`, {
          tempPath, totalBytes, sentBytes: sent, resumedFrom: offset, partBytes: partNow
        })
      }

      emitProgress(true)
      return sent
    } catch (err) {
      await closeHandles()
      if (err instanceof ResumableUploadError) throw err
      const message = err instanceof Error ? err.message : '上传失败'
      const partNow = (await this.stat(sessionId, tempPath).catch(() => null))?.size ?? offset + sent
      throw new ResumableUploadError('transfer', `上传中断: ${message}`, {
        tempPath, totalBytes, sentBytes: sent, resumedFrom: offset, partBytes: partNow
      })
    }
  }

  /**
   * 校验 .part 的已有前缀与本地文件是否一致：头/中/尾三段采样比对哈希。
   * 只认大小不认内容会把「别的来源写的半截」续成拼接怪，采样对不上就整传。
   */
  private async verifyPartPrefix(
    sessionId: string,
    localPath: string,
    tempPath: string,
    partSize: number
  ): Promise<boolean> {
    for (const seg of prefixSampleSegments(partSize)) {
      const [localHash, remoteHash] = await Promise.all([
        this.hashLocalRange(localPath, seg.start, seg.length),
        this.hashRemoteRange(sessionId, tempPath, seg.start, seg.length)
      ])
      if (remoteHash === null || localHash !== remoteHash) return false
    }
    return true
  }

  /** 本地文件全量 SHA-256（流式，不把大文件读进内存） */
  private async hashLocalFile(localPath: string, transferId?: string): Promise<string> {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(localPath)
    for await (const chunk of stream) {
      if (transferId && this.isTransferCancelled(transferId)) {
        this.clearCancelledTransfer(transferId)
        stream.destroy()
        throw new ResumableUploadError('cancelled', '传输已取消', {
          tempPath: '', totalBytes: 0, sentBytes: 0, resumedFrom: 0, partBytes: 0
        })
      }
      hash.update(chunk as Buffer)
    }
    return hash.digest('hex')
  }

  /** 本地文件某一段的 SHA-256 */
  private async hashLocalRange(localPath: string, start: number, length: number): Promise<string> {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(localPath, { start, end: start + length - 1 })
    for await (const chunk of stream) {
      hash.update(chunk as Buffer)
    }
    return hash.digest('hex')
  }

  /** 远程文件某一段的 SHA-256（SFTP 带偏移读回）；读到的字节数不对返回 null */
  private async hashRemoteRange(
    sessionId: string,
    remotePath: string,
    start: number,
    length: number
  ): Promise<string | null> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const hash = crypto.createHash('sha256')
    let read = 0
    const stream = sftp.createReadStream(remotePath, { start, end: start + length - 1 })
    for await (const chunk of stream) {
      const buf = chunk as Buffer
      read += buf.length
      hash.update(buf)
    }
    return read === length ? hash.digest('hex') : null
  }

  /**
   * 远程文件全量 SHA-256：优先 exec 跑 sha256sum（无则 shasum -a 256），
   * 都不行时 SFTP 全量读回本地计算（流量翻倍，只作兜底）。全军覆没返回 null。
   */
  private async remoteSha256(
    sessionId: string,
    remotePath: string,
    transferId?: string
  ): Promise<{ hash: string; method: 'exec' | 'readback' } | null> {
    if (transferId && this.isTransferCancelled(transferId)) {
      this.clearCancelledTransfer(transferId)
      throw new ResumableUploadError('cancelled', '传输已取消', {
        tempPath: remotePath, totalBytes: 0, sentBytes: 0, resumedFrom: 0, partBytes: 0
      })
    }
    const quoted = shellQuote(remotePath)
    for (const command of [`sha256sum -- ${quoted}`, `shasum -a 256 -- ${quoted}`]) {
      try {
        const result = await this.execRemote(sessionId, command, 30 * 60_000)
        if (transferId && this.isTransferCancelled(transferId)) {
          this.clearCancelledTransfer(transferId)
          throw new ResumableUploadError('cancelled', '传输已取消', {
            tempPath: remotePath, totalBytes: 0, sentBytes: 0, resumedFrom: 0, partBytes: 0
          })
        }
        const match = result.stdout.trim().match(/^([0-9a-fA-F]{64})\b/)
        if (result.exitCode === 0 && match) {
          return { hash: match[1].toLowerCase(), method: 'exec' }
        }
      } catch (err) {
        if (err instanceof ResumableUploadError) throw err
        // 换下一条命令/兜底
      }
    }
    try {
      const sftp = this.sessions.get(sessionId)
      if (!sftp) return null
      const hash = crypto.createHash('sha256')
      const readStream = sftp.createReadStream(remotePath)
      const isCancelled = () => Boolean(transferId && this.isTransferCancelled(transferId))
      const sink = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          if (isCancelled()) {
            this.clearCancelledTransfer(transferId!)
            readStream.destroy()
            callback(new ResumableUploadError('cancelled', '传输已取消', {
              tempPath: remotePath, totalBytes: 0, sentBytes: 0, resumedFrom: 0, partBytes: 0
            }))
            return
          }
          hash.update(chunk)
          callback()
        }
      })
      await new Promise<void>((resolve, reject) => {
        readStream.on('error', reject)
        sink.on('error', reject)
        sink.on('finish', resolve)
        readStream.pipe(sink)
      })
      return { hash: hash.digest('hex'), method: 'readback' }
    } catch (err) {
      if (err instanceof ResumableUploadError) throw err
      return null
    }
  }

  /**
   * 探测远程是否具备 exec + Unix 环境（续传与校验的前提），结果按会话缓存。
   * Windows 远程的默认 shell 跑不了 uname；exec 通道被禁的服务器同样判否。
   */
  private async probeUnixExec(sessionId: string): Promise<boolean> {
    const cached = this.unixExecProbe.get(sessionId)
    if (cached !== undefined) return cached
    let ok = false
    try {
      const result = await this.execRemote(sessionId, 'uname -s', 15_000)
      ok = result.exitCode === 0 && result.stdout.trim().length > 0
    } catch {
      ok = false
    }
    this.unixExecProbe.set(sessionId, ok)
    return ok
  }

  /**
   * 在 SFTP 会话同一条 SSH 连接上走 exec 通道执行命令（不经过终端，不影响 shell 显示）。
   * SFTP 连接本身是纯 SFTP 客户端，这里借它底层的 ssh2 Client 开 exec 通道。
   */
  private execRemote(
    sessionId: string,
    command: string,
    timeoutMs = 60_000
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) return Promise.reject(new Error('SFTP 会话不存在'))
    const client = (sftp as unknown as { client?: Ssh2Client }).client
    if (!client) return Promise.reject(new Error('SSH 客户端不可用'))

    return new Promise((resolve, reject) => {
      let settled = false
      let activeStream: { destroy?: () => void; close?: () => void } | null = null
      const destroyStream = () => {
        if (!activeStream) return
        const s = activeStream
        activeStream = null
        try { s.destroy?.() } catch { /* 忽略 */ }
        try { s.close?.() } catch { /* 忽略 */ }
      }
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        destroyStream()
        done(() => reject(new Error(`远程命令执行超时 (${timeoutMs}ms): ${command}`)))
      }, timeoutMs)
      if (typeof (timer as NodeJS.Timeout).unref === 'function') {
        ;(timer as NodeJS.Timeout).unref()
      }
      client.exec(command, (err, stream) => {
        if (err) {
          done(() => reject(err))
          return
        }
        if (settled) {
          try { stream.destroy?.() } catch { /* 忽略 */ }
          try { stream.close?.() } catch { /* 忽略 */ }
          return
        }
        activeStream = stream
        let stdout = ''
        let stderr = ''
        let exitCode: number | null = null
        stream.on('data', (data: Buffer) => { stdout += data.toString('utf-8') })
        stream.stderr.on('data', (data: Buffer) => { stderr += data.toString('utf-8') })
        stream.on('exit', (code: number | null) => {
          exitCode = typeof code === 'number' ? code : null
        })
        stream.on('close', () => {
          activeStream = null
          done(() => resolve({ stdout, stderr, exitCode }))
        })
        stream.on('error', (streamErr: Error) => {
          activeStream = null
          done(() => reject(streamErr))
        })
      })
    })
  }

  /** 删除远程文件，失败不抛（清理/重传前的尽力而为） */
  private async deleteQuiet(sessionId: string, remotePath: string): Promise<void> {
    try {
      await this.delete(sessionId, remotePath)
    } catch {
      // 忽略：后续 stat/写入会把真实错误再报出来
    }
  }

  /**
   * 下载文件
   */
  async download(
    sessionId: string,
    remotePath: string,
    localPath: string,
    transferId: string
  ): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    // 获取远程文件大小
    const stats = await sftp.stat(remotePath)
    const totalBytes = stats.size

    const progress: TransferProgress = {
      transferId,
      filename: path.basename(remotePath),
      localPath,
      remotePath,
      direction: 'download',
      totalBytes,
      transferredBytes: 0,
      percent: 0,
      status: 'transferring',
      startTime: Date.now()
    }
    this.transfers.set(transferId, progress)
    this.emit('transfer-start', { ...progress })

    try {
      // 确保本地目录存在
      const localDir = path.dirname(localPath)
      if (!fs.existsSync(localDir)) {
        fs.mkdirSync(localDir, { recursive: true })
      }

      await sftp.fastGet(remotePath, localPath, {
        step: (transferred: number, _chunk: number, total: number) => {
          // 检查是否已取消
          if (this.isTransferCancelled(transferId)) {
            return
          }
          progress.transferredBytes = transferred
          progress.percent = total > 0 ? Math.round((transferred / total) * 100) : 0
          this.emit('transfer-progress', { ...progress })
        }
      })

      // 检查是否在传输过程中被取消
      if (this.isTransferCancelled(transferId)) {
        this.clearCancelledTransfer(transferId)
        // 尝试删除未完成的本地文件
        try {
          if (fs.existsSync(localPath)) {
            fs.unlinkSync(localPath)
          }
        } catch {
          // 忽略删除失败
        }
        return
      }

      progress.status = 'completed'
      progress.percent = 100
      progress.transferredBytes = totalBytes
      this.emit('transfer-complete', { ...progress })
    } catch (err) {
      progress.status = 'failed'
      progress.error = err instanceof Error ? err.message : '下载失败'
      this.emit('transfer-error', { ...progress })
      throw err
    } finally {
      this.transfers.delete(transferId)
    }
  }

  /**
   * 上传目录（递归）
   */
  async uploadDir(
    sessionId: string,
    localDir: string,
    remoteDir: string
  ): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')

    // 检查本地目录是否存在和可读
    try {
      const stats = fs.statSync(localDir)
      if (!stats.isDirectory()) {
        throw new Error(`路径不是目录: ${localDir}`)
      }
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException
      if (nodeErr.code === 'ENOENT') {
        throw new Error(`目录不存在: ${localDir}`)
      } else if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
        throw new Error(`无权限访问目录: ${localDir}，请检查目录权限设置`)
      } else if (nodeErr.message?.includes('路径不是目录')) {
        throw nodeErr
      } else {
        throw new Error(`无法访问目录: ${localDir}，${nodeErr.message}`)
      }
    }

    try {
      fs.accessSync(localDir, fs.constants.R_OK)
    } catch {
      throw new Error(`无权限读取目录: ${localDir}，请检查目录权限设置`)
    }

    try {
      await sftp.uploadDir(localDir, remoteDir)
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException
      // 处理上传过程中可能遇到的权限问题
      if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
        throw new Error(`上传目录时权限不足，可能某些文件无法读取: ${nodeErr.message}`)
      }
      throw err
    }
  }

  /**
   * 下载目录（递归）
   */
  async downloadDir(
    sessionId: string,
    remoteDir: string,
    localDir: string
  ): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const skipped = await downloadDirTree({
      list: (remotePath) => sftp.list(remotePath),
      get: (remotePath, localPath) => sftp.get(remotePath, localPath),
    }, remoteDir, localDir)
    if (skipped.length === 0) return
    const names = skipped.slice(0, 5).join('、')
    log.warn(`下载目录时跳过了会写到目录外的名字: ${skipped.join(', ')}`)
    throw new Error(t('error.downloadOutsideSkipped', { count: skipped.length, names }))
  }

  /**
   * 创建目录
   */
  async mkdir(sessionId: string, remotePath: string, recursive = true): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    await sftp.mkdir(remotePath, recursive)
  }

  /**
   * 删除文件
   */
  async delete(sessionId: string, remotePath: string): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    await sftp.delete(remotePath)
  }

  /**
   * 删除目录
   */
  async rmdir(sessionId: string, remotePath: string, recursive = true): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    await sftp.rmdir(remotePath, recursive)
  }

  /**
   * 重命名/移动
   */
  async rename(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    await sftp.rename(oldPath, newPath)
  }

  /**
   * 修改权限
   */
  async chmod(sessionId: string, remotePath: string, mode: string | number): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    await sftp.chmod(remotePath, mode)
  }

  /**
   * 获取实时大小（通过 stat）
   */
  async getSize(sessionId: string, remotePath: string): Promise<number> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const stats = await sftp.stat(remotePath)
    return stats.size
  }

  /**
   * 读取文本文件内容
   */
  async readFile(sessionId: string, remotePath: string): Promise<string> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const buffer = await sftp.get(remotePath) as Buffer
    return buffer.toString('utf-8')
  }

  /**
   * 写入文本文件
   */
  async writeFile(sessionId: string, remotePath: string, content: string): Promise<void> {
    const sftp = this.sessions.get(sessionId)
    if (!sftp) throw new Error('SFTP 会话不存在')
    const buffer = Buffer.from(content, 'utf-8')
    await sftp.put(buffer, remotePath)
  }

  /**
   * 获取当前传输状态
   */
  getTransfers(): TransferProgress[] {
    return Array.from(this.transfers.values())
  }

  /**
   * 取消传输
   * 注意：由于 ssh2-sftp-client 不支持真正取消传输，
   * 这里只是标记传输为已取消，并发送取消事件
   */
  cancelTransfer(transferId: string): boolean {
    const transfer = this.transfers.get(transferId)
    if (!transfer) return false
    
    // 如果传输还在进行中，标记为取消
    if (transfer.status === 'transferring' || transfer.status === 'pending') {
      this.cancelledTransfers.add(transferId)
      transfer.status = 'cancelled'
      this.emit('transfer-cancelled', { ...transfer })
      this.transfers.delete(transferId)
      return true
    }
    
    return false
  }

  /**
   * 检查传输是否已被取消
   */
  isTransferCancelled(transferId: string): boolean {
    return this.cancelledTransfers.has(transferId)
  }

  /**
   * 清理已取消的传输记录
   */
  clearCancelledTransfer(transferId: string): void {
    this.cancelledTransfers.delete(transferId)
  }

  /**
   * 格式化权限字符串
   */
  private formatPermission(perm: string): string {
    if (!perm) return '---'
    let result = ''
    result += perm.includes('r') ? 'r' : '-'
    result += perm.includes('w') ? 'w' : '-'
    result += perm.includes('x') ? 'x' : '-'
    return result
  }
}
