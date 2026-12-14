import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
}))

import {
  CUA_DRIVER_VERSION,
  resolveAssetSpec,
  getAssetDownloadUrl,
  getAssetDownloadCandidates,
  computeFileSha256,
  getCuaDriverStatus,
  installFromArchive,
  uninstallCuaDriver,
} from '../pack'

describe('cua driver pack', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-cua-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('resolves asset specs for supported platforms and returns null for unsupported ones', () => {
    const macArm = resolveAssetSpec('darwin', 'arm64')
    const macX64 = resolveAssetSpec('darwin', 'x64')
    expect(macArm?.assetName).toContain('darwin-universal-binary.tar.gz')
    expect(macX64?.sha256).toBe(macArm?.sha256)

    const winX64 = resolveAssetSpec('win32', 'x64')
    expect(winX64?.archiveType).toBe('zip')
    expect(winX64?.binaryName).toBe('cua-driver.exe')
    expect(getAssetDownloadUrl(winX64!)).toContain(`cua-driver-rs-v${CUA_DRIVER_VERSION}`)
    expect(getAssetDownloadUrl(winX64!)).toContain('github.com/trycua/cua')

    const candidates = getAssetDownloadCandidates(winX64!)
    expect(candidates.map(c => c.source)).toEqual(['oss', 'github'])
    expect(candidates[0].url).toContain(`/optional/cua-driver/${CUA_DRIVER_VERSION}/${winX64!.assetName}`)
    expect(candidates[1].url).toBe(getAssetDownloadUrl(winX64!))

    expect(resolveAssetSpec('freebsd' as NodeJS.Platform, 'x64')).toBeNull()
  })

  it('computes accurate sha256 digest', async () => {
    const sample = path.join(tmpDir, 'sample.txt')
    fs.writeFileSync(sample, 'hello-sailfish', 'utf8')
    const sha = await computeFileSha256(sample)
    expect(sha).toMatch(/^[a-f0-9]{64}$/)
  })

  it('rejects archives whose sha256 does not match the pinned manifest', async () => {
    const fakeArchive = path.join(tmpDir, 'fake.tar.gz')
    fs.writeFileSync(fakeArchive, 'tampered-content', 'utf8')
    await expect(
      installFromArchive(fakeArchive, { userDataDir: tmpDir, skipProgress: true })
    ).rejects.toThrow(/SHA-256/)
  })

  it('reports not installed before install and cleans up on uninstall', () => {
    const before = getCuaDriverStatus(tmpDir)
    expect(before.installed).toBe(false)
    expect(before.recommendedVersion).toBe(CUA_DRIVER_VERSION)

    // 模拟已安装文件结构
    const installRoot = before.installRoot
    fs.mkdirSync(installRoot, { recursive: true })
    const spec = resolveAssetSpec()!
    fs.writeFileSync(path.join(installRoot, spec.binaryName), 'binary-stub')
    fs.writeFileSync(
      path.join(installRoot, 'manifest.json'),
      JSON.stringify({
        version: CUA_DRIVER_VERSION,
        assetName: spec.assetName,
        sha256: spec.sha256,
        binaryName: spec.binaryName,
        installedAt: new Date().toISOString(),
      })
    )

    const installed = getCuaDriverStatus(tmpDir)
    expect(installed.installed).toBe(true)
    expect(installed.installedVersion).toBe(CUA_DRIVER_VERSION)

    const afterUninstall = uninstallCuaDriver(tmpDir)
    expect(afterUninstall.installed).toBe(false)
  })
})
