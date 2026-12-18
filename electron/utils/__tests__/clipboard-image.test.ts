import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isGifBuffer,
  writeClipboardGifFile,
  writeImageBufferToClipboard,
  type ClipboardItemConstructorLike,
  type NativeImageLike,
} from '../clipboard-image'

// 合法 2 帧 GIF89a（含 2 帧图形控制扩展与图像描述符，便于校验多帧字节完整保留）
const MULTI_FRAME_GIF = Buffer.from(
  'R0lGODlhAgACAIABAP8AAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQBCgABACwAAAAAAgACAAACA4SPVwAh+QQBCgABACwAAAAAAgACAAACA5QPVgA7',
  'base64'
)
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

class FakeClipboardItem {
  items: Record<string, string | Blob>
  constructor(items: Record<string, string | Blob>) {
    this.items = items
  }
}

const tempDirs: string[] = []

function makeTempDir(prefix = 'sf-clip-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('isGifBuffer', () => {
  it('识别 GIF87a 与 GIF89a 魔数', () => {
    expect(isGifBuffer(MULTI_FRAME_GIF)).toBe(true)
    expect(isGifBuffer(Buffer.from('GIF87a0123456789', 'ascii'))).toBe(true)
  })

  it('拒绝 PNG、JPEG 与过短字节', () => {
    expect(isGifBuffer(PNG_HEADER)).toBe(false)
    expect(isGifBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBe(false)
    expect(isGifBuffer(Buffer.from('GIF89', 'ascii'))).toBe(false)
    expect(isGifBuffer(Buffer.alloc(0))).toBe(false)
  })
})

describe('writeClipboardGifFile', () => {
  it('原样写出 GIF 字节并在超出上限时清理最旧文件', async () => {
    const tempDir = makeTempDir()
    const paths: string[] = []
    for (let i = 0; i < 4; i++) {
      const p = await writeClipboardGifFile(
        Buffer.concat([MULTI_FRAME_GIF, Buffer.from([i])]),
        tempDir,
        { now: 1700000000000 + i, maxKeepFiles: 2 }
      )
      // 显式调整 mtime 确保排序确定
      const ts = (1700000000 + i * 10)
      fs.utimesSync(p, ts, ts)
      paths.push(p)
    }

    const clipDir = path.join(tempDir, 'sailfish-clipboard')
    const remaining = fs.readdirSync(clipDir)
    expect(remaining).toHaveLength(2)
    expect(fs.existsSync(paths[3])).toBe(true)
    expect(fs.existsSync(paths[0])).toBe(false)
    expect(fs.readFileSync(paths[3]).equals(Buffer.concat([MULTI_FRAME_GIF, Buffer.from([3])]))).toBe(true)
  })
})

describe('writeImageBufferToClipboard', () => {
  function createMockDeps(platform: NodeJS.Platform, tempDir: string) {
    const written: FakeClipboardItem[][] = []
    const clipboard = {
      write: vi.fn(async (items: unknown[]) => {
        written.push(items as FakeClipboardItem[])
      }),
    }
    const nativeImage: NativeImageLike = {
      createFromBuffer: vi.fn((buf: Buffer) => ({
        isEmpty: () => buf.length === 0,
        toPNG: () => PNG_HEADER,
      })),
    }
    return {
      written,
      deps: {
        clipboard,
        ClipboardItem: FakeClipboardItem as unknown as ClipboardItemConstructorLike,
        nativeImage,
        tempDir,
        platform,
        now: () => 1730000000000,
      },
    }
  }

  it('macOS 复制 GIF：同一项写入 public.file-url 与 com.compuserve.gif，不经 nativeImage 转 PNG', async () => {
    const tempDir = makeTempDir('sf-clip-空格 中文-')
    const { written, deps } = createMockDeps('darwin', tempDir)

    const result = await writeImageBufferToClipboard(MULTI_FRAME_GIF, deps)

    expect(result.format).toBe('gif')
    expect(result.filePath).toBeDefined()
    expect(fs.readFileSync(result.filePath!).equals(MULTI_FRAME_GIF)).toBe(true)
    expect(deps.nativeImage.createFromBuffer).not.toHaveBeenCalled()

    expect(written).toHaveLength(1)
    expect(written[0]).toHaveLength(1)
    const entry = written[0][0].items
    const fileUrlBlob = entry['electron application/osclipboard;format="public.file-url"'] as Blob
    const gifBlob = entry['electron application/osclipboard;format="com.compuserve.gif"'] as Blob
    expect(fileUrlBlob).toBeInstanceOf(Blob)
    expect(gifBlob).toBeInstanceOf(Blob)
    expect(fileURLToPath(await fileUrlBlob.text())).toBe(result.filePath)
    expect(Buffer.from(await gifBlob.arrayBuffer()).equals(MULTI_FRAME_GIF)).toBe(true)
    expect(entry['image/png']).toBeUndefined()
  })

  it('Windows 复制 GIF：写入 text/uri-list 映射 CF_HDROP，保留原始动图文件', async () => {
    const tempDir = makeTempDir()
    const { written, deps } = createMockDeps('win32', tempDir)

    const result = await writeImageBufferToClipboard(MULTI_FRAME_GIF, deps)

    expect(result.format).toBe('gif')
    expect(deps.nativeImage.createFromBuffer).not.toHaveBeenCalled()
    expect(written).toHaveLength(1)
    const entry = written[0][0].items
    expect(typeof entry['text/uri-list']).toBe('string')
    expect(fileURLToPath(entry['text/uri-list'] as string)).toBe(result.filePath)
    expect(fs.readFileSync(result.filePath!).equals(MULTI_FRAME_GIF)).toBe(true)
  })

  it('Linux 复制 GIF：写入 text/uri-list 与原始 image/gif', async () => {
    const tempDir = makeTempDir()
    const { written, deps } = createMockDeps('linux', tempDir)

    const result = await writeImageBufferToClipboard(MULTI_FRAME_GIF, deps)

    expect(result.format).toBe('gif')
    expect(deps.nativeImage.createFromBuffer).not.toHaveBeenCalled()
    const entry = written[0][0].items
    expect(fileURLToPath(entry['text/uri-list'] as string)).toBe(result.filePath)
    const gifBlob = entry['electron application/osclipboard;format="image/gif"'] as Blob
    expect(Buffer.from(await gifBlob.arrayBuffer()).equals(MULTI_FRAME_GIF)).toBe(true)
  })

  it('截断的 GIF 载荷应报错而不是写入损坏文件', async () => {
    const tempDir = makeTempDir()
    const { deps } = createMockDeps('darwin', tempDir)
    await expect(
      writeImageBufferToClipboard(Buffer.from('GIF89a12', 'ascii'), deps)
    ).rejects.toThrow(/truncated GIF/i)
  })

  it('非 GIF 静态图保持原有 nativeImage → image/png 行为', async () => {
    const tempDir = makeTempDir()
    const { written, deps } = createMockDeps('darwin', tempDir)

    const result = await writeImageBufferToClipboard(PNG_HEADER, deps)

    expect(result.format).toBe('png')
    expect(deps.nativeImage.createFromBuffer).toHaveBeenCalledTimes(1)
    expect(written).toHaveLength(1)
    const pngBlob = written[0][0].items['image/png'] as Blob
    expect(pngBlob).toBeInstanceOf(Blob)
    expect(pngBlob.type).toBe('image/png')
    expect(Buffer.from(await pngBlob.arrayBuffer()).equals(PNG_HEADER)).toBe(true)
  })

  it('无法识别的空图像 buffer 报错', async () => {
    const tempDir = makeTempDir()
    const { deps } = createMockDeps('darwin', tempDir)
    await expect(writeImageBufferToClipboard(Buffer.alloc(0), deps)).rejects.toThrow(/unrecognizable/i)
  })
})
