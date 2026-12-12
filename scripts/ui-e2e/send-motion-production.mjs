/** 本机生产形态的发送动画回归；临时打包、隔离资料、不安装、不发布、不抢前台。 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO } from './launch.mjs'

if (process.platform !== 'darwin') throw new Error('此生产包性能对照目前仅支持 macOS')
const require = createRequire(import.meta.url)
const keep = process.argv.includes('--keep')
const rounds = Number(process.env.E2E_COLD_STARTS || 3)
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('E2E_COLD_STARTS 必须为 1 到 20')
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-send-motion-'))

function run(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: REPO, env: { ...process.env, ...env }, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${path.basename(file)} 退出：${signal || code}`)))
  })
}

try {
  // 只用已安装的工具和 Electron；不经过发布、签名或安装流程。
  await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build'])
  const config = { ...require('../../build/electron-builder.config.cjs') }
  config.files.push('scripts/ui-e2e/production-entry.cjs', 'scripts/ui-e2e/isolate-data.cjs',
    'scripts/ui-e2e/no-focus.cjs', 'scripts/ui-e2e/render-comparison.cjs')
  config.extraMetadata = { ...config.extraMetadata, main: 'scripts/ui-e2e/production-entry.cjs' }
  config.directories = { ...config.directories, output: path.join(output, 'package') }
  config.electronDist = path.join(REPO, 'node_modules/electron/dist')
  config.mac = { ...config.mac, identity: null }
  const configPath = path.join(output, 'builder.cjs')
  // 保留原配置里的 beforeBuild 等函数钩子，不能通过 JSON 丢弃它们。
  fs.writeFileSync(configPath, `const base = require(${JSON.stringify(path.join(REPO, 'build/electron-builder.config.cjs'))});\nmodule.exports = { ...base, ...${JSON.stringify({ files: config.files, extraMetadata: config.extraMetadata, directories: config.directories, electronDist: config.electronDist, mac: config.mac })} };\n`)
  await run(process.execPath, ['node_modules/electron-builder/cli.js', '--dir', '--mac', `--${process.arch}`,
    '--config', configPath, '--publish', 'never'], { CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
  const executable = path.join(output, 'package', process.arch === 'arm64' ? 'mac-arm64' : 'mac',
    `${config.productName}.app`, 'Contents/MacOS', config.productName)
  const summary = []
  for (let round = 0; round < rounds; round++) {
    const report = path.join(output, `cold-${round + 1}.json`)
    console.log(`\n生产包冷启动 ${round + 1}/${rounds}（每次使用新的临时资料）`)
    await run(process.execPath, ['scripts/ui-e2e/question-top.mjs'], {
      E2E_EXECUTABLE: executable, E2E_PERF: '1', E2E_ANIMATION: '1', E2E_PERF_OUT: report,
    })
    summary.push(JSON.parse(fs.readFileSync(report, 'utf8')))
  }
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log('\n冷启动 / 轮次 / 首帧进度 / 最大帧间隔 / 超过25ms次数')
  summary.forEach((samples, cold) => samples.forEach((s, turn) => console.log(
    `${cold + 1} / ${turn + 1} / ${s.firstFrameElapsed?.toFixed(1)}ms / ${s.maxGap.toFixed(1)}ms / ${s.over25ms}`)))
  console.log('帧间隔用于定位调度异常，不能替代可见屏幕的流畅度验收。功能检查失败会返回非零状态。')
} finally {
  if (keep) console.log(`测试包与报告保留：${output}`)
  else fs.rmSync(output, { recursive: true, force: true })
}
