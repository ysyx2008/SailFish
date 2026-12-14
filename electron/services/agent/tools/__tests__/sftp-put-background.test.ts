/**
 * sftp_put 非阻塞后台化、实时进度条、停止联动取消与异常反馈测试
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EventEmitter } from 'events'
import { sftpPut } from '../sftp'
import { ResumableUploadError, type ResumableUploadResult, type TransferProgress } from '../../../sftp.service'
import { BackgroundWatchList, type BackgroundWatch } from '../../background-watch'
import type { AgentConfig, ToolExecutorConfig } from '../types'

const baseConfig: AgentConfig = {
  enabled: true,
  maxSteps: 10,
  commandTimeout: 30000,
  autoExecuteSafe: true,
  autoExecuteModerate: true,
  executionMode: 'free',
  debugMode: false
}

class FakeSftpService extends EventEmitter {
  uploadCalls: Array<{ sessionId: string; localPath: string; remotePath: string; transferId: string }> = []
  cancelledIds: string[] = []
  private pendingResolve?: (res: ResumableUploadResult) => void
  private pendingReject?: (err: unknown) => void

  hasSession = vi.fn().mockReturnValue(true)
  isConnected = vi.fn().mockReturnValue(true)
  connect = vi.fn().mockResolvedValue(undefined)
  exists = vi.fn().mockResolvedValue(false)
  cancelTransfer = vi.fn((id: string) => { this.cancelledIds.push(id) })

  uploadResumable = vi.fn((sessionId: string, localPath: string, remotePath: string, transferId: string) => {
    this.uploadCalls.push({ sessionId, localPath, remotePath, transferId })
    return new Promise<ResumableUploadResult>((resolve, reject) => {
      this.pendingResolve = resolve
      this.pendingReject = reject
    })
  })

  emitProgress(p: Partial<TransferProgress> & { transferId: string }) {
    this.emit('transfer-progress', {
      filename: 'blob.bin',
      localPath: '/tmp/blob.bin',
      remotePath: '/tmp/blob.bin',
      direction: 'upload',
      totalBytes: 1024,
      transferredBytes: 512,
      percent: 50,
      status: 'transferring',
      phase: 'transferring',
      startTime: Date.now(),
      ...p
    })
  }

  finishSuccess(res: ResumableUploadResult) {
    this.pendingResolve?.(res)
  }

  finishError(err: unknown) {
    this.pendingReject?.(err)
  }
}

describe('sftp_put 非阻塞后台化与进度/异常反馈', () => {
  let tmpFile: string

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `sf-sftp-bg-${process.pid}-${Date.now()}.bin`)
    fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x61))
  })

  afterEach(() => {
    try { fs.unlinkSync(tmpFile) } catch { /* ignore */ }
  })

  function makeExecutor(sftpService: FakeSftpService, opts?: { aborted?: () => boolean }) {
    const steps: any[] = []
    const updates: Array<{ id: string; patch: any }> = []
    const notices: string[] = []
    const watches = new BackgroundWatchList()

    const executor = {
      agentId: 'test-agent',
      terminalService: {} as never,
      addStep: vi.fn((step: any) => {
        const created = { id: `step-${steps.length + 1}`, timestamp: Date.now(), ...step }
        steps.push(created)
        return created
      }),
      updateStep: vi.fn((id: string, patch: any) => {
        updates.push({ id, patch })
        const found = steps.find(s => s.id === id)
        if (found) Object.assign(found, patch)
      }),
      waitForConfirmation: vi.fn().mockResolvedValue(true),
      isAborted: opts?.aborted ?? (() => false),
      getSshConfig: () => ({ host: '127.0.0.1', port: 22, username: 'u' }),
      getSftpService: () => sftpService as never,
      trackBackgroundWatch: (watch: BackgroundWatch) => { watches.add(watch) },
      deliverBackgroundNotice: (msg: string) => { notices.push(msg) }
    } as unknown as ToolExecutorConfig
    return { executor, steps, updates, notices, watches }
  }

  it('wait_seconds=0 立即转后台，后台完成后更新进度条并通知 AI', async () => {
    const sftp = new FakeSftpService()
    const { executor, steps, notices, watches } = makeExecutor(sftp)

    const toolRes = await sftpPut(
      'pty-1',
      { local_path: tmpFile, remote_path: '/tmp/out.bin', wait_seconds: 0 },
      'tc-1',
      baseConfig,
      executor
    )

    expect(toolRes.success).toBe(true)
    expect(toolRes.isRunning).toBe(true)
    expect(toolRes.output).toContain('转入后台')
    expect(watches.hasPending()).toBe(true)

    const transferId = sftp.uploadCalls[0].transferId
    sftp.emitProgress({ transferId, transferredBytes: 512, totalBytes: 1024, percent: 50, phase: 'transferring' })
    const progressStep = steps.find(s => s.type === 'tool_result')
    expect(progressStep.progress).toMatchObject({ value: 50, current: 512, total: 1024 })

    sftp.finishSuccess({
      mode: 'resumable',
      remotePath: '/tmp/out.bin',
      tempPath: '/tmp/out.bin.part',
      totalBytes: 1024,
      sentBytes: 1024,
      resumedFrom: 0,
      sha256Local: 'a'.repeat(64),
      sha256Remote: 'a'.repeat(64),
      checksumVerified: true,
      checksumMethod: 'exec',
      renameFallback: false,
      durationMs: 100
    })
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(progressStep.progress.value).toBe(100)
    expect(progressStep.isStreaming).toBe(false)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('[后台上传已完成]')
    expect(notices[0]).toContain('checksum_verified: true')
    expect(watches.hasPending()).toBe(false)
  })

  it('后台上传异常失败时更新失败状态并把完整报错和 .part 现场反馈给 AI', async () => {
    const sftp = new FakeSftpService()
    const { executor, steps, notices } = makeExecutor(sftp)

    const toolRes = await sftpPut(
      'pty-1',
      { local_path: tmpFile, remote_path: '/tmp/out.bin', wait_seconds: 0 },
      'tc-2',
      baseConfig,
      executor
    )
    expect(toolRes.isRunning).toBe(true)

    sftp.finishError(new ResumableUploadError('transfer', '上传中断: ECONNRESET', {
      tempPath: '/tmp/out.bin.part',
      totalBytes: 1024,
      sentBytes: 400,
      resumedFrom: 0,
      partBytes: 400
    }))
    await new Promise(resolve => setTimeout(resolve, 10))

    const progressStep = steps.find(s => s.type === 'tool_result')
    expect(progressStep.success).toBe(false)
    expect(progressStep.isStreaming).toBe(false)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('[后台上传失败]')
    expect(notices[0]).toContain('ECONNRESET')
    expect(notices[0]).toContain('remote_temp_bytes: 400')
  })

  it('用户按停时通过 BackgroundWatch.stop() 真正调用 sftpService.cancelTransfer', async () => {
    const sftp = new FakeSftpService()
    const { executor, watches } = makeExecutor(sftp)

    await sftpPut(
      'pty-1',
      { local_path: tmpFile, remote_path: '/tmp/out.bin', wait_seconds: 0 },
      'tc-3',
      baseConfig,
      executor
    )
    const transferId = sftp.uploadCalls[0].transferId
    const notes = watches.stopAll()
    expect(sftp.cancelledIds).toContain(transferId)
    expect(notes.length).toBe(1)
    expect(notes[0]()).toContain('已按你的要求停止后台上传')
  })
})
