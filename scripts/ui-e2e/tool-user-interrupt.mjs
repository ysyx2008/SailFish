/**
 * 任意工具卡住 / 等确认 / 等提问时用户插话 —— 真实 Electron 窗口 UI 端到端验证
 * 运行：npx vite build && E2E_SHOT=/tmp/tool-interrupt-ui-shots node scripts/ui-e2e/tool-user-interrupt.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from './launch.mjs'

const failures = []
const check = (label, pass, detail) => {
  if (pass) console.log(`  OK   ${label}${detail !== undefined ? ` (${detail})` : ''}`)
  else {
    failures.push(label)
    console.error(`  FAIL ${label}${detail !== undefined ? ` — ${String(detail).slice(0, 500)}` : ''}`)
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-tool-interrupt-ui-'))
const shotDir = process.env.E2E_SHOT || ''
if (shotDir) fs.mkdirSync(shotDir, { recursive: true })

const llmEvents = []
let seq = 0

function extractText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(p => (p?.type === 'text' ? p.text : '')).join('\n')
  return ''
}

function sendSseText(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const packet = (content, finish = null) =>
    'data: ' + JSON.stringify({ choices: [{ delta: content ? { content } : {}, finish_reason: finish }] }) + '\n\n'
  res.end(packet(text) + packet('', 'stop') + 'data: [DONE]\n\n')
}

function sendSseToolCall(res, introText, toolCall) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  let out = ''
  if (introText) {
    out += 'data: ' + JSON.stringify({ choices: [{ delta: { content: introText }, finish_reason: null }] }) + '\n\n'
  }
  out += 'data: ' + JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id: toolCall.id,
          type: 'function',
          function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) }
        }]
      },
      finish_reason: null
    }]
  }) + '\n\n'
  out += 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n'
  out += 'data: [DONE]\n\n'
  res.end(out)
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body = null
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
    } catch { /* ignore */ }
    const messages = body?.messages ?? []
    const lastMsg = messages[messages.length - 1]
    const lastUser = [...messages].reverse().find(m => m.role === 'user')
    const lastUserText = extractText(lastUser?.content)
    const allTexts = messages.map(m => extractText(m.content)).join('\n')

    seq += 1
    llmEvents.push({ seq, at: Date.now(), lastRole: lastMsg?.role, lastUserText: lastUserText.slice(0, 120) })

    // 场景 1：慢 exec 命令期间插话，先答复后自动汇报后台结果
    if (lastUserText.includes('UI_EXEC_OK')) {
      return sendSseText(res, '后台命令已经跑完了，结果是 UI_EXEC_OK。')
    }
    if (lastUserText.includes('先别等命令了')) {
      return sendSseText(res, '1+1 等于 2，命令继续在后台跑着。')
    }
    if (lastUserText.includes('场景一跑慢命令') && !allTexts.includes('echo UI_EXEC_OK')) {
      return sendSseToolCall(res, '马上执行这条耗时命令', {
        id: `tc-exec-${seq}`,
        name: 'exec',
        args: { command: 'echo start; sleep 3; echo UI_EXEC_OK', wait_seconds: 30, description: '耗时统计任务' }
      })
    }

    // 场景 2：ask_user 点选项零延迟唤醒
    if (lastUserText.includes('方案甲') || (lastMsg?.role === 'tool' && extractText(lastMsg.content).includes('方案甲'))) {
      return sendSseText(res, '收到，已按方案甲继续。')
    }
    if (lastUserText.includes('场景二做个选择') && !allTexts.includes('选哪个方案')) {
      return sendSseToolCall(res, '请确认一下方案', {
        id: `tc-ask-${seq}`,
        name: 'ask_user',
        args: { question: '选哪个方案？', options: ['方案甲', '方案乙'] }
      })
    }

    // 场景 3：严格模式风险确认卡等待时，用户不点按钮直接插话
    if (lastUserText.includes('算了别删了')) {
      return sendSseText(res, '好的，已经取消删除操作。')
    }
    if (lastUserText.includes('场景三删除临时目录') && !allTexts.includes('sf-ui-confirm-nonexistent')) {
      return sendSseToolCall(res, '准备清理该目录', {
        id: `tc-confirm-${seq}`,
        name: 'exec',
        args: { command: `rm -rf ${path.join(os.tmpdir(), 'sf-ui-confirm-nonexistent-' + process.pid)}` }
      })
    }

    return sendSseText(res, `默认回复 #${seq}`)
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

async function waitForCond(fn, timeoutMs = 20_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(80)
  }
  throw new Error(`等待超时: ${label}`)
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

async function openAssistant(title) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      return await page.evaluate((t) => {
        const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
        const store = pinia?._s.get('terminal')
        if (!store) throw new Error('store missing')
        const id = store.createAssistantTab({ title: t })
        store.focusHubConversation(id)
        window.__e2eStore = store
        window.__e2eTab = id
        return id
      }, title)
    } catch {
      await sleep(500)
    }
  }
  throw new Error('打开助手页超时')
}

async function getTabState() {
  return page.evaluate(() => {
    const store = window.__e2eStore
      ?? document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('terminal')
    const tab = (window.__e2eTab ? store?.tabs.find(t => t.id === window.__e2eTab) : null)
      ?? store?.tabs.find(t => t.type === 'assistant')
    const steps = tab?.agentState?.steps ?? []
    return {
      running: !!tab?.agentState?.isRunning,
      hasPendingConfirm: !!tab?.agentState?.pendingConfirm,
      stepTypes: steps.map(s => s.type),
      allStepContents: steps.map(s => `${s.type}:${String(s.content || '').slice(0, 80)}`),
      fullText: document.body.innerText,
    }
  })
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

  // ==================== 场景 1：慢命令运行中插话 ====================
  console.log('\n[场景 1] 慢命令运行中用户直接在界面输入框插话')
  await openAssistant('场景1-慢命令插话')
  await sleep(600)
  await dismissOverlayIfAny()

  await sendViaComposer('场景一跑慢命令')
  await waitForCond(async () => (await getTabState()).running, 10_000, '场景1开始运行')
  await sleep(500)

  const t1 = Date.now()
  await sendViaComposer('先别等命令了，1+1 等于几？')
  await waitForCond(async () => (await getTabState()).fullText.includes('1+1 等于 2'), 8_000, '场景1插话立刻回复')
  const interruptReplyMs = Date.now() - t1
  check('慢命令运行期间插话立刻先答复用户', interruptReplyMs < 2000, `${interruptReplyMs}ms`)
  await shot('01-slow-cmd-interrupted')

  await waitForCond(async () => {
    const st = await getTabState()
    return !st.running && st.fullText.includes('UI_EXEC_OK')
  }, 12_000, '场景1后台命令完成后自动汇报')
  check('后台命令跑完后自动唤醒并在界面汇报 UI_EXEC_OK', true)
  await shot('02-slow-cmd-bg-reported')

  // ==================== 场景 2：ask_user 零延迟唤醒 ====================
  console.log('\n[场景 2] ask_user 提问卡弹出后点选项零延迟响应')
  await openAssistant('场景2-提问卡唤醒')
  await sleep(600)
  await dismissOverlayIfAny()

  await sendViaComposer('场景二做个选择')
  const optBtn = page.locator('.asking-option-btn:visible').filter({ hasText: '方案甲' }).first()
  await optBtn.waitFor({ state: 'visible', timeout: 10_000 })
  await sleep(100)
  await shot('03-ask-user-card')

  const t2 = Date.now()
  await optBtn.click()
  await waitForCond(async () => {
    const st = await getTabState()
    return !st.running && st.fullText.includes('已按方案甲继续')
  }, 8_000, '场景2点选项后回复')
  const askClickMs = Date.now() - t2
  check('ask_user 点选项后毫秒级唤醒（远快于旧 2000ms 轮询）', askClickMs < 1200, `${askClickMs}ms`)

  // ==================== 场景 3：严格模式风险确认卡等待时直接插话 ====================
  console.log('\n[场景 3] 严格模式弹出确认卡后不点按钮直接插话')
  await page.evaluate(async () => {
    const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
    const configStore = pinia?._s.get('config')
    await configStore?.setExecutionMode('strict')
  })
  await openAssistant('场景3-确认卡插话')
  await sleep(600)
  await dismissOverlayIfAny()

  await sendViaComposer('场景三删除临时目录')
  const confirmCard = page.locator('.agent-confirm-inline:visible')
  await confirmCard.waitFor({ state: 'visible', timeout: 10_000 })
  check('界面正常弹出风险确认卡', await confirmCard.isVisible())
  await shot('04-confirm-card-open')

  const t3 = Date.now()
  await sendViaComposer('算了别删了')
  await waitForCond(async () => {
    const st = await getTabState()
    return !st.running && st.fullText.includes('已经取消删除操作')
  }, 8_000, '场景3插话取消确认卡并答复')
  const confirmInterruptMs = Date.now() - t3
  const confirmStillVisible = await confirmCard.isVisible().catch(() => false)
  const st3 = await getTabState()
  check('插话后立刻响应新话', confirmInterruptMs < 1500, `${confirmInterruptMs}ms`)
  check('插话后界面风险确认卡自动消失不残留', !confirmStillVisible && !st3.hasPendingConfirm, `visible=${confirmStillVisible}, store=${st3.hasPendingConfirm}`)
  await sleep(400)
  const rowsInfo = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('[data-index]'))
    return els.map(el => {
      const r = el.getBoundingClientRect()
      const p = el.parentElement
      return {
        index: Number(el.getAttribute('data-index')),
        parentTop: p ? p.style.top : '',
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        height: Math.round(r.height),
        text: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 50),
      }
    }).filter(row => row.height > 0).sort((a, b) => a.index - b.index)
  })
  let maxOverlap = 0
  for (let i = 1; i < rowsInfo.length; i++) {
    const overlap = rowsInfo[i - 1].bottom - rowsInfo[i].top
    if (overlap > maxOverlap) maxOverlap = overlap
  }
  check('场景 3 确认卡消失且发送动画结束后列表各行无重叠', rowsInfo.length >= 5 && maxOverlap <= 2, `rows=${rowsInfo.length}, maxOverlap=${maxOverlap}px`)
  await shot('05-confirm-card-dismissed')

  check('全程无 pageerror', pageErrors.length === 0, pageErrors.join('; '))
} catch (err) {
  console.error('UI E2E 异常:', err)
  failures.push(err?.message || String(err))
  await shot('99-error').catch(() => {})
} finally {
  await app.close().catch(() => {})
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(`\n结果: ${failures.length === 0 ? '全部通过' : `${failures.length} 项失败`}`)
if (failures.length > 0) {
  console.error('失败项:', failures)
  process.exit(1)
}
