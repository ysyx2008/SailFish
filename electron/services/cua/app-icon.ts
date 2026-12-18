/**
 * 从目标进程 PID 解析应用图标（Data URL），用于桌面操作状态胶囊展示。
 * 特性：
 * - macOS 通过 `ps -p <pid> -o comm=` 取得可执行路径并回溯到最外层 `.app` 包；
 * - Windows 通过 PowerShell 取得进程 `.exe` 路径；
 * - 使用 Electron 原生 `app.getFileIcon` 提取 32×32 PNG Data URL（Retina 下 18×18 清晰锐利）；
 * - 按 PID 与路径两级内存缓存，且同一 PID 并发去重，失败静默降级为 undefined，不阻塞主流程。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { app } from 'electron'

const execFileAsync = promisify(execFile)

const MAX_CACHE_ENTRIES = 128
const PID_LOOKUP_TIMEOUT_MS = 1_500

const pidToIconCache = new Map<number, string | null>()
const pathToIconCache = new Map<string, string | null>()
const inflightByPid = new Map<number, Promise<string | undefined>>()

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

/**
 * 从可执行文件路径中提取图标目标路径：
 * macOS 优先取最外层 `.app` 包路径（处理 Chrome/Electron Helper 等嵌套 `.app` 场景），
 * 其余情况直接返回原路径。
 */
export function extractAppIconTargetPath(execPath: string): string {
  const trimmed = execPath.trim()
  if (!trimmed) return ''
  const match = trimmed.match(/^(.*?\.app)(?:\/|$)/i)
  if (match && match[1]) {
    return match[1]
  }
  return trimmed
}

async function resolveProcessExecPath(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='], {
        timeout: PID_LOOKUP_TIMEOUT_MS,
      })
      const line = stdout.trim().split('\n')[0]?.trim()
      return line || null
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`],
        { timeout: PID_LOOKUP_TIMEOUT_MS }
      )
      const line = stdout.trim().split('\n')[0]?.trim()
      return line || null
    }
  } catch {
    // 进程已退出或权限受限，静默降级
  }
  return null
}

async function loadFileIconDataUrl(targetPath: string): Promise<string | null> {
  if (pathToIconCache.has(targetPath)) {
    return pathToIconCache.get(targetPath) ?? null
  }
  try {
    if (!app || typeof app.getFileIcon !== 'function') {
      return null
    }
    const img = await app.getFileIcon(targetPath, { size: 'small' })
    if (!img || img.isEmpty()) {
      setBoundedCache(pathToIconCache, targetPath, null)
      return null
    }
    const resized = img.resize({ width: 32, height: 32, quality: 'good' })
    const dataUrl = resized.toDataURL()
    const valid = dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : null
    setBoundedCache(pathToIconCache, targetPath, valid)
    return valid
  } catch {
    setBoundedCache(pathToIconCache, targetPath, null)
    return null
  }
}

/** 同步读取已缓存的应用图标 Data URL（未命中返回 undefined） */
export function getCachedAppIconDataUrl(pid?: number): string | undefined {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return undefined
  const hit = pidToIconCache.get(pid)
  return typeof hit === 'string' && hit ? hit : undefined
}

/** 异步解析并缓存指定 PID 的应用图标 Data URL */
export async function resolveAppIconDataUrl(pid?: number): Promise<string | undefined> {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return undefined
  if (pidToIconCache.has(pid)) {
    const cached = pidToIconCache.get(pid)
    return typeof cached === 'string' && cached ? cached : undefined
  }
  const existing = inflightByPid.get(pid)
  if (existing) return existing

  const task = (async () => {
    try {
      const execPath = await resolveProcessExecPath(pid)
      if (!execPath) {
        setBoundedCache(pidToIconCache, pid, null)
        return undefined
      }
      const targetPath = extractAppIconTargetPath(execPath)
      if (!targetPath) {
        setBoundedCache(pidToIconCache, pid, null)
        return undefined
      }
      const dataUrl = await loadFileIconDataUrl(targetPath)
      setBoundedCache(pidToIconCache, pid, dataUrl)
      return dataUrl ?? undefined
    } finally {
      inflightByPid.delete(pid)
    }
  })()

  inflightByPid.set(pid, task)
  return task
}

/** 后台预热指定 PID 的应用图标缓存（不阻塞调用方） */
export function prefetchAppIcon(pid?: number): void {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) return
  if (pidToIconCache.has(pid) || inflightByPid.has(pid)) return
  void resolveAppIconDataUrl(pid)
}

export function clearAppIconCacheForTest(): void {
  pidToIconCache.clear()
  pathToIconCache.clear()
  inflightByPid.clear()
}
