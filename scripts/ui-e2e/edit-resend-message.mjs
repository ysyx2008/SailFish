/**
 * 编辑历史消息并重新发送 —— 隔离数据 + 真实 Electron 窗口 UI 端到端验证
 * 运行：npx vite build && E2E_SHOT=/tmp/edit-resend-shots node scripts/ui-e2e/edit-resend-message.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from './launch.mjs'

const failures = []
const check = (label, pass, detail) => {
  if (pass) console.log(`  OK   ${label}`)
  else {
    failures.push(label)
    console.error(`  FAIL ${label}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`)
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-edit-resend-ui-'))
const shotDir = process.env.E2E_SHOT || ''
if (shotDir) fs.mkdirSync(shotDir, { recursive: true })

const receivedRequests = []
let replySeq = 0

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body = null
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
    } catch { /* ignore */ }
    if (body?.messages) receivedRequests.push(body.messages)

    replySeq += 1
    const lastUser = [...(body?.messages ?? [])].reverse().find(m => m.role === 'user')
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : ''
    let reply = `假模型回复 #${replySeq}`
    if (userText.includes('第一轮原话')) reply = '第一轮答复内容'
    else if (userText.includes('第二轮原话')) reply = '第二轮旧答复内容'
    else if (userText.includes('第二轮修改后')) reply = '第二轮全新答复内容'

    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const packet = (content, finish = null) =>
      'data: ' + JSON.stringify({ choices: [{ delta: content ? { content } : {}, finish_reason: finish }] }) + '\n\n'
    res.end(packet(reply) + packet('', 'stop') + 'data: [DONE]\n\n')
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const modelUrl = `http://127.0.0.1:${server.address().port}/v1`
const app = await launchApp(dataDir)
const page = await app.firstWindow()
const pageErrors = []
const consoleErrors = []
page.on('pageerror', error => pageErrors.push(error.message))
page.on('console', msg => {
  if (msg.type() === 'error') consoleErrors.push(msg.text())
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const shot = async name => {
  if (shotDir) await page.screenshot({ path: path.join(shotDir, `${name}.png`) })
}

async function ready() {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    try {
      await page.evaluate(async ({ modelUrl }) => {
        if (!window.electronAPI?.config) throw new Error('not ready')
        await window.electronAPI.config.setSetupCompleted(true)
        await window.electronAPI.config.set('agentOnboardingCompleted', true)
        await window.electronAPI.config.set('agentOnboardingShown', true)
        await window.electronAPI.config.set('foldAgentProcess', false)
        await window.electronAPI.config.setAiProfiles([{ id: 'e2e', name: 'e2e', apiUrl: modelUrl, apiKey: 'x', model: 'e2e' }])
        await window.electronAPI.config.setActiveAiProfile?.('e2e')
      }, { modelUrl })
      await page.reload()
      return
    } catch {
      await sleep(500)
    }
  }
  throw new Error('应用启动超时')
}

async function openAssistant() {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      return await page.evaluate(() => {
        const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
        const store = pinia?._s.get('terminal')
        if (!store) throw new Error('store missing')
        const id = store.createAssistantTab({ title: '编辑重发验收' })
        store.focusHubConversation(id)
        window.__e2eStore = store
        window.__e2eTab = id
        return id
      })
    } catch {
      await sleep(500)
    }
  }
  throw new Error('打开助手页超时')
}

async function waitForIdle(expectMinUserTasks) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      const steps = tab?.agentState?.steps ?? []
      return {
        running: !!tab?.agentState?.isRunning,
        userTasks: steps.filter(s => s.type === 'user_task' && !s.id.startsWith('__optimistic_')).length,
        finals: steps.filter(s => s.type === 'final_result').length,
      }
    })
    if (!state.running && state.userTasks >= expectMinUserTasks && state.finals >= expectMinUserTasks) {
      await sleep(250)
      return
    }
    await sleep(150)
  }
  throw new Error(`等待对话完成超时 (expect ${expectMinUserTasks})`)
}

async function dismissOverlayIfAny() {
  const overlay = page.locator('.confirm-overlay:visible')
  if (await overlay.count() > 0) {
    const dismissBtn = overlay.locator('button').first()
    if (await dismissBtn.isVisible()) await dismissBtn.click()
    else await page.keyboard.press('Escape')
    await sleep(250)
  }
}

async function sendViaComposer(text) {
  await dismissOverlayIfAny()
  const editor = page.locator('.composer-editor:visible, [contenteditable="true"]:visible, textarea:visible').last()
  await editor.click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

try {
  await ready()
  await openAssistant()
  await sleep(600)

  // 关闭冷启动可能出现的首次提示弹窗（如权限/引导提示）
  await dismissOverlayIfAny()

  // 1. 发出两轮对话
  await sendViaComposer('第一轮原话')
  await waitForIdle(1)
  await sendViaComposer('第二轮原话')
  await waitForIdle(2)

  // 在底部输入框预先输入草稿，验证编辑气泡不会清空底部草稿
  await dismissOverlayIfAny()
  const composer = page.locator('.composer-editor:visible, [contenteditable="true"]:visible').last()
  await composer.click()
  await page.keyboard.type('底部未发送草稿')
  await sleep(150)

  const userBubbles = page.locator('.message.user:visible')
  check('对话中展示两轮用户气泡', (await userBubbles.count()) === 2, await userBubbles.count())

  // 2. 悬停第 2 个用户气泡，确认编辑按钮在气泡下方且可见
  const secondBubble = userBubbles.nth(1)
  await secondBubble.hover()
  await sleep(200)
  const editBtn = secondBubble.locator('.message-edit-btn')
  check('悬停用户气泡出现编辑按钮', await editBtn.isVisible())
  const bubbleBox = await secondBubble.locator('.message-content').boundingBox()
  const btnBox = await editBtn.boundingBox()
  check('编辑按钮位于气泡下方右对齐', !!(bubbleBox && btnBox && btnBox.y >= bubbleBox.y + bubbleBox.height - 1 && Math.abs((btnBox.x + btnBox.width) - (bubbleBox.x + bubbleBox.width)) <= 6), JSON.stringify({ bubbleBox, btnBox }))
  await shot('00-hover-below')

  // 2.5 直接单击气泡正文即可原地展开编辑框，未改动时点击外部自动收起
  await secondBubble.locator('.message-content').click()
  await sleep(200)
  const inlineEditor = page.locator('.inline-msg-editor:visible')
  check('单击用户气泡直接展开编辑卡片', await inlineEditor.isVisible())
  await shot('01-inline-editor')

  // 点击第一轮消息外部区域，未改动时应自动收起
  await userBubbles.nth(0).locator('.message-content').click({ position: { x: 4, y: 4 } })
  await sleep(150)
  // 点击第一轮气泡本身会先收起第 2 轮、再打开第 1 轮，按 Esc 收起验证恢复原两轮气泡
  await page.keyboard.press('Escape')
  await sleep(150)
  check('按 Esc 取消退出编辑态', (await inlineEditor.count()) === 0)
  check('取消后原两轮气泡仍在', (await userBubbles.count()) === 2)

  // 3. 验证未修改时点击空白外部（非气泡）自动收起
  await secondBubble.locator('.message-content').click()
  await sleep(150)
  check('再次单击第 2 轮气泡展开编辑卡片', await inlineEditor.isVisible())
  await composer.click()
  await sleep(150)
  check('未修改时点击编辑框外部自动收起', (await inlineEditor.count()) === 0)

  // 4. 再次点击第 2 轮编辑按钮，修改并回车重发
  await secondBubble.hover()
  await secondBubble.locator('.message-edit-btn').click()
  await sleep(150)
  const textarea = page.locator('.inline-msg-textarea:visible')
  await textarea.fill('第二轮修改后')
  await textarea.press('Enter')

  // 等待重发完成
  const deadline = Date.now() + 20_000
  let finalTexts = []
  while (Date.now() < deadline) {
    finalTexts = await page.evaluate(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      if (tab?.agentState?.isRunning) return null
      return (tab?.agentState?.steps ?? []).map(s => `${s.type}:${s.content}`)
    })
    if (finalTexts && finalTexts.some(t => t.includes('第二轮全新答复内容'))) break
    await sleep(150)
  }
  await sleep(300)
  await shot('02-after-resend')

  check('重发后步骤包含第一轮与修改后的第二轮', Array.isArray(finalTexts) && finalTexts.some(t => t.includes('第一轮原话')) && finalTexts.some(t => t.includes('第二轮修改后')) && finalTexts.some(t => t.includes('第二轮全新答复内容')), JSON.stringify(finalTexts))
  check('重发后旧的第二轮原话与旧答复已被截断', Array.isArray(finalTexts) && !finalTexts.some(t => t.includes('第二轮原话')) && !finalTexts.some(t => t.includes('第二轮旧答复内容')), JSON.stringify(finalTexts))

  // 验证模型请求上下文：找到发送「第二轮修改后」的那次主对话请求，确认保留了第一轮、不含旧第二轮
  const resendReq = [...receivedRequests].reverse().find(msgs =>
    Array.isArray(msgs) && msgs.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('第二轮修改后'))
  ) ?? []
  const resendNonSys = resendReq.filter(m => m.role !== 'system')
  const reqDump = JSON.stringify(resendNonSys.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '' })))
  check('发往模型的上下文保留第一轮且已剔除旧第二轮', reqDump.includes('第一轮原话') && reqDump.includes('第一轮答复内容') && reqDump.includes('第二轮修改后') && !reqDump.includes('第二轮原话') && !reqDump.includes('第二轮旧答复内容'), reqDump)

  // 验证底部输入框草稿未被清空
  const draftStillThere = await composer.textContent()
  check('编辑重发不干扰底部输入框草稿', (draftStillThere ?? '').includes('底部未发送草稿'), draftStillThere)

  // 5. 重载页面后从左侧边栏点击历史对话，验证历史对话能正常加载渲染且无空白/报错
  await page.reload()
  await sleep(1500)
  const historyItem = page.locator('text=第一轮原话').first()
  await historyItem.waitFor({ state: 'visible', timeout: 10_000 })
  await historyItem.click()
  await sleep(1000)
  const reloadedBubbles = page.locator('.message.user:visible')
  check('重载后从左侧历史列表打开对话能正常渲染用户气泡', (await reloadedBubbles.count()) === 2, await reloadedBubbles.count())
  await shot('03-history-reloaded')

  check('全程无前端 pageerror', pageErrors.length === 0, pageErrors.join('; '))
  const fatalConsoleErrors = consoleErrors.filter(e => e.includes('ReferenceError') || e.includes('TypeError') || e.includes('Cannot access'))
  check('全程无 JS ReferenceError/TypeError 控制台报错', fatalConsoleErrors.length === 0, fatalConsoleErrors.join('; '))
} finally {
  await app.close().catch(() => {})
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\nFAILED (${failures.length}): ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nALL CHECKS PASSED')
