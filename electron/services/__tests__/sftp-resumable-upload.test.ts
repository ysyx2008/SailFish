/**
 * SftpService.uploadResumable 测试：内存假 SFTP 客户端（文件 = Map<path, Buffer>）。
 *
 * 假客户端的写流严格按真实 ssh2 语义实现 flags：
 * - 'w' 打开即 TRUNC（截断为 0），之后从 start 偏移写——前段会变空洞；
 * - 'r+' 不截断、要求文件已存在，从 start 偏移定位写。
 * 这样「续传后逐字节比对」若失败，说明实现误用了 'w' 续传，回归能钉死。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as crypto from 'crypto'
import { PassThrough, Readable, Writable } from 'stream'
import { SftpService, ResumableUploadError } from '../sftp.service'

const SESSION = 'sess-resume-test'
const REMOTE = '/srv/pkg/app.tar.gz'
const PART = `${REMOTE}.part`

type ExecMode = 'unix' | 'windows' | 'badhash' | 'broken'

class FakeWriteStream extends Writable {
  private pos: number
  private written = 0

  constructor(
    private fake: FakeSftpClient,
    private remotePath: string,
    options: { flags?: string; start?: number }
  ) {
    super()
    const flags = options.flags ?? 'w'
    this.pos = options.start ?? 0
    if (flags === 'w') {
      // 与 ssh2 一致：'w' = TRUNC|CREAT，打开即清零
      fake.files.set(remotePath, Buffer.alloc(0))
    } else if (flags === 'r+') {
      if (!fake.files.has(remotePath)) {
        process.nextTick(() => this.destroy(new Error('No such file')))
      }
    }
  }

  private writeAt(chunk: Buffer): void {
    const cur = this.fake.files.get(this.remotePath) ?? Buffer.alloc(0)
    const size = Math.max(cur.length, this.pos + chunk.length)
    const next = Buffer.alloc(size)
    cur.copy(next, 0)
    chunk.copy(next, this.pos)
    this.fake.files.set(this.remotePath, next)
    this.pos += chunk.length
    this.written += chunk.length
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (err?: Error | null) => void): void {
    const limit = this.fake.failWriteAfterBytes
    if (limit !== null && this.written + chunk.length > limit) {
      const allowed = Math.max(0, limit - this.written)
      if (allowed > 0) this.writeAt(chunk.subarray(0, allowed))
      callback(new Error('Connection reset by peer'))
      return
    }
    this.writeAt(chunk)
    callback()
  }
}

class FakeSftpClient {
  files = new Map<string, Buffer>()
  execMode: ExecMode = 'unix'
  failWriteAfterBytes: number | null = null
  posixRenameSupported = true
  fastPutCalls: string[] = []

  client = {
    exec: (command: string, cb: (err: Error | null, stream?: unknown) => void) => {
      this.handleExec(command, cb)
    }
  }

  private handleExec(command: string, cb: (err: Error | null, stream?: unknown) => void): void {
    if (this.execMode === 'broken') {
      cb(new Error('Unable to request exec channel'))
      return
    }
    const stream = new PassThrough() as PassThrough & { stderr: PassThrough }
    stream.stderr = new PassThrough()
    cb(null, stream)
    const respond = (stdout: string, stderr: string, code: number) => {
      if (stderr) stream.stderr.write(stderr)
      if (stdout) stream.write(stdout)
      stream.emit('exit', code)
      stream.end()
      setImmediate(() => stream.emit('close'))
    }
    setImmediate(() => {
      if (this.execMode === 'windows') {
        respond('', `'${command.split(' ')[0]}' is not recognized as an internal or external command`, 1)
        return
      }
      if (command.startsWith('uname')) {
        respond('Linux\n', '', 0)
        return
      }
      if (command.startsWith('sha256sum') || command.startsWith('shasum')) {
        const match = command.match(/-- '((?:[^'\\]|\\.)*)'/)
        const remotePath = match ? match[1].replace(/\\'/g, "'") : ''
        const data = this.files.get(remotePath)
        if (!data) {
          respond('', 'sha256sum: No such file or directory', 1)
          return
        }
        const real = crypto.createHash('sha256').update(data).digest('hex')
        const hash = this.execMode === 'badhash' ? '0'.repeat(64) : real
        respond(`${hash}  ${remotePath}\n`, '', 0)
        return
      }
      respond('', 'unknown command', 1)
    })
  }

  async stat(remotePath: string): Promise<{ size: number }> {
    const data = this.files.get(remotePath)
    if (!data) throw new Error('No such file')
    return { size: data.length }
  }

  async exists(remotePath: string): Promise<false | '-'> {
    return this.files.has(remotePath) ? '-' : false
  }

  async delete(remotePath: string): Promise<string> {
    if (!this.files.delete(remotePath)) throw new Error('No such file')
    return ''
  }

  async rename(from: string, to: string): Promise<string> {
    const data = this.files.get(from)
    if (!data) throw new Error('No such file')
    if (this.files.has(to)) throw new Error('Destination exists')
    this.files.set(to, data)
    this.files.delete(from)
    return ''
  }

  async posixRename(from: string, to: string): Promise<string> {
    if (!this.posixRenameSupported) throw new Error('OP_UNSUPPORTED: posix-rename not supported')
    const data = this.files.get(from)
    if (!data) throw new Error('No such file')
    this.files.set(to, data)
    this.files.delete(from)
    return ''
  }

  async put(input: Buffer, remotePath: string): Promise<string> {
    this.files.set(remotePath, Buffer.from(input))
    return ''
  }

  async fastPut(
    localPath: string,
    remotePath: string,
    options?: { step?: (transferred: number, chunk: number, total: number) => void }
  ): Promise<string> {
    this.fastPutCalls.push(remotePath)
    const data = fs.readFileSync(localPath)
    this.files.set(remotePath, data)
    options?.step?.(data.length, data.length, data.length)
    return ''
  }

  createWriteStream(remotePath: string, options?: { flags?: string; start?: number }): FakeWriteStream {
    return new FakeWriteStream(this, remotePath, options ?? {})
  }

  createReadStream(remotePath: string, options?: { start?: number; end?: number }): Readable {
    const data = this.files.get(remotePath)
    if (!data) {
      const stream = new Readable({ read: () => {} })
      process.nextTick(() => stream.destroy(new Error('No such file')))
      return stream
    }
    const start = options?.start ?? 0
    const end = options?.end ?? data.length - 1
    const slice = data.subarray(start, Math.max(start, Math.min(end + 1, data.length)))
    return Readable.from([Buffer.from(slice)])
  }
}

/** 确定性内容：逐字节可复现，任何一段被清零/错位都能比出来 */
function makeContent(size: number): Buffer {
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + 7) % 256
  return buf
}

describe('SftpService.uploadResumable', () => {
  let service: SftpService
  let fake: FakeSftpClient
  let tmpDir: string
  let localPath: string
  let transferSeq = 0

  const writeLocal = (content: Buffer): void => {
    fs.writeFileSync(localPath, content)
  }

  const upload = (options?: { resume?: boolean; overwrite?: boolean }) =>
    service.uploadResumable(SESSION, localPath, REMOTE, `agent-sftp-test-${++transferSeq}`, options)

  beforeEach(() => {
    service = new SftpService()
    fake = new FakeSftpClient()
    const sessions = (service as unknown as { sessions: Map<string, unknown> }).sessions
    sessions.set(SESSION, fake)
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-resume-'))
    localPath = path.join(tmpDir, 'app.tar.gz')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('全新上传：走 .part 落名，最终内容逐字节一致，结果带校验事实', async () => {
    const content = makeContent(300_000)
    writeLocal(content)

    const result = await upload()

    expect(result.mode).toBe('resumable')
    expect(result.resumedFrom).toBe(0)
    expect(result.sentBytes).toBe(content.length)
    expect(result.totalBytes).toBe(content.length)
    expect(result.checksumVerified).toBe(true)
    expect(result.checksumMethod).toBe('exec')
    expect(result.sha256Local).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    expect(result.sha256Remote).toBe(result.sha256Local)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
    expect(fake.files.has(PART)).toBe(false)
    expect(service.getTransfers()).toHaveLength(0)
  })

  it('断点续传：已有正确前缀时只传剩余部分，前缀逐字节不被清零（ssh2 w+start 截断坑回归）', async () => {
    const content = makeContent(300_000)
    writeLocal(content)
    const prefixLen = 120_000
    fake.files.set(PART, Buffer.from(content.subarray(0, prefixLen)))

    const result = await upload()

    expect(result.resumedFrom).toBe(prefixLen)
    expect(result.sentBytes).toBe(content.length - prefixLen)
    expect(result.checksumVerified).toBe(true)
    // 核心断言：若实现误用 'w'+start，前 120_000 字节会是空洞，这里逐字节比对会失败
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
    expect(fake.files.has(PART)).toBe(false)
  })

  it('.part 已完整（大小等于本地）：零传输，校验后直接落名', async () => {
    const content = makeContent(200_000)
    writeLocal(content)
    fake.files.set(PART, Buffer.from(content))

    const result = await upload()

    expect(result.resumedFrom).toBe(content.length)
    expect(result.sentBytes).toBe(0)
    expect(result.checksumVerified).toBe(true)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('.part 比本地还大：判定不可续，删掉整传', async () => {
    const content = makeContent(100_000)
    writeLocal(content)
    fake.files.set(PART, makeContent(150_000))

    const result = await upload()

    expect(result.restartReason).toBe('part_larger_than_local')
    expect(result.resumedFrom).toBe(0)
    expect(result.sentBytes).toBe(content.length)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('.part 同大小但内容不一致：前缀采样判定不可续，删掉整传', async () => {
    const content = makeContent(100_000)
    writeLocal(content)
    const alien = Buffer.from(content)
    alien[0] = (alien[0] + 1) % 256 // 只改第一个字节：采样头段必然命中
    fake.files.set(PART, alien)

    const result = await upload()

    expect(result.restartReason).toBe('part_prefix_mismatch')
    expect(result.resumedFrom).toBe(0)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('resume=false：即使有正确半截也删掉整传', async () => {
    const content = makeContent(200_000)
    writeLocal(content)
    fake.files.set(PART, Buffer.from(content.subarray(0, 80_000)))

    const result = await upload({ resume: false })

    expect(result.restartReason).toBe('resume_disabled')
    expect(result.resumedFrom).toBe(0)
    expect(result.sentBytes).toBe(content.length)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('中途传输失败：错误带 .part 实测大小；再次调用从该处续传完成', async () => {
    const content = makeContent(300_000)
    writeLocal(content)
    fake.failWriteAfterBytes = 100_000

    const firstErr = await upload().catch((e: unknown) => e)
    expect(firstErr).toBeInstanceOf(ResumableUploadError)
    const failure = firstErr as ResumableUploadError
    expect(failure.kind).toBe('transfer')
    expect(failure.partBytes).toBe(100_000)
    expect(fake.files.get(PART)?.length).toBe(100_000)
    expect(fake.files.has(REMOTE)).toBe(false)

    fake.failWriteAfterBytes = null
    const result = await upload()
    expect(result.resumedFrom).toBe(100_000)
    expect(result.sentBytes).toBe(content.length - 100_000)
    expect(result.checksumVerified).toBe(true)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('SHA-256 不一致：不落名，坏 .part 删除，错误 kind=checksum', async () => {
    const content = makeContent(120_000)
    writeLocal(content)
    fake.execMode = 'badhash'

    const err = await upload().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ResumableUploadError)
    expect((err as ResumableUploadError).kind).toBe('checksum')
    expect(fake.files.has(REMOTE)).toBe(false)
    expect(fake.files.has(PART)).toBe(false)
  })

  it('Windows 远程（exec 探测不通过）：回退兼容直传，明示未校验，不走 .part', async () => {
    const content = makeContent(50_000)
    writeLocal(content)
    fake.execMode = 'windows'

    const result = await upload()

    expect(result.mode).toBe('legacy')
    expect(result.checksumVerified).toBe(false)
    expect(result.checksumSkippedReason).toContain('Windows')
    expect(result.sha256Local).toBeNull()
    expect(fake.fastPutCalls).toEqual([REMOTE])
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
    expect(fake.files.has(PART)).toBe(false)
  })

  it('exec 通道不可用：同样回退兼容直传', async () => {
    const content = makeContent(50_000)
    writeLocal(content)
    fake.execMode = 'broken'

    const result = await upload()

    expect(result.mode).toBe('legacy')
    expect(result.checksumVerified).toBe(false)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('posixRename 不可用且目标已存在（overwrite）：回退删目标+rename 落名', async () => {
    const content = makeContent(80_000)
    writeLocal(content)
    fake.files.set(REMOTE, Buffer.from('old-content'))
    fake.posixRenameSupported = false

    const result = await upload({ overwrite: true })

    expect(result.renameFallback).toBe(true)
    expect(result.checksumVerified).toBe(true)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
  })

  it('目标已存在且未授权覆盖：落名阶段拒绝，.part 完整保留', async () => {
    const content = makeContent(80_000)
    writeLocal(content)
    fake.files.set(REMOTE, Buffer.from('existing'))

    const err = await upload({ overwrite: false }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ResumableUploadError)
    expect((err as ResumableUploadError).kind).toBe('rename')
    expect((err as ResumableUploadError).partBytes).toBe(content.length)
    expect(fake.files.get(PART)?.equals(content)).toBe(true)
    expect(fake.files.get(REMOTE)?.toString()).toBe('existing')
  })

  it('空文件：造空 .part 后校验落名成功', async () => {
    writeLocal(Buffer.alloc(0))

    const result = await upload()

    expect(result.mode).toBe('resumable')
    expect(result.totalBytes).toBe(0)
    expect(result.checksumVerified).toBe(true)
    expect(fake.files.get(REMOTE)?.length).toBe(0)
    expect(fake.files.has(PART)).toBe(false)
  })

  it('原生 SFTPWrapper 存在时走并发分片定位写，支持整传与 r+ 续传且字节与 SHA-256 完全一致', async () => {
    const content = makeContent(512_000)
    writeLocal(content)

    // 给 fake 挂载原生 open/write/close，验证 writeLocalRangeParallel 路径
    const openModes: string[] = []
    let writeCalls = 0
    const openFiles = new Map<string, string>()
    let handleSeq = 0
    ;(fake as any).sftp = {
      open(filename: string, mode: string, cb: (err: Error | undefined, handle: Buffer) => void) {
        openModes.push(mode)
        if (mode === 'w' || !fake.files.has(filename)) {
          fake.files.set(filename, Buffer.alloc(0))
        }
        const h = Buffer.from(`h-${++handleSeq}`)
        openFiles.set(h.toString(), filename)
        cb(undefined, h)
      },
      write(handle: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (err: Error | undefined) => void) {
        writeCalls++
        const filename = openFiles.get(handle.toString())!
        const cur = fake.files.get(filename) ?? Buffer.alloc(0)
        const need = pos + len
        const next = need > cur.length ? Buffer.concat([cur, Buffer.alloc(need - cur.length)]) : Buffer.from(cur)
        buf.copy(next, pos, off, off + len)
        fake.files.set(filename, next)
        setImmediate(() => cb(undefined))
      },
      close(handle: Buffer, cb: (err: Error | undefined) => void) {
        openFiles.delete(handle.toString())
        cb(undefined)
      }
    }

    // 预置前 200KB 半截 .part，验证走 r+ 并发续传
    const prefixLen = 200_000
    fake.files.set(PART, Buffer.from(content.subarray(0, prefixLen)))

    const result = await upload()

    expect(openModes).toEqual(['r+'])
    expect(writeCalls).toBeGreaterThan(1)
    expect(result.mode).toBe('resumable')
    expect(result.resumedFrom).toBe(prefixLen)
    expect(result.sentBytes).toBe(content.length - prefixLen)
    expect(result.checksumVerified).toBe(true)
    expect(fake.files.get(REMOTE)?.equals(content)).toBe(true)
    expect(fake.files.has(PART)).toBe(false)
  })
})
