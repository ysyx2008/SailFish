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
const receivedModels = []
let replySeq = 0

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body = null
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
    } catch { /* ignore */ }
    if (body?.messages) {
      receivedRequests.push(body.messages)
      receivedModels.push({ model: body.model, messages: body.messages })
    }

    replySeq += 1
    const lastUser = [...(body?.messages ?? [])].reverse().find(m => m.role === 'user')
    const userText = typeof lastUser?.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map(p => (p?.type === 'text' ? p.text : '')).join('\n')
        : ''
    let reply = `假模型回复 #${replySeq}`
    if (userText.includes('第一轮原话')) reply = '第一轮答复内容'
    else if (userText.includes('第二轮原话')) reply = '第二轮旧答复内容'
    else if (userText.includes('第二轮修改后')) reply = '第二轮全新答复内容'
    else if (userText.includes('图文原话')) reply = '图文旧答复'
    else if (userText.includes('图文保留重发')) reply = '图文保留新答复'
    else if (userText.includes('图文移除重发')) reply = '图文移除新答复'
    else if (userText.includes('长历史回合')) reply = Array.from({ length: 8 }, (_, i) => `${userText} - 详细回复段落 ${i + 1}`).join('\n\n')
    else if (userText.includes('倒数第四轮修改后')) reply = '倒数第四轮全新答复'
    else if (userText.includes('编辑框新增图并换模型')) reply = '新增图并换模型新答复'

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
        await window.electronAPI.config.setAiProfiles([
          { id: 'e2e', name: 'e2e-base', apiUrl: modelUrl, apiKey: 'x', model: 'e2e-base-model', modelType: 'vision' },
          { id: 'e2e-pro', name: 'e2e-pro', apiUrl: modelUrl, apiKey: 'x', model: 'e2e-pro-model', modelType: 'vision' },
        ])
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
      const store = window.__e2eStore
        ?? document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('terminal')
      const tab = (window.__e2eTab ? store?.tabs.find(t => t.id === window.__e2eTab) : null)
        ?? store?.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId)
        ?? store?.tabs[0]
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

  // 2. 直接单击第 2 个用户气泡即可原地展开编辑框（无多余铅笔操作栏）
  const secondBubble = userBubbles.nth(1)
  check('用户气泡下方不再渲染占高的铅笔按钮', (await secondBubble.locator('.message-edit-btn').count()) === 0)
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

  // 4. 再次单击第 2 轮气泡，修改并回车重发
  await secondBubble.locator('.message-content').click()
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

  // 6. 验证带图片 + 带本地文本附件的历史消息：编辑保留重发 & 移除后重发
  const sampleFile = path.join(dataDir, 'sample-note.txt')
  fs.writeFileSync(sampleFile, 'ATTACHMENT_SECRET_TOKEN_2026', 'utf-8')
  const samplePngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  // 通过真实后端链路发出第 3 轮（带图片 + 附件），让后端把图片外化为 sft-local:// 并落盘
  const sayRes = await page.evaluate(async ({ sampleFile, samplePngDataUrl }) => {
    const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
    const store = pinia?._s.get('terminal')
    const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
    const doc = await window.electronAPI.document.parse({ name: 'sample-note.txt', path: sampleFile, size: 28 })
    const docCtx = await window.electronAPI.document.formatAsContext([doc])
    return await window.electronAPI.agent.say({
      agentKey: tab.agentState?.agentId || tab.id,
      surface: 'assistant',
      message: '图文原话 [附件：sample-note.txt]',
      context: {
        terminalOutput: [],
        systemInfo: { os: 'darwin', hostname: 'localhost', isLocal: true },
        sessionId: tab.agentState?.sessionId,
        images: [samplePngDataUrl],
        previewImages: [samplePngDataUrl],
        attachments: [{ filename: 'sample-note.txt', filePath: sampleFile, fileSize: 28, fileType: 'text' }],
        documentContext: docCtx,
      },
    })
  }, { sampleFile, samplePngDataUrl })
  check('第 3 轮带图文消息发送成功', !!sayRes?.success, JSON.stringify(sayRes))

  // 等待第 3 轮完成并落盘后再重载，确保图片已经是 sft-local:// 外化 URL
  const mediaInitDeadline = Date.now() + 20_000
  while (Date.now() < mediaInitDeadline) {
    const done = await page.evaluate(() => {
      const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
      const store = pinia?._s.get('terminal')
      const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
      return !tab?.agentState?.isRunning && (tab?.agentState?.steps ?? []).some(s => String(s.content || '').includes('图文旧答复'))
    })
    if (done) break
    await sleep(150)
  }
  await sleep(500)
  await page.reload()
  await sleep(1500)
  const historyItem2 = page.locator('text=第一轮原话').first()
  await historyItem2.waitFor({ state: 'visible', timeout: 10_000 })
  await historyItem2.click()
  await sleep(1000)

  const mediaBubbles = page.locator('.message.user:visible')
  check('重载后展示含图文的第 3 轮用户气泡', (await mediaBubbles.count()) === 3, await mediaBubbles.count())

  // 6a. 单击第 3 轮气泡（点正文文字区域，避开图片/附件），保留图片与附件只改文字并重发
  await mediaBubbles.nth(2).locator('.user-task-text').click({ position: { x: 10, y: 8 } })
  await sleep(250)
  check('编辑框展示历史图片缩略图', (await page.locator('.inline-msg-image-thumb:visible').count()) === 1)
  check('编辑框展示历史文件附件芯片', (await page.locator('.inline-msg-attachment-item:visible').count()) === 1)
  await shot('04-media-editor')

  const mediaTextarea = page.locator('.inline-msg-textarea:visible')
  await mediaTextarea.fill('图文保留重发 [附件：sample-note.txt]')
  await mediaTextarea.press('Enter')

  // 等待「图文保留新答复」完成
  const mediaDeadline1 = Date.now() + 20_000
  while (Date.now() < mediaDeadline1) {
    const done = await page.evaluate(() => {
      const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
      const store = pinia?._s.get('terminal')
      const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
      return !tab?.agentState?.isRunning && (tab?.agentState?.steps ?? []).some(s => String(s.content || '').includes('图文保留新答复'))
    })
    if (done) break
    await sleep(150)
  }
  await sleep(250)

  const isTitleGenReq = msgs => JSON.stringify(msgs).includes('生成侧栏会话短标题')
  const keepReq = [...receivedRequests].reverse().find(msgs =>
    Array.isArray(msgs) && !isTitleGenReq(msgs) && msgs.some(m => m.role === 'user' && JSON.stringify(m.content).includes('图文保留重发'))
  ) ?? []
  const keepUserMsg = [...keepReq].reverse().find(m => m.role === 'user')
  const keepDump = JSON.stringify(keepUserMsg?.content ?? '')
  check('保留图片重发时发往模型包含 image_url 多模态图片', keepDump.includes('"type":"image_url"') && keepDump.includes('data:image/png;base64,'), keepDump.slice(0, 300))
  check('保留附件重发时发往模型包含重新解析的附件正文', keepDump.includes('ATTACHMENT_SECRET_TOKEN_2026'), keepDump.slice(0, 300))

  // 6b. 再次单击第 3 轮气泡正文，逐个移除图片和附件后重发
  const thirdBubble = page.locator('.message.user:visible').nth(2)
  await thirdBubble.locator('.user-task-text').click({ position: { x: 10, y: 8 } })
  await sleep(250)
  await page.locator('.inline-msg-remove-badge:visible').first().click()
  await page.locator('.inline-msg-attachment-remove:visible').first().click()
  await sleep(150)
  check('移除后编辑框不再展示图片与附件', (await page.locator('.inline-msg-image-thumb:visible').count()) === 0 && (await page.locator('.inline-msg-attachment-item:visible').count()) === 0)
  const mediaTextarea2 = page.locator('.inline-msg-textarea:visible')
  await mediaTextarea2.fill('图文移除重发')
  await mediaTextarea2.press('Enter')

  const mediaDeadline2 = Date.now() + 20_000
  while (Date.now() < mediaDeadline2) {
    const done = await page.evaluate(() => {
      const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
      const store = pinia?._s.get('terminal')
      const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
      return !tab?.agentState?.isRunning && (tab?.agentState?.steps ?? []).some(s => String(s.content || '').includes('图文移除新答复'))
    })
    if (done) break
    await sleep(150)
  }
  await sleep(250)

  const stripReq = [...receivedRequests].reverse().find(msgs =>
    Array.isArray(msgs) && !isTitleGenReq(msgs) && msgs.some(m => m.role === 'user' && JSON.stringify(m.content).includes('图文移除重发'))
  ) ?? []
  const stripUserMsg = [...stripReq].reverse().find(m => m.role === 'user')
  const stripDump = JSON.stringify(stripUserMsg?.content ?? '')
  check('移除图片与附件后重发不再包含 image_url 与附件内容', !stripDump.includes('"type":"image_url"') && !stripDump.includes('ATTACHMENT_SECRET_TOKEN_2026'), stripDump.slice(0, 300))

  // 7. 长对话：追加 5 轮多行回复，滚动到倒数第 4 轮，原地编辑重发并逐帧检测 scrollTop 不闪跳
  for (let round = 1; round <= 5; round++) {
    await sendViaComposer(`长历史回合 ${round}`)
    await waitForIdle(3 + round)
  }
  // 将倒数第 4 轮（即「长历史回合 2」）滚动到视口靠上位置（距离顶边 ~160px）
  const targetScrollInfo = await page.evaluate(async () => {
    const scroller = Array.from(document.querySelectorAll('.ai-messages'))
      .find(el => el.offsetHeight > 0 && el.scrollHeight > el.clientHeight)
      ?? Array.from(document.querySelectorAll('.ai-messages')).find(el => el.offsetHeight > 0)
    if (!scroller) return null
    const findBubble = () => Array.from(scroller.querySelectorAll('.message.user .user-task-text'))
      .find(el => (el.textContent || '').includes('长历史回合 2'))
    let bubble = findBubble()
    for (let step = scroller.scrollHeight; !bubble && step >= 0; step -= 250) {
      scroller.scrollTop = step
      await new Promise(r => requestAnimationFrame(r))
      await new Promise(r => requestAnimationFrame(r))
      bubble = findBubble()
    }
    if (!bubble) return { error: 'bubble not found', scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight }
    const scrollerRect = scroller.getBoundingClientRect()
    const bubbleRect = bubble.getBoundingClientRect()
    scroller.scrollTop += (bubbleRect.top - scrollerRect.top) - 160
    await new Promise(r => requestAnimationFrame(r))
    await new Promise(r => requestAnimationFrame(r))
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    }
  })
  check('长对话成功定位倒数第 4 轮到视口中上部且存在纵向滚动', !!targetScrollInfo && targetScrollInfo.scrollTop > 100, JSON.stringify(targetScrollInfo))

  // 单击倒数第 4 轮气泡展开编辑框
  const targetBubble = page.locator('.message.user:visible').filter({ hasText: '长历史回合 2' }).first()
  await targetBubble.locator('.user-task-text').click({ position: { x: 10, y: 8 } })
  await sleep(200)
  const midTextarea = page.locator('.inline-msg-textarea:visible')
  await midTextarea.fill('倒数第四轮修改后')

  // 启动 30 帧 rAF 采样，监测按回车重发全过程是否发生 scrollTop 跳动或历史消息闪空
  await page.evaluate(() => {
    const scroller = Array.from(document.querySelectorAll('.ai-messages')).find(el => el.offsetHeight > 0)
    const samples = []
    window.__resendScrollSamples = samples
    let frames = 0
    const sample = () => {
      const userCount = scroller ? scroller.querySelectorAll('.message.user').length : 0
      samples.push({
        scrollTop: scroller ? scroller.scrollTop : -1,
        scrollHeight: scroller ? scroller.scrollHeight : -1,
        userCount,
      })
      frames++
      if (frames < 30) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await midTextarea.press('Enter')

  const midDeadline = Date.now() + 20_000
  while (Date.now() < midDeadline) {
    const done = await page.evaluate(() => {
      const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
      const store = pinia?._s.get('terminal')
      const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
      return !tab?.agentState?.isRunning && (tab?.agentState?.steps ?? []).some(s => String(s.content || '').includes('倒数第四轮全新答复'))
    })
    if (done) break
    await sleep(150)
  }
  await sleep(400)

  const samples = await page.evaluate(() => window.__resendScrollSamples || [])
  const scrollTops = samples.map(s => s.scrollTop)
  const minScrollTop = Math.min(...scrollTops)
  const maxScrollTop = Math.max(...scrollTops)
  const scrollJitter = maxScrollTop - minScrollTop
  const minUserCount = Math.min(...samples.map(s => s.userCount))
  check('倒数第 4 轮原地重发期间 scrollTop 无闪跳（抖动 <= 20px）', samples.length >= 20 && scrollJitter <= 20, `samples=${samples.length}, min=${minScrollTop}, max=${maxScrollTop}, jitter=${scrollJitter}`)
  check('倒数第 4 轮重发期间无历史消息清空空档帧', minUserCount >= 1, `minUserCount=${minUserCount}`)

  // 8. 编辑框内全功能验证：+号菜单（添加文件+截图）、不误关闭编辑框、粘贴新增图片、切换模型重发
  const latestBubble = page.locator('.message.user:visible').filter({ hasText: '倒数第四轮修改后' }).first()
  await latestBubble.locator('.user-task-text').click({ position: { x: 10, y: 8 } })
  await sleep(200)
  const addBtn = page.locator('.inline-msg-add-btn:visible')
  check('编辑框工具栏展示 + 号菜单按钮', (await addBtn.count()) === 1)
  await addBtn.click()
  await sleep(200)
  const addMenu = page.locator('.composer-add-menu:visible')
  const addMenuText = await addMenu.textContent().catch(() => '')
  check('+ 号菜单包含添加文件与截图选项且打开后编辑框不收起', (await addMenu.count()) === 1 && (await page.locator('.inline-msg-editor:visible').count()) === 1 && !!addMenuText?.includes('截图'), addMenuText || '')
  await addBtn.click()
  await sleep(150)

  // 在编辑框内通过模型选择器切换到 e2e-pro（同时验证打开下拉菜单不误关闭编辑框）
  const modelTrigger = page.locator('.inline-msg-editor:visible .ai-profile-select-trigger, .inline-msg-editor:visible button[aria-haspopup="listbox"]').first()
  check('编辑框工具栏展示模型选择器', (await modelTrigger.count()) === 1)
  await modelTrigger.click()
  await sleep(200)
  const proOption = page.locator('.ai-profile-select-menu:visible [role="option"]').filter({ hasText: 'e2e-pro' }).first()
  check('模型下拉菜单展开且编辑框保持打开', (await proOption.count()) === 1 && (await page.locator('.inline-msg-editor:visible').count()) === 1)
  await proOption.click()
  await sleep(200)

  // 在编辑框 textarea 粘贴一张 PNG 图片
  await page.evaluate(() => {
    const ta = document.querySelector('.inline-msg-textarea')
    if (!ta) return
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
    const file = new File([bytes], 'pasted-in-editor.png', { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    ta.dispatchEvent(ev)
  })
  await sleep(500)
  check('在纯文本编辑框粘贴图片后立即展示缩略图', (await page.locator('.inline-msg-image-thumb:visible').count()) >= 1)

  const fullTextarea = page.locator('.inline-msg-textarea:visible')
  await fullTextarea.fill('编辑框新增图并换模型')
  await fullTextarea.press('Enter')

  const fullDeadline = Date.now() + 20_000
  while (Date.now() < fullDeadline) {
    const done = await page.evaluate(() => {
      const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
      const store = pinia?._s.get('terminal')
      const tab = store.tabs.find(t => t.type === 'assistant' && t.agentState?.sessionId) ?? store.tabs[0]
      return !tab?.agentState?.isRunning && (tab?.agentState?.steps ?? []).some(s => String(s.content || '').includes('新增图并换模型新答复'))
    })
    if (done) break
    await sleep(150)
  }
  await sleep(250)

  const proReq = [...receivedModels].reverse().find(r =>
    Array.isArray(r.messages) && !isTitleGenReq(r.messages) && r.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('编辑框新增图并换模型'))
  )
  const proUserDump = JSON.stringify([...(proReq?.messages ?? [])].reverse().find(m => m.role === 'user')?.content ?? '')
  check('编辑框切换模型后重发使用新切换的模型 e2e-pro-model', proReq?.model === 'e2e-pro-model', `model=${proReq?.model}`)
  check('编辑框粘贴新增的图片随重发进入模型 image_url 请求', proUserDump.includes('"type":"image_url"') && proUserDump.includes('data:image/'), proUserDump.slice(0, 300))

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
