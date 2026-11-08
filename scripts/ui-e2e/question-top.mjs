/**
 * 新一轮提问置顶：隔离数据、真实窗口，沿用现有暂停和恢复跟随。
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


function readJoinedRise() {
  const flying = document.querySelector('.message-send-transition.is-moving')
  const motion = document.querySelector('[data-send-rise]')?.getAnimations()[0]
  if (!flying || !motion) return { missing: true, layerAnimations: flying ? flying.getAnimations().length : null }
  const y = frame => new DOMMatrix(frame.transform).m42
  const frames = motion.effect.getKeyframes()
  const shift = y(frames[0])
  const join = frames.length >= 3 ? frames[1].offset : 0
  const runFrames = [...flying.querySelectorAll('[data-send-run]')]
    .map(node => node.getAnimations()[0]?.effect.getKeyframes())
    .find(list => list && list.length >= 2)
  const text = runFrames ? {
    y0: y(runFrames[0]),
    yJoin: runFrames.length >= 3 ? y(runFrames[1]) : y(runFrames[0]),
    y1: y(runFrames[runFrames.length - 1]),
    join: runFrames.length >= 3 ? runFrames[1].offset : 0,
  } : null
  const timing = motion.effect.getTiming()
  const flightStart = [...flying.getAnimations({ subtree: true })].map(animation => animation.startTime).find(time => time != null)
  return {
    join, shift, text,
    held: frames.length < 3 || Math.abs(y(frames[1]) - shift) < 0.5,
    together: !!text && text.y1 < text.yJoin - 4,
    sameJoin: !!text && Math.abs((text.join || 0) - join) < 0.001,
    upward: !!text && text.y1 < text.y0 - 8,
    to: y(frames[frames.length - 1]),
    duration: timing.duration,
    easing: timing.easing,
    sameStart: motion.startTime != null && motion.startTime === flightStart,
    layerAnimations: flying.getAnimations().length,
  }
}

const box = () => page.locator('.ai-messages:visible').first()
async function send(text) {
  const input = page.locator('[contenteditable="true"]:visible').first()
  await input.fill(text)
  await input.press('Enter')
  await page.waitForFunction(() => {
    const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
    return !tab.agentState.isRunning && tab.agentState.steps.some(step => step.type === 'message' && step.content.includes('测试回答。'))
  }, undefined, { timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('.message-send-transition, [data-send-rise]'))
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
      scroll: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight,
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
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches('.message-send-transition')) window.__flightCount++
      }
    }).observe(document.body, { childList: true })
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
      await input.fill(process.env.E2E_MOTION_TEXT === 'short' ? '你好' : '测量文字移动时的连续性，观察冷启动和连续发送的帧间隔。保留边飞边排版，让动画自然到达新的提问位置。'.repeat(2))
      await page.evaluate(({ useRecall, simpleMotion }) => {
        const sample = { start: performance.now(), frames: [], longTasks: [], movingAt: null, endAt: null, animations: 0, nodes: 0 }
        window.__motionSample = sample
        // 仅性能对照替换视觉素材；真实发送、模型请求、滚动和后台任务保持运行。
        // 不取消移除节点上的动画，避免触发产品的 ready/finished 取消路径。
        let simpleObserver
        if (simpleMotion) {
          simpleObserver = new MutationObserver(() => {
            const layer = document.querySelector('.message-send-transition.is-preparing')
            if (!layer || layer.children.length < 2) return
            const background = layer.firstElementChild
            for (const child of [...layer.children].slice(1)) child.remove()
            background.style.background = '#7b9cff'
            sample.simpleMotion = true
            simpleObserver.disconnect()
          })
          simpleObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })
        }
        window.__motionRecall = null
        if (useRecall) setTimeout(() => {
          const started = performance.now()
          window.__motionRecall = Promise.all(Array.from({ length: 4 }, (_, i) =>
            window.electronAPI.knowledge.search(`怎样让前台动画保持流畅且不受后台向量检索干扰，测试 ${i}`, { limit: 3, enableRerank: false })))
            .then(results => { sample.recall = { success: results.every(r => r.success), count: results.length, duration: performance.now() - started } },
              error => { sample.recall = { error: String(error) } })
        }, 250)
        performance.mark('send-motion-measure-start')
        const observer = new PerformanceObserver(list => sample.longTasks.push(...list.getEntries().map(e => ({ start: e.startTime - sample.start, duration: e.duration }))))
        observer.observe({ type: 'longtask' })
        const tick = now => {
          const layer = document.querySelector('.message-send-transition.is-moving')
          if (layer && sample.movingAt === null) {
            sample.movingAt = now - sample.start
            sample.animations = layer.getAnimations({ subtree: true }).length
            sample.nodes = layer.querySelectorAll('*').length
          }
          if (!layer && sample.movingAt !== null && sample.endAt === null) sample.endAt = now - sample.start
          sample.frames.push({ at: now - sample.start, moving: !!layer, elapsed: layer?.getAnimations({ subtree: true })[0]?.currentTime ?? null })
          if (now - sample.start < 1500) requestAnimationFrame(tick)
          else { observer.disconnect(); simpleObserver?.disconnect() }
        }
        requestAnimationFrame(tick)
      }, { useRecall: !!process.env.E2E_RECALL, simpleMotion: !!process.env.E2E_SIMPLE_MOTION })
      await input.press('Enter')
      await sleep(1800)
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
          simpleMotion: !!s.simpleMotion, animations: s.animations, nodes: s.nodes, longTasks: s.longTasks, recall: s.recall ?? null }
      }))
    }
    await perfSession.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    await perfSession.detach()
    check('每轮性能采样均覆盖实际发送动画', results.length > 0 && results.every(s => s.frames > 1 && s.animations > 0 && s.firstFrameElapsed !== null))
    if (process.env.E2E_SIMPLE_MOTION) check('极简色块对照仅保留背景一条动画', results.every(s => s.simpleMotion && s.nodes === 1 && s.animations === 1))
    console.log('MOTION_PERF', JSON.stringify(results))
    if (process.env.E2E_PERF_OUT) fs.writeFileSync(process.env.E2E_PERF_OUT, JSON.stringify(results, null, 2))
  }
  await send('第一轮提问置顶测试')
  let m = await measure()
  check('首轮提问置顶', m.top !== null && Math.abs(m.top - 12) < 5, JSON.stringify(m))
  await shot('first-turn')
  const before = m.scroll
  await grow('短内容自然展开。')
  await sleep(500)
  m = await measure()
  check('短内容不推动视口', Math.abs(m.scroll - before) < 5, JSON.stringify(m))
  if (process.env.E2E_ANIMATION) {
    const input = page.locator('[contenteditable="true"]:visible').first()
    await input.fill('历史停在中间时，文字先并到末尾再一起上升')
    await page.evaluate(() => {
      const list = document.querySelector('.ai-messages')
      const find = () => [...list.querySelectorAll('.message.user')].find(node => node.textContent?.includes('第一轮提问置顶测试'))
      const origin = find()?.getBoundingClientRect().top ?? null
      window.__upperJump = 0
      window.__preparingFlash = false
      const tick = () => {
        const top = find()?.getBoundingClientRect().top
        if (origin != null && top != null) window.__upperJump = Math.max(window.__upperJump, Math.abs(top - origin))
        if (list.querySelector('.thinking-spinner-inline')) window.__preparingFlash = true
        if (document.querySelector('.message-send-transition.is-moving')) return
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    await input.press('Enter')
    await page.locator('.message-send-transition.is-moving').waitFor({ state: 'attached', timeout: 2000 })
    const upper = await page.evaluate(() => ({ jump: window.__upperJump, preparing: window.__preparingFlash }))
    check('上沿历史按回车不上下抖', upper.jump < 16, JSON.stringify(upper))
    check('回车后不先闪出正在准备', upper.preparing === false, JSON.stringify(upper))
    const mid = await page.evaluate(readJoinedRise)
    check('短历史先并入末尾再一起上移', mid.join > 0.25 && mid.held && mid.together && mid.sameJoin
      && mid.upward && mid.to === 0 && mid.duration === 800 && mid.sameStart && mid.layerAnimations === 0, JSON.stringify(mid))
    await page.waitForFunction(() => !document.querySelector('.message-send-transition, [data-send-rise]'))
    await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning)
  }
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
  check('追问置顶', m.top !== null && Math.abs(m.top - 12) < 5, JSON.stringify(m))
  await shot('follow-up')
  await send('下一次追问仍置顶')
  m = await measure()
  check('连续追问置顶', m.top !== null && Math.abs(m.top - 12) < 5, JSON.stringify(m))
  if (process.env.E2E_ANIMATION) {
    await page.evaluate(() => {
      window.__flightCount = 0
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof Element && node.matches('.message-send-transition')) window.__flightCount++
        }
      }).observe(document.body, { childList: true })
    })
    const input = page.locator('[contenteditable="true"]:visible').first()
    await input.fill('边移动边排版，让这一段文字从输入框的行位置平滑进入消息气泡。文字与附件一起移动，换行也应该连贯。'.repeat(2) + ' English 👩‍💻 é 123')
    await page.evaluate(() => {
      const find = () => [...document.querySelectorAll('.ai-messages .message.user')].find(node => node.textContent?.includes('下一次追问仍置顶'))
      const origin = find()?.getBoundingClientRect().top ?? null
      window.__riseJump = 0
      const tick = () => {
        const node = find()
        const top = node?.getBoundingClientRect().top
        if (origin != null && top != null) window.__riseJump = Math.max(window.__riseJump, Math.abs(top - origin))
        if (document.querySelector('.message-send-transition.is-moving')) {
          window.__riseJumpAtMove = origin != null && top != null ? Math.abs(top - origin) : null
          return
        }
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    await input.press('Enter')
    const flight = page.locator('.message-send-transition.is-moving')
    await flight.waitFor({ state: 'attached', timeout: 2000 }).catch(async error => {
      console.error(await box().evaluate(el => [...el.querySelectorAll('.send-flight-target .message-content')].map(node => ({
        html: node.outerHTML, visibility: getComputedStyle(node).visibility, display: getComputedStyle(node).display,
        rect: node.getBoundingClientRect().toJSON(),
      }))))
      throw error
    })
    await page.waitForFunction(() => window.__riseJumpAtMove != null)
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return tab.agentState.steps.some(step => step.type === 'message' && step.content.includes('测试回答。'))
    }, undefined, { timeout: 700 })
    const held = await box().evaluate(el => ![...el.querySelectorAll('.send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。')))
    check('模型已并行回复但动画期间暂不排版', held && await flight.count() === 1)
    const jumped = await page.evaluate(() => ({ jump: window.__riseJump, atMove: window.__riseJumpAtMove }))
    check('回车后已有对话不先跳走', jumped.jump < 16 && jumped.atMove != null && jumped.atMove < 16, JSON.stringify(jumped))
    const rise = await page.evaluate(readJoinedRise)
    check('长历史并入后和文字同一段上移', rise.shift > 40 && rise.held && rise.together && rise.sameJoin
      && rise.upward && rise.to === 0 && rise.duration === 800
      && rise.easing === 'cubic-bezier(0.08, 1, 0.12, 1)' && rise.sameStart && rise.layerAnimations === 0, JSON.stringify(rise))
    const layout = await flight.evaluate(el => {
      const animations = el.getAnimations({ subtree: true })
      const starts = animations.map(animation => animation.startTime)
      for (const animation of animations) { animation.pause(); animation.currentTime = 250 }
      for (const animation of document.querySelector('[data-send-rise]')?.getAnimations() ?? []) {
        animation.pause(); animation.currentTime = 250
      }
      const changes = animations.slice(1).filter(a => a.effect.getKeyframes()[0].transform).map(a => {
        const frames = a.effect.getKeyframes()
        return [frames[0].transform, frames[1].transform]
      })
      const layoutProperties = animations.flatMap(a => a.effect.getKeyframes()).some(f => ['left', 'top', 'width', 'height'].some(key => key in f))
      return { synchronized: starts.length > 1 && starts.every(time => time !== null && time === starts[0]), count: changes.length, glyphs: el.querySelectorAll('[data-send-run] > span').length,
        animations: animations.length, layoutProperties, layerAnimations: el.getAnimations().length,
        rows: new Set(changes.map(f => Math.round(new DOMMatrix(f[1]).m42 - new DOMMatrix(f[0]).m42))).size }
    })
    check('所有动画使用同一个起跑时刻', layout.synchronized, JSON.stringify(layout))
    const placeholderOpacity = await input.evaluate(el => getComputedStyle(el.querySelector('p'), '::before').opacity)
    check('占位字不与移动副本重叠', placeholderOpacity === '0')
    check('文字移动期间有排版过渡', layout.glyphs > 30 && layout.rows > 1, JSON.stringify(layout))
    const timing = await flight.evaluate(el => el.getAnimations({ subtree: true })[0].effect.getTiming())
    check('发送动画为 800 毫秒并使用更明显的减速曲线', timing.duration === 800 && timing.easing === 'cubic-bezier(0.08, 1, 0.12, 1)', JSON.stringify(timing))
    check('文字合并运动且不逐帧改变布局', layout.animations < 20 && !layout.layoutProperties, JSON.stringify(layout))
    check('飞入层不再单独下凹', layout.layerAnimations === 0, JSON.stringify(layout.layerAnimations))
    await shot('send-reflow-midpoint')
    const endpoint = await flight.evaluate(el => {
      for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = 800
      for (const animation of document.querySelector('[data-send-rise]')?.getAnimations() ?? []) animation.currentTime = 800
      const glyphs = [...el.querySelectorAll('[data-send-run] > span')].map(node => node.getBoundingClientRect())
      const target = document.querySelector('.ai-messages.message-send-active .send-flight-target .message-content')
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
      const expected = []
      while (walker.nextNode()) {
        const node = walker.currentNode
        for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(node.textContent)) {
          if (!segment.trim()) continue
          const range = document.createRange()
          range.setStart(node, index); range.setEnd(node, index + segment.length)
          expected.push(range.getBoundingClientRect())
        }
      }
      return { count: glyphs.length, maxError: Math.max(...glyphs.map((rect, i) => expected[i]
        ? Math.max(Math.abs(rect.left - expected[i].left), Math.abs(rect.top - expected[i].top)) : Infinity)) }
    })
    check('合并动画的每字落点仍与真实排版一致', endpoint.count > 30 && endpoint.maxError < 1, JSON.stringify(endpoint))
    await page.waitForFunction(() => !document.querySelector('.message-send-transition'), undefined, { timeout: 2000 })
    check('结束后清除副本并恢复真实消息', await flight.count() === 0
      && await box().evaluate(el => !el.classList.contains('message-send-active')
        && !el.querySelector('[data-send-rise]')
        && !el.lastElementChild?.style.transform))
    const revealed = await box().evaluate(el => [...el.querySelectorAll('.send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。') && getComputedStyle(row).contentVisibility === 'visible' && row.getBoundingClientRect().height > 0))
    check('落位后显示已生成回复且没有丢失', revealed)
    check('落位后恢复输入占位提示', await input.evaluate(el => getComputedStyle(el.querySelector('p'), '::before').opacity) !== '0')

    await sleep(1200)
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
    check('附件以完整胶囊参与移动', await flight.locator('[data-send-attachment]').count() === 1)
    const movingChip = await flight.locator('[data-send-attachment]').evaluate(chipAppearance)
    check('移动途中保持输入胶囊外观', JSON.stringify(sourceChip.visual) === JSON.stringify(movingChip.visual)
      && Math.abs(sourceChip.height - movingChip.height) < 0.5, JSON.stringify({ sourceChip, movingChip }))
    await shot('send-attachment')
    await page.evaluate(() => window.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 })))
    check('上翻立即取消动画并恢复消息', await flight.count() === 0
      && await box().evaluate(el => !el.classList.contains('message-send-active')))
    check('中断动画立即解除回复排版延后', await box().evaluate(el => [...el.querySelectorAll('.send-reply-deferred')]
      .every(row => getComputedStyle(row).contentVisibility === 'visible')))

    await sleep(1800)
    const wallChip = await page.locator('.ai-messages .send-flight-target [data-send-attachment]').evaluate(chipAppearance)
    check('墙上胶囊与输入外观及尺寸一致', JSON.stringify(sourceChip.visual) === JSON.stringify(wallChip.visual)
      && Math.abs(sourceChip.width - wallChip.width) < 0.5 && sourceChip.height === wallChip.height,
      JSON.stringify({ sourceChip, wallChip }))
    check('墙上胶囊不带删除按钮', await page.locator('.ai-messages .send-flight-target .doc-remove').count() === 0)
    await shot('attachment-on-wall')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const count = await page.evaluate(() => window.__flightCount)
    await send('减少动态效果时直接显示消息')
    check('减少动态效果时完全不播放', await page.evaluate(() => window.__flightCount) === count)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    streamNext = true
    await input.fill('请保持这次任务继续运行')
    await input.press('Enter')
    await page.waitForFunction(() => {
      const tab = window.__e2eStore.tabs.find(t => t.id === window.__e2eTab)
      return tab.agentState.isRunning && tab.agentState.steps.some(step => step.type === 'message' && step.content.includes('面板重排测试'))
    })
    await page.waitForFunction(() => !document.querySelector('.message-send-transition'))
    await input.fill('任务中追加一句')
    await input.press('Enter')
    await flight.waitFor({ state: 'attached', timeout: 2000 })
    const supplement = await page.evaluate(() => {
      const target = document.querySelector('.send-flight-target')
      const content = target?.querySelector('.step-content')
      const flying = document.querySelector('.message-send-transition.is-moving')
      const motion = document.querySelector('[data-send-rise]')?.getAnimations()[0]
      const frames = motion?.effect.getKeyframes()
      const flightStart = [...(flying?.getAnimations({ subtree: true }) ?? [])].map(animation => animation.startTime).find(time => time != null)
      return {
        kind: target?.classList.contains('user_supplement') ? 'supplement' : (target?.className || ''),
        hidden: !!content && getComputedStyle(content).visibility === 'hidden',
        replyVisible: (document.querySelector('.ai-messages')?.textContent || '').includes('面板重排测试'),
        from: frames ? new DOMMatrix(frames[0].transform).m42 : null,
        to: frames ? new DOMMatrix(frames[frames.length - 1].transform).m42 : null,
        sameStart: !!motion && motion.startTime != null && motion.startTime === flightStart,
      }
    })
    check('运行中追加飞入补充气泡', supplement.kind === 'supplement' && supplement.hidden, JSON.stringify(supplement))
    check('追加动画不藏起正在进行的回复', supplement.replyVisible, JSON.stringify(supplement))
    // 提问还停在置顶留白里时，补上一句不会把上面的对话顶走，也就没有第二次上移。
    check('追加顶走已有对话时一起上移', supplement.from == null
      || (supplement.from > 8 && supplement.to === 0 && supplement.sameStart), JSON.stringify(supplement))
    finishStream?.()
    await page.waitForFunction(() => !window.__e2eStore.tabs.find(t => t.id === window.__e2eTab).agentState.isRunning)
    await page.waitForFunction(() => !document.querySelector('.message-send-transition'))
    await page.evaluate(() => window.__e2eStore.setUploadedDocs(window.__e2eTab, [{
      filename: '测试文件夹', filePath: '/tmp/sft-chip-folder', fileType: 'folder', content: '', fileSize: 4096, parseTime: 0,
    }]))
    await composerChip.waitFor({ state: 'attached' })
    const folderSource = await composerChip.evaluate(chipAppearance)
    await input.press('Enter')
    await sleep(1800)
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
    await input.fill('准备阶段中断也能正常显示回复')
    await page.evaluate(() => {
      window.__primingCancelled = false
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.message-send-transition.is-preparing')) return
        observer.disconnect()
        window.__primingCancelled = true
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] })
    })
    await input.press('Enter')
    await page.waitForFunction(() => window.__primingCancelled, undefined, { timeout: 2000 })
    await page.waitForFunction(() => [...document.querySelectorAll('.ai-messages .send-reply-deferred')]
      .some(row => row.textContent.includes('测试回答。')), undefined, { timeout: 700 })
    check('准备阶段取消也释放回复且不残留动画', await page.locator('.message-send-transition').count() === 0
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
  // 置顶后仍有一屏留白：离开滚动条底部不代表最新正文已经离开视口。
  await box().evaluate(el => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -140 }))
    el.scrollTop -= 140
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
  check('置顶留白下离开滚动条底部但回复仍可见', visibleLatest && (await measure()).gap > 100)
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
    await page.waitForFunction(() => !document.querySelector('.message-send-transition, [data-send-rise]'))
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
    check('重排后可见的回复不误弹新消息提示', await page.locator('.new-message-indicator:visible').count() === 0)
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
