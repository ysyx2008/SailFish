#!/usr/bin/env node
/**
 * 下载 OfficeCLI（Word 原位精确编辑 / 修订 / 批注引擎）到 resources/officecli/<os>-<arch>/
 * 目录名与 electron-builder 的 ${os}-${arch} 宏一致，打包时按目标架构取对应那份。
 *
 * 用法：
 *   node scripts/download-officecli.js            # 按本机平台取打包要用的几份（mac 同时取 x64 + arm64）
 *   node scripts/download-officecli.js --all      # 全部支持的平台
 *   node scripts/download-officecli.js mac-arm64  # 指定平台
 */

const https = require('https')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const VERSION = 'v1.0.165'
const OUT_ROOT = path.join(__dirname, '..', 'resources', 'officecli')

const TARGETS = {
  'mac-x64': 'officecli-mac-x64',
  'mac-arm64': 'officecli-mac-arm64',
  'win-x64': 'officecli-win-x64.exe',
  'win-arm64': 'officecli-win-arm64.exe',
  'linux-x64': 'officecli-linux-x64',
  'linux-arm64': 'officecli-linux-arm64',
}

function defaultTargets() {
  if (process.platform === 'darwin') return ['mac-x64', 'mac-arm64']
  if (process.platform === 'win32') return [process.arch === 'arm64' ? 'win-arm64' : 'win-x64']
  return [`linux-${process.arch}`]
}

function pickTargets(argv) {
  if (argv.includes('--all')) return Object.keys(TARGETS)
  const named = argv.filter(a => !a.startsWith('--'))
  const targets = named.length > 0 ? named : defaultTargets()
  for (const t of targets) {
    if (!TARGETS[t]) {
      console.error(`[download-officecli] 不支持的目标 ${t}，可选：${Object.keys(TARGETS).join(', ')}`)
      process.exit(1)
    }
  }
  return targets
}

function fetchBuffer(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'SailFish-Build' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (maxRedirects <= 0) return reject(new Error('Too many redirects'))
        return resolve(fetchBuffer(res.headers.location, maxRedirects - 1))
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} ${url}`))
      }
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    }).on('error', reject)
  })
}

function parseSha256Sums(text) {
  const map = new Map()
  for (const rawLine of text.toString('utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/)
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase())
    }
  }
  return map
}

let cachedSumsPromise = null
function getSha256Sums() {
  if (!cachedSumsPromise) {
    const url = `https://github.com/iOfficeAI/OfficeCLI/releases/download/${VERSION}/SHA256SUMS`
    cachedSumsPromise = fetchBuffer(url).then(parseSha256Sums)
  }
  return cachedSumsPromise
}

async function downloadTarget(target) {
  const assetName = TARGETS[target]
  const isWin = target.startsWith('win-')
  const binName = isWin ? 'officecli.exe' : 'officecli'
  const outDir = path.join(OUT_ROOT, target)
  const outPath = path.join(outDir, binName)
  const versionFile = path.join(outDir, 'VERSION')

  if (
    fs.existsSync(outPath) &&
    fs.existsSync(versionFile) &&
    fs.readFileSync(versionFile, 'utf8').trim() === VERSION
  ) {
    console.log(`[download-officecli] ${target} 已是 ${VERSION}，跳过`)
    return
  }

  const url = `https://github.com/iOfficeAI/OfficeCLI/releases/download/${VERSION}/${assetName}`
  console.log(`[download-officecli] ${target} ← ${url}`)

  const [binary, sums] = await Promise.all([fetchBuffer(url), getSha256Sums()])
  const expected = sums.get(assetName)
  if (!expected) {
    throw new Error(`${target} 在 SHA256SUMS 中找不到 ${assetName}`)
  }
  const actual = crypto.createHash('sha256').update(binary).digest('hex')
  if (expected !== actual) {
    throw new Error(`${target} 校验失败：期望 ${expected}，实际 ${actual}`)
  }

  fs.mkdirSync(outDir, { recursive: true })
  const tmpPath = `${outPath}.tmp.${process.pid}`
  fs.writeFileSync(tmpPath, binary)
  if (!isWin) fs.chmodSync(tmpPath, 0o755)
  fs.renameSync(tmpPath, outPath)
  fs.writeFileSync(versionFile, `${VERSION}\n`)
  console.log(`[download-officecli] ${target} 完成（${(binary.length / 1024 / 1024).toFixed(1)} MB）`)
}

async function main() {
  const targets = pickTargets(process.argv.slice(2))
  for (const target of targets) {
    await downloadTarget(target)
  }
}

main().catch(err => {
  console.error(`[download-officecli] 失败：${err.message}`)
  process.exit(1)
})
