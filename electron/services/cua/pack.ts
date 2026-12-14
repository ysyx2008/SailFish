/**
 * CUA 驱动（cua-driver）按需下载、SHA-256 校验、解压安装与卸载管理
 *
 * 锁定官方稳定版 cua-driver-rs-v0.73.7 精简 -binary 压缩包，
 * 安装到 {userData}/tools/cua-driver/<version>/，不增加默认安装包体积。
 */
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import * as crypto from 'crypto'
import * as http from 'http'
import * as https from 'https'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { app, BrowserWindow } from 'electron'
import { createLogger } from '../../utils/logger'
import { extractZipFile } from '../../utils/zip-extract'
import { cuaDriverOssUrl, oemResolved } from '@shared/oem-resolve'
import type { CuaDriverStatus, CuaInstallProgress } from '@shared/types/cua'

const execFileAsync = promisify(execFile)
const log = createLogger('CuaDriverPack')

export const CUA_DRIVER_VERSION = '0.73.7'
export const CUA_DRIVER_TAG = `cua-driver-rs-v${CUA_DRIVER_VERSION}`
const GITHUB_RELEASE_BASE = `https://github.com/trycua/cua/releases/download/${CUA_DRIVER_TAG}`

export interface CuaAssetSpec {
  assetName: string
  archiveType: 'tar.gz' | 'zip'
  sha256: string
  approxSizeBytes: number
  binaryName: string
}

export interface CuaDriverManifest {
  version: string
  assetName: string
  sha256: string
  binaryName: string
  installedAt: string
}

/**
 * 各平台锁定版本的官方精简二进制包与 SHA-256（来自 release checksums.txt）
 */
const ASSET_SPECS: Record<string, CuaAssetSpec> = {
  'darwin-arm64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal-binary.tar.gz`,
    archiveType: 'tar.gz',
    sha256: '5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9',
    approxSizeBytes: 45_100_000,
    binaryName: 'cua-driver',
  },
  'darwin-x64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal-binary.tar.gz`,
    archiveType: 'tar.gz',
    sha256: '5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9',
    approxSizeBytes: 45_100_000,
    binaryName: 'cua-driver',
  },
  'win32-x64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
    archiveType: 'zip',
    sha256: '6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3',
    approxSizeBytes: 33_300_000,
    binaryName: 'cua-driver.exe',
  },
  'win32-arm64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64-binary.zip`,
    archiveType: 'zip',
    sha256: '61699be20963de8b535d60717da7c5205e416656da2d4e112dd13ccf46590190',
    approxSizeBytes: 31_000_000,
    binaryName: 'cua-driver.exe',
  },
  'linux-x64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64-binary.tar.gz`,
    archiveType: 'tar.gz',
    sha256: 'dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e',
    approxSizeBytes: 31_000_000,
    binaryName: 'cua-driver',
  },
  'linux-arm64': {
    assetName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64-binary.tar.gz`,
    archiveType: 'tar.gz',
    sha256: '78fb9aa5808d9957a5d2fa1f6d65bd490ca1a724806760a71d38c51afd26d680',
    approxSizeBytes: 28_900_000,
    binaryName: 'cua-driver',
  },
}

export function resolveAssetSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): CuaAssetSpec | null {
  return ASSET_SPECS[`${platform}-${arch}`] ?? null
}

export function getAssetDownloadUrl(spec: CuaAssetSpec): string {
  return `${GITHUB_RELEASE_BASE}/${spec.assetName}`
}

export interface CuaDownloadCandidate {
  source: 'oss' | 'github'
  url: string
}

/**
 * 按优先级返回下载源列表：优先国内 OSS 镜像（未上传或被删时自动静默回退 GitHub 官方源）。
 * 注意：UI「离线下载地址」仍仅展示 getAssetDownloadUrl 的 GitHub 链接，不对外暴露 OSS 链接。
 */
export function getAssetDownloadCandidates(spec: CuaAssetSpec): CuaDownloadCandidate[] {
  const candidates: CuaDownloadCandidate[] = []
  const ossUrl = cuaDriverOssUrl(CUA_DRIVER_VERSION, spec.assetName)
  if (ossUrl) {
    candidates.push({ source: 'oss', url: ossUrl })
  }
  candidates.push({ source: 'github', url: getAssetDownloadUrl(spec) })
  return candidates
}

export function getCuaInstallRoot(userDataDir?: string): string {
  const base = userDataDir ?? app.getPath('userData')
  return path.join(base, 'tools', 'cua-driver', CUA_DRIVER_VERSION)
}

function readManifest(root: string): CuaDriverManifest | null {
  const manifestPath = path.join(root, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CuaDriverManifest
    if (!parsed || typeof parsed !== 'object' || !parsed.version || !parsed.binaryName) return null
    return parsed
  } catch {
    return null
  }
}

function writeManifest(root: string, manifest: CuaDriverManifest): void {
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

export function resolveInstalledBinaryPath(userDataDir?: string): string | null {
  const spec = resolveAssetSpec()
  if (!spec) return null
  const root = getCuaInstallRoot(userDataDir)
  const manifest = readManifest(root)
  const binName = manifest?.binaryName || spec.binaryName
  const binPath = path.join(root, binName)
  if (!fs.existsSync(binPath)) return null
  try {
    const stat = fs.statSync(binPath)
    if (!stat.isFile() || stat.size <= 0) return null
  } catch {
    return null
  }
  return binPath
}

export function getCuaDriverStatus(userDataDir?: string): CuaDriverStatus {
  const spec = resolveAssetSpec()
  const installRoot = getCuaInstallRoot(userDataDir)
  if (!spec) {
    return {
      supported: false,
      unsupportedReason: `当前系统架构（${process.platform}/${process.arch}）暂不支持内置操作电脑驱动`,
      installed: false,
      installedVersion: null,
      recommendedVersion: CUA_DRIVER_VERSION,
      approxSizeBytes: 0,
      installRoot,
      downloadUrl: null,
      assetName: null,
    }
  }

  const binPath = resolveInstalledBinaryPath(userDataDir)
  const manifest = binPath ? readManifest(installRoot) : null
  return {
    supported: true,
    installed: Boolean(binPath),
    installedVersion: binPath ? (manifest?.version ?? CUA_DRIVER_VERSION) : null,
    recommendedVersion: CUA_DRIVER_VERSION,
    approxSizeBytes: spec.approxSizeBytes,
    installRoot,
    downloadUrl: getAssetDownloadUrl(spec),
    assetName: spec.assetName,
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

function broadcastProgress(progress: CuaInstallProgress): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('cua:install-progress', progress)
    }
  }
}

function createDownloadProgressReporter(approxBytes: number): (downloaded: number, total: number) => void {
  const startedAt = Date.now()
  let lastEmitAt = 0
  let lastSampleAt = startedAt
  let lastSampleBytes = 0
  let smoothedBps = 0

  return (downloaded: number, total: number) => {
    const now = Date.now()
    const dt = now - lastSampleAt
    if (dt >= 250 && downloaded >= lastSampleBytes) {
      const instant = ((downloaded - lastSampleBytes) / dt) * 1000
      smoothedBps = smoothedBps > 0 ? smoothedBps * 0.7 + instant * 0.3 : instant
      lastSampleAt = now
      lastSampleBytes = downloaded
    }
    const elapsed = Math.max(1, now - startedAt)
    const avgBps = (downloaded / elapsed) * 1000
    const speed = smoothedBps > 1024 ? smoothedBps : avgBps
    const effectiveTotal = total > 0 ? total : approxBytes
    const isDone = effectiveTotal > 0 && downloaded >= effectiveTotal
    if (!isDone && now - lastEmitAt < 200) return
    lastEmitAt = now

    const remaining = Math.max(0, effectiveTotal - downloaded)
    const etaSeconds = speed > 1024 && remaining > 0 ? Math.max(1, Math.ceil(remaining / speed)) : undefined
    const percent = effectiveTotal > 0 ? Math.min(80, Math.floor((downloaded / effectiveTotal) * 80)) : 10
    broadcastProgress({
      phase: 'download',
      percent,
      downloaded,
      total: effectiveTotal,
      bytesPerSecond: Math.round(speed),
      etaSeconds,
      message: '正在下载操作电脑驱动…',
    })
  }
}

function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (downloaded: number, total: number) => void,
  options?: { maxRedirects?: number; headers?: Record<string, string>; responseTimeoutMs?: number }
): Promise<void> {
  const maxRedirects = options?.maxRedirects ?? 10
  const responseTimeoutMs = options?.responseTimeoutMs ?? 15_000
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) {
      reject(new Error('下载重定向次数过多'))
      return
    }
    const proto = url.startsWith('https') ? https : http
    const reqHeaders: Record<string, string> = {
      'User-Agent': 'SailFish-CUA/1.0',
      ...(options?.headers ?? {}),
    }
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }

    const req = proto.get(url, { headers: reqHeaders, timeout: 600_000 }, (res) => {
      clearTimeout(headerTimer)
      if ([301, 302, 303, 307, 308].includes(res.statusCode || 0)) {
        const loc = res.headers.location
        if (!loc) {
          fail(new Error(`重定向缺少目标地址: HTTP ${res.statusCode}`))
          return
        }
        const next = loc.startsWith('http') ? loc : new URL(loc, url).href
        res.resume()
        downloadFile(next, destPath, onProgress, { ...options, maxRedirects: maxRedirects - 1 })
          .then(resolve)
          .catch(reject)
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        fail(new Error(`下载失败: HTTP ${res.statusCode}`))
        return
      }
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0
      let downloaded = 0
      fs.mkdirSync(path.dirname(destPath), { recursive: true })
      const file = fs.createWriteStream(destPath)
      res.on('data', (chunk: Buffer) => {
        downloaded += chunk.length
        onProgress?.(downloaded, total)
      })
      res.pipe(file)
      file.on('finish', () => {
        file.close(() => {
          if (total > 0 && downloaded !== total) {
            fs.unlink(destPath, () => {})
            fail(new Error(`下载不完整（${downloaded}/${total} 字节）`))
            return
          }
          if (!settled) {
            settled = true
            resolve()
          }
        })
      })
      file.on('error', (err) => {
        fs.unlink(destPath, () => {})
        fail(err)
      })
    })
    const headerTimer = setTimeout(() => {
      req.destroy()
      fail(new Error('连接下载源超时'))
    }, responseTimeoutMs)
    req.on('error', (err) => {
      clearTimeout(headerTimer)
      fail(err)
    })
    req.on('timeout', () => {
      clearTimeout(headerTimer)
      req.destroy()
      fail(new Error('下载超时，请检查网络或改用本地导入'))
    })
  })
}

async function extractArchive(archivePath: string, archiveType: 'tar.gz' | 'zip', destDir: string): Promise<void> {
  if (archiveType === 'zip') {
    extractZipFile(archivePath, destDir)
    return
  }
  await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir], { timeout: 120_000 })
}

function findBinaryDir(stagingDir: string, binaryName: string): string | null {
  if (fs.existsSync(path.join(stagingDir, binaryName))) return stagingDir
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nested = path.join(stagingDir, entry.name)
      if (fs.existsSync(path.join(nested, binaryName))) return nested
    }
  }
  return null
}

/**
 * 校验并安装一个本地压缩包（供在线下载完成后和用户手动导入共用）
 */
export async function installFromArchive(
  archivePath: string,
  options?: { userDataDir?: string; skipProgress?: boolean }
): Promise<CuaDriverStatus> {
  const spec = resolveAssetSpec()
  if (!spec) {
    throw new Error(`当前系统架构（${process.platform}/${process.arch}）暂不支持内置操作电脑驱动`)
  }
  if (!fs.existsSync(archivePath)) {
    throw new Error('找不到驱动压缩包文件')
  }

  const emit = (p: CuaInstallProgress) => {
    if (!options?.skipProgress) broadcastProgress(p)
  }

  emit({ phase: 'verify', percent: 84, message: '正在校验驱动完整性…' })
  const actualSha = await computeFileSha256(archivePath)
  if (actualSha.toLowerCase() !== spec.sha256.toLowerCase()) {
    throw new Error(`驱动校验失败（SHA-256 不匹配，请确认下载的是 ${spec.assetName}）`)
  }

  const staging = path.join(os.tmpdir(), `sailfish-cua-driver-${Date.now()}`)
  const installRoot = getCuaInstallRoot(options?.userDataDir)
  try {
    fs.mkdirSync(staging, { recursive: true })
    emit({ phase: 'extract', percent: 90, message: '正在解压驱动组件…' })
    await extractArchive(archivePath, spec.archiveType, staging)

    const contentDir = findBinaryDir(staging, spec.binaryName)
    if (!contentDir) {
      throw new Error(`驱动包内未找到可执行文件 ${spec.binaryName}`)
    }

    if (fs.existsSync(installRoot)) {
      fs.rmSync(installRoot, { recursive: true, force: true })
    }
    fs.mkdirSync(path.dirname(installRoot), { recursive: true })
    fs.cpSync(contentDir, installRoot, { recursive: true })

    if (process.platform !== 'win32') {
      const binPath = path.join(installRoot, spec.binaryName)
      fs.chmodSync(binPath, 0o755)
    }

    writeManifest(installRoot, {
      version: CUA_DRIVER_VERSION,
      assetName: spec.assetName,
      sha256: spec.sha256,
      binaryName: spec.binaryName,
      installedAt: new Date().toISOString(),
    })

    emit({ phase: 'done', percent: 100, message: '驱动安装完成' })
    log.info(`Installed cua-driver ${CUA_DRIVER_VERSION} at ${installRoot}`)
    return getCuaDriverStatus(options?.userDataDir)
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

let installLock: Promise<CuaDriverStatus> | null = null

export async function installCuaDriver(): Promise<CuaDriverStatus> {
  if (installLock) return installLock

  installLock = (async () => {
    const spec = resolveAssetSpec()
    if (!spec) {
      throw new Error(`当前系统架构（${process.platform}/${process.arch}）暂不支持内置操作电脑驱动`)
    }
    const candidates = getAssetDownloadCandidates(spec)
    const tmpArchive = path.join(os.tmpdir(), `sailfish-cua-${Date.now()}-${spec.assetName}`)
    try {
      broadcastProgress({
        phase: 'download',
        percent: 2,
        downloaded: 0,
        total: spec.approxSizeBytes,
        message: '正在连接下载源…',
      })
      let lastErr: unknown = null
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]
        const isLast = i === candidates.length - 1
        const headers: Record<string, string> = {}
        if (candidate.source === 'oss' && oemResolved.links.website) {
          headers.Referer = `${oemResolved.links.website.replace(/\/+$/, '')}/`
        }
        try {
          if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive)
          const reporter = createDownloadProgressReporter(spec.approxSizeBytes)
          await downloadFile(candidate.url, tmpArchive, reporter, {
            headers,
            // OSS 作为加速源时快速失败切回 GitHub；GitHub 作为兜底源给更宽松的首包等待
            responseTimeoutMs: candidate.source === 'oss' ? 8_000 : 20_000,
          })
          lastErr = null
          log.info(`Downloaded cua-driver from ${candidate.source}`)
          break
        } catch (err) {
          lastErr = err
          const msg = err instanceof Error ? err.message : String(err)
          if (!isLast) {
            log.info(`Download from ${candidate.source} unavailable (${msg}), falling back to ${candidates[i + 1].source}`)
          }
        }
      }
      if (lastErr) throw lastErr
      return await installFromArchive(tmpArchive)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      broadcastProgress({ phase: 'error', percent: 0, message })
      throw err
    } finally {
      try {
        if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive)
      } catch {
        // ignore
      }
    }
  })()

  try {
    return await installLock
  } finally {
    installLock = null
  }
}

export function uninstallCuaDriver(userDataDir?: string): CuaDriverStatus {
  const base = userDataDir ?? app.getPath('userData')
  const toolsRoot = path.join(base, 'tools', 'cua-driver')
  if (fs.existsSync(toolsRoot)) {
    fs.rmSync(toolsRoot, { recursive: true, force: true })
    log.info(`Uninstalled cua-driver from ${toolsRoot}`)
  }
  return getCuaDriverStatus(userDataDir)
}
