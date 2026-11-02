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
fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({ version: 1, preciseSince: Date.now() - 1000, historical: stats }))
const now = new Date()
const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
fs.writeFileSync(path.join(dir, `${date}.jsonl`), JSON.stringify({ id: 'fixture', timestamp: Date.now(), usage: { ...stats, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cache_hit_tokens: 80 } }) + '\n')
// 模拟已有基线、尚无新请求时升级：恢复昨日和今日的实际 API 日志。
const logs = path.join(dataDir, 'logs')
fs.mkdirSync(logs)
const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1)
const yesterdayDate = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`
const before = new Date(now.getTime() - 2000)
const time = [before.getHours(), before.getMinutes(), before.getSeconds()].map(n => String(n).padStart(2, '0')).join(':') + '.000'
const log = t => `[${t}] [info]  (AI) Request done: model=fixture, tokens=100+10=110, cache=80/20(80%hit)\n`
fs.writeFileSync(path.join(logs, `${yesterdayDate}.log`), log('12:00:00.000'))
fs.writeFileSync(path.join(logs, `${date}.log`), log(time))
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
  assert.deepEqual(await page.locator('.token-period-value').allTextContents(), ['220', '330', '330', '330'])
  assert.ok((await page.locator('.settings-modal').textContent()).includes('恢复 2 天历史明细'))
  await page.locator('.token-daily-toggle').click()
  await page.locator('.token-daily-table').waitFor()
  assert.ok((await page.locator('.token-daily-table thead').textContent()).includes('请求数'))
  assert.equal((await page.locator('.token-daily-table tbody tr').first().locator('td').last().textContent()).trim(), '2')
  assert.equal(await page.locator('.token-period-detail .token-cache').first().textContent(), 'Cache 80%')
  await page.waitForFunction(() => {
    const wrapper = document.querySelector('.token-daily-table-wrap')
    const table = document.querySelector('.token-daily-table')
    return wrapper && table && Number(getComputedStyle(wrapper).opacity) > 0.99 && wrapper.getBoundingClientRect().height >= table.getBoundingClientRect().height
  })
  if (process.env.E2E_SHOT) await page.locator('.settings-modal').screenshot({ path: process.env.E2E_SHOT })
  console.log('PASS：四时段卡片、历史基线提示、每日请求数与缓存命中率；正式数据未触及')
} finally {
  await app.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}
