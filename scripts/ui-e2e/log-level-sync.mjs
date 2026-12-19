/**
 * 日志级别修复回归：隔离 Electron 窗口，验证 IPC 即时生效 + 诊断页 AppSelect UI。
 * 用法：先 vite build，再 node scripts/ui-e2e/log-level-sync.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { launchApp } from './launch.mjs'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-log-level-e2e-'))

function todayFile(logDir) {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return path.join(logDir, `${y}-${m}-${d}.log`)
}

function readLog(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''
}

function check(label, pass) {
  assert.ok(pass, label)
  console.log(`OK ${label}`)
}

async function waitForMainWindow(app) {
  for (let i = 0; i < 60; i++) {
    for (const p of app.windows()) {
      const url = p.url()
      if (url && !url.includes('about:blank')) return p
    }
    await new Promise(r => setTimeout(r, 250))
  }
  return app.firstWindow()
}

async function emitAll(app, marker) {
  await app.evaluate(({ ipcMain }, m) => {
    for (const level of ['debug', 'info', 'warn', 'error']) {
      ipcMain.emit('__ELECTRON_LOG__', {}, {
        date: new Date().toISOString(),
        data: [`${m}:${level}`],
        level,
        scope: 'E2ECheck',
      })
    }
  }, marker)
  await new Promise(r => setTimeout(r, 300))
}

async function emitInfo(app, marker) {
  await app.evaluate(({ ipcMain }, m) => {
    ipcMain.emit('__ELECTRON_LOG__', {}, {
      date: new Date().toISOString(),
      data: [`${m}:info`],
      level: 'info',
      scope: 'E2EUICheck',
    })
  }, marker)
  await new Promise(r => setTimeout(r, 300))
}

async function openDiagnosticsSettings(app, page) {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed())
    if (win) win.webContents.send('calendarWindow:openSettings', { tab: 'diagnostics' })
  })
  await page.waitForFunction(() => document.body.innerText.includes('日志级别'), undefined, { timeout: 15000 })
}

async function dismissBlockingOverlays(page) {
  await page.evaluate(async () => {
    try {
      const notice = await window.electronAPI.config.getRecoveryNotice()
      if (notice) await window.electronAPI.config.dismissRecoveryNotice()
    } catch {
      // ignore
    }
  })
  for (let attempt = 0; attempt < 10; attempt++) {
    const visible = await page.locator('.confirm-overlay').isVisible().catch(() => false)
    if (!visible) return
    const confirmBtn = page.locator('.confirm-dialog .btn-primary').first()
    if (await confirmBtn.count() > 0) {
      await confirmBtn.click({ timeout: 3000 })
    } else {
      await page.keyboard.press('Escape')
    }
    await new Promise(r => setTimeout(r, 400))
  }
}

async function pickLogLevelOption(page, label) {
  await dismissBlockingOverlays(page)
  const trigger = page.locator('.settings-modal .sf-row').filter({ hasText: '日志级别' }).locator('.app-select-trigger').first()
  await trigger.click({ timeout: 10000 })
  await page.locator('.app-select-option').filter({ hasText: new RegExp(`^${label}$`) }).click({ timeout: 5000 })
  await new Promise(r => setTimeout(r, 500))
}

fs.writeFileSync(
  path.join(dataDir, 'qiyu-terminal-config.json'),
  JSON.stringify({
    setupCompleted: true,
    agentOnboardingCompleted: true,
    agentOnboardingShown: true,
    agentAwakened: false,
    language: 'zh-CN',
    logLevel: 'warn',
  }),
  'utf-8'
)

let app
try {
  app = await launchApp(dataDir)
  const page = await waitForMainWindow(app)
  await page.waitForFunction(() => Boolean(window.electronAPI?.config?.getLogDir), undefined, { timeout: 20000 })
  await new Promise(r => setTimeout(r, 500))

  const logDir = await page.evaluate(() => window.electronAPI.config.getLogDir())
  const logFile = todayFile(logDir)
  check('日志目录落在隔离 userData', logDir === path.join(dataDir, 'logs'))

  const initialContent = readLog(logFile)
  check('默认 warn 启动写入 App Started 分界行', initialContent.includes('========== App Started |'))
  const nonMarkerInfo = initialContent.split('\n').filter(l => l.includes('[info]') && !l.includes('========== App Started |'))
  check('默认 warn 不写普通 info', nonMarkerInfo.length === 0)

  await emitAll(app, 'M_WARN_INIT')
  let content = readLog(logFile)
  check('warn 过滤 debug/info', !content.includes('M_WARN_INIT:debug') && !content.includes('M_WARN_INIT:info'))
  check('warn 写入 warn/error', content.includes('M_WARN_INIT:warn') && content.includes('M_WARN_INIT:error'))

  for (const [level, shouldHave, shouldNotHave] of [
    ['info', ['info', 'warn', 'error'], ['debug']],
    ['debug', ['debug', 'info', 'warn', 'error'], []],
    ['error', ['error'], ['debug', 'info', 'warn']],
    ['silent', [], ['debug', 'info', 'warn', 'error']],
  ]) {
    const marker = `M_${level.toUpperCase()}`
    await page.evaluate(lv => window.electronAPI.config.setLogLevel(lv), level)
    const got = await page.evaluate(() => window.electronAPI.config.getLogLevel())
    check(`setLogLevel IPC 立即返回 ${level}`, got === level)
    await emitAll(app, marker)
    content = readLog(logFile)
    for (const lv of shouldHave) check(`${level} 写入 ${lv}`, content.includes(`${marker}:${lv}`))
    for (const lv of shouldNotHave) check(`${level} 过滤 ${lv}`, !content.includes(`${marker}:${lv}`))
  }

  await page.evaluate(() => window.electronAPI.config.set('logLevel', 'info'))
  await emitAll(app, 'M_GENERIC_INFO')
  content = readLog(logFile)
  check('config.set(logLevel) 即时切到 info', content.includes('M_GENERIC_INFO:info') && !content.includes('M_GENERIC_INFO:debug'))

  await page.evaluate(() => window.electronAPI.config.setLogLevel('warn'))
  await page.evaluate(() => window.electronAPI.config.set('logLevel', 'bogus'))
  const afterBogus = await page.evaluate(() => window.electronAPI.config.getLogLevel())
  check('非法级别被忽略', afterBogus === 'warn')

  await dismissBlockingOverlays(page)
  // UI：诊断页 AppSelect
  await openDiagnosticsSettings(app, page)
  await dismissBlockingOverlays(page)
  check('诊断页展示日志级别行', await page.evaluate(() => document.body.innerText.includes('日志级别')))

  await emitInfo(app, 'M_UI_INIT_WARN')
  check('UI 初始 warn 过滤 info', !readLog(logFile).includes('M_UI_INIT_WARN:info'))

  await pickLogLevelOption(page, 'Debug')
  const lvDebug = await page.evaluate(() => window.electronAPI.config.getLogLevel())
  check('UI 选 Debug 后后端为 debug', lvDebug === 'debug')
  await emitInfo(app, 'M_UI_DEBUG')
  check('UI Debug 后 info 写入文件', readLog(logFile).includes('M_UI_DEBUG:info'))

  await pickLogLevelOption(page, 'Silent')
  const lvSilent = await page.evaluate(() => window.electronAPI.config.getLogLevel())
  check('UI 选 Silent 后后端为 silent', lvSilent === 'silent')
  await emitInfo(app, 'M_UI_SILENT')
  check('UI Silent 后 info 不落盘', !readLog(logFile).includes('M_UI_SILENT:info'))

  const savedCfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'qiyu-terminal-config.json'), 'utf-8'))
  check('配置落盘 logLevel=silent', savedCfg.logLevel === 'silent')

  // 重启后 silent 保持
  await app.close()
  app = undefined
  const sizeBefore = readLog(logFile).length
  app = await launchApp(dataDir)
  const page2 = await waitForMainWindow(app)
  await page2.waitForFunction(() => Boolean(window.electronAPI?.config?.getLogDir), undefined, { timeout: 20000 })
  let persistedLevel = 'unknown'
  for (let i = 0; i < 40; i++) {
    persistedLevel = await page2.evaluate(() => window.electronAPI.config.getLogLevel())
    if (persistedLevel === 'silent') break
    await new Promise(r => setTimeout(r, 250))
  }
  check('重启后持久化 silent', persistedLevel === 'silent')
  await emitInfo(app, 'M_SILENT_RESTART')
  check('silent 重启后日志不增长', readLog(logFile).length === sizeBefore)

  console.log('\nlog-level-sync e2e: ALL PASSED')
} finally {
  if (app) {
    try { await app.close() } catch {}
  }
  fs.rmSync(dataDir, { recursive: true, force: true })
}