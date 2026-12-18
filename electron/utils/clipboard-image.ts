import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

const GIF87A_HEADER = Buffer.from('GIF87a', 'ascii')
const GIF89A_HEADER = Buffer.from('GIF89a', 'ascii')
/** 任何合法 GIF 至少包含 6 字节 Header + 7 字节 Logical Screen Descriptor */
const MIN_GIF_BYTES = 13
const CLIPBOARD_DIR_NAME = 'sailfish-clipboard'
const DEFAULT_MAX_KEEP_FILES = 20

export interface ClipboardLike {
  write(items: unknown[]): Promise<void>
}

export interface ClipboardItemConstructorLike {
  new (items: Record<string, string | Blob>): unknown
}

export interface NativeImageLike {
  createFromBuffer(buffer: Buffer): {
    isEmpty(): boolean
    toPNG(): Buffer
  }
}

export interface WriteClipboardImageDeps {
  clipboard: ClipboardLike
  ClipboardItem: ClipboardItemConstructorLike
  nativeImage: NativeImageLike
  tempDir: string
  platform?: NodeJS.Platform
  now?: () => number
  maxKeepFiles?: number
}

export function toNodeBuffer(payload: ArrayBuffer | Uint8Array | Buffer): Buffer {
  if (Buffer.isBuffer(payload)) return payload
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  }
  return Buffer.from(new Uint8Array(payload))
}

/**
 * 按魔数判断二进制数据是否为 GIF（GIF87a / GIF89a）
 */
export function isGifBuffer(buf: Uint8Array): boolean {
  if (buf.byteLength < 6) return false
  const head = Buffer.from(buf.buffer, buf.byteOffset, 6)
  return head.equals(GIF87A_HEADER) || head.equals(GIF89A_HEADER)
}

function toUint8ArrayCopy(buf: Buffer): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength))
  bytes.set(buf)
  return bytes
}

async function pruneOldClipboardGifs(dir: string, keepPath: string, maxKeep: number): Promise<void> {
  try {
    const entries = await fs.promises.readdir(dir)
    const gifFiles = entries.filter((name) => name.toLowerCase().endsWith('.gif'))
    if (gifFiles.length <= maxKeep) return

    const keepResolved = path.resolve(keepPath)
    const stats = await Promise.all(
      gifFiles.map(async (name) => {
        const fullPath = path.join(dir, name)
        try {
          const st = await fs.promises.stat(fullPath)
          return st.isFile() ? { fullPath, mtimeMs: st.mtimeMs } : null
        } catch {
          return null
        }
      })
    )
    const valid = stats
      .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    let kept = 0
    for (const item of valid) {
      if (path.resolve(item.fullPath) === keepResolved) {
        kept++
        continue
      }
      if (kept < maxKeep) {
        kept++
        continue
      }
      await fs.promises.unlink(item.fullPath).catch(() => {
        // 目标应用可能仍持有文件句柄（尤其 Windows），忽略清理失败
      })
    }
  } catch {
    // 清理失败不影响复制主流程
  }
}

/**
 * 将原始 GIF 落盘到独立临时目录，供系统剪贴板的文件引用格式（public.file-url / CF_HDROP / text/uri-list）使用。
 */
export async function writeClipboardGifFile(
  gifBuf: Buffer,
  tempDir: string,
  options?: { now?: number; maxKeepFiles?: number }
): Promise<string> {
  const dir = path.join(tempDir, CLIPBOARD_DIR_NAME)
  await fs.promises.mkdir(dir, { recursive: true })
  const stamp = options?.now ?? Date.now()
  const hash = crypto.createHash('sha256').update(gifBuf).digest('hex').slice(0, 8)
  const filePath = path.join(dir, `image-${stamp}-${hash}.gif`)
  await fs.promises.writeFile(filePath, gifBuf)
  await pruneOldClipboardGifs(dir, filePath, options?.maxKeepFiles ?? DEFAULT_MAX_KEEP_FILES)
  return filePath
}

/**
 * 将图片二进制写入系统剪贴板：
 * - GIF：保留原始动画字节，落盘到临时 .gif 文件并按平台写入动图/文件引用格式，
 *   避免经 nativeImage.toPNG() 压扁成静态首帧：
 *   - macOS：同一 NSPasteboardItem 同时写 public.file-url 与 com.compuserve.gif
 *     （Finder / 聊天软件 / 浏览器 / 旗鱼输入框拿到完整 .gif，原生图文应用拿到 GIF 数据，
 *     系统也会为老式纯位图应用自动提供 TIFF 兜底）。
 *   - Windows：写 text/uri-list（Electron 映射为 CF_HDROP，Explorer / 聊天软件 / 浏览器均按原样动图接收）。
 *   - Linux：写 text/uri-list 与 image/gif。
 * - 其他静态图片（PNG/JPEG 等）：经 nativeImage 规范化为 PNG 写入 image/png（最高跨应用兼容性）。
 */
export async function writeImageBufferToClipboard(
  payload: ArrayBuffer | Uint8Array | Buffer,
  deps: WriteClipboardImageDeps
): Promise<{ format: 'gif' | 'png'; filePath?: string }> {
  const buf = toNodeBuffer(payload)
  if (isGifBuffer(buf)) {
    if (buf.byteLength < MIN_GIF_BYTES) {
      throw new Error('clipboard:writeImage received truncated GIF buffer')
    }
    const platform = deps.platform ?? process.platform
    const filePath = await writeClipboardGifFile(buf, deps.tempDir, {
      now: deps.now ? deps.now() : Date.now(),
      maxKeepFiles: deps.maxKeepFiles,
    })
    const fileUrl = pathToFileURL(filePath).href

    if (platform === 'darwin') {
      const gifBytes = toUint8ArrayCopy(buf)
      await deps.clipboard.write([
        new deps.ClipboardItem({
          'electron application/osclipboard;format="public.file-url"': new Blob([Buffer.from(fileUrl, 'utf8')]),
          'electron application/osclipboard;format="com.compuserve.gif"': new Blob([gifBytes]),
        }),
      ])
    } else if (platform === 'win32') {
      await deps.clipboard.write([
        new deps.ClipboardItem({
          'text/uri-list': fileUrl,
        }),
      ])
    } else {
      const gifBytes = toUint8ArrayCopy(buf)
      await deps.clipboard.write([
        new deps.ClipboardItem({
          'text/uri-list': fileUrl,
          'electron application/osclipboard;format="image/gif"': new Blob([gifBytes]),
        }),
      ])
    }
    return { format: 'gif', filePath }
  }

  const img = deps.nativeImage.createFromBuffer(buf)
  if (img.isEmpty()) {
    throw new Error('clipboard:writeImage received unrecognizable image buffer')
  }
  const png = img.toPNG()
  const bytes = toUint8ArrayCopy(png)
  await deps.clipboard.write([
    new deps.ClipboardItem({
      'image/png': new Blob([bytes], { type: 'image/png' }),
    }),
  ])
  return { format: 'png' }
}
