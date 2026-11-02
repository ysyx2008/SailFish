/** 数据管理真实渲染验证：仅临时数据，不请求模型，不抢前台。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { launchApp } from './launch.mjs'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-token-ui-'))
fs.writeFileSync(path.join(dataDir, 'qiyu-terminal-config.json'), JSON.stringify({ setupCompleted: true, agentOnboardingCompleted: true, agentOnboardingShown: true, language: 'zh-CN', aiProfiles: [{ id: 'fixture', name: 'fixture', apiUrl: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'fixture' }], activeAiProfile: 'fixture' }))
const dir = path.join(dataDir, 'token-usage')
fs.mkdirSync(dir)
const stats = { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220, cache_hit_tokens: 160, cache_miss_tokens: 40, requestCount: 0 }
fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({ version: 1, preciseSince: Date.now(), historical: stats }))
const now = new Date()
const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
fs.writeFileSync(path.join(dir, `${date}.jsonl`), JSON.stringify({ id: 'fixture', timestamp: Date.now(), usage: { ...stats, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cache_hit_tokens: 80 } }) + '\n')
const app = await launchApp(dataDir)
try {
  const page = await app.firstWindow()
  await page.waitForFunction(() => !!document.querySelector('#app')?.__vue_app__)
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), dataDir)
  await page.waitForFunction(() => !!window.electronAPI?.menu)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:command', { command: 'openSettings', args: [] }))
  await page.locator('.settings-nav').waitFor({ timeout: 10000 })
  await page.locator('.settings-nav .nav-item').filter({ hasText: '数据管理' }).click()
  await page.locator('.token-period-value').first().waitFor({ timeout: 10000 })
  assert.deepEqual(await page.locator('.token-period-value').allTextContents(), ['110', '110', '110', '330'])
  assert.ok((await page.locator('.settings-modal').textContent()).includes('历史汇总 220'))
  await page.locator('.token-daily-toggle').click()
  await page.locator('.token-daily-table').waitFor()
  assert.ok((await page.locator('.token-daily-table thead').textContent()).includes('请求数'))
  assert.equal((await page.locator('.token-daily-table tbody tr td').last().textContent()).trim(), '1')
  assert.equal(await page.locator('.token-period-detail .token-cache').first().textContent(), 'Cache 80%')
  await page.waitForFunction(() => document.querySelector('.token-daily-table')?.getBoundingClientRect().height > 30)
  if (process.env.E2E_SHOT) await page.locator('.settings-modal').screenshot({ path: process.env.E2E_SHOT })
  console.log('PASS：四时段卡片、历史基线提示、每日请求数与缓存命中率；正式数据未触及')
} finally {
  await app.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}
