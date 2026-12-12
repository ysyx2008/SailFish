/**
 * 新一轮提问停在视口黄金分割处，以及真实气泡飞入：隔离数据、真实窗口，沿用现有暂停和恢复跟随。
 * npx vite build && E2E_ANIMATION=1 node scripts/ui-e2e/question-top.mjs
 * E2E_SHOT=/tmp/shots 可保存动画中间帧和结果截图。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp, REPO } from './launch.mjs'

const failures = []
const check = (label, pass, detail) => {
  if (pass) console.log(`  OK   ${label}`)
  else {
    failures.push(label)
    console.error(`  FAIL ${label}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`)
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-question-top-'))
const shotDir = process.env.E2E_SHOT
if (shotDir) fs.mkdirSync(shotDir, { recursive: true })
let streamNext = false
let finishStream = null
const server = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (streamNext) {
      streamNext = false
      const packet = content => 'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n'
      res.write(packet('面板重排测试，模型正在输出'))
      const timer = setInterval(() => res.write(packet('。')), 120)
      finishStream = () => {
        clearInterval(timer)
        res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        finishStream = null
      }
      res.once('close', () => clearInterval(timer))
      return
    }
    const packet = (content, finish = null) => 'data: ' + JSON.stringify({ choices: [{ delta: content ? { content } : {}, finish_reason: finish }] }) + '\n\n'
    const respond = () => {
      if (!process.env.E2E_STREAM) {
        res.end(packet('测试回答。') + packet('', 'stop') + 'data: [DONE]\n\n')
        return
      }
      let chunks = 0
      res.write(packet('测试回答。'))
      const timer = setInterval(() => {
        res.write(packet('流式回复持续更新。'))
        if (++chunks === 60) {
          clearInterval(timer)
          res.end(packet('', 'stop') + 'data: [DONE]\n\n')
        }
      }, 8)
      res.once('close', () => clearInterval(timer))
    }
    if (process.env.E2E_MODEL_DELAY) setTimeout(respond, Number(process.env.E2E_MODEL_DELAY))
    else respond()
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const modelUrl = `http://127.0.0.1:${server.address().port}/v1`
const devServer = process.env.E2E_DEV
  ? await (await import('./isolated-dev-server.mjs')).startIsolatedDevServer()
  : null
const app = await launchApp(dataDir, {
  executablePath: process.env.E2E_EXECUTABLE,
  wrappedProduction: !!process.env.E2E_EXECUTABLE,
  preloadScripts: devServer || process.env.E2E_GPU ? [path.join(REPO, 'scripts/ui-e2e/render-comparison.cjs')] : [],
  env: { SFT_E2E_DEV_SERVER_URL: devServer?.url ?? '', SFT_E2E_USE_GPU: process.env.E2E_GPU || '' },
})
const page = await app.firstWindow()
const pageErrors = []
page.on('pageerror', error => { pageErrors.push(error.message); if (devServer) console.error('DEV_PAGE_ERROR', error.message) })
const shot = async (name) => { if (shotDir) await page.screenshot({ path: path.join(shotDir, `${name}.png`) }) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function ready() {
  let windowReadyErrorLogged = false
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    try {
      await page.evaluate(async ({ modelUrl, knowledgeMode }) => {
        if (!window.electronAPI?.config) throw new Error('接口还没出现')
        if (knowledgeMode) await window.electronAPI.knowledge.updateSettings({ enabled: knowledgeMode !== 'off', embeddingDevice: knowledgeMode === 'cpu' ? 'cpu' : 'auto' })
        await window.electronAPI.config.setSetupCompleted(true)
        await window.electronAPI.config.set('agentOnboardingCompleted', true)
        await window.electronAPI.config.set('agentOnboardingShown', true)
        await window.electronAPI.config.set('foldAgentProcess', false)
        // 使用本地固定响应，不访问真实模型或用户数据
        await window.electronAPI.config.setAiProfiles([{ id: 'e2e', name: 'e2e', apiUrl: modelUrl, apiKey: 'x', model: 'e2e' }])
        await window.electronAPI.config.setActiveAiProfile?.('e2e')
      }, { modelUrl, knowledgeMode: process.env.E2E_KNOWLEDGE_MODE || null })
      await page.reload()
      return
    } catch (error) {
      if (devServer && !windowReadyErrorLogged) { console.error('DEV_READY', page.url(), error.message); windowReadyErrorLogged = true }
      await sleep(500)
    }
  }
  throw new Error('应用没起来')
}

/** 在页面里拿到终端 store，开一个助手页并让它显示在前面 */
async function openAssistant() {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      const tabId = await page.evaluate(() => {
        const pinia = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia
        const store = pinia?._s.get('terminal')
        if (!store) throw new Error('store 还没出现')
        const id = store.createAssistantTab({ title: '测试对话' })
        store.focusHubConversation(id)
        window.__e2eStore = store
        window.__e2eTab = id
        return id
      })
      return tabId
    } catch {
      await sleep(500)
    }
  }
  throw new Error('开不出助手页')
}

function readBubbleFlight() {
  const node = document.querySelector('[data-send-flight="moving"]')
  if (!node) return { missing: true }
  const style = getComputedStyle(node)
  const matrix = new DOMMatrix(style.transform === 'none' ? undefined : style.transform)
  return {
    moving: true,
    tx: matrix.m41,
    ty: matrix.m42,
    elapsed: Number(node.getAttribute('data-send-flight-elapsed') ?? 'NaN'),
    hasWillChange: node.style.willChange.includes('transform'),
    bodyOverlayCount: document.querySelectorAll('.message-send-transition').length,
    listTransform: document.querySelector('.ai-messages')?.lastElementChild?.style.transform || '',
  }
}

const box = () => page.locator('.ai-messages:visible').first()
async function send(text) {
  const prevCounts = await page.evaluate(() => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    const steps = tab?.agentState?.steps ?? []
    return {
      users: steps.filter(s => s.type === 'user_task').length,
      messages: steps.filter(s => s.type === 'message' && s.content.includes('测试回答。')).length,
    }
  })
  const input = page.locator('[contenteditable="true"]:visible').first()
  await input.fill(text)
  await input.press('Enter')
  await page.waitForFunction(({ prevUsers, prevMessages }) => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    const steps = tab?.agentState?.steps ?? []
    const box = document.querySelector('.ai-messages')
    const rows = box?.querySelectorAll('[data-index]')
    const last = rows?.length ? rows[rows.length - 1] : null
    return !tab.agentState.isRunning
      && steps.filter(s => s.type === 'user_task').length > prevUsers
      && steps.filter(s => s.type === 'message' && s.content.includes('测试回答。')).length > prevMessages
      && !box?.classList.contains('message-send-active')
      && !document.querySelector('[data-send-flight="moving"], .send-flight-concealed')
      && !!last && !last.querySelector('.message.user') && (last.textContent || '').includes('测试回答。')
  }, { prevUsers: prevCounts.users, prevMessages: prevCounts.messages }, { timeout: 15000 })
  await sleep(50)
}
function chipAppearance(el) {
  const style = getComputedStyle(el)
  const name = getComputedStyle(el.querySelector('.file-chip-name'))
  const label = el.querySelector('.file-chip-label')
  return { width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height,
    visual: [style.backgroundColor, style.border, style.borderRadius, style.padding, style.gap, style.fontSize, style.lineHeight,
      name.fontSize, name.color, name.maxWidth, name.textOverflow,
      label ? getComputedStyle(label).fontSize : '', label ? getComputedStyle(label).color : '', el.querySelector('.file-chip-label')?.textContent ?? ''] }
}
async function measure() {
  return box().evaluate(el => {
    const bubbles = el.querySelectorAll('.message.user')
    const last = bubbles[bubbles.length - 1]
    return { top: last ? last.getBoundingClientRect().top - el.getBoundingClientRect().top : null,
      scroll: el.scrollTop, scrollHeight: el.scrollHeight, gap: el.scrollHeight - el.scrollTop - el.clientHeight,
      height: el.clientHeight, min: el.lastElementChild?.style.minHeight }
  })
}
async function grow(text) {
  const payload = await page.evaluate(text => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    const message = [...tab.agentState.steps].reverse().find(s => s.type === 'message')
    if (!message) throw new Error('模型回答未出现')
    return { agentId: tab.agentId || tab.id, step: { ...message, content: message.content + '\n\n' + text } }
  }, text)
  await app.evaluate(({ BrowserWindow }, payload) => {
    BrowserWindow.getAllWindows()[0].webContents.send('agent:step', payload)
  }, payload)
}

try {
  const isolated = await app.evaluate(({ app, BrowserWindow }) => ({
    data: app.getPath('userData'), appData: app.getPath('appData'),
    muted: BrowserWindow.getAllWindows().every(window => window.webContents.isAudioMuted()),
  }))
  if (isolated.data !== dataDir || isolated.appData !== path.join(dataDir, 'app-data')) throw new Error('测试资料未隔离')
  check('用户数据及迁移指针均已隔离', true)
  check('测试窗口已静音', isolated.muted)
  await ready()
  await page.evaluate(() => {
    window.__flightCount = 0
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes' && record.attributeName === 'data-send-flight'
          && record.target instanceof Element && record.target.getAttribute('data-send-flight') === 'moving') {
          window.__flightCount++
        }
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-send-flight'] })
  })
  await openAssistant()
  await sleep(700)
  for (const button of await page.locator('.confirm-overlay button:visible').all()) await button.dispatchEvent('click')
  await box().waitFor({ state: 'attached', timeout: 30000 })
  if (process.env.E2E_RECALL) {
    const seeded = await page.evaluate(async () => {
      const api = window.electronAPI.knowledge
      await api.updateSettings({ enabled: true, embeddingDevice: 'cpu', enableRerank: false })
      if (!await api.waitInitialized()) throw new Error('隔离知识库初始化失败')
      for (let i = 0; i < 4; i++) {
        const content = `界面动画性能测试资料 ${i}：前台窗口应保持流畅，模型检索在独立工作进程执行。文字和附件在发送时平滑进入对话，后台索引和向量检索不应阻塞用户输入。`
        const result = await api.addDocument({ filename: `motion-fixture-${i}.md`, fileType: 'md', content, fileSize: content.length, parseTime: 1 })
        if (!result.success) throw new Error(result.error || '合成文档入库失败')
      }
      return true
    })
    check('合成知识库就绪且不使用真实资料', seeded)
  }
  if (process.env.E2E_PERF) {
    const rendering = await app.evaluate(({ app }) => ({
      hardwareAcceleration: app.isHardwareAccelerationEnabled(), gpuCompositing: app.getGPUFeatureStatus().gpu_compositing,
    }))
    console.log('MOTION_RENDERER', JSON.stringify({ mode: process.env.E2E_EXECUTABLE ? 'packaged' : devServer ? 'development' : 'built', knowledgeMode: process.env.E2E_KNOWLEDGE_MODE || 'default', ...rendering }))
    const results = []
    const perfSession = await page.context().newCDPSession(page)
    await perfSession.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.E2E_PERF_CPU || 1) })
    for (let attempt = 0; attempt < Number(process.env.E2E_PERF_RUNS || 3); attempt++) {
      const trace = []
      const onTrace = data => trace.push(...data.value)
      if (process.env.E2E_TRACE) {
        perfSession.on('Tracing.dataCollected', onTrace)
        await perfSession.send('Tracing.start', { categories: '-*,devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing,cc,gpu,viz,benchmark' })
      }
      if (process.env.E2E_PROFILE && attempt === 0) { await perfSession.send('Profiler.enable'); await perfSession.send('Profiler.start') }
      const input = page.locator('[contenteditable="true"]:visible').first()
      await input.fill(process.env.E2E_MOTION_TEXT === 'short' ? '你好' : '测量气泡飞入时的连续性，观察冷启动和连续发送的帧间隔。真实气泡直接执行合成层动画，轻量稳定。'.repeat(2))
      await page.evaluate(({ useRecall }) => {
        const sample = { start: performance.now(), frames: [], longTasks: [], movingAt: null, endAt: null, animations: 0, nodes: 0 }
        window.__motionSample = sample
        window.__motionRecall = null
        if (useRecall) setTimeout(() => {
          const started = performance.now()
          window.__motionRecall = Promise.all(Array.from({ length: 4 }, (_, i) =>
            window.electronAPI.knowledge.search(`怎样让前台动画保持流畅且不受后台向量检索干扰，测试 ${i}`, { limit: 3, enableRerank: false })))
            .then(results => { sample.recall = { success: results.every(r => r.success), count: results.length, duration: performance.now() - started } },
              error => { sample.recall = { error: String(error) } })
        }, 120)
        performance.mark('send-motion-measure-start')
        const observer = new PerformanceObserver(list => sample.longTasks.push(...list.getEntries().map(e => ({ start: e.startTime - sample.start, duration: e.duration }))))
        observer.observe({ type: 'longtask' })
        const tick = now => {
          const moving = document.querySelector('[data-send-flight="moving"]')
          if (moving && sample.movingAt === null) {
            sample.movingAt = now - sample.start
            sample.animations = 1
            sample.nodes = 1
          }
          if (!moving && sample.movingAt !== null && sample.endAt === null) sample.endAt = now - sample.start
          const elapsedAttr = moving?.getAttribute('data-send-flight-elapsed')
          sample.frames.push({ at: now - sample.start, moving: !!moving, elapsed: elapsedAttr !== null && elapsedAttr !== undefined ? Number(elapsedAttr) : null })
          if (now - sample.start < 1000) requestAnimationFrame(tick)
          else observer.disconnect()
        }
        requestAnimationFrame(tick)
      }, { useRecall: !!process.env.E2E_RECALL })
      await input.press('Enter')
      await sleep(1100)
      if (process.env.E2E_RECALL) {
        await page.evaluate(() => window.__motionRecall)
        await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning, undefined, { timeout: 20000 })
      }
      if (process.env.E2E_TRACE) {
        const complete = new Promise(resolve => perfSession.once('Tracing.tracingComplete', resolve))
        await perfSession.send('Tracing.end')
        await complete
        perfSession.off('Tracing.dataCollected', onTrace)
        fs.writeFileSync(attempt === 0 ? process.env.E2E_TRACE : `${process.env.E2E_TRACE}.${attempt}`, JSON.stringify(trace))
      }
      if (process.env.E2E_PROFILE && attempt === 0) {
        const { profile } = await perfSession.send('Profiler.stop')
        fs.writeFileSync(process.env.E2E_PROFILE, JSON.stringify(profile))
      }
      results.push(await page.evaluate(() => {
        const s = window.__motionSample
        const moving = s.frames.filter(f => f.moving)
        const deltas = moving.slice(1).map((f, i) => f.at - moving[i].at)
        const sorted = [...deltas].sort((a,b) => a-b)
        return { onset: s.movingAt, end: s.endAt, firstFrameElapsed: moving[0]?.elapsed ?? null, frames: moving.length, maxGap: Math.max(0,...deltas),
          p95: sorted[Math.floor(sorted.length * .95)] ?? 0, over25ms: deltas.filter(d => d > 25).length,
          stalls: moving.slice(1).flatMap((f, i) => f.at - moving[i].at > 25 ? [{ gap: f.at - moving[i].at, from: moving[i].elapsed, to: f.elapsed, at: f.at }] : []),
          animations: s.animations, nodes: s.nodes, longTasks: s.longTasks, recall: s.recall ?? null }
      }))
    }
    await perfSession.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    await perfSession.detach()
    check('每轮性能采样均覆盖实际发送动画', results.length > 0 && results.every(s => s.frames > 1 && s.animations === 1 && s.firstFrameElapsed !== null))
    console.log('MOTION_PERF', JSON.stringify(results))
    if (process.env.E2E_PERF_OUT) fs.writeFileSync(process.env.E2E_PERF_OUT, JSON.stringify(results, null, 2))
    // 性能采样已产生多轮历史；后续功能回归需要从全新空会话验证首轮行为
    await openAssistant()
    await sleep(300)
  }
  await send('第一轮提问锚点测试')
  let m = await measure()
  check('首轮没有足够历史时新提问留在顶部附近', m.top !== null && m.top > 8 && m.top < m.height * 0.25, JSON.stringify(m))
  await shot('first-turn')
  const before = m.scroll
  await grow('短内容自然展开。')
  await sleep(500)
  m = await measure()
  check('短内容不推动视口', Math.abs(m.scroll - before) < 5, JSON.stringify(m))

  await grow(Array.from({ length: 65 }, (_, i) => `第 ${i + 1} 行，验证长输出跟随。`).join('\n\n'))
  await sleep(1400)
  m = await measure()
  check('长输出继续跟底', m.gap < 5 && m.scroll > 300, JSON.stringify(m))
  await box().evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }))
    el.scrollTop -= 400
  })
  await sleep(250)
  const reading = (await measure()).scroll
  await grow('用户阅读旧内容时，新消息不能抢位置。\n\n'.repeat(10))
  await sleep(600)
  m = await measure()
  check('上翻后暂停跟随', Math.abs(m.scroll - reading) < 5 && m.gap > 100, JSON.stringify(m))
  const button = page.locator('.new-message-indicator:visible').first()
  await button.dispatchEvent('click')
  await sleep(600)
  check('回到最新恢复跟随', (await measure()).gap < 5, JSON.stringify(await measure()))
  await send('已有长历史时的新一轮提问')
  m = await measure()
  check('追问停在靠上的黄金分割', m.top !== null && Math.abs(m.top - m.height * 0.382) < 8, JSON.stringify(m))
  await shot('follow-up')
  await send('下一次追问仍停在黄金分割')
  m = await measure()
  check('连续追问仍停在靠上的黄金分割', m.top !== null && Math.abs(m.top - m.height * 0.382) < 8, JSON.stringify(m))

  if (process.env.E2E_ANIMATION) {
    // 先把上一轮回答撑满视口并回到跟底态，验证「历史对话与新气泡一起向上运动，历史不先瞬移」。
    await grow('用于观察历史对话与新提问同步向上运动的上下文段落。'.repeat(28))
    await sleep(600)
    const beforeSync = await box().evaluate(el => {
      const bubbles = el.querySelectorAll('.message.user')
      const prevUser = bubbles[bubbles.length - 1]
      const rows = el.querySelectorAll('[data-index]')
      const prevLast = rows[rows.length - 1]
      const boxTop = el.getBoundingClientRect().top
      return {
        scrollTop: el.scrollTop,
        prevUserTop: prevUser ? prevUser.getBoundingClientRect().top - boxTop : null,
        prevLastBottom: prevLast ? prevLast.getBoundingClientRect().bottom - boxTop : null,
        prevUserText: prevUser?.textContent?.trim() || '',
      }
    })
    await page.evaluate(() => {
      const el = document.querySelector('.ai-messages')
      const samples = []
      window.__syncSamples = samples
      const start = performance.now()
      const tick = () => {
        if (!el) return
        const boxTop = el.getBoundingClientRect().top
        const moving = el.querySelector('[data-send-flight="moving"]')
        const userBubbles = [...el.querySelectorAll('.message.user')]
        const prevUser = moving
          ? userBubbles.find(b => !b.contains(moving) && b === userBubbles[userBubbles.length - 2])
          : userBubbles[userBubbles.length - 1]
        const prevRows = [...el.querySelectorAll('[data-index]')]
        const movingRow = moving?.closest('[data-index]')
        const movingIdx = movingRow ? prevRows.indexOf(movingRow) : -1
        const prevHistRow = movingIdx > 0 ? prevRows[movingIdx - 1] : null
        samples.push({
          at: performance.now() - start,
          scrollTop: el.scrollTop,
          moving: !!moving,
          elapsed: moving ? Number(moving.getAttribute('data-send-flight-elapsed') ?? 'NaN') : null,
          prevUserTop: prevUser ? prevUser.getBoundingClientRect().top - boxTop : null,
          prevHistBottom: prevHistRow ? prevHistRow.getBoundingClientRect().bottom - boxTop : null,
          newTop: moving ? moving.getBoundingClientRect().top - boxTop : null,
        })
        if (performance.now() - start < 900) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })

    const input = page.locator('[contenteditable="true"]:visible').first()
    await input.fill('真实气泡与历史对话同步向上运动落位，文字与附件整体运动，不再对抗虚拟列表。'.repeat(2) + ' English 👩‍💻 é 123')
    await input.press('Enter')
    const flight = page.locator('[data-send-flight="moving"]')
    await flight.waitFor({ state: 'attached', timeout: 2000 })
    const flightInfo = await page.evaluate(readBubbleFlight)
    check('真实气泡执行合成层入场且无全局浮层和列表平移',
      flightInfo.moving === true
      && flightInfo.hasWillChange
      && Math.abs(flightInfo.tx) <= 28
      && flightInfo.ty >= 0
      && flightInfo.bodyOverlayCount === 0
      && flightInfo.listTransform === '',
      JSON.stringify(flightInfo))
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return tab.agentState.steps.some(step => step.type === 'message' && step.content.includes('测试回答。'))
    }, undefined, { timeout: 700 })
    const held = await box().evaluate(el => ![...el.querySelectorAll('.send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。')))
    check('模型已并行回复但气泡飞入期间暂不排版', held && await flight.count() === 1)
    await shot('send-bubble-midpoint')
    await page.waitForFunction(() => !document.querySelector('[data-send-flight="moving"]'), undefined, { timeout: 2000 })
    const afterSync = await measure()
    const syncReport = await page.evaluate((before) => {
      const moving = (window.__syncSamples || []).filter(s => s.moving)
      const scrolls = moving.map(s => s.scrollTop)
      const distinctScrolls = new Set(scrolls.map(v => Math.round(v))).size
      const monotonicScroll = scrolls.every((v, i) => i === 0 || v >= scrolls[i - 1] - 0.5)
      const newTops = moving.map(s => s.newTop).filter(v => v !== null)
      const monotonicNewUp = newTops.every((v, i) => i === 0 || v <= newTops[i - 1] + 0.5)
      const noOverlap = moving.every(s => s.prevHistBottom === null || s.newTop === null || s.newTop >= s.prevHistBottom - 2)
      const firstScroll = scrolls[0] ?? null
      const lastScroll = scrolls[scrolls.length - 1] ?? null
      return {
        frames: moving.length,
        distinctScrolls,
        monotonicScroll,
        monotonicNewUp,
        noOverlap,
        beforeScroll: before.scrollTop,
        firstScroll,
        lastScroll,
        firstNewTop: newTops[0] ?? null,
        lastNewTop: newTops[newTops.length - 1] ?? null,
      }
    }, beforeSync)
    const totalScrollShift = afterSync.scroll - beforeSync.scrollTop
    check('历史对话不先瞬移，与新气泡经过多帧同步单调向上运动且不叠压',
      totalScrollShift > 120
      && syncReport.frames >= 4
      && syncReport.distinctScrolls >= 4
      && syncReport.monotonicScroll
      && syncReport.monotonicNewUp
      && syncReport.noOverlap
      && syncReport.firstScroll !== null
      && (syncReport.firstScroll - beforeSync.scrollTop) < totalScrollShift * 0.6
      && syncReport.firstNewTop !== null && syncReport.lastNewTop !== null
      && (syncReport.firstNewTop - syncReport.lastNewTop) > 100,
      JSON.stringify({ totalScrollShift, afterSync, syncReport }))
    check('结束后清除动画标记并保持真实消息落位在黄金分割处', await flight.count() === 0
      && await box().evaluate(el => !el.classList.contains('message-send-active'))
      && afterSync.top !== null && Math.abs(afterSync.top - afterSync.height * 0.382) < 8,
      JSON.stringify(afterSync))
    const revealed = await box().evaluate(el => [...el.querySelectorAll('.send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。') && row.getBoundingClientRect().height > 0))
    check('落位后显示已生成回复且没有丢失', revealed)

    await sleep(300)
    await page.evaluate(() => window.__e2eStore.setUploadedDocs(window.__e2eTab, [{
      filename: '这是一份名字很长的动画附件用于验证胶囊样式.txt', filePath: '/tmp/sft-animation-fixture.txt', fileType: 'txt',
      content: '隔离测试附件', fileSize: 18, parseTime: 0,
    }]))
    await page.locator('.composer-root [data-send-attachment]').waitFor({ state: 'attached' })
    const composerChip = page.locator('.composer-root [data-send-attachment]').first()
    const sourceChip = await composerChip.evaluate(chipAppearance)
    check('输入胶囊保留原有紧凑尺寸', sourceChip.height === 20 && sourceChip.visual[7] === '12px' && sourceChip.visual[11] === '10px', JSON.stringify(sourceChip))
    await input.press('End')
    await page.keyboard.insertText(' 请查看这份附件')
    await shot('attachment-in-composer')
    await input.press('Enter')
    await flight.waitFor({ state: 'attached', timeout: 2000 })
    check('附件随真实气泡一起飞入', await flight.locator('[data-send-attachment]').count() === 1)
    await shot('send-attachment')
    await page.evaluate(() => window.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 })))
    check('上翻立即取消动画并恢复消息', await flight.count() === 0
      && await box().evaluate(el => !el.classList.contains('message-send-active')))
    await page.waitForFunction(() => [...document.querySelectorAll('.ai-messages .send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。')), undefined, { timeout: 1000 })
    check('中断动画立即解除回复排版延后', true)

    await sleep(300)
    const wallChip = await page.locator('.ai-messages .send-flight-target [data-send-attachment]').evaluate(chipAppearance)
    check('墙上胶囊与输入外观及尺寸一致', JSON.stringify(sourceChip.visual) === JSON.stringify(wallChip.visual)
      && Math.abs(sourceChip.width - wallChip.width) < 0.5 && sourceChip.height === wallChip.height,
      JSON.stringify({ sourceChip, wallChip }))
    check('墙上胶囊不带删除按钮', await page.locator('.ai-messages .send-flight-target .doc-remove').count() === 0)
    await shot('attachment-on-wall')

    await page.emulateMedia({ reducedMotion: 'reduce' })
    const countBeforeReduce = await page.evaluate(() => window.__flightCount)
    await send('减少动态效果时直接显示消息')
    check('减少动态效果时完全不播放', await page.evaluate(() => window.__flightCount) === countBeforeReduce)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // 运行中补充消息：锚点留白阶段不把视口拽到底部留白处，且不藏起正在进行的回复
    streamNext = true
    await input.fill('请保持这次任务继续运行')
    await input.press('Enter')
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return tab.agentState.isRunning && tab.agentState.steps.some(step => step.type === 'message' && step.content.includes('面板重排测试'))
    })
    await page.waitForFunction(() => !document.querySelector('[data-send-flight="moving"]'))
    const beforeSupplement = await measure()
    await input.fill('任务中追加一句')
    await input.press('Enter')
    await flight.waitFor({ state: 'attached', timeout: 2000 })
    const supplement = await box().evaluate(boxEl => {
      const moving = boxEl.querySelector('[data-send-flight="moving"]')
      const row = moving?.closest('.agent-step-inline')
      return {
        kind: row?.classList.contains('user_supplement') ? 'supplement' : (row?.className || ''),
        replyVisible: (boxEl.textContent || '').includes('面板重排测试'),
        scrollTop: boxEl.scrollTop ?? 0,
        scrollHeight: boxEl.scrollHeight ?? 0,
      }
    })
    check('运行中追加飞入补充气泡', supplement.kind === 'supplement', JSON.stringify(supplement))
    check('追加动画不藏起正在进行的回复', supplement.replyVisible, JSON.stringify(supplement))
    check('锚点留白阶段追加不把视口拽到底部留白处',
      Math.abs(supplement.scrollTop - beforeSupplement.scroll) < 20,
      JSON.stringify({ beforeSupplement, supplement }))
    check('追加动画期间不拉长滚动容器高度',
      Math.abs(supplement.scrollHeight - beforeSupplement.scrollHeight) < 80,
      JSON.stringify({ beforeSupplement, supplement }))
    finishStream?.()
    await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning)
    await page.waitForFunction(() => !document.querySelector('[data-send-flight="moving"]'))

    await page.evaluate(() => window.__e2eStore.setUploadedDocs(window.__e2eTab, [{
      filename: '测试文件夹', filePath: '/tmp/sft-chip-folder', fileType: 'folder', content: '', fileSize: 4096, parseTime: 0,
    }]))
    await composerChip.waitFor({ state: 'attached' })
    const folderSource = await composerChip.evaluate(chipAppearance)
    await input.press('Enter')
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return !tab.agentState.isRunning && tab.agentState.steps.some(s => s.type === 'user_task' && s.attachments?.some(a => a.filename === '测试文件夹'))
    }, undefined, { timeout: 10000 })
    await page.waitForFunction(() => !document.querySelector('[data-send-flight="moving"]'))
    await sleep(100)
    const folderWall = await page.locator('.ai-messages .send-flight-target [data-send-attachment]').evaluate(chipAppearance)
    check('文件夹胶囊样式一致且不显示大小', JSON.stringify(folderSource.visual) === JSON.stringify(folderWall.visual)
      && folderWall.visual[13] === '' && Math.abs(folderSource.width - folderWall.width) < 0.5)

    for (const kind of ['confirm', 'secure']) {
      await input.fill(kind === 'confirm' ? '确认提示不等待动画' : '安全输入不等待动画')
      await input.press('Enter')
      await flight.waitFor({ state: 'attached', timeout: 2000 })
      await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning,
        undefined, { timeout: 700 })
      await page.evaluate(kind => {
        const store = window.__e2eStore
        const tab = store.tabs.find(t => t.id === window.__e2eTab)
        if (kind === 'confirm') store.setAgentPendingConfirm(tab.id, {
          agentId: tab.agentId, toolCallId: 'confirm-e2e', toolName: 'exec', toolArgs: { command: 'echo e2e' }, riskLevel: 'safe',
        })
        else store.setAgentPendingSecureInput(tab.id, {
          agentId: tab.agentId, requestId: 'secure-e2e', prompt: '测试安全输入', skillId: 'e2e', envName: 'TEST_ONLY',
        })
      }, kind)
      const prompt = page.locator(kind === 'confirm' ? '.agent-confirm-inline' : '.agent-secure-input-inline').first()
      await prompt.waitFor({ state: 'visible', timeout: 300 })
      check(kind === 'confirm' ? '确认提示立即结束动画并展示' : '安全输入立即结束动画并展示',
        await flight.count() === 0 && await prompt.isVisible())
      await page.evaluate(kind => {
        const store = window.__e2eStore
        if (kind === 'confirm') store.setAgentPendingConfirm(window.__e2eTab, undefined)
        else store.setAgentPendingSecureInput(window.__e2eTab, undefined)
      }, kind)
    }

    // Esc 立即取消并释放回复
    await input.fill('按 Esc 立即取消动画并显示回复')
    await input.press('Enter')
    await flight.waitFor({ state: 'attached', timeout: 2000 })
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await page.waitForFunction(() => [...document.querySelectorAll('.ai-messages .send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。')), undefined, { timeout: 1000 })
    check('按 Esc 立即取消动画并释放回复且无残留', await flight.count() === 0
      && await box().evaluate(el => !el.classList.contains('message-send-active')))

    const fixture = { filename: '这是一份名字很长的动画附件用于验证胶囊样式.txt', filePath: '/tmp/sft-animation-fixture.txt',
      fileType: 'txt', content: '隔离测试附件', fileSize: 18, parseTime: 0 }
    await page.evaluate(file => window.__e2eStore.setUploadedDocs(window.__e2eTab, [file]), fixture)
    await composerChip.waitFor({ state: 'attached' })
    await page.locator('.composer-root .doc-remove').dispatchEvent('click')
    await sleep(150)
    check('编辑区删除按钮仍能撤下附件', await page.evaluate(() => window.__e2eStore.getUploadedDocs(window.__e2eTab).length) === 0)
    await page.evaluate(file => {
      const store = window.__e2eStore
      store.addAgentStep(window.__e2eTab, { id: 'legacy-user', type: 'user_task', content: '旧消息的附件', attachments: [file], timestamp: Date.now() })
      store.addAgentStep(window.__e2eTab, { id: 'legacy-answer', type: 'message', content: '测试旧消息展示。', timestamp: Date.now() })
    }, fixture)
    await box().evaluate(el => { el.scrollTop = el.scrollHeight })
    await sleep(250)
    await box().evaluate(el => { el.scrollTop = el.scrollHeight })
    const legacyChip = page.locator('.ai-messages .send-flight-target .attachment-chip')
    await legacyChip.waitFor({ state: 'attached' })
    const legacy = await legacyChip.evaluate(chipAppearance)
    check('历史附件列表沿用输入胶囊外观', JSON.stringify(sourceChip.visual) === JSON.stringify(legacy.visual)
      && sourceChip.height === legacy.height && Math.abs(sourceChip.width - legacy.width) < 0.5)
  }

  // 锚点下方仍有约 0.618 屏留白：上移刚超过「离开底部」阈值时，最新正文仍留在视口里。
  await box().evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -110 }))
    el.scrollTop -= 110
  })
  await sleep(250)
  const visibleReading = (await measure()).scroll
  await page.evaluate(() => {
    window.__hintCount = 0
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches('.new-message-indicator')) window.__hintCount++
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
  await grow('仍在可见范围内的新增回复。')
  await sleep(1100)
  const visibleLatest = await box().evaluate(el => {
    const rows = el.querySelectorAll('[data-index]')
    const last = rows[rows.length - 1]
    return !!last && last.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom
  })
  check('锚点留白下离开滚动条底部但回复仍可见', visibleLatest && (await measure()).gap > 100)
  check('可见回复增长不弹出新消息提示', await page.evaluate(() => window.__hintCount === 0)
    && await page.locator('.new-message-indicator:visible').count() === 0)
  check('可见回复增长不抢阅读位置', Math.abs((await measure()).scroll - visibleReading) < 5)
  // 新步骤会让 virtua 在下一帧才挂载行；未挂载不能直接断言它在视口下方。
  const newVisibleStep = await page.evaluate(() => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    return { agentId: tab.agentId || tab.id, step: {
      id: 'e2e-visible-new-row', type: 'thinking', content: '新增的一行也仍然可见。', timestamp: Date.now(),
    } }
  })
  await app.evaluate(({ BrowserWindow }, payload) => {
    BrowserWindow.getAllWindows()[0].webContents.send('agent:step', payload)
  }, newVisibleStep)
  await sleep(700)
  const newRowVisible = await box().evaluate(el => {
    const rows = el.querySelectorAll('[data-index]')
    const last = rows[rows.length - 1]
    return !!last && last.getBoundingClientRect().bottom < el.getBoundingClientRect().bottom
  })
  check('新增步骤仍在视口内', newRowVisible && await box().getByText('新增的一行也仍然可见。', { exact: false }).count() > 0)
  check('新增可见步骤不误弹提示（含挂载过程）', await page.evaluate(() => window.__hintCount === 0)
    && await page.locator('.new-message-indicator:visible').count() === 0)
  await grow('新增回复确实超出视口时应提示。\n\n'.repeat(65))
  await sleep(1100)
  await grow('测量后继续追加一句。')
  await sleep(500)
  check('新增正文超出视口才提示且不抢位置', await page.locator('.new-message-indicator:visible').count() === 1
    && Math.abs((await measure()).scroll - visibleReading) < 5)
  // 前一行收缩后，末行要等 virtua 重新测量才上移；提示不能停在旧坐标。
  const shortened = await page.evaluate(() => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    const message = [...tab.agentState.steps].reverse().find(s => s.type === 'message')
    return { agentId: tab.agentId || tab.id, step: { ...message, content: '收缩后的回复。' } }
  })
  await app.evaluate(({ BrowserWindow }, payload) => {
    BrowserWindow.getAllWindows()[0].webContents.send('agent:step', payload)
  }, shortened)
  await sleep(700)
  const settled = await box().evaluate(el => {
    const last = [...el.querySelectorAll('[data-index]')].at(-1)
    return last && last.getBoundingClientRect().bottom < el.getBoundingClientRect().bottom
  })
  check('前行收缩后最新步骤回到视口', settled)
  check('重新测量后清除过期的新消息提示', await page.locator('.new-message-indicator:visible').count() === 0)
  await shot('settled-visible')
  await grow('再次超出视口的回复。\n\n'.repeat(65))
  await sleep(700)
  await page.locator('.new-message-indicator:visible').first().dispatchEvent('click')
  await sleep(600)
  check('点击提示后清除提示并恢复跟随', await page.locator('.new-message-indicator:visible').count() === 0
    && (await measure()).gap < 5)
  { // 产出物面板开合与持续输出的真实重排回归
    await grow('这段历史内容用于触发窄栏与宽栏之间明显的换行高度差。'.repeat(100))
    await sleep(500)
    await page.evaluate(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
      const artifacts = pinia._s.get('assistantArtifact')
      artifacts.open(window.__e2eTab, { renderer: 'markdown', title: '重排测试', content: '# 临时产出物\n只用于隔离界面测试。' })
    })
    await page.locator('.canvas-panel:visible').waitFor({ state: 'visible' })
    await sleep(800)
    streamNext = true
    const input = page.locator('[contenteditable="true"]:visible').first()
    await input.fill('关闭产出物面板时，这条用户消息应该保持原来的可视高度。'.repeat(3))
    await input.press('Enter')
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return tab.agentState.isRunning && tab.agentState.steps.some(s => s.type === 'message' && s.content.includes('面板重排测试'))
    })
    await page.waitForFunction(() => !document.querySelector('[data-send-flight="moving"]'))
    await sleep(150)
    const position = () => box().evaluate(el => {
      const rows = el.querySelectorAll('.message.user')
      const rect = rows[rows.length - 1]?.getBoundingClientRect()
      return { top: rect ? rect.top - el.getBoundingClientRect().top : null, right: rect?.right, width: el.clientWidth, scroll: el.scrollTop, min: el.lastElementChild?.style.minHeight }
    })
    const narrow = await position()
    await box().evaluate(el => {
      window.__reflowPositions = []
      const start = performance.now()
      const tick = () => {
        const rows = el.querySelectorAll('.message.user')
        const rect = rows[rows.length - 1]?.getBoundingClientRect()
        window.__reflowPositions.push(rect ? rect.top - el.getBoundingClientRect().top : null)
        if (performance.now() - start < 700) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    await page.locator('.artifact-chrome-btn[aria-expanded="true"]:visible').first().dispatchEvent('click')
    await sleep(800)
    const wide = await position()
    check('流式输出中关闭产出物面板只拓宽对话', wide.width > narrow.width + 100 && wide.right > narrow.right, JSON.stringify({ narrow, wide }))
    check('关闭面板后用户消息保持原来高度', narrow.top !== null && wide.top !== null && Math.abs(wide.top - narrow.top) < 5, JSON.stringify({ narrow, wide }))
    const reflowPositions = await page.evaluate(() => window.__reflowPositions)
    check('关闭过程中用户消息不发生纵向跳动', reflowPositions.length > 2 && reflowPositions.every(y => y !== null && Math.abs(y - narrow.top) < 5), JSON.stringify(reflowPositions))
    await page.locator('.artifact-chrome-btn:has(.lucide-panel-right-open):visible').first().dispatchEvent('click')
    await sleep(800)
    await page.locator('.canvas-panel:visible').waitFor({ state: 'visible' })
    const reopened = await position()
    check('重新展开面板也保持用户消息高度', reopened.width < wide.width - 100 && Math.abs(reopened.top - narrow.top) < 5, JSON.stringify({ narrow, reopened }))
    await box().evaluate(el => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -140 }))
      el.scrollTop -= 140
    })
    await sleep(250)
    const readingBeforeClose = await position()
    await page.locator('.artifact-chrome-btn:has(.lucide-panel-right-close):visible').first().dispatchEvent('click')
    await sleep(800)
    const readingAfterClose = await position()
    check('上翻阅读时关闭面板也保持用户消息高度', readingBeforeClose.top > 20 && Math.abs(readingAfterClose.top - readingBeforeClose.top) < 5, JSON.stringify({ readingBeforeClose, readingAfterClose }))
    const replyStillVisible = await box().evaluate(el => {
      const last = [...el.querySelectorAll('[data-index]')].at(-1)
      return !!last && last.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1
    })
    check('重排后回复仍在视口内且不误弹新消息提示', replyStillVisible && await page.locator('.new-message-indicator:visible').count() === 0)
    check('关闭面板后模型仍在并行输出', await page.evaluate(() => window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning))
    finishStream?.()
    await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning)
  }
  check('界面无未捕获异常', pageErrors.length === 0, pageErrors.join('\n'))
  if (failures.length) process.exitCode = 1
} finally {
  finishStream?.()
  try {
    // 测试可能故意留下确认／安全输入，不能让产品的退出确认把回归进程永远挂住。
    // 只针对此隔离实例兜底；正常路径仍先执行完整的退出清理。
    await app.evaluate(({ app }) => { setTimeout(() => app.exit(0), 5000).unref() }).catch(() => {})
    await app.close()
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await devServer?.close()
    if (!process.env.E2E_KEEP) fs.rmSync(dataDir, { recursive: true, force: true })
  }
}
