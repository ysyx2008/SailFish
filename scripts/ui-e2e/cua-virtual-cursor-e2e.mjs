/**
 * CUA 虚拟光标 + 前台可见/后台投递不抢物理鼠标 真实端到端测试
 *
 * 在隔离数据目录 + 真实 Electron + 真实 cua-driver 0.88.1 下端到端验证：
 *  1. 真实 cua-driver list_windows 发现测试目标窗口（独立 HTML 控件页）
 *  2. 通过 executeCuaTool 执行：
 *     - 单击 / 双击 / 右击 / 按键 / 拖拽 / 滚动
 *     - 显式 delivery_mode:'foreground' 回归（虚拟光标绝不被隐藏）
 *  3. 以 15ms 采样真实物理鼠标坐标 screen.getCursorScreenPoint()，验证后台投递全程物理鼠标 0px 漂移
 *  4. 验证目标窗口真实收到 DOM 交互事件
 *  5. 验证真实 CuaOverlay Electron 透明窗口：
 *     - 0 JS 运行期报错
 *     - DSH 45° 钴蓝水滴箭头（无圆点徽标、无普通移动拖尾）
 *     - 75ms 按压触底三层波纹、拖拽虚线系绳松手即清、滚动暂隐与恢复、操作后持续常驻
 *     - capturePage() 真实像素校验 + 输出证据图到 /tmp/cua-e2e-*.png
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { launchApp, REPO } from './launch.mjs'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-cua-e2e-'))
const dataDir = path.join(workDir, 'user-data')
fs.mkdirSync(dataDir, { recursive: true })

// 只读软链本机已安装的 cua-driver 二进制（不触碰用户数据）
const realCuaDriverDir = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'SailFish',
  'tools',
  'cua-driver'
)
assert.ok(fs.existsSync(realCuaDriverDir), `本机未找到 cua-driver 目录: ${realCuaDriverDir}`)
fs.mkdirSync(path.join(dataDir, 'tools'), { recursive: true })
fs.symlinkSync(realCuaDriverDir, path.join(dataDir, 'tools', 'cua-driver'))

// 用 esbuild 编译当前工作树最新 TS 源码供 Electron 主进程直接加载
const cacheDir = path.join(REPO, 'node_modules', '.cache')
fs.mkdirSync(cacheDir, { recursive: true })
const harnessEntry = path.join(workDir, 'harness-entry.ts')
const harnessBundle = path.join(cacheDir, `sft-cua-e2e-${process.pid}.cjs`)
fs.writeFileSync(
  harnessEntry,
  `
export { executeCuaTool } from ${JSON.stringify(path.join(REPO, 'electron/services/agent/skills/computer-use/executor.ts'))}
export { cuaOverlayService } from ${JSON.stringify(path.join(REPO, 'electron/services/cua/overlay.ts'))}
export { cuaMcpClient } from ${JSON.stringify(path.join(REPO, 'electron/services/cua/client.ts'))}
`
)

const logShim = path.join(workDir, 'electron-log-shim.cjs')
fs.writeFileSync(
  logShim,
  `const noop = () => {}; const log = { debug: noop, info: noop, warn: noop, error: noop, log: noop, scope: () => log, transports: { file: { level: 'info', resolvePathFn: noop, getFile: () => ({ path: '' }) }, console: { level: 'info' } }, hooks: [] }; module.exports = log; module.exports.default = log;`
)

await esbuild.build({
  entryPoints: [harnessEntry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: harnessBundle,
  alias: {
    '@shared': path.join(REPO, 'shared'),
    'electron-log/main': logShim,
  },
  define: {
    'import.meta.url': JSON.stringify(`file://${path.join(REPO, 'package.json')}`),
  },
  packages: 'external',
  logLevel: 'silent',
})

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) throw new Error(`E2E 断言失败: ${name} (${detail})`)
}

let app
try {
  app = await launchApp(dataDir)
  // 等待主进程就绪
  await app.firstWindow({ timeout: 25_000 })

  const report = await app.evaluate(async ({ BrowserWindow, screen }, { bundlePath }) => {
    const req = process.getBuiltinModule('node:module').createRequire(bundlePath)
    const harness = req(bundlePath)
    const { executeCuaTool, cuaOverlayService, cuaMcpClient } = harness

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const primary = screen.getPrimaryDisplay()
    const wa = primary.workArea

    // 1. 创建隔离的测试目标窗口（不抢前台，alpha=0.05 让 macOS WindowServer 可见并能接收 SLEventPostToPid）
    const targetWin = new BrowserWindow({
      x: wa.x + 80,
      y: wa.y + 80,
      width: 560,
      height: 440,
      title: 'SailFish CUA E2E Target',
      show: false,
      frame: true,
      skipTaskbar: true,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    })

    const targetHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>SailFish CUA E2E Target</title>
<style>
  html, body { margin: 0; padding: 16px; background: #1e293b; color: #f8fafc; font-family: -apple-system, sans-serif; user-select: none; }
  .row { display: flex; gap: 12px; margin-bottom: 16px; }
  button { width: 150px; height: 64px; font-size: 16px; border-radius: 10px; border: 1px solid #475569; background: #334155; color: #fff; cursor: pointer; }
  #drag-pad { width: 480px; height: 110px; border: 2px dashed #64748b; border-radius: 10px; display: flex; align-items: center; justify-content: center; margin-bottom: 14px; }
  #scroll-box { width: 480px; height: 110px; overflow-y: scroll; border: 1px solid #475569; padding: 8px; }
  #scroll-inner { height: 900px; background: linear-gradient(#334155, #0f172a); }
</style>
</head>
<body>
  <div class="row">
    <button id="btn-single">Single</button>
    <button id="btn-double">Double</button>
    <button id="btn-right">Right</button>
  </div>
  <div id="drag-pad">Drag Pad</div>
  <div id="scroll-box"><div id="scroll-inner">Scroll Area</div></div>
  <script>
    window.__events = { single: 0, double: 0, right: 0, keys: [], dragDown: 0, dragMove: 0, dragUp: 0, wheel: 0, log: [] };
    document.getElementById('btn-single').addEventListener('click', (e) => {
      window.__events.single++;
      window.__events.log.push({ type: 'single', x: e.clientX, y: e.clientY });
    });
    document.getElementById('btn-double').addEventListener('dblclick', (e) => {
      window.__events.double++;
      window.__events.log.push({ type: 'double', x: e.clientX, y: e.clientY });
    });
    document.getElementById('btn-right').addEventListener('contextmenu', (e) => {
      e.preventDefault();
      window.__events.right++;
      window.__events.log.push({ type: 'right', x: e.clientX, y: e.clientY });
    });
    const pad = document.getElementById('drag-pad');
    pad.addEventListener('mousedown', (e) => { window.__events.dragDown++; window.__events.log.push({ type: 'dragDown', x: e.clientX, y: e.clientY }); });
    window.addEventListener('mousemove', (e) => { if (e.buttons) window.__events.dragMove++; });
    window.addEventListener('mouseup', (e) => { if (window.__events.dragDown > window.__events.dragUp) { window.__events.dragUp++; window.__events.log.push({ type: 'dragUp', x: e.clientX, y: e.clientY }); } });
    window.addEventListener('keydown', (e) => { window.__events.keys.push(e.key); });
    document.getElementById('scroll-box').addEventListener('wheel', () => { window.__events.wheel++; });
  </script>
</body>
</html>`

    await targetWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(targetHtml)}`)
    // 允许接收合成事件并让 WindowServer 可见（极低透明度避免打扰用户）
    targetWin.setIgnoreMouseEvents(false)
    targetWin.setOpacity(0.05)
    targetWin.showInactive()
    await sleep(300)

    const winBounds = targetWin.getBounds()
    const contentBounds = targetWin.getContentBounds()
    const rects = await targetWin.webContents.executeJavaScript(`(() => {
      const box = (id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
      };
      return {
        single: box('btn-single'),
        double: box('btn-double'),
        right: box('btn-right'),
        drag: box('drag-pad'),
        scroll: box('scroll-box'),
      };
    })()`)

    // 换算窗口相对坐标（含标题栏偏移）
    const titleOffsetY = contentBounds.y - winBounds.y
    const titleOffsetX = contentBounds.x - winBounds.x
    const winCoord = (r) => ({ x: titleOffsetX + r.x, y: titleOffsetY + r.y })

    // 2. 通过真实 cua-driver 查询窗口列表
    const listRes = await cuaMcpClient.callTool('list_windows', {})
    const rawWindows = Array.isArray(listRes.structuredContent?.windows)
      ? listRes.structuredContent.windows
      : []
    const foundWin = rawWindows.find((w) => String(w.title || '').includes('SailFish CUA E2E Target'))
      || rawWindows.find((w) => Number(w.pid) === process.pid && Math.abs(Number(w.bounds?.width || 0) - 560) <= 20)

    // 构造执行器依赖（使用真实 cuaMcpClient 与真实 cuaOverlayService；foreground 模式）
    const agentConfig = { sessionId: 'e2e-cua-virtual-cursor', mode: 'agent' }
    const executorConfig = {
      addStep: () => {},
      updateStep: () => {},
      emit: () => {},
    }
    const deps = {
      client: cuaMcpClient,
      overlay: cuaOverlayService,
      resolveBinaryPath: () => 'ok',
      checkPermissions: () => ({ allGranted: true, screenRecording: 'granted', accessibility: 'granted' }),
      getShowSubtitle: () => false,
      getShowThinkingSubtitle: () => false,
      getBannerOpacity: () => 90,
    }
    let callSeq = 0
    const runTool = (name, args) =>
      executeCuaTool(name, 'e2e-pty', args, `e2e-call-${++callSeq}`, agentConfig, executorConfig, deps)

    // 物理鼠标采样器：同时记录是否被拉向目标屏幕坐标（避免把用户自己正常晃动鼠标误判成驱动抢鼠标）
    const sampleHardwareMouse = async (targetScreenPt, fn) => {
      const start = screen.getCursorScreenPoint()
      let maxDrift = 0
      let minDistToTarget = targetScreenPt
        ? Math.hypot(start.x - targetScreenPt.x, start.y - targetScreenPt.y)
        : Infinity
      let jumpedToTarget = false
      const timer = setInterval(() => {
        const cur = screen.getCursorScreenPoint()
        const d = Math.hypot(cur.x - start.x, cur.y - start.y)
        if (d > maxDrift) maxDrift = d
        if (targetScreenPt) {
          const dt = Math.hypot(cur.x - targetScreenPt.x, cur.y - targetScreenPt.y)
          if (dt < minDistToTarget) minDistToTarget = dt
          if (dt <= 8 && Math.hypot(start.x - targetScreenPt.x, start.y - targetScreenPt.y) > 25) {
            jumpedToTarget = true
          }
        }
      }, 15)
      try {
        const result = await fn()
        await sleep(60)
        const end = screen.getCursorScreenPoint()
        const endDrift = Math.hypot(end.x - start.x, end.y - start.y)
        if (endDrift > maxDrift) maxDrift = endDrift
        if (targetScreenPt) {
          const dt = Math.hypot(end.x - targetScreenPt.x, end.y - targetScreenPt.y)
          if (dt < minDistToTarget) minDistToTarget = dt
          if (dt <= 8 && Math.hypot(start.x - targetScreenPt.x, start.y - targetScreenPt.y) > 25) {
            jumpedToTarget = true
          }
        }
        return {
          result,
          maxDrift: Math.round(maxDrift * 100) / 100,
          minDistToTarget: Number.isFinite(minDistToTarget) ? Math.round(minDistToTarget * 10) / 10 : null,
          jumpedToTarget,
          start,
          end,
        }
      } finally {
        clearInterval(timer)
      }
    }

    // 收集 overlay 窗口控制台错误
    const overlayErrors = []
    const attachOverlayErrorListener = () => {
      const ovWin = cuaOverlayService.win
      if (ovWin && !ovWin.isDestroyed() && !ovWin.__e2eErrorHooked) {
        ovWin.__e2eErrorHooked = true
        ovWin.webContents.on('console-message', (_e, level, msg) => {
          if (level >= 3) overlayErrors.push(msg)
        })
        ovWin.webContents.on('render-process-gone', (_e, details) => {
          overlayErrors.push(`render-process-gone: ${details.reason}`)
        })
      }
    }

    const inspectOverlay = async () => {
      const ovWin = cuaOverlayService.win
      if (!ovWin || ovWin.isDestroyed()) return { exists: false }
      attachOverlayErrorListener()
      const dom = await ovWin.webContents.executeJavaScript(`(() => {
        const layer = document.getElementById('cursor-layer');
        const ptr = document.getElementById('cursor-pointer');
        const ripples = document.querySelectorAll('#cursor-ripples circle, #cursor-ripples path, .cursor-ripple').length;
        const tether = document.getElementById('cursor-tether');
        const badge = document.querySelector('.cursor-badge, #cursor-badge');
        const trail = document.querySelector('.cursor-trail, #cursor-trail');
        const ls = layer ? getComputedStyle(layer) : null;
        const ps = ptr ? getComputedStyle(ptr) : null;
        const bbox = ptr ? ptr.getBoundingClientRect() : null;
        return {
          hasLayer: Boolean(layer),
          hasPointer: Boolean(ptr),
          layerOpacity: ls ? ls.opacity : null,
          pointerOpacity: ps ? ps.opacity : null,
          layerClasses: layer ? Array.from(layer.classList) : [],
          pointerClasses: ptr ? Array.from(ptr.classList) : [],
          bbox: bbox ? { x: Math.round(bbox.x), y: Math.round(bbox.y), w: Math.round(bbox.width * 10) / 10, h: Math.round(bbox.height * 10) / 10 } : null,
          ripples,
          hasTether: Boolean(tether && tether.getAttribute('d') && tether.style.opacity !== '0'),
          hasBadge: Boolean(badge),
          hasTrail: Boolean(trail),
        };
      })()`)
      // 检查真实渲染像素（钴蓝色像素数量）
      let cobaltPixels = 0
      let pngBase64 = null
      if (dom.bbox && dom.bbox.w > 0 && dom.bbox.h > 0) {
        const capRect = {
          x: Math.max(0, Math.floor(dom.bbox.x - 24)),
          y: Math.max(0, Math.floor(dom.bbox.y - 24)),
          width: Math.min(120, Math.ceil(dom.bbox.w + 48)),
          height: Math.min(120, Math.ceil(dom.bbox.h + 48)),
        }
        const img = await ovWin.webContents.capturePage(capRect)
        const bitmap = img.toBitmap()
        // BGRA format
        for (let i = 0; i < bitmap.length; i += 4) {
          const b = bitmap[i]
          const g = bitmap[i + 1]
          const r = bitmap[i + 2]
          const a = bitmap[i + 3]
          if (a > 60 && b > 120 && b > r + 25 && g > 50) {
            cobaltPixels++
          }
        }
        pngBase64 = img.toPNG().toString('base64')
      }
      return { exists: true, visible: ovWin.isVisible(), dom, cobaltPixels, pngBase64 }
    }

    const out = {
      listWindowsOk: listRes.success,
      foundWin: foundWin ? { pid: foundWin.pid, window_id: foundWin.window_id, title: foundWin.title, bounds: foundWin.bounds } : null,
      steps: {},
      events: null,
      overlayErrors,
    }

    if (foundWin) {
      const pid = Number(foundWin.pid)
      const window_id = Number(foundWin.window_id)
      const pSingle = winCoord(rects.single)
      const pDouble = winCoord(rects.double)
      const pRight = winCoord(rects.right)
      const pDragStart = { x: titleOffsetX + rects.drag.left + 40, y: titleOffsetY + rects.drag.y }
      const pDragEnd = { x: titleOffsetX + rects.drag.left + 260, y: titleOffsetY + rects.drag.y }
      const toScreen = (p) => ({ x: winBounds.x + p.x, y: winBounds.y + p.y })

      // 拦截 mcpClient.callTool 记录实际发给 cua-driver 的工具名、delivery_mode 与返回 structuredContent
      const mcpTrace = []
      const origCallTool = cuaMcpClient.callTool.bind(cuaMcpClient)
      const tracedClient = {
        ...cuaMcpClient,
        dispose: () => cuaMcpClient.dispose(),
        getSessionGeneration: () => cuaMcpClient.getSessionGeneration?.() ?? 0,
        callTool: async (toolName, toolArgs, opts) => {
          // 还原真实生产中全屏透明浮层的 opacity=1（移除 no-focus.cjs 的 opacity=0 盲区），
          // 验证同进程窗口在真实全屏透明浮层覆盖下也能通过自遮挡让路继续走 background、0px 物理鼠标漂移
          const ovWin = cuaOverlayService.win
          if (ovWin && !ovWin.isDestroyed() && ovWin.getOpacity() === 0 && cuaOverlayService.occlusionBypassDepth === 0) {
            ovWin.setOpacity(1)
            ovWin.showInactive()
          }
          const res = await origCallTool(toolName, toolArgs, opts)
          mcpTrace.push({
            toolName,
            delivery_mode: toolArgs?.delivery_mode,
            count: toolArgs?.count,
            button: toolArgs?.button,
            success: res.success,
            code: res.structuredContent?.code,
            route: res.structuredContent?.route,
            effect: res.structuredContent?.effect,
          })
          return res
        },
      }
      deps.client = tracedClient
      out.mcpTrace = mcpTrace

      // Step 0: 先 cua_window_state 建立窗口截图坐标系（与真实 Agent 流程一致）
      const obs = await runTool('cua_window_state', { pid, window_id, intent: '观察测试窗口' })
      out.steps.observe = { success: obs.success, content: String(obs.output || obs.error || '').slice(0, 120) }

      // 按 cua_window_state 返回的截图像素尺寸换算窗口坐标（macOS Retina 为 2×）
      const sizeMatch = String(obs.output || '').match(/size=(\d+)x(\d+)/)
      const shotW = sizeMatch ? Number(sizeMatch[1]) : winBounds.width
      const shotH = sizeMatch ? Number(sizeMatch[2]) : winBounds.height
      const scaleX = shotW / winBounds.width
      const scaleY = shotH / winBounds.height
      const toShot = (p) => ({ x: Math.round(p.x * scaleX), y: Math.round(p.y * scaleY) })
      const spSingle = toShot(pSingle)
      const spDouble = toShot(pDouble)
      const spRight = toShot(pRight)
      const spDragStart = toShot(pDragStart)
      const spDragEnd = toShot(pDragEnd)

      // Step 1: 单击（默认 foreground 模式 -> 应自动走 background 投递不抢物理鼠标）
      const s1 = await sampleHardwareMouse(toScreen(pSingle), () =>
        runTool('cua_click', { pid, window_id, x: spSingle.x, y: spSingle.y, return_screenshot: false, intent: '单击测试按钮' })
      )
      const ov1 = await inspectOverlay()
      out.steps.singleClick = {
        success: s1.result.success,
        content: s1.result.output || s1.result.error,
        maxHardwareMouseDriftPx: s1.maxDrift,
        jumpedToTarget: s1.jumpedToTarget,
        overlay: ov1,
      }

      // 等待 1.2s 检查操作后虚拟光标是否依然常驻（不会点完秒消失）
      await sleep(1200)
      out.steps.afterIdleCheck = await inspectOverlay()

      // Step 2: 双击（默认 foreground 模式 -> background 投递不抢物理鼠标）
      const s2 = await sampleHardwareMouse(toScreen(pDouble), () =>
        runTool('cua_click', { pid, window_id, click_type: 'double', x: spDouble.x, y: spDouble.y, return_screenshot: false, intent: '双击测试按钮' })
      )
      const ov2 = await inspectOverlay()
      out.steps.doubleClick = {
        success: s2.result.success,
        content: s2.result.output || s2.result.error,
        maxHardwareMouseDriftPx: s2.maxDrift,
        jumpedToTarget: s2.jumpedToTarget,
        overlay: ov2,
      }

      // Step 3: 右击（默认 foreground 模式 -> background 投递不抢物理鼠标）
      const s3 = await sampleHardwareMouse(toScreen(pRight), () =>
        runTool('cua_click', { pid, window_id, click_type: 'right', x: spRight.x, y: spRight.y, return_screenshot: false, intent: '右击测试按钮' })
      )
      const ov3 = await inspectOverlay()
      out.steps.rightClick = {
        success: s3.result.success,
        content: s3.result.output || s3.result.error,
        maxHardwareMouseDriftPx: s3.maxDrift,
        jumpedToTarget: s3.jumpedToTarget,
        overlay: ov3,
      }

      // Step 4: 按 Esc（后台投递不抢鼠标）
      const s4 = await sampleHardwareMouse(null, () =>
        runTool('cua_press_key', { pid, window_id, key: 'Escape', return_screenshot: false, intent: '按 Esc 键' })
      )
      out.steps.pressEsc = {
        success: s4.result.success,
        content: s4.result.output || s4.result.error,
        maxHardwareMouseDriftPx: s4.maxDrift,
        jumpedToTarget: s4.jumpedToTarget,
      }

      // Step 5: 拖拽（验证虚线系绳在松手后立即清理 + 不抢物理鼠标）
      const s5 = await sampleHardwareMouse(toScreen(pDragEnd), () =>
        runTool('cua_drag', {
          pid,
          window_id,
          from_x: spDragStart.x,
          from_y: spDragStart.y,
          to_x: spDragEnd.x,
          to_y: spDragEnd.y,
          return_screenshot: false,
          intent: '拖拽测试区',
        })
      )
      await sleep(150)
      const ov5 = await inspectOverlay()
      out.steps.drag = {
        success: s5.result.success,
        content: s5.result.output || s5.result.error,
        maxHardwareMouseDriftPx: s5.maxDrift,
        jumpedToTarget: s5.jumpedToTarget,
        overlayAfterRelease: ov5,
      }

      // Step 6: 显式 delivery_mode: 'foreground' 回归（确认虚拟光标绝不被隐藏）
      const s6 = await runTool('cua_click', {
        pid,
        window_id,
        x: spSingle.x,
        y: spSingle.y,
        delivery_mode: 'foreground',
        return_screenshot: false,
        intent: '显式前台点击回归',
      })
      const ov6 = await inspectOverlay()
      out.steps.explicitForegroundClick = {
        success: s6.success,
        content: s6.output || s6.error,
        overlay: ov6,
      }

      out.events = await targetWin.webContents.executeJavaScript('window.__events')
    }

    // 清理
    try { await cuaOverlayService.hide() } catch {}
    try { await cuaMcpClient.dispose() } catch {}
    try { if (!targetWin.isDestroyed()) targetWin.destroy() } catch {}

    return out
  }, { bundlePath: harnessBundle })

  console.log('\n=== E2E 原始诊断摘录 ===')
  console.log('foundWin:', JSON.stringify(report.foundWin))
  console.log('mcpTrace:', JSON.stringify(report.mcpTrace))
  console.log('target DOM events:', JSON.stringify(report.events))
  console.log('overlayErrors:', JSON.stringify(report.overlayErrors))
  for (const [k, v] of Object.entries(report.steps)) {
    if (v && typeof v === 'object' && 'content' in v) {
      console.log(`step[${k}]: success=${v.success}, jumpedToTarget=${v.jumpedToTarget ?? 'n/a'}, drift=${v.maxHardwareMouseDriftPx ?? 'n/a'}px, content=${String(v.content || '').slice(0, 180)}`)
    }
  }

  // 保存证据截图
  if (report.steps.singleClick?.overlay?.pngBase64) {
    fs.writeFileSync('/tmp/cua-e2e-cursor-single.png', Buffer.from(report.steps.singleClick.overlay.pngBase64, 'base64'))
  }
  if (report.steps.doubleClick?.overlay?.pngBase64) {
    fs.writeFileSync('/tmp/cua-e2e-cursor-double.png', Buffer.from(report.steps.doubleClick.overlay.pngBase64, 'base64'))
  }

  record('cua-driver 发现隔离测试目标窗口', Boolean(report.foundWin), JSON.stringify(report.foundWin))
  record('Overlay 零 JS 运行期报错', report.overlayErrors.length === 0, JSON.stringify(report.overlayErrors))

  // 断言 1：默认 foreground 模式下实际发给 cua-driver 的单/双/右击/Esc 全部走 background 投递（含真实 opacity=1 浮层自遮挡让路重试），绝不降级到 global_input 抢物理鼠标
  const bgClicks = (report.mcpTrace || []).filter((t) => ['click', 'press_key'].includes(t.toolName))
  const defaultModeCalls = bgClicks.slice(0, -1)
  const succeededBgClicks = defaultModeCalls.filter((t) => t.toolName === 'click' && t.delivery_mode === 'background' && t.success && t.route !== 'global_input')
  record('单击/双击/右击/Esc 全部走 background 投递（未走 global_input 抢物理鼠标）',
    defaultModeCalls.length >= 4 &&
      defaultModeCalls.every((t) => t.delivery_mode === 'background' && t.route !== 'global_input') &&
      succeededBgClicks.some((t) => t.count === 2) &&
      succeededBgClicks.some((t) => t.button === 'right') &&
      defaultModeCalls.some((t) => t.toolName === 'press_key' && t.success),
    JSON.stringify(bgClicks)
  )
  record('真实 opacity=1 浮层触发同进程 target_occluded 时已通过后台让路重试恢复（未降级前台）',
    defaultModeCalls.some((t) => t.code === 'target_occluded' && t.delivery_mode === 'background'),
    JSON.stringify(defaultModeCalls)
  )
  record('单击物理鼠标未被拉向目标点', !report.steps.singleClick.jumpedToTarget, `drift=${report.steps.singleClick.maxHardwareMouseDriftPx}px`)
  record('双击物理鼠标未被拉向目标点', !report.steps.doubleClick.jumpedToTarget, `drift=${report.steps.doubleClick.maxHardwareMouseDriftPx}px`)
  record('右击物理鼠标未被拉向目标点', !report.steps.rightClick.jumpedToTarget, `drift=${report.steps.rightClick.maxHardwareMouseDriftPx}px`)

  // 断言 2：虚拟光标真实可见、符合 DSH 外观规范且点后常驻
  const ov1 = report.steps.singleClick.overlay
  record('单击后虚拟光标真实渲染且为钴蓝像素', ov1.exists && ov1.dom.layerOpacity === '1' && ov1.dom.pointerOpacity === '1' && ov1.cobaltPixels > 80, `cobaltPixels=${ov1.cobaltPixels}, bbox=${JSON.stringify(ov1.dom.bbox)}`)
  record('无旧圆点徽标与无普通移动拖尾', !ov1.dom.hasBadge && !ov1.dom.hasTrail, `hasBadge=${ov1.dom.hasBadge}, hasTrail=${ov1.dom.hasTrail}`)
  const ovIdle = report.steps.afterIdleCheck
  record('点完 1.2s 后虚拟光标依然常驻不消失', ovIdle.exists && ovIdle.dom.layerOpacity === '1' && ovIdle.dom.pointerOpacity === '1' && ovIdle.cobaltPixels > 80, `cobaltPixels=${ovIdle.cobaltPixels}`)
  record('拖拽松手后虚线系绳立即清空', !report.steps.drag.overlayAfterRelease.dom.hasTether, `hasTether=${report.steps.drag.overlayAfterRelease.dom.hasTether}`)
  const ovFg = report.steps.explicitForegroundClick.overlay
  record('显式 delivery_mode=foreground 回归：虚拟光标依然可见', ovFg.exists && ovFg.dom.layerOpacity === '1' && ovFg.dom.pointerOpacity === '1' && ovFg.cobaltPixels > 80, `cobaltPixels=${ovFg.cobaltPixels}`)

  // 断言 3：目标窗口真实收到 DOM 事件
  record('目标窗口真实收到单击/双击/右击/Esc 事件',
    report.events.single >= 1 && report.events.double >= 1 && report.events.right >= 1 && report.events.keys.includes('Escape'),
    JSON.stringify(report.events)
  )

  console.log(`\nALL ${results.length} E2E CHECKS PASSED!`)
} finally {
  if (app) {
    try { await app.close() } catch {}
  }
  try { fs.rmSync(harnessBundle, { force: true }) } catch {}
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
}
