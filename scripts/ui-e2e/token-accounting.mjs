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
const stats = { prompt_tokens: 4_043_000_000, completion_tokens: 34_300_000, total_tokens: 4_077_300_000, cache_hit_tokens: 3_200_000_000, cache_miss_tokens: 843_000_000, requestCount: 0 }
fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({ version: 1, preciseSince: Date.now() - 1000, historical: stats }))
const now = new Date()
const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
fs.writeFileSync(path.join(dir, `${date}.jsonl`), JSON.stringify({ id: 'fixture', timestamp: Date.now(), usage: { ...stats, prompt_tokens: 100_000_000, completion_tokens: 18_616_000, total_tokens: 118_616_000, cache_hit_tokens: 80_000_000 } }) + '\n')
// 模拟已有基线、尚无新请求时升级：恢复昨日和今日的实际 API 日志。
const logs = path.join(dataDir, 'logs')
fs.mkdirSync(logs)
const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1)
const yesterdayDate = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`
const before = new Date(now.getTime() - 2000)
const time = [before.getHours(), before.getMinutes(), before.getSeconds()].map(n => String(n).padStart(2, '0')).join(':') + '.000'
const log = t => `[${t}] [info]  (AI) Request done: model=fixture, tokens=100000000+10000000=110000000, cache=80000000/20000000(80%hit)\n`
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
  assert.deepEqual(await page.locator('.token-period-value').allTextContents(), ['2.3亿', '3.4亿', '3.4亿', '42亿'])
  assert.ok((await page.locator('.settings-modal').textContent()).includes('恢复 2 天历史明细'))
  await page.locator('.token-daily-toggle').click()
  await page.locator('.token-daily-table').waitFor()
  assert.ok((await page.locator('.token-daily-table thead').textContent()).includes('请求数'))
  assert.equal((await page.locator('.token-daily-table tbody tr').first().locator('td').last().textContent()).trim(), '2')
  assert.equal((await page.locator('.token-period-detail .token-cache .token-detail-value').first().textContent()).trim(), '80%')
  assert.deepEqual((await page.locator('.token-period-detail').first().locator('.token-detail-row > span:first-child').allTextContents()).map(t => t.trim()), ['输入', '输出', '缓存命中'])
  await page.waitForFunction(() => {
    const wrapper = document.querySelector('.token-daily-table-wrap')
    const table = document.querySelector('.token-daily-table')
    return wrapper && table && Number(getComputedStyle(wrapper).opacity) > 0.99 && wrapper.getBoundingClientRect().height >= table.getBoundingClientRect().height
  })
  assert.equal((await page.locator('.token-daily-table tbody tr').first().locator('.total-cell').textContent()).trim(), '2.3亿')
  async function checkCardLayout() {
    const layout = await page.locator('.token-period-card').evaluateAll(cards => cards.map(card => {
      const bounds = card.getBoundingClientRect()
      const rows = [...card.querySelectorAll('.token-detail-row')].map(row => {
        const [label, value] = row.children
        const l = label.getBoundingClientRect(), v = value.getBoundingClientRect()
        const range = document.createRange(); range.selectNodeContents(value)
        return { label: label.textContent, value: value.textContent,
          oneLine: range.getClientRects().length === 1,
          separated: l.right <= v.left, inside: v.right <= bounds.right - 10 }
      })
      return { overflow: card.scrollWidth > card.clientWidth, rows }
    }))
    for (const card of layout) {
      assert.equal(card.overflow, false, '卡片不溢出')
      for (const row of card.rows) assert.ok(row.oneLine && row.separated && row.inside, JSON.stringify(row))
    }
  }
  async function checkWindowWidths() {
    for (const width of [1200, 1000, 860]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 900), width)
      await page.waitForFunction(width => innerWidth === width, width)
      await checkCardLayout()
      const columns = await page.locator('.token-period-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)
      assert.equal(columns, width <= 900 ? 2 : 4)
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1200, 900))
    await page.waitForFunction(() => innerWidth === 1200)
  }
  // 先测四列布局，再测窄窗口下的两列布局。
  await checkWindowWidths()
  if (process.env.E2E_SHOT) await page.locator('.settings-modal').screenshot({ path: process.env.E2E_SHOT.replace(/\.png$/, '-zh.png') })
  // 切换真实全局语言，已有卡片和每日明细必须立即采用英文单位。
  await page.evaluate(() => {
    const i18n = document.querySelector('#app').__vue_app__.config.globalProperties.$i18n
    i18n.locale = 'en-US'
  })
  await page.waitForFunction(() => document.querySelector('.token-period-value')?.textContent === '228.6M')
  assert.deepEqual(await page.locator('.token-period-value').allTextContents(), ['228.6M', '338.6M', '338.6M', '4.2B'])
  assert.equal((await page.locator('.token-daily-table tbody tr').first().locator('.total-cell').textContent()).trim(), '228.6M')
  await checkWindowWidths()
  assert.ok((await page.locator('.token-daily-table thead').textContent()).includes('Cache hit'))
  assert.deepEqual((await page.locator('.token-period-detail').first().locator('.token-detail-row > span:first-child').allTextContents()).map(t => t.trim()), ['Input', 'Output', 'Cache hit'])
  if (process.env.E2E_SHOT) await page.locator('.settings-modal').screenshot({ path: process.env.E2E_SHOT })
  console.log('PASS：四时段卡片、历史恢复、每日明细、中英文数量单位实时切换及三种窗口宽度卡片布局；正式数据未触及')
} finally {
  await app.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}
