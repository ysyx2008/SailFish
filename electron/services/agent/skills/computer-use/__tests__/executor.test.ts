import { describe, it, expect, vi } from 'vitest'
import type { AgentConfig } from '../../../types'
import type { ToolExecutorConfig } from '../../../tools/types'
import { BuiltinSkillEnablement } from '../../enablement'
import { getSkill } from '../../registry'
import { createSkillSession } from '../../skill-loader'
import '../index'
import {
  executeCuaTool,
  buildToolBannerStatus,
  buildCursorMovesForTool,
  canUseBackgroundDelivery,
  isSelfOverlayOcclusion,
  shouldFallbackToForeground,
  parseWindowListSnapshot,
  diffWindowSnapshots,
  selectSameAppFollowUpWindow,
  formatWindowChangeNotice,
  clearWindowAppNameCache,
  resolveScreenPoint,
  buildMacosDesktopScrollArgs,
  parseDesktopScreenshotCoordSpace,
  validateWindowCoordinateBounds,
  sanitizeBackgroundDeliveryHint,
  type CuaExecutorDeps,
} from '../executor'
import { getCuaWorkMode, setCuaWorkMode, CUA_WORK_MODE_CONFIG_KEY } from '../../../../cua'

function makeConfig(
  executionMode: AgentConfig['executionMode'] = 'relaxed',
  relaxedConfirmModerate = false
): AgentConfig {
  return {
    executionMode,
    commandRiskPolicy: relaxedConfirmModerate ? { relaxedConfirmModerate: true } : undefined,
  } as unknown as AgentConfig
}

function makeExecutor(approved = true): ToolExecutorConfig {
  const signal = new AbortController().signal
  return {
    addStep: vi.fn(),
    waitForConfirmation: vi.fn().mockResolvedValue(approved),
    getAbortSignal: () => signal,
  } as unknown as ToolExecutorConfig
}

describe('computer-use builtin skill', () => {
  it('registers as opt-in (defaultEnabled: false) and respects BuiltinSkillEnablement', () => {
    const skill = getSkill('computer-use')
    expect(skill).toBeDefined()
    expect(skill?.defaultEnabled).toBe(false)
    expect(skill?.tools.length).toBe(14)

    const store = new Map<string, unknown>()
    const enablement = new BuiltinSkillEnablement({
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => store.set(k, v),
    } as any)

    expect(enablement.isEnabled('computer-use')).toBe(false)
    enablement.setEnabled('computer-use', true)
    expect(enablement.isEnabled('computer-use')).toBe(true)
    expect(store.get('enabledOptInSkills')).toContain('computer-use')
  })

  it('returns clear guidance when cua-driver is not installed', async () => {
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn(), dispose: vi.fn() },
      resolveBinaryPath: () => null,
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const res = await executeCuaTool('cua_list_windows', '', {}, 'tc-1', makeConfig(), makeExecutor(), deps)
    expect(res.success).toBe(false)
    expect(res.error).toContain('设置 → 集成 → 操作电脑')
  })

  it('reports missing macOS permissions before invoking driver', async () => {
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn(), dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'denied', accessibility: 'granted', allGranted: false }),
    }
    const res = await executeCuaTool('cua_list_windows', '', {}, 'tc-2', makeConfig(), makeExecutor(), deps)
    expect(res.success).toBe(false)
    expect(res.error).toContain('屏幕录制')
    expect(deps.client.callTool).not.toHaveBeenCalled()
  })

  it('forwards read-only window state with images and skips confirmation', async () => {
    const callTool = vi.fn().mockResolvedValue({
      success: true,
      content: '{"elements": []}',
      images: ['data:image/png;base64,AAA'],
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const executor = makeExecutor()
    const res = await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 123, window_id: 456 },
      'tc-3',
      makeConfig('relaxed', true),
      executor,
      deps
    )
    expect(res.success).toBe(true)
    expect(res.images).toEqual(['data:image/png;base64,AAA'])
    expect(executor.waitForConfirmation).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledWith(
      'get_window_state',
      expect.objectContaining({ pid: 123, window_id: 456, include_screenshot: true }),
      expect.any(Object)
    )
  })

  it('defaults interactive clicks to background delivery on macOS and maps double click', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
    }
    const executor = makeExecutor(true)
    const res = await executeCuaTool(
      'cua_click',
      '',
      { click_type: 'double', element_token: 'el_1' },
      'tc-4',
      makeConfig('relaxed', true),
      executor,
      deps
    )
    expect(res.success).toBe(true)
    expect(executor.waitForConfirmation).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledWith(
      'double_click',
      { element_token: 'el_1', delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('routes cua_press_key to hotkey when keys array is provided', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const res = await executeCuaTool(
      'cua_press_key',
      '',
      { keys: ['cmd', 'v'] },
      'tc-5',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'hotkey',
      { keys: ['cmd', 'v'], delivery_mode: 'foreground' },
      expect.any(Object)
    )
  })

  it('passes timeoutMs and AbortSignal through to cua driver client', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const executor = makeExecutor()
    await executeCuaTool('cua_list_windows', '', {}, 'tc-6', makeConfig('free'), executor, deps)
    expect(callTool).toHaveBeenCalledWith(
      'list_windows',
      { on_screen_only: true },
      expect.objectContaining({ timeoutMs: 15_000, signal: expect.any(AbortSignal) })
    )
  })

  it('defaults work mode to foreground and persists foreground/background toggles', () => {
    const store = new Map<string, unknown>()
    const cfg = {
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => store.set(k, v),
    }
    expect(getCuaWorkMode(cfg)).toBe('foreground')
    expect(setCuaWorkMode(cfg, 'background')).toBe('background')
    expect(store.get(CUA_WORK_MODE_CONFIG_KEY)).toBe('background')
    expect(getCuaWorkMode(cfg)).toBe('background')
    expect(setCuaWorkMode(cfg, 'foreground')).toBe('foreground')
    expect(getCuaWorkMode(cfg)).toBe('foreground')
  })

  it('allows on-demand foreground delivery and bring_to_front in background work mode without blocking on extra confirmation', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const release = vi.fn()
    const beginForegroundGuard = vi.fn().mockReturnValue({
      signal: new AbortController().signal,
      isEmergencyStopped: () => false,
      release,
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }

    // relaxed（替我审批）与 free 模式下按需借用前台不再绕过策略弹窗卡住，但仍开启前台急停护栏
    const scrollExecutor = makeExecutor(true)
    const scrollRes = await executeCuaTool(
      'cua_scroll',
      '',
      { direction: 'down', x: 300, y: 400, delivery_mode: 'foreground' },
      'tc-bg-fg-1',
      makeConfig('relaxed'),
      scrollExecutor,
      deps
    )
    expect(scrollExecutor.waitForConfirmation).not.toHaveBeenCalled()
    expect(scrollRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'scroll',
      { direction: 'down', x: 300, y: 400, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(beginForegroundGuard).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()

    // bring_to_front 同样不再触发额外审批，但在 strict 模式下仍遵循全局确认策略
    const frontExecutor = makeExecutor(true)
    const frontRes = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'bring_to_front', pid: 100, window_id: 200, return_screenshot: false },
      'tc-bg-fg-2',
      makeConfig('relaxed'),
      frontExecutor,
      deps
    )
    expect(frontExecutor.waitForConfirmation).not.toHaveBeenCalled()
    expect(frontRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'bring_to_front',
      { pid: 100, window_id: 200 },
      expect.any(Object)
    )

    const strictExecutor = makeExecutor(false)
    const strictRes = await executeCuaTool(
      'cua_scroll',
      '',
      { direction: 'down', delivery_mode: 'foreground' },
      'tc-bg-strict',
      makeConfig('strict'),
      strictExecutor,
      deps
    )
    expect(strictExecutor.waitForConfirmation).toHaveBeenCalledOnce()
    expect(strictRes.success).toBe(false)
  })

  it('uses background delivery with bring_to_front visibility on macOS in foreground work mode', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
    }

    const clickRes = await executeCuaTool(
      'cua_click',
      '',
      { element_token: 'el_2' },
      'tc-fg-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(clickRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'click',
      { element_token: 'el_2', delivery_mode: 'background' },
      expect.any(Object)
    )

    const frontRes = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'bring_to_front', pid: 100, window_id: 200 },
      'tc-fg-2',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(frontRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'bring_to_front',
      { pid: 100, window_id: 200 },
      expect.any(Object)
    )

    const menuRes = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'invoke_menu', pid: 100, window_id: 200, path: ['File', 'Save'] },
      'tc-fg-3',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(menuRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'invoke_menu',
      { pid: 100, window_id: 200, path: ['File', 'Save'], delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('captures follow-up screenshot after interactive action when pid and window_id are given', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: '{"elements": []}',
        images: ['data:image/png;base64,AFTER'],
      })
    const sleep = vi.fn().mockResolvedValue(undefined)
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep,
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 50, y: 60, settle_ms: 150 },
      'tc-fu-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(res.images).toEqual(['data:image/png;base64,AFTER'])
    expect(sleep).toHaveBeenCalledWith(150, expect.any(AbortSignal))
    expect(callTool).toHaveBeenNthCalledWith(
      1,
      'bring_to_front',
      { pid: 10, window_id: 20 },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'click',
      { pid: 10, window_id: 20, x: 50, y: 60, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'get_window_state',
      {
        pid: 10,
        window_id: 20,
        include_screenshot: true,
        include_accessibility_tree: false,
        max_image_dimension: 1280,
      },
      expect.objectContaining({ timeoutMs: 8_000 })
    )
  })

  it('skips follow-up screenshot when return_screenshot is false', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'typed' })
    const sleep = vi.fn().mockResolvedValue(undefined)
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep,
    }

    const res = await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 10, window_id: 20, text: 'hello', return_screenshot: false },
      'tc-fu-2',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(sleep).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledTimes(2)
    expect(callTool).toHaveBeenNthCalledWith(
      1,
      'bring_to_front',
      { pid: 10, window_id: 20 },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'type_text',
      { pid: 10, window_id: 20, text: 'hello', delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('includes accessibility tree in follow-up output when requested', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({ success: true, content: 'pressed' })
      .mockResolvedValueOnce({
        success: true,
        content: '{"elements":[{"token":"el_new"}]}',
        images: ['data:image/png;base64,TREE'],
      })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 10, window_id: 20, key: 'Return', include_accessibility_tree: true },
      'tc-fu-3',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(res.images).toEqual(['data:image/png;base64,TREE'])
    expect(res.output).toContain('el_new')
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'get_window_state',
      expect.objectContaining({ include_accessibility_tree: true }),
      expect.any(Object)
    )
  })

  it('keeps primary action successful if follow-up screenshot fails', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({ success: true, content: 'clicked close' })
      .mockResolvedValueOnce({ success: false, content: '', error: 'window closed' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 10, y: 10 },
      'tc-fu-4',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('clicked close')
    expect(res.output).toContain('跟进截图未获取')
  })

  it('handles cua_annotate show and clear as safe without requiring cua-driver or permissions', async () => {
    const showAnnotations = vi.fn().mockResolvedValue({ count: 2, durationMs: 8000 })
    const clear = vi.fn()
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn(), dispose: vi.fn() },
      resolveBinaryPath: () => null,
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'denied', accessibility: 'denied', allGranted: false }),
      overlay: {
        showAnnotations,
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear,
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }

    const executor = makeExecutor(false)
    const showRes = await executeCuaTool(
      'cua_annotate',
      '',
      {
        action: 'show',
        items: [
          { type: 'circle', x: 300, y: 200, label: '点这里' },
          { type: 'arrow', from_x: 200, from_y: 120, to_x: 290, to_y: 195 },
        ],
      },
      'tc-ann-1',
      makeConfig('strict'),
      executor,
      deps
    )

    expect(showRes.success).toBe(true)
    expect(showRes.output).toContain('2 处指路标注')
    expect(executor.waitForConfirmation).not.toHaveBeenCalled()
    expect(showAnnotations).toHaveBeenCalledOnce()

    const clearRes = await executeCuaTool(
      'cua_annotate',
      '',
      { action: 'clear' },
      'tc-ann-2',
      makeConfig('strict'),
      executor,
      deps
    )
    expect(clearRes.success).toBe(true)
    expect(clear).toHaveBeenCalledOnce()
  })

  it('activates foreground overlay highlight guard and reports double-Esc emergency stop', async () => {
    const release = vi.fn()
    const ctrl = new AbortController()
    let stopped = false
    const beginForegroundGuard = vi.fn().mockImplementation(() => ({
      signal: ctrl.signal,
      isEmergencyStopped: () => stopped,
      release,
    }))

    const callTool = vi.fn().mockImplementation(async () => {
      stopped = true
      ctrl.abort()
      return { success: false, content: '', error: '操作已取消', aborted: true }
    })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { x: 420, y: 310 },
      'tc-fg-stop',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(beginForegroundGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        highlightItems: [{ type: 'circle', x: 420, y: 310, radius: 38, color: 'accent' }],
        banner: expect.stringContaining('点击目标'),
      })
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('连按两次 Esc')
    expect(release).toHaveBeenCalledOnce()
  })

  it('shows blue action hint banner on background interactive actions without triggering foreground guard', async () => {
    const showActionHint = vi.fn()
    const beginForegroundGuard = vi.fn()
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'scrolled' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint,
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }

    const res = await executeCuaTool(
      'cua_scroll',
      '',
      { direction: 'down', x: 500, y: 360 },
      'tc-bg-hint',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(beginForegroundGuard).not.toHaveBeenCalled()
    expect(showActionHint).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '滚动页面',
        tone: 'blue',
        highlightItems: [{ type: 'circle', x: 500, y: 360, radius: 38, color: 'blue', scrollDirection: 'down' }],
      })
    )
  })

  it('shows green action hint banner on read-only observation tools', async () => {
    const showActionHint = vi.fn()
    const callTool = vi.fn().mockResolvedValue({ success: true, content: '[]' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint,
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }

    const res = await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 10, window_id: 20 },
      'tc-ro-hint',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(showActionHint).toHaveBeenNthCalledWith(1, {
      banner: '查看画面',
      tone: 'green',
    })
    expect(showActionHint).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        banner: '查看画面',
        tone: 'green',
      })
    )
  })

  it('shows red error subtitle banner when desktop action fails', async () => {
    const showActionHint = vi.fn()
    const callTool = vi.fn().mockResolvedValue({ success: false, content: '', error: '目标窗口已关闭' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint,
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { x: 100, y: 120 },
      'tc-err-hint',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(false)
    expect(showActionHint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        banner: '本步出错',
        tone: 'red',
      })
    )
  })

  it('keeps persistent subtitle active across steps with thinking transition and closes on run finish', async () => {
    const setPersistentStatus = vi.fn()
    const endPersistentSession = vi.fn()
    const finishListeners: Array<(outcome: { aborted: boolean; failed: boolean }) => void> = []
    const executor = {
      ...makeExecutor(),
      onRunFinished: (fn: (outcome: { aborted: boolean; failed: boolean }) => void) => {
        finishListeners.push(fn)
        return () => {}
      },
    }

    const callTool = vi.fn().mockResolvedValue({ success: true, content: '[]' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus,
        endPersistentSession,
        clear: vi.fn(),
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }

    const res = await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 10, window_id: 20 },
      'tc-persist-1',
      makeConfig('free'),
      executor,
      deps
    )

    expect(res.success).toBe(true)
    expect(setPersistentStatus).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        banner: '查看画面',
        tone: 'green',
        pulse: true,
      })
    )
    expect(setPersistentStatus).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        banner: '查看画面',
        tone: 'green',
        transitionToThinkingAfterMs: 2_500,
        thinkingBanner: '准备下一步…',
      })
    )
    expect(endPersistentSession).not.toHaveBeenCalled()
    expect(finishListeners).toHaveLength(1)

    // 整轮任务结束后自动收尾
    finishListeners[0]({ aborted: false, failed: false })
    expect(endPersistentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '已完成操作',
        tone: 'green',
      })
    )
  })

  it('formats common key names like Return and PageDown into Chinese labels', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const executor = makeExecutor(true)
    await executeCuaTool('cua_press_key', '', { key: 'Return' }, 'tc-k1', makeConfig('free'), executor, deps)
    await executeCuaTool('cua_press_key', '', { key: 'PageDown' }, 'tc-k2', makeConfig('free'), executor, deps)

    expect(executor.addStep).toHaveBeenCalledWith(expect.objectContaining({ content: '按下回车键' }))
    expect(executor.addStep).toHaveBeenCalledWith(expect.objectContaining({ content: '按下向下翻页键' }))
  })

  it('caches app names from structuredContent & plain-text list_windows, converts screenshot coords, and previews aim target before guard', async () => {
    const callOrder: string[] = []
    const previewTarget = vi.fn().mockImplementation(async () => {
      callOrder.push('previewTarget')
    })
    const beginForegroundGuard = vi.fn().mockImplementation(() => {
      callOrder.push('beginForegroundGuard')
      return {
        signal: new AbortController().signal,
        isEmergencyStopped: () => false,
        release: vi.fn(),
      }
    })
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'Found 2 window(s).\n- Firefox (pid 777) "首页" [window_id: 888]\n- QSpace Pro (pid 999) "下载" [window_id: 111]',
        structuredContent: {
          windows: [
            { pid: 777, window_id: 888, app_name: 'Firefox', bounds: { x: 100, y: 50, width: 1200, height: 800 } },
          ],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        content: 'window_id=888 pid=777',
        structuredContent: {
          pid: 777,
          window_id: 888,
          app_name: 'Firefox',
          window_bounds: { x: 100, y: 50, width: 1200, height: 800 },
          screenshot_width: 600,
          screenshot_height: 400,
        },
      })
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption: vi.fn(),
        endPersistentSession: vi.fn(),
        previewTarget,
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }
    const executor = makeExecutor(true)
    await executeCuaTool('cua_list_windows', '', {}, 'tc-list-app', makeConfig('free'), executor, deps)
    await executeCuaTool('cua_window_state', '', { pid: 777, window_id: 888 }, 'tc-state-app', makeConfig('free'), executor, deps)
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 777, window_id: 888, x: 300, y: 200, return_screenshot: false },
      'tc-click-app',
      makeConfig('free'),
      executor,
      deps
    )

    // 1. 软件名解析（含纯文本与 structuredContent）
    expect(executor.addStep).toHaveBeenCalledWith(expect.objectContaining({ content: '读取「Firefox」画面与元素' }))
    expect(executor.addStep).toHaveBeenCalledWith(expect.objectContaining({ content: '点击「Firefox」元素' }))
    // 2. 窗口局部截图坐标 (300, 200) 按 2x 缩放 + bounds(100, 50) 换算为屏幕坐标 (700, 450)
    expect(previewTarget).toHaveBeenCalledWith(
      [{ type: 'circle', x: 700, y: 450, radius: 38, color: 'accent', aim: true }],
      480
    )
    // 3. previewTarget 必须在 beginForegroundGuard 之前完成，避免画布竞态
    expect(callOrder).toEqual(['previewTarget', 'beginForegroundGuard'])
  })

  it('streams thinking timer and floating speech subtitle to overlay between CUA tool calls', async () => {
    let streamListener: ((u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) | null = null
    let finishListener: ((o: { aborted: boolean; failed: boolean }) => void) | null = null
    const updatePersistentCaption = vi.fn()
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn().mockResolvedValue({ success: true, content: 'ok' }), dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      getShowSubtitle: () => true,
      getShowThinkingSubtitle: () => true,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption,
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
        dispose: vi.fn(),
      },
    }
    const executor = {
      ...makeExecutor(true),
      onRunFinished: (fn: (o: { aborted: boolean; failed: boolean }) => void) => {
        finishListener = fn
        return () => { finishListener = null }
      },
      onStreamUpdate: (fn: (u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) => {
        streamListener = fn
        return () => { streamListener = null }
      },
    }

    await executeCuaTool('cua_list_windows', '', {}, 'tc-stream-1', makeConfig('free'), executor, deps)
    expect(streamListener).toBeTruthy()

    streamListener!({ phase: 'waiting', text: '', elapsedSec: 3 })
    expect(updatePersistentCaption).toHaveBeenCalledWith({
      banner: '识别画面 (3s)…',
      caption: '',
      captionKind: 'thinking',
      tone: 'blue',
      pulse: true,
    })

    streamListener!({ phase: 'thinking', text: '', elapsedSec: 0 })
    expect(updatePersistentCaption).toHaveBeenCalledWith({
      banner: '思考中…',
      caption: '',
      captionKind: 'thinking',
      tone: 'blue',
      pulse: true,
    })

    streamListener!({ phase: 'thinking', text: '先滚两屏看看下面有什么内容', elapsedSec: 5 })
    expect(updatePersistentCaption).toHaveBeenCalledWith({
      banner: '思考中 (5s)…',
      caption: '先滚两屏看看下面有什么内容',
      captionKind: 'thinking',
      tone: 'blue',
      pulse: true,
    })

    streamListener!({ phase: 'speaking', text: '我看到页面下方有三条新闻。', elapsedSec: 7 })
    expect(updatePersistentCaption).toHaveBeenCalledWith({
      banner: '正在回复…',
      caption: '我看到页面下方有三条新闻。',
      captionKind: 'speaking',
      tone: 'green',
      pulse: true,
    })

    finishListener!({ aborted: false, failed: false })
    expect(streamListener).toBeNull()
  })

  it('extracts thinking and speaking subtitle updates from agent stream content', async () => {
    const { extractStreamSubtitleUpdate } = await import('../../../agent')
    expect(extractStreamSubtitleUpdate('', 3)).toEqual({ phase: 'waiting', text: '', elapsedSec: 3 })
    expect(
      extractStreamSubtitleUpdate('<details open><summary>🤔 思考中</summary>\n\n<blockquote>先看一下页面结构。\n再往下滚两屏。</blockquote>', 6)
    ).toEqual({
      phase: 'thinking',
      text: '先看一下页面结构。 再往下滚两屏。',
      elapsedSec: 6,
    })
    expect(
      extractStreamSubtitleUpdate('<details><summary>🤔 思考过程</summary><blockquote>内部思考</blockquote></details>\n\n页面下方主要是**两条最新报道**。', 9)
    ).toEqual({
      phase: 'speaking',
      text: '页面下方主要是两条最新报道。',
      elapsedSec: 9,
    })
  })

  it('defaults disableThinking to true and toggles thinkingMode override via operatingDesktop state machine', async () => {
    const { getCuaDisableThinking, setCuaDisableThinking } = await import('../../../../cua')
    const store = new Map<string, unknown>()
    const cfg = {
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => { store.set(k, v) },
    }
    expect(getCuaDisableThinking(cfg)).toBe(true)

    const session = createSkillSession([])
    await session.loadSkill('computer-use')
    const runTool = (name: string) =>
      session.runToolCall({ name, args: {} }, async () => ({ success: true, output: 'ok' }), (p) => p)

    // 1. 刚加载技能、尚未操作桌面 → 不覆写思考模式
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()

    // 2. 调用纯指路工具 cua_annotate → 不进入操作电脑执行态
    await runTool('cua_annotate')
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()

    // 3. 调用桌面观测/交互工具 → 进入操作电脑执行态，返回 'off'
    await runTool('cua_list_windows')
    expect(session.getThinkingModeOverride(cfg)).toBe('off')

    // 4. 调用 cua_annotate → 退出操作电脑执行态
    await runTool('cua_annotate')
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()

    // 5. 再次调用桌面工具（如 cua_click）→ 重新进入操作电脑执行态
    await runTool('cua_click')
    expect(session.getThinkingModeOverride(cfg)).toBe('off')

    // 6. 切去非 CUA 工具 → 立即退出操作电脑执行态，恢复正常思考
    await runTool('read_file')
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()

    // 7. 再次调用桌面工具（如 cua_batch）→ 重新进入操作电脑执行态
    await runTool('cua_batch')
    expect(session.getThinkingModeOverride(cfg)).toBe('off')

    // 8. 下一轮对话开始（notifyRunStart）→ 重置为未操作态
    await session.notifyRunStart({ isSubAgent: false })
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()

    // 9. 关闭 cuaDisableThinking 开关后，即使调用桌面工具也返回 undefined
    setCuaDisableThinking(cfg, false)
    expect(getCuaDisableThinking(cfg)).toBe(false)
    await runTool('cua_click')
    expect(session.getThinkingModeOverride(cfg)).toBeUndefined()
  })

  it('throttles rapid thinking subtitles and preserves speaking subtitles across actions and session end', async () => {
    let streamListener: ((u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) | null = null
    let finishListener: ((o: { aborted: boolean; failed: boolean }) => void) | null = null
    const updatePersistentCaption = vi.fn()
    const setPersistentStatus = vi.fn()
    const endPersistentSession = vi.fn()
    const beginForegroundGuard = vi.fn().mockReturnValue({
      signal: new AbortController().signal,
      isEmergencyStopped: () => false,
      release: vi.fn(),
    })
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn().mockResolvedValue({ success: true, content: 'ok' }), dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      getShowSubtitle: () => true,
      getShowThinkingSubtitle: () => true,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus,
        updatePersistentCaption,
        updatePersistentSubtitle: vi.fn(),
        endPersistentSession,
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }
    const executor = {
      ...makeExecutor(true),
      onRunFinished: (fn: (o: { aborted: boolean; failed: boolean }) => void) => {
        finishListener = fn
        return () => { finishListener = null }
      },
      onStreamUpdate: (fn: (u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) => {
        streamListener = fn
        return () => { streamListener = null }
      },
    }

    await executeCuaTool('cua_list_windows', '', {}, 'tc-hold-1', makeConfig('free'), executor, deps)

    // 思考字幕在 1.2s 节流窗口内不会疯狂跳字，保持首段可读文本
    streamListener!({ phase: 'thinking', text: '第一段思考内容', elapsedSec: 1 })
    streamListener!({ phase: 'thinking', text: '瞬间跳变的第二段思考内容', elapsedSec: 2 })
    expect(updatePersistentCaption).toHaveBeenLastCalledWith(
      expect.objectContaining({
        banner: '思考中 (2s)…',
        caption: '第一段思考内容',
        captionKind: 'thinking',
      })
    )

    // 模型说完话后紧接着发起前台操作，回复字幕应保留在胶囊上方而不是瞬间清空
    streamListener!({ phase: 'speaking', text: '我先帮你点击页面中央。', elapsedSec: 3 })
    await executeCuaTool('cua_click', '', { x: 200, y: 200 }, 'tc-hold-2', makeConfig('free'), executor, deps)
    expect(beginForegroundGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: '我先帮你点击页面中央。',
        captionKind: 'speaking',
      })
    )

    // 任务结束时，最近的回复字幕一并保留并拉长余晖停留时间
    finishListener!({ aborted: false, failed: false })
    expect(endPersistentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '已完成操作',
        caption: '我先帮你点击页面中央。',
        captionKind: 'speaking',
      })
    )
    const lingerArg = endPersistentSession.mock.calls[0]?.[0]?.lingerMs
    expect(lingerArg).toBeGreaterThanOrEqual(4_500)
  })

  it('defaults both subtitle toggles to false and hides floating captions when disabled', async () => {
    const {
      getCuaShowSubtitle,
      setCuaShowSubtitle,
      getCuaShowThinkingSubtitle,
      setCuaShowThinkingSubtitle,
    } = await import('../../../../cua')
    const store = new Map<string, unknown>()
    const cfg = {
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => { store.set(k, v) },
    }
    expect(getCuaShowSubtitle(cfg)).toBe(false)
    expect(getCuaShowThinkingSubtitle(cfg)).toBe(false)

    setCuaShowSubtitle(cfg, true)
    setCuaShowThinkingSubtitle(cfg, true)
    expect(getCuaShowSubtitle(cfg)).toBe(true)
    expect(getCuaShowThinkingSubtitle(cfg)).toBe(true)

    let streamListener: ((u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) | null = null
    let finishListener: ((o: { aborted: boolean; failed: boolean }) => void) | null = null
    const updatePersistentCaption = vi.fn()
    const endPersistentSession = vi.fn()
    const deps: CuaExecutorDeps = {
      client: { callTool: vi.fn().mockResolvedValue({ success: true, content: 'ok' }), dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      getShowSubtitle: () => false,
      getShowThinkingSubtitle: () => false,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption,
        endPersistentSession,
        clear: vi.fn(),
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }
    const executor = {
      ...makeExecutor(true),
      onRunFinished: (fn: (o: { aborted: boolean; failed: boolean }) => void) => {
        finishListener = fn
        return () => { finishListener = null }
      },
      onStreamUpdate: (fn: (u: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) => {
        streamListener = fn
        return () => { streamListener = null }
      },
    }

    await executeCuaTool('cua_list_windows', '', {}, 'tc-sub-off-1', makeConfig('free'), executor, deps)
    streamListener!({ phase: 'thinking', text: '正在思考', elapsedSec: 2 })
    expect(updatePersistentCaption).toHaveBeenLastCalledWith(
      expect.objectContaining({ banner: '思考中 (2s)…', caption: '' })
    )
    const callsBeforeSpeaking = updatePersistentCaption.mock.calls.length
    streamListener!({ phase: 'speaking', text: '搜索结果出来了。', elapsedSec: 3 })
    expect(updatePersistentCaption.mock.calls.length).toBe(callsBeforeSpeaking)
    finishListener!({ aborted: false, failed: false })
    expect(endPersistentSession).toHaveBeenCalledWith(
      expect.objectContaining({ banner: '已完成操作', caption: undefined })
    )
  })

  it('waits for complete sentences or lines instead of streaming partial fragments, and flushes short replies on final', async () => {
    const { extractStreamSubtitleUpdate } = await import('../../../agent')
    expect(extractStreamSubtitleUpdate('搜索', 1)).toEqual({
      phase: 'speaking',
      text: '',
      elapsedSec: 1,
    })
    expect(extractStreamSubtitleUpdate('搜索结果页出来了。第三', 2)).toEqual({
      phase: 'speaking',
      text: '搜索结果页出来了。',
      elapsedSec: 2,
    })
    expect(extractStreamSubtitleUpdate('第一行完整内容\n第二行刚吐两字', 3)).toEqual({
      phase: 'speaking',
      text: '第一行完整内容',
      elapsedSec: 3,
    })
    expect(extractStreamSubtitleUpdate('好的，我来点', 4, { isFinal: true })).toEqual({
      phase: 'speaking',
      text: '好的，我来点',
      elapsedSec: 4,
      isFinal: true,
    })
  })

  it('attaches screenshot pixel dimensions to follow-up output even when accessibility tree is omitted', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({ success: true, content: 'pressed Return' })
      .mockResolvedValueOnce({
        success: true,
        content: 'window snapshot ok',
        images: ['data:image/png;base64,AFTER'],
        structuredContent: { screenshot_width: 1280, screenshot_height: 800 },
      })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 10, window_id: 20, key: 'Return' },
      'tc-dim-1',
      makeConfig('free'),
      makeExecutor(true),
      deps
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('1280×800 px')
    expect(res.output).toContain('窗口内像素坐标以此截图尺寸为基准')
  })

  it('auto brings target window to front once per window in foreground mode, and skips auto-fronting in background mode', async () => {
    const fgCallTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const fgDeps: CuaExecutorDeps = {
      client: { callTool: fgCallTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const fgExecutor = makeExecutor(true)

    // 首次点击窗口 (10, 20)：自动先 bring_to_front
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 50, y: 60, return_screenshot: false },
      'tc-af-1',
      makeConfig('free'),
      fgExecutor,
      fgDeps
    )
    // 同一窗口继续滚动：不再重复 bring_to_front
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 10, window_id: 20, direction: 'down', return_screenshot: false },
      'tc-af-2',
      makeConfig('free'),
      fgExecutor,
      fgDeps
    )
    // 切换到另一窗口 (30, 40)：再次自动 bring_to_front
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 30, window_id: 40, x: 10, y: 10, return_screenshot: false },
      'tc-af-3',
      makeConfig('free'),
      fgExecutor,
      fgDeps
    )

    expect(fgCallTool.mock.calls.map((c) => c[0])).toEqual([
      'bring_to_front',
      'click',
      'scroll',
      'bring_to_front',
      'click',
    ])
    expect(fgCallTool).toHaveBeenNthCalledWith(1, 'bring_to_front', { pid: 10, window_id: 20 }, expect.any(Object))
    expect(fgCallTool).toHaveBeenNthCalledWith(4, 'bring_to_front', { pid: 30, window_id: 40 }, expect.any(Object))

    // 后台模式下不会自动 bring_to_front
    const bgCallTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const bgDeps: CuaExecutorDeps = {
      client: { callTool: bgCallTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 50, y: 60, return_screenshot: false },
      'tc-af-bg',
      makeConfig('free'),
      makeExecutor(true),
      bgDeps
    )
    expect(bgCallTool.mock.calls.map((c) => c[0])).toEqual(['click'])
  })

  it('restores SailFish host window on run finish only when a target window was brought to front', async () => {
    const restoreHostWindowFg = vi.fn()
    let finishFg: ((o: { aborted: boolean; failed: boolean }) => void) | null = null
    const fgExecutor = {
      ...makeExecutor(true),
      onRunFinished: (fn: (o: { aborted: boolean; failed: boolean }) => void) => {
        finishFg = fn
        return () => { finishFg = null }
      },
    }
    const fgDeps: CuaExecutorDeps = {
      client: { callTool: vi.fn().mockResolvedValue({ success: true, content: 'ok' }), dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      sleep: vi.fn().mockResolvedValue(undefined),
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
        restoreHostWindow: restoreHostWindowFg,
        dispose: vi.fn(),
      },
    }

    await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 50, y: 60, return_screenshot: false },
      'tc-restore-1',
      makeConfig('free'),
      fgExecutor,
      fgDeps
    )
    finishFg!({ aborted: false, failed: false })
    expect(restoreHostWindowFg).toHaveBeenCalledTimes(1)

    // 纯只读查询未切走前台时，任务结束不主动抢回焦点
    const restoreHostWindowReadOnly = vi.fn()
    let finishRo: ((o: { aborted: boolean; failed: boolean }) => void) | null = null
    const roExecutor = {
      ...makeExecutor(true),
      onRunFinished: (fn: (o: { aborted: boolean; failed: boolean }) => void) => {
        finishRo = fn
        return () => { finishRo = null }
      },
    }
    const roDeps: CuaExecutorDeps = {
      ...fgDeps,
      overlay: {
        ...fgDeps.overlay!,
        restoreHostWindow: restoreHostWindowReadOnly,
      },
    }
    await executeCuaTool('cua_list_windows', '', {}, 'tc-restore-ro', makeConfig('free'), roExecutor, roDeps)
    finishRo!({ aborted: false, failed: false })
    expect(restoreHostWindowReadOnly).not.toHaveBeenCalled()
  })

  it('buildToolBannerStatus prefers model-provided intent and falls back to compact copy', () => {
    expect(buildToolBannerStatus('cua_click', { intent: '点击更新日志' }, 'operate')).toBe('点击更新日志')
    expect(
      buildToolBannerStatus(
        'cua_click',
        { intent: '这是一段超过十八个字上限的很长很长操作意图说明' },
        'operate'
      )
    ).toBe('这是一段超过十八个字上限的很长很长…')
    expect(buildToolBannerStatus('cua_window_state', { pid: 1, window_id: 2 }, 'view')).toBe('查看画面')
    expect(buildToolBannerStatus('cua_scroll', { direction: 'down' }, 'background')).toBe('滚动页面')
    expect(buildToolBannerStatus('cua_click', { pid: 1, window_id: 2, x: 1, y: 2 }, 'operate')).toBe(
      '点击目标'
    )
    expect(buildToolBannerStatus('cua_press_key', { key: 'Return' }, 'operate')).toBe('按键 回车')
  })

  it('strips intent, uses zoom-local ruler with from_zoom note, and skips window-space aim when from_zoom is true', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'zoom ok',
        images: ['data:image/png;base64,RAW_ZOOM'],
      })
      .mockResolvedValueOnce({
        success: true,
        content: 'click ok',
      })
    const applyScreenshotRuler = vi.fn().mockImplementation(async (url: string) => `${url}#ruled`)
    const previewTarget = vi.fn().mockResolvedValue(undefined)
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({
        platform: 'darwin',
        screenRecording: 'granted',
        accessibility: 'granted',
        allGranted: true,
      }),
      getWorkMode: () => 'background',
      applyScreenshotRuler,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        previewTarget,
        clear: vi.fn(),
        beginForegroundGuard: vi.fn(),
        dispose: vi.fn(),
      },
    }
    const executor = makeExecutor()

    const zoomRes = await executeCuaTool(
      'cua_zoom',
      '',
      { pid: 10, window_id: 20, x1: 420, y1: 60, x2: 740, y2: 260, intent: '放大导航栏' },
      'tc-ruler-zoom',
      makeConfig('free'),
      executor,
      deps
    )
    expect(zoomRes.success).toBe(true)
    expect(zoomRes.images).toEqual(['data:image/png;base64,RAW_ZOOM#ruled'])
    expect(zoomRes.output).toContain('from_zoom: true')
    expect(applyScreenshotRuler).toHaveBeenCalledWith('data:image/png;base64,RAW_ZOOM')
    expect(callTool).toHaveBeenNthCalledWith(
      1,
      'zoom',
      { pid: 10, window_id: 20, x1: 420, y1: 60, x2: 740, y2: 260 },
      expect.any(Object)
    )

    const clickRes = await executeCuaTool(
      'cua_click',
      '',
      {
        pid: 10,
        window_id: 20,
        x: 180,
        y: 220,
        from_zoom: true,
        return_screenshot: false,
        intent: '点击工作台',
      },
      'tc-intent-click',
      makeConfig('free'),
      executor,
      deps
    )
    expect(clickRes.success).toBe(true)
    expect(previewTarget).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'click',
      { pid: 10, window_id: 20, x: 180, y: 220, from_zoom: true, delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('parses window snapshots while filtering own process, shell apps, and tiny overlay windows', () => {
    const structured = parseWindowListSnapshot('', {
      windows: [
        { pid: process.pid, window_id: 1, app: 'SailFish', title: 'HUD', bounds: { x: 0, y: 0, width: 368, height: 44 } },
        { pid: 99, window_id: 2, app: 'Dock', title: 'Dock', bounds: { x: 0, y: 0, width: 1440, height: 60 } },
        { pid: 100, window_id: 3, app: '元信', title: 'tooltip', bounds: { x: 10, y: 10, width: 40, height: 20 } },
        { pid: 100, window_id: 72582, app: '元信', title: '微盘', bounds: { x: 100, y: 100, width: 900, height: 680 } },
        { pid: 100, window_id: 72500, app: '元信', title: '元信主窗口', bounds: { x: 80, y: 80, width: 1100, height: 760 } },
      ],
    })
    expect(structured.map((w) => `${w.pid}:${w.windowId}:${w.title}`)).toEqual([
      '100:72582:微盘',
      '100:72500:元信主窗口',
    ])

    const fromText = parseWindowListSnapshot(
      [
        '- Dock (pid 50) "Dock" [window_id: 1]',
        '- 元信 (pid 100) "微盘" [window_id: 72582]',
        '- Firefox (pid 200) "B站" [window_id: 61811]',
      ].join('\n')
    )
    expect(fromText.map((w) => `${w.appName}:${w.pid}:${w.windowId}:${w.title}`)).toEqual([
      '元信:100:72582:微盘',
      'Firefox:200:61811:B站',
    ])
  })

  it('detects newly opened and promoted standalone windows after click without false positives', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const driveWinBack = { pid: 100, windowId: 72582, appName: '元信', title: '微盘', index: 1 }
    const driveWinFront = { pid: 100, windowId: 72582, appName: '元信', title: '微盘', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }
    const browserWin = { pid: 200, windowId: 88001, appName: 'Firefox', title: '登录页', index: 0 }

    // 1. 无变化时不提示
    expect(diffWindowSnapshots([mainWin, driveWinBack], [mainWin, driveWinBack], 100, 72500)).toBeNull()

    // 2. 后台模式下其他应用本来就在最前且未切换时不误报
    expect(diffWindowSnapshots([browserWin, mainWinBack], [browserWin, mainWinBack], 100, 72500)).toBeNull()

    // 3. 已有独立窗口被置前（典型如元信微盘）
    const promotedDiff = diffWindowSnapshots([mainWin, driveWinBack], [driveWinFront, mainWinBack], 100, 72500)
    expect(promotedDiff?.added).toEqual([])
    expect(promotedDiff?.promoted?.windowId).toBe(72582)
    expect(formatWindowChangeNotice(promotedDiff!, 72500, true)).toBe(
      '[窗口变化：操作后可见最前窗口切换为 元信「微盘」 (pid 100, window_id 72582)；当前附带的跟进截图仍为原目标窗口 #72500]'
    )

    // 4. 在 executeCuaTool 的 cua_click 完整链路中附加新窗口提示（含跟进截图）
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN'],
      })
    const listVisibleWindows = vi
      .fn()
      .mockResolvedValueOnce([mainWin])
      .mockResolvedValueOnce([browserWin, mainWinBack])

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      listVisibleWindows,
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200 },
      'tc-win-diff-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res.success).toBe(true)
    expect(listVisibleWindows).toHaveBeenCalledTimes(2)
    expect(res.output).toContain(
      '[窗口变化：操作后新出现可见窗口 Firefox「登录页」 (pid 200, window_id 88001)；当前附带的跟进截图仍为原目标窗口 #72500]'
    )

    // 5. listVisibleWindows 异常时静默降级，不影响主动作成功
    const failingDeps: CuaExecutorDeps = {
      ...deps,
      client: {
        callTool: vi.fn().mockResolvedValue({ success: true, content: 'clicked ok' }),
        dispose: vi.fn(),
      },
      listVisibleWindows: vi.fn().mockRejectedValue(new Error('timeout')),
    }
    const resFallback = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200, return_screenshot: false },
      'tc-win-diff-2',
      makeConfig('free'),
      makeExecutor(),
      failingDeps
    )
    expect(resFallback.success).toBe(true)
    expect(resFallback.output).toBe('clicked ok')
  })

  it('auto-captures a second follow-up screenshot for same-pid added window without overwriting main cache or crosshair', async () => {
    clearWindowAppNameCache()
    const mainWin = { pid: 100, windowId: 74857, appName: '元信', title: '元信', index: 0 }
    const otherWin = { pid: 200, windowId: 99001, appName: 'Firefox', title: '首页', index: 0 }
    const popupWin = {
      pid: 100,
      windowId: 75151,
      appName: '元信',
      title: '微盘',
      bounds: { x: 200, y: 120, width: 500, height: 350 },
      index: 1,
    }
    const mainWinBack = { pid: 100, windowId: 74857, appName: '元信', title: '元信', index: 2 }

    // 选窗优先级：先取 diff.added 中第一个同 pid 窗口
    const mixedDiff = diffWindowSnapshots([mainWin], [otherWin, popupWin, mainWinBack], 100, 74857)!
    expect(selectSameAppFollowUpWindow(mixedDiff, 100, 74857)).toEqual({
      window: popupWin,
      kind: 'added',
    })

    const rulerMock = vi.fn(async (img: string, opts?: { clickMarker?: { x: number; y: number } }) =>
      opts?.clickMarker ? `${img}#marker:${opts.clickMarker.x},${opts.clickMarker.y}` : `${img}#plain`
    )
    const compareMock = vi.fn(async () => ({ meanDiff: 12, changedRatio: 0.4 }))
    const callTool = vi
      .fn()
      // 1. cua_click
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      // 2. 原窗口跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN_RAW'],
      })
      // 3. 同应用新窗口自动补拍
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1000, screenshot_height: 700',
        images: ['data:image/png;base64,POPUP_WIN_RAW'],
      })
      // 4. 后续原窗口 cua_scroll
      .mockResolvedValueOnce({ success: true, content: 'scrolled' })
      // 5. 原窗口 scroll 跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN_AFTER_SCROLL'],
      })

    const listVisibleWindows = vi
      .fn()
      .mockResolvedValueOnce([mainWin])
      .mockResolvedValueOnce([otherWin, popupWin, mainWinBack])

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: rulerMock,
      compareScreenshots: compareMock,
      listVisibleWindows,
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 74857, x: 30, y: 200, max_image_dimension: 1440 },
      'tc-popup-added-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'get_window_state',
      {
        pid: 100,
        window_id: 75151,
        include_screenshot: true,
        include_accessibility_tree: false,
        max_image_dimension: 1440,
      },
      expect.objectContaining({ timeoutMs: 8_000 })
    )
    expect(res.images).toEqual([
      'data:image/png;base64,MAIN_WIN_RAW#marker:30,200',
      'data:image/png;base64,POPUP_WIN_RAW#plain',
    ])
    expect(res.output).toContain(
      '图 1 为原目标窗口 #74857；图 2 为同应用新窗口 #75151，1000×700 px（图 2 像素坐标对应 window_id: 75151）'
    )
    expect(res.output).toContain('[图 1 已用红色空心十字标出本次点击落点 (30, 200)]')

    // 新窗口 bounds 与截图尺寸已写入 windowMetaCache，可供越界校验与瞄准换算立即生效
    const oobRes = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 75151, x: 1050, y: 100 },
      'tc-popup-added-oob',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(oobRes.success).toBe(false)
    expect(oobRes.error).toContain('宽 1000 × 高 700')
    expect(resolveScreenPoint(500, 350, { pid: 100, window_id: 75151 })).toEqual({ x: 450, y: 295 })

    // 原窗口 lastRawScreenshot 未被新窗口截图覆盖
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 100, window_id: 74857, direction: 'down', x: 300, y: 300 },
      'tc-popup-added-scroll',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(compareMock).toHaveBeenCalledWith(
      'data:image/png;base64,MAIN_WIN_RAW',
      'data:image/png;base64,MAIN_WIN_AFTER_SCROLL'
    )
  })

  it('auto-captures a second follow-up screenshot for same-pid promoted window', async () => {
    clearWindowAppNameCache()
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const driveWinBack = { pid: 100, windowId: 72582, appName: '元信', title: '微盘', index: 1 }
    const driveWinFront = { pid: 100, windowId: 72582, appName: '元信', title: '微盘', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN'],
      })
      .mockResolvedValueOnce({
        success: true,
        content: 'ok',
        structuredContent: {
          window_bounds: { x: 80, y: 60, width: 640, height: 480 },
          screenshot_width: 1280,
          screenshot_height: 960,
        },
        images: ['data:image/png;base64,DRIVE_WIN'],
      })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      listVisibleWindows: vi
        .fn()
        .mockResolvedValueOnce([mainWin, driveWinBack])
        .mockResolvedValueOnce([driveWinFront, mainWinBack]),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 40, y: 200 },
      'tc-popup-promoted-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(res.images).toEqual(['data:image/png;base64,MAIN_WIN', 'data:image/png;base64,DRIVE_WIN'])
    expect(res.output).toContain(
      '[窗口变化：操作后可见最前窗口切换为 元信「微盘」 (pid 100, window_id 72582)；图 1 为原目标窗口 #72500；图 2 为同应用置前窗口 #72582，1280×960 px（图 2 像素坐标对应 window_id: 72582）]'
    )
    expect(resolveScreenPoint(640, 480, { pid: 100, window_id: 72582 })).toEqual({ x: 400, y: 300 })
  })

  it('does not capture extra screenshot for cross-pid window changes', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const otherAppWin = { pid: 200, windowId: 88001, appName: 'Firefox', title: '登录页', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN'],
      })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      listVisibleWindows: vi
        .fn()
        .mockResolvedValueOnce([mainWin])
        .mockResolvedValueOnce([otherAppWin, mainWinBack]),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200 },
      'tc-popup-cross-pid-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(2)
    expect(res.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(res.output).toContain('当前附带的跟进截图仍为原目标窗口 #72500')
  })

  it('gracefully degrades to single screenshot and text notice when same-pid extra shot fails', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const popupWin = { pid: 100, windowId: 75151, appName: '元信', title: '微盘', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN'],
      })
      .mockResolvedValueOnce({ success: false, content: '', error: 'timeout' })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      listVisibleWindows: vi
        .fn()
        .mockResolvedValueOnce([mainWin])
        .mockResolvedValueOnce([popupWin, mainWinBack]),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200 },
      'tc-popup-fail-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(res.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(res.output).toContain(
      '[窗口变化：操作后新出现可见窗口 元信「微盘」 (pid 100, window_id 75151)；当前附带的跟进截图仍为原目标窗口 #72500]'
    )
    expect(res.output).toContain('[跟进截图已用红色空心十字标出本次点击落点 (30, 200)]')

    // 抛异常同样静默降级
    const callToolThrow = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN'],
      })
      .mockRejectedValueOnce(new Error('network blip'))

    const resThrow = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200 },
      'tc-popup-throw-1',
      makeConfig('free'),
      makeExecutor(),
      {
        ...deps,
        client: { callTool: callToolThrow, dispose: vi.fn() },
        listVisibleWindows: vi
          .fn()
          .mockResolvedValueOnce([mainWin])
          .mockResolvedValueOnce([popupWin, mainWinBack]),
      }
    )
    expect(resThrow.success).toBe(true)
    expect(resThrow.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(resThrow.output).toContain('当前附带的跟进截图仍为原目标窗口 #72500')
  })

  it('skips extra popup screenshot when follow-up screenshot is disabled or signal is aborted', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const popupWin = { pid: 100, windowId: 75151, appName: '元信', title: '微盘', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }

    const callTool = vi.fn().mockResolvedValueOnce({ success: true, content: 'clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      listVisibleWindows: vi
        .fn()
        .mockResolvedValueOnce([mainWin])
        .mockResolvedValueOnce([popupWin, mainWinBack]),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const resNoShot = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200, return_screenshot: false },
      'tc-popup-noshot-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(resNoShot.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(1)
    expect(resNoShot.output).toContain('操作后新出现可见窗口 元信「微盘」 (pid 100, window_id 75151)')
    expect(resNoShot.output).not.toContain('图 2')

    // 原窗口跟进截图过程中信号被取消 → 不再额外补拍
    const controller = new AbortController()
    const callToolAbort = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockImplementationOnce(async () => {
        controller.abort()
        return {
          success: true,
          content: 'screenshot_width: 1280, screenshot_height: 800',
          images: ['data:image/png;base64,MAIN_WIN'],
        }
      })
    const execAborted: ToolExecutorConfig = {
      ...makeExecutor(),
      getAbortSignal: () => controller.signal,
    }
    const resAborted = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 72500, x: 30, y: 200 },
      'tc-popup-abort-1',
      makeConfig('free'),
      execAborted,
      {
        ...deps,
        client: { callTool: callToolAbort, dispose: vi.fn() },
        listVisibleWindows: vi
          .fn()
          .mockResolvedValueOnce([mainWin])
          .mockResolvedValueOnce([popupWin, mainWinBack]),
      }
    )
    expect(resAborted.success).toBe(true)
    expect(callToolAbort).toHaveBeenCalledTimes(2)
    expect(resAborted.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(resAborted.output).toContain('当前附带的跟进截图仍为原目标窗口 #72500')
  })

  it('passes clickMarker to applyScreenshotRuler on coordinate cua_click follow-up and skips for from_zoom/element_token', async () => {
    const rulerMock = vi.fn(async (img: string) => img)
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,FOLLOW_UP_1'],
      })
      .mockResolvedValueOnce({ success: true, content: 'clicked zoom' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,FOLLOW_UP_2'],
      })
      .mockResolvedValueOnce({ success: true, content: 'clicked token' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,FOLLOW_UP_3'],
      })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: rulerMock,
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    // 1. 常规整窗坐标点击：附带 clickMarker 与落点提示
    const res1 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 200, x: 312, y: 428 },
      'tc-marker-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res1.success).toBe(true)
    expect(rulerMock).toHaveBeenNthCalledWith(1, 'data:image/png;base64,FOLLOW_UP_1', {
      clickMarker: { x: 312, y: 428 },
    })
    expect(res1.output).toContain('[跟进截图已用红色空心十字标出本次点击落点 (312, 428)]')

    // 2. from_zoom 点击：不把放大图局部坐标错画到整窗截图上
    const res2 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 200, x: 120, y: 90, from_zoom: true },
      'tc-marker-2',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res2.success).toBe(true)
    expect(rulerMock).toHaveBeenNthCalledWith(2, 'data:image/png;base64,FOLLOW_UP_2')
    expect(res2.output).not.toContain('红色空心十字')

    // 3. element_token 点击：无坐标不画十字
    const res3 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 200, element_token: 's00000001:5' },
      'tc-marker-3',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res3.success).toBe(true)
    expect(rulerMock).toHaveBeenNthCalledWith(3, 'data:image/png;base64,FOLLOW_UP_3')
    expect(res3.output).not.toContain('红色空心十字')
  })

  it('forwards scroll amount/by and appends notice when cua_scroll screenshot shows almost no change', async () => {
    clearWindowAppNameCache()
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口初始原始截图缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_BEFORE'],
      })
      // 2. 第一次 cua_scroll：画面无变化 -> 应附带滚动检测提示
      .mockResolvedValueOnce({ success: true, content: 'scrolled' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_AFTER_SAME'],
      })
      // 3. 第二次 cua_scroll：画面明显变化 -> 不应附带无变化提示
      .mockResolvedValueOnce({ success: true, content: 'scrolled 2' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_AFTER_MOVED'],
      })

    const compareScreenshots = vi
      .fn()
      .mockResolvedValueOnce({ meanDiff: 0.1, changedRatio: 0.001 })
      .mockResolvedValueOnce({ meanDiff: 8.5, changedRatio: 0.12 })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      compareScreenshots,
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 300, window_id: 400 },
      'tc-scroll-init',
      makeConfig('free'),
      makeExecutor(),
      deps
    )

    const resNoChange = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 300, window_id: 400, direction: 'down', amount: 15, by: 'page', x: 120, y: 360 },
      'tc-scroll-1',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(resNoChange.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'scroll',
      expect.objectContaining({ direction: 'down', amount: 15, by: 'page', x: 120, y: 360 }),
      expect.any(Object)
    )
    expect(compareScreenshots).toHaveBeenNthCalledWith(
      1,
      'data:image/png;base64,RAW_BEFORE',
      'data:image/png;base64,RAW_AFTER_SAME'
    )
    expect(resNoChange.output).toContain('[滚动检测：本次滚动前后窗口画面几乎无变化')

    const resMoved = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 300, window_id: 400, direction: 'down', amount: 20, x: 185, y: 360 },
      'tc-scroll-2',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(resMoved.success).toBe(true)
    expect(compareScreenshots).toHaveBeenNthCalledWith(
      2,
      'data:image/png;base64,RAW_AFTER_SAME',
      'data:image/png;base64,RAW_AFTER_MOVED'
    )
    expect(resMoved.output).not.toContain('滚动检测：本次滚动前后窗口画面几乎无变化')
  })

  it('buildMacosDesktopScrollArgs maps window coordinates, clamps bounds, and scales Retina points', () => {
    const meta = {
      bounds: { x: 100, y: 50, width: 1000, height: 600 },
      screenshotWidth: 1250,
      screenshotHeight: 750,
    }
    // 窗口截图像素 (625, 375) 对应窗口中心 (100 + 500, 50 + 300) = (600, 350)，乘 2x Retina 得 (1200, 700)
    const centered = buildMacosDesktopScrollArgs(
      { direction: 'down', x: 625, y: 375, amount: 4, by: 'line' },
      meta,
      2
    )
    expect(centered).toEqual({
      scope: 'desktop',
      x: 1200,
      y: 700,
      direction: 'down',
      by: 'line',
      amount: 12,
      delivery_mode: 'foreground',
    })

    // 未传 x/y 时默认取窗口中心，page 模式按 8 倍折算且限幅 50，底层统一发 by: 'line' 兼容 Excel
    const noXY = buildMacosDesktopScrollArgs({ direction: 'up', by: 'page', amount: 10 }, meta, 2)
    expect(noXY).toEqual({
      scope: 'desktop',
      x: 1200,
      y: 700,
      direction: 'up',
      by: 'line',
      amount: 50,
      delivery_mode: 'foreground',
    })

    // 坐标越界时限幅在窗口内部，避免鼠标移出窗口
    const clamped = buildMacosDesktopScrollArgs({ direction: 'down', x: 5000, y: -50 }, meta, 1)
    expect(clamped?.x).toBe(1099)
    expect(clamped?.y).toBe(51)

    // 第三方工具（如 Mos）开启全局方向反转时预先取反方向（down↔up, left↔right）
    expect(buildMacosDesktopScrollArgs({ direction: 'down' }, meta, 2, true)?.direction).toBe('up')
    expect(buildMacosDesktopScrollArgs({ direction: 'up' }, meta, 2, true)?.direction).toBe('down')
    expect(buildMacosDesktopScrollArgs({ direction: 'left' }, meta, 2, true)?.direction).toBe('right')
    expect(buildMacosDesktopScrollArgs({ direction: 'right' }, meta, 2, true)?.direction).toBe('left')

    // 传入 desktopCoordSpace 时按桌面截图像素比例反向换算，不再乘以 scaleFactor
    const withDesktopSpace = buildMacosDesktopScrollArgs(
      { direction: 'down', x: 625, y: 375, amount: 4, by: 'line' },
      meta,
      2,
      false,
      { desktopWidth: 1280, desktopHeight: 831, screenWidth: 1512, screenHeight: 982 }
    )
    expect(withDesktopSpace).toEqual({
      scope: 'desktop',
      x: Number((600 * (1280 / 1512)).toFixed(1)),
      y: Number((350 * (831 / 982)).toFixed(1)),
      direction: 'down',
      by: 'line',
      amount: 12,
      delivery_mode: 'foreground',
    })
  })

  it('uses desktop HID scroll on macOS foreground, keeps native direction without Mos, inverts when Mos reverse is on, and caches get_screen_size', async () => {
    clearWindowAppNameCache()
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口 bounds 与截图尺寸缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        structuredContent: {
          app_name: '国元元信',
          window_bounds: { x: 100, y: 40, width: 1200, height: 800 },
          screenshot_width: 1200,
          screenshot_height: 800,
        },
        images: ['data:image/png;base64,RAW_1'],
      })
      // 2. 前台首次操作先 bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 3. get_screen_size（仅首次查询，后续缓存）
      .mockResolvedValueOnce({
        success: true,
        content: '✅ Main display: 1512x982 points @ 2x',
        structuredContent: { width: 1512, height: 982, scale_factor: 2 },
      })
      // 4. 第一次 desktop HID scroll（默认无 Mos 不取反，驱动收到 down）
      .mockResolvedValueOnce({ success: true, content: 'Scrolled desktop down by line × 9 at (500.0, 340.0).' })
      // 5. 跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        structuredContent: {
          window_bounds: { x: 100, y: 40, width: 1200, height: 800 },
          screenshot_width: 1200,
          screenshot_height: 800,
        },
        images: ['data:image/png;base64,RAW_2'],
      })
      // 6. 第二次 desktop HID scroll（Mos 开启反转时驱动收到 up，回执文案还原为模型请求的 down；复用 scale_factor 缓存不再调 get_screen_size）
      .mockResolvedValueOnce({ success: true, content: 'Scrolled desktop up by line × 8 at (700.0, 440.0).' })
      // 7. 第二次跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_3'],
      })

    let mosScrollInverted = false
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      isMacosScrollInverted: async () => mosScrollInverted,
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const exec = makeExecutor()
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 500, window_id: 600 },
      'tc-hid-init',
      makeConfig('free'),
      exec,
      deps
    )

    // 1. 默认无 Mos（isMacosScrollInverted = false）：方向保持原生不取反
    const res1 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 600, direction: 'down', x: 400, y: 300, amount: 3 },
      'tc-hid-1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(res1.output).toContain('Scrolled desktop down by line × 9 at (500.0, 340.0).')
    expect(callTool).toHaveBeenNthCalledWith(3, 'get_screen_size', {}, expect.any(Object))
    expect(callTool).toHaveBeenNthCalledWith(
      4,
      'scroll',
      {
        scope: 'desktop',
        x: 1000, // (100 + 400) * 2
        y: 680,  // (40 + 300) * 2
        direction: 'down', // 默认无 Mos 反转，保持原生方向
        by: 'line',
        amount: 9,
        delivery_mode: 'foreground',
      },
      expect.any(Object)
    )
    // 严格不含 pid / window_id
    const firstScrollArgs = callTool.mock.calls[3][1] as Record<string, unknown>
    expect(firstScrollArgs.pid).toBeUndefined()
    expect(firstScrollArgs.window_id).toBeUndefined()

    // 2. Mos 开启全局反转（isMacosScrollInverted = true）：预先取反并把回执文案还原为模型请求方向
    mosScrollInverted = true
    const res2 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 600, direction: 'down', x: 600, y: 400, by: 'page', amount: 1 },
      'tc-hid-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    expect(res2.output).toContain('Scrolled desktop down by line × 8 at (700.0, 440.0).')
    // 同一窗口不再重复 bring_to_front，也不再重复 get_screen_size
    expect(callTool).toHaveBeenNthCalledWith(
      6,
      'scroll',
      {
        scope: 'desktop',
        x: 1400, // (100 + 600) * 2
        y: 880,  // (40 + 400) * 2
        direction: 'up', // Mos 开启反转，预先取反以抵消 CGEventTap 翻转
        by: 'line',
        amount: 8,
        delivery_mode: 'foreground',
      },
      expect.any(Object)
    )
  })

  it('falls back to window-level scroll when desktop HID scroll fails, and skips HID on win32 or element_token', async () => {
    clearWindowAppNameCache()
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'ok',
        structuredContent: {
          window_bounds: { x: 0, y: 0, width: 800, height: 600 },
          screenshot_width: 800,
          screenshot_height: 600,
        },
        images: ['data:image/png;base64,RAW'],
      })
      // 2. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 3. get_screen_size
      .mockResolvedValueOnce({
        success: true,
        content: '✅ Main display: 1440x900 points @ 2x',
        structuredContent: { scale_factor: 2 },
      })
      // 4. desktop HID scroll 失败
      .mockResolvedValueOnce({ success: false, content: '', error: 'desktop scroll refused' })
      // 5. 自动降级回窗口级 scroll 成功
      .mockResolvedValueOnce({ success: true, content: 'window scroll ok' })
      // 6. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER'] })
      // 7. 传 element_token 时直接走窗口级 scroll（不走 desktop HID）
      .mockResolvedValueOnce({ success: true, content: 'ax scroll ok' })
      // 8. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER2'] })
      // 9. win32 平台直接走窗口级 scroll
      .mockResolvedValueOnce({ success: true, content: 'win32 scroll ok' })
      // 10. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER3'] })

    const baseDeps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const exec = makeExecutor()
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 700, window_id: 800 },
      'tc-fb-init',
      makeConfig('free'),
      exec,
      baseDeps
    )

    const resFallback = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 700, window_id: 800, direction: 'down', x: 200, y: 200 },
      'tc-fb-1',
      makeConfig('free'),
      exec,
      baseDeps
    )
    expect(resFallback.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      4,
      'scroll',
      expect.objectContaining({ scope: 'desktop', delivery_mode: 'foreground' }),
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      5,
      'scroll',
      expect.objectContaining({ pid: 700, window_id: 800, direction: 'down', x: 200, y: 200 }),
      expect.any(Object)
    )

    const resToken = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 700, window_id: 800, element_token: 'el_123', direction: 'down' },
      'tc-fb-2',
      makeConfig('free'),
      exec,
      baseDeps
    )
    expect(resToken.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      7,
      'scroll',
      expect.objectContaining({ pid: 700, window_id: 800, element_token: 'el_123', direction: 'down' }),
      expect.any(Object)
    )

    const resWin32 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 700, window_id: 800, direction: 'down', x: 200, y: 200 },
      'tc-fb-3',
      makeConfig('free'),
      exec,
      { ...baseDeps, platform: 'win32' }
    )
    expect(resWin32.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      9,
      'scroll',
      expect.objectContaining({ pid: 700, window_id: 800, direction: 'down', x: 200, y: 200 }),
      expect.any(Object)
    )
  })

  it('routes foreground by="page" without coordinates to press_key(PageDown/PageUp), repeats by amount, falls back to scroll on first failure, and keeps scroll in background mode', async () => {
    clearWindowAppNameCache()
    const sleep = vi.fn().mockResolvedValue(undefined)
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'ok',
        structuredContent: {
          window_bounds: { x: 0, y: 0, width: 1200, height: 800 },
          screenshot_width: 1200,
          screenshot_height: 800,
        },
        images: ['data:image/png;base64,RAW'],
      })
      // 2. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 3. 前台 down × 1 -> press_key(PageDown)
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageDown' })
      // 4. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER_1'] })
      // 5-7. 前台 up × 3 -> 连续 3 次 press_key(PageUp)
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageUp 1' })
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageUp 2' })
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageUp 3' })
      // 8. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER_2'] })
      // 9. 首次 press_key 失败 -> 10. 自动降级回原 scroll
      .mockResolvedValueOnce({ success: false, content: '', error: 'press_key failed' })
      .mockResolvedValueOnce({ success: true, content: 'Scrolled window down by page × 1' })
      // 11. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER_3'] })

    const fgDeps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep,
    }

    const exec = makeExecutor()
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 810, window_id: 820 },
      'tc-page-init',
      makeConfig('free'),
      exec,
      fgDeps
    )

    // 1. 前台 down × 1 走 press_key(PageDown, delivery_mode: 'foreground')
    const resDown = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 810, window_id: 820, direction: 'down', by: 'page', amount: 1 },
      'tc-page-down',
      makeConfig('free'),
      exec,
      fgDeps
    )
    expect(resDown.success).toBe(true)
    expect(resDown.output).toContain('Scrolled window down by page × 1 via foreground PageDown.')
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'press_key',
      {
        pid: 810,
        window_id: 820,
        key: 'PageDown',
        delivery_mode: 'foreground',
      },
      expect.any(Object)
    )

    // 2. 前台 up × 3 重复调用 3 次 press_key(PageUp, delivery_mode: 'foreground')，中间间隔 50ms
    sleep.mockClear()
    const resUpMulti = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 810, window_id: 820, direction: 'up', by: 'page', amount: 3 },
      'tc-page-up-3',
      makeConfig('free'),
      exec,
      fgDeps
    )
    expect(resUpMulti.success).toBe(true)
    expect(resUpMulti.output).toContain('Scrolled window up by page × 3 via foreground PageUp.')
    for (const idx of [5, 6, 7]) {
      expect(callTool).toHaveBeenNthCalledWith(
        idx,
        'press_key',
        {
          pid: 810,
          window_id: 820,
          key: 'PageUp',
          delivery_mode: 'foreground',
        },
        expect.any(Object)
      )
    }
    expect(sleep).toHaveBeenCalledWith(50, expect.any(AbortSignal))
    expect(sleep.mock.calls.filter((c) => c[0] === 50)).toHaveLength(2)

    // 3. 首次 press_key 失败时自动降级回原 scroll
    const resFallback = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 810, window_id: 820, direction: 'down', by: 'page', amount: 1 },
      'tc-page-fallback',
      makeConfig('free'),
      exec,
      fgDeps
    )
    expect(resFallback.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      9,
      'press_key',
      {
        pid: 810,
        window_id: 820,
        key: 'PageDown',
        delivery_mode: 'foreground',
      },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      10,
      'scroll',
      {
        pid: 810,
        window_id: 820,
        direction: 'down',
        by: 'page',
        amount: 1,
        delivery_mode: 'background',
      },
      expect.any(Object)
    )

    // 4. 后台模式下保持走原 scroll（不走 press_key）
    const bgCallTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'Scrolled window down by page × 2' })
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,BG_AFTER'] })
    const bgDeps: CuaExecutorDeps = {
      ...fgDeps,
      client: { callTool: bgCallTool, dispose: vi.fn() },
      getWorkMode: () => 'background',
    }
    const resBg = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 810, window_id: 820, direction: 'down', by: 'page', amount: 2 },
      'tc-page-bg',
      makeConfig('free'),
      makeExecutor(),
      bgDeps
    )
    expect(resBg.success).toBe(true)
    expect(bgCallTool).toHaveBeenNthCalledWith(
      1,
      'scroll',
      {
        pid: 810,
        window_id: 820,
        direction: 'down',
        by: 'page',
        amount: 2,
        delivery_mode: 'background',
      },
      expect.any(Object)
    )
  })

  it('blocks out-of-bounds window coordinates for click/type/drag before invoking driver', async () => {
    clearWindowAppNameCache()
    const meta = { screenshotWidth: 1280, screenshotHeight: 800 }

    // 单元测试辅助函数
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: 0, y: 0 }, meta)).toBeNull()
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: 1280, y: 800 }, meta)).toBeNull()
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: 1281, y: 400 }, meta)).toContain('超出目标窗口截图范围')
    expect(validateWindowCoordinateBounds('cua_type_text', { window_id: 20, x: 100, y: -5, text: 'hi' }, meta)).toContain('超出目标窗口截图范围')
    expect(
      validateWindowCoordinateBounds('cua_drag', { window_id: 20, from_x: 10, from_y: 10, to_x: 100, to_y: 900 }, meta)
    ).toContain('终点坐标 (100, 900)')
    // from_zoom 允许超过原图尺寸的正坐标，但拦截负坐标
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: 1500, y: 900, from_zoom: true }, meta)).toBeNull()
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: -1, y: 10, from_zoom: true }, meta)).toContain('为负数')
    // 无缓存截图尺寸时仍拦截负坐标
    expect(validateWindowCoordinateBounds('cua_click', { window_id: 20, x: -10, y: 20 }, undefined)).toContain('为负数')

    // 端到端通过 executeCuaTool 拦截，绝不触发驱动调用
    const callTool = vi.fn().mockResolvedValueOnce({
      success: true,
      content: 'ok',
      structuredContent: {
        window_bounds: { x: 0, y: 0, width: 1280, height: 800 },
        screenshot_width: 1280,
        screenshot_height: 800,
      },
      images: ['data:image/png;base64,RAW'],
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const exec = makeExecutor()
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 900, window_id: 901 },
      'tc-oob-init',
      makeConfig('free'),
      exec,
      deps
    )
    expect(callTool).toHaveBeenCalledTimes(1)

    const oobClick = await executeCuaTool(
      'cua_click',
      '',
      { pid: 900, window_id: 901, x: 1500, y: 400 },
      'tc-oob-click',
      makeConfig('free'),
      exec,
      deps
    )
    expect(oobClick.success).toBe(false)
    expect(oobClick.error).toContain('超出目标窗口截图范围（宽 1280 × 高 800')
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('shows ask card above capsule on asking wait, suppresses stale stream updates, routes inline reply, and restores host window only on confirmation', async () => {
    let userWaitCb: ((event: { waiting: boolean; reason: 'asking' | 'confirming' | 'secure_input'; ask?: { question: string; options?: string[] } }) => void) | undefined
    let streamCb: ((update: { phase: 'waiting' | 'thinking' | 'speaking'; text: string; elapsedSec: number }) => void) | undefined
    let runFinishCb: ((o: { aborted: boolean; failed: boolean }) => void) | undefined
    let askReplyHandler: ((text: string) => void) | null = null
    let askOpenHostHandler: (() => void) | null = null

    const submitUserReply = vi.fn()
    const setPersistentStatus = vi.fn()
    const updatePersistentCaption = vi.fn()
    const showAskCard = vi.fn()
    const hideAskCard = vi.fn()
    const restoreHostWindow = vi.fn()

    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      sleep: vi.fn().mockResolvedValue(undefined),
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus,
        updatePersistentCaption,
        showAskCard,
        hideAskCard,
        setAskReplyHandler: (h) => { askReplyHandler = h },
        setAskOpenHostHandler: (h) => { askOpenHostHandler = h },
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        restoreHostWindow,
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
        dispose: vi.fn(),
      },
    }

    const executor: ToolExecutorConfig = {
      ...makeExecutor(),
      onRunFinished: (fn) => {
        runFinishCb = fn
        return () => {}
      },
      onStreamUpdate: (fn) => {
        streamCb = fn
        return () => {}
      },
      onUserWaitChange: (fn) => {
        userWaitCb = fn
        return () => {}
      },
      submitUserReply,
    }

    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 42, window_id: 99, key: 'Return', return_screenshot: false },
      'tc-ask-wait',
      makeConfig('free'),
      executor,
      deps
    )
    expect(userWaitCb).toBeDefined()
    setPersistentStatus.mockClear()
    updatePersistentCaption.mockClear()

    // 1. 进入 ask_user 等待：胶囊切橙色等待态、释放 Esc、弹出上方提问卡、不弹起旗鱼主窗口
    userWaitCb!({
      waiting: true,
      reason: 'asking',
      ask: { question: '请先在 Firefox 完成 SSO 登录', options: ['已登录，继续', '取消'] },
    })
    expect(setPersistentStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '等待你回复',
        tone: 'accent',
        canStop: false,
        suspendEscShortcut: true,
      })
    )
    expect(showAskCard).toHaveBeenCalledWith({
      question: '请先在 Firefox 完成 SSO 登录',
      options: ['已登录，继续', '取消'],
    })
    expect(restoreHostWindow).not.toHaveBeenCalled()

    // 2. 等待期间残留的流式思考事件不得覆盖胶囊
    streamCb!({ phase: 'thinking', text: '残留思考', elapsedSec: 3 })
    expect(updatePersistentCaption).not.toHaveBeenCalled()

    // 3. 用户在卡片内点选/输入回复，转发到 submitUserReply
    expect(askReplyHandler).not.toBeNull()
    askReplyHandler!('已登录，继续')
    expect(submitUserReply).toHaveBeenCalledWith('已登录，继续')

    // 4. 退出 ask_user 等待：收起卡片、恢复准备下一步态与 Esc 急停
    setPersistentStatus.mockClear()
    userWaitCb!({ waiting: false, reason: 'asking' })
    expect(hideAskCard).toHaveBeenCalledTimes(1)
    expect(setPersistentStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '准备下一步…',
        tone: 'blue',
        canStop: true,
        suspendEscShortcut: false,
      })
    )

    // 5. 遇到确认卡片时：拉回旗鱼主窗口，且「去旗鱼」回调也可用
    userWaitCb!({ waiting: true, reason: 'confirming' })
    expect(restoreHostWindow).toHaveBeenCalledTimes(1)
    expect(askOpenHostHandler).not.toBeNull()

    runFinishCb!({ aborted: false, failed: false })
  })

  it('passes semantic scrollDirection to overlay even when Mos inversion flips driver direction, and falls back to window center when x/y omitted', async () => {
    clearWindowAppNameCache()
    const beginForegroundGuard = vi.fn().mockImplementation(() => ({
      signal: new AbortController().signal,
      isEmergencyStopped: () => false,
      release: vi.fn(),
    }))
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口 bounds 缓存（100, 40, 800×600 -> 中心点 500, 340）
      .mockResolvedValueOnce({
        success: true,
        content: 'ok',
        structuredContent: {
          app_name: 'Firefox',
          window_bounds: { x: 100, y: 40, width: 800, height: 600 },
          screenshot_width: 800,
          screenshot_height: 600,
        },
      })
      // 2. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'ok' })
      // 3. get_screen_size
      .mockResolvedValueOnce({
        success: true,
        content: 'Screen 1440x900 @ 2x',
        structuredContent: { scale_factor: 2 },
      })
      // 4. desktop HID scroll（Mos 反转开启，驱动收到 direction: 'up'）
      .mockResolvedValueOnce({ success: true, content: 'Scrolled desktop up.' })
      // 5. desktop HID follow-up screenshot
      .mockResolvedValueOnce({ success: true, content: 'shot1' })
      // 6. foreground_page_key (by='page' 且无 x/y) -> press_key(PageUp)
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageUp' })
      // 7. page_key follow-up screenshot
      .mockResolvedValueOnce({ success: true, content: 'shot2' })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      isMacosScrollInverted: async () => true,
      sleep: async () => {},
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }

    const exec = makeExecutor()
    await executeCuaTool('cua_window_state', '', { pid: 901, window_id: 902 }, 'tc-scroll-init', makeConfig('free'), exec, deps)

    // 1. 有坐标 + Mos 反转开启：驱动收到反转后的 'up'，但浮层必须收到原始语义方向 'down'
    const res1 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 901, window_id: 902, direction: 'down', x: 200, y: 150, amount: 3 },
      'tc-scroll-mos',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      4,
      'scroll',
      expect.objectContaining({ scope: 'desktop', direction: 'up' }),
      expect.any(Object)
    )
    expect(beginForegroundGuard).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        highlightItems: [
          { type: 'circle', x: 300, y: 190, radius: 38, color: 'accent', scrollDirection: 'down' },
        ],
      })
    )

    // 2. 无坐标的 foreground_page_key（by: 'page', direction: 'up'）：浮层应在窗口中心点 (500, 340) 展示向上滚动方向
    const res2 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 901, window_id: 902, direction: 'up', by: 'page', amount: 1 },
      'tc-scroll-page-center',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    expect(beginForegroundGuard).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        highlightItems: [
          { type: 'circle', x: 500, y: 340, radius: 38, color: 'accent', scrollDirection: 'up' },
        ],
      })
    )
  })

  it('parseDesktopScreenshotCoordSpace extracts dimensions from structuredContent and text fallback', () => {
    expect(
      parseDesktopScreenshotCoordSpace('', {
        screenshot_width: 1280,
        screenshot_height: 831,
        screen_width: 1512,
        screen_height: 982,
      })
    ).toEqual({
      desktopWidth: 1280,
      desktopHeight: 831,
      screenWidth: 1512,
      screenHeight: 982,
    })

    expect(
      parseDesktopScreenshotCoordSpace(
        'Captured desktop screenshot 1280x831 px (screen 1512x982 pts @ 2x)'
      )
    ).toEqual({
      desktopWidth: 1280,
      desktopHeight: 831,
      screenWidth: 1512,
      screenHeight: 982,
    })

    expect(parseDesktopScreenshotCoordSpace('invalid text', {})).toBeNull()
  })

  it('switches macOS desktop scroll coordinates after cua_desktop_state and resets when driver session generation changes', async () => {
    clearWindowAppNameCache()
    let sessionGeneration = 1

    const callTool = vi.fn().mockImplementation(async (toolName: string) => {
      if (toolName === 'get_window_state') {
        return {
          success: true,
          content: 'screenshot_width: 1000, screenshot_height: 600',
          structuredContent: {
            app_name: 'Safari',
            window_bounds: { x: 100, y: 50, width: 1000, height: 600 },
            screenshot_width: 1000,
            screenshot_height: 600,
          },
          images: ['data:image/png;base64,WIN'],
        }
      }
      if (toolName === 'bring_to_front') {
        return { success: true, content: 'fronted' }
      }
      if (toolName === 'get_screen_size') {
        return {
          success: true,
          content: 'Main display: 1512x982 points @ 2x',
          structuredContent: { width: 1512, height: 982, scale_factor: 2 },
        }
      }
      if (toolName === 'scroll') {
        return { success: true, content: 'Scrolled desktop down by line × 9 at (700.0, 450.0).' }
      }
      return { success: true, content: 'ok' }
    })

    const deps: CuaExecutorDeps = {
      client: {
        callTool,
        dispose: vi.fn(),
        getSessionGeneration: () => sessionGeneration,
      },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({
        platform: 'darwin',
        screenRecording: 'granted',
        accessibility: 'granted',
        allGranted: true,
      }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      isMacosScrollInverted: async () => false,
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const exec = makeExecutor()

    // 0. 建立窗口缓存：窗口 bounds=(100,50,1000x600)，窗口内 (600, 400) -> 逻辑坐标 (700, 450)
    await executeCuaTool('cua_window_state', '', { pid: 701, window_id: 702 }, 'tc-ds-0', makeConfig('free'), exec, deps)

    // 1. 未调用 cua_desktop_state 时，仍使用 screen * scaleFactor = (1400, 900)
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 701, window_id: 702, direction: 'down', x: 600, y: 400, amount: 3, return_screenshot: false },
      'tc-ds-1',
      makeConfig('free'),
      exec,
      deps
    )
    const scrollCallsBeforeDesktop = callTool.mock.calls.filter(([name]) => name === 'scroll')
    expect(scrollCallsBeforeDesktop[0][1]).toEqual(
      expect.objectContaining({ scope: 'desktop', x: 1400, y: 900 })
    )

    // 2. 成功调用 cua_desktop_state（1280x831 / screen 1512x982）后，后续 scroll 自动切换为桌面截图像素比例
    callTool.mockResolvedValueOnce({
      success: true,
      content: 'desktop screenshot 1280x831 px (screen 1512x982 pts @ 2x)',
      images: ['data:image/png;base64,DESKTOP_1'],
    })
    const ds1 = await executeCuaTool('cua_desktop_state', '', {}, 'tc-ds-2', makeConfig('free'), exec, deps)
    expect(ds1.success).toBe(true)

    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 701, window_id: 702, direction: 'down', x: 600, y: 400, amount: 3, return_screenshot: false },
      'tc-ds-3',
      makeConfig('free'),
      exec,
      deps
    )
    const scrollCallsAfterDesktop1 = callTool.mock.calls.filter(([name]) => name === 'scroll')
    expect(scrollCallsAfterDesktop1[1][1]).toEqual(
      expect.objectContaining({
        scope: 'desktop',
        x: Number((700 * (1280 / 1512)).toFixed(1)), // 592.6
        y: Number((450 * (831 / 982)).toFixed(1)), // 380.8
      })
    )

    // 3. 再次调用不同分辨率的 cua_desktop_state（800x520），坐标随最新桌面截图更新
    callTool.mockResolvedValueOnce({
      success: true,
      content: 'desktop screenshot 800x520 px (screen 1512x982 pts @ 2x)',
      structuredContent: {
        screenshot_width: 800,
        screenshot_height: 520,
        screen_width: 1512,
        screen_height: 982,
      },
      images: ['data:image/png;base64,DESKTOP_2'],
    })
    await executeCuaTool('cua_desktop_state', '', { max_image_dimension: 800 }, 'tc-ds-4', makeConfig('free'), exec, deps)

    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 701, window_id: 702, direction: 'down', x: 600, y: 400, amount: 3, return_screenshot: false },
      'tc-ds-5',
      makeConfig('free'),
      exec,
      deps
    )
    const scrollCallsAfterDesktop2 = callTool.mock.calls.filter(([name]) => name === 'scroll')
    expect(scrollCallsAfterDesktop2[2][1]).toEqual(
      expect.objectContaining({
        scope: 'desktop',
        x: Number((700 * (800 / 1512)).toFixed(1)), // 370.4
        y: Number((450 * (520 / 982)).toFixed(1)), // 238.3
      })
    )

    // 4. cua_desktop_state 失败时不污染已有坐标模式
    callTool.mockResolvedValueOnce({
      success: false,
      content: '',
      error: 'timeout',
    })
    const dsFail = await executeCuaTool('cua_desktop_state', '', {}, 'tc-ds-6', makeConfig('free'), exec, deps)
    expect(dsFail.success).toBe(false)

    // 5. 同代际下 cua_window_state 调用不会误清除 desktopCoordSpace
    await executeCuaTool('cua_window_state', '', { pid: 701, window_id: 702 }, 'tc-ds-7', makeConfig('free'), exec, deps)

    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 701, window_id: 702, direction: 'down', x: 600, y: 400, amount: 3, return_screenshot: false },
      'tc-ds-8',
      makeConfig('free'),
      exec,
      deps
    )
    const scrollCallsAfterFailAndWin = callTool.mock.calls.filter(([name]) => name === 'scroll')
    expect(scrollCallsAfterFailAndWin[3][1]).toEqual(
      expect.objectContaining({
        scope: 'desktop',
        x: Number((700 * (800 / 1512)).toFixed(1)),
        y: Number((450 * (520 / 982)).toFixed(1)),
      })
    )

    // 6. 进程代际递增（模拟 cua-driver 闲置重启/超时重连）后，旧桌面截图缓存失效，恢复为 screen * scaleFactor
    sessionGeneration = 2
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 701, window_id: 702, direction: 'down', x: 600, y: 400, amount: 3, return_screenshot: false },
      'tc-ds-9',
      makeConfig('free'),
      exec,
      deps
    )
    const scrollCallsAfterRestart = callTool.mock.calls.filter(([name]) => name === 'scroll')
    expect(scrollCallsAfterRestart[4][1]).toEqual(
      expect.objectContaining({
        scope: 'desktop',
        x: 1400,
        y: 900,
      })
    )
  })

  it('moves virtual cursor for coordinate click/double/right/scroll/drag, avoids double-waiting with previewTarget, and skips AX/no-coord/from_zoom', async () => {
    clearWindowAppNameCache()
    const callOrder: string[] = []
    const moveCursor = vi.fn().mockImplementation(async (opts: { action?: string }) => {
      callOrder.push(`moveCursor:${opts.action ?? 'move'}`)
    })
    const previewTarget = vi.fn().mockImplementation(async (_items: unknown[], holdMs?: number) => {
      callOrder.push(`previewTarget:${holdMs ?? -1}`)
    })
    const beginForegroundGuard = vi.fn().mockImplementation(() => {
      callOrder.push('beginForegroundGuard')
      return {
        signal: new AbortController().signal,
        isEmergencyStopped: () => false,
        release: vi.fn(),
      }
    })
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立 2x 缩放缓存 (bounds 100,50,1200x800; shot 600x400)
      .mockResolvedValueOnce({
        success: true,
        content: 'state',
        structuredContent: {
          pid: 501,
          window_id: 502,
          app_name: 'Firefox',
          window_bounds: { x: 100, y: 50, width: 1200, height: 800 },
          screenshot_width: 600,
          screenshot_height: 400,
        },
      })
      // 2. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 其余交互均返回成功
      .mockResolvedValue({ success: true, content: 'ok' })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      isMacosScrollInverted: async () => true,
      sleep: async () => {},
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption: vi.fn(),
        endPersistentSession: vi.fn(),
        previewTarget,
        moveCursor,
        revealCursor: vi.fn(),
        clearCursor: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        dispose: vi.fn(),
      },
    }

    let finishRun: ((o: { aborted: boolean; failed: boolean }) => void) | undefined
    const exec: ToolExecutorConfig = {
      ...makeExecutor(true),
      onRunFinished: (fn) => {
        finishRun = fn
      },
    }
    await executeCuaTool('cua_window_state', '', { pid: 501, window_id: 502 }, 'tc-vc-state', makeConfig('free'), exec, deps)
    expect(moveCursor).not.toHaveBeenCalled()

    // 1. 坐标点击：有虚拟光标时不再叠加旧版橙红 previewTarget 靶环，直接由 moveCursor 滑向 (700, 450)
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 501, window_id: 502, x: 300, y: 200, return_screenshot: false },
      'tc-vc-click',
      makeConfig('free'),
      exec,
      deps
    )
    expect(callOrder).toEqual(['moveCursor:click', 'beginForegroundGuard'])
    expect(previewTarget).not.toHaveBeenCalled()
    expect(moveCursor).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 700, y: 450, action: 'click', color: 'accent', persistent: true })
    )

    // 2. 双击与右击动作态映射
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 501, window_id: 502, x: 100, y: 100, click_type: 'double', return_screenshot: false },
      'tc-vc-dbl',
      makeConfig('free'),
      exec,
      deps
    )
    expect(moveCursor).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 300, y: 250, action: 'double_click' })
    )
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 501, window_id: 502, x: 120, y: 150, click_type: 'right', return_screenshot: false },
      'tc-vc-right',
      makeConfig('free'),
      exec,
      deps
    )
    expect(moveCursor).toHaveBeenLastCalledWith(
      expect.objectContaining({ x: 340, y: 350, action: 'right_click' })
    )

    // 3. 拖拽：先 move 到起点 (300, 250)，再 drag 到终点 (900, 650)（时长走 DSH 开方距离公式）
    moveCursor.mockClear()
    callOrder.length = 0
    await executeCuaTool(
      'cua_drag',
      '',
      { pid: 501, window_id: 502, from_x: 100, from_y: 100, to_x: 400, to_y: 300, return_screenshot: false },
      'tc-vc-drag',
      makeConfig('free'),
      exec,
      deps
    )
    expect(callOrder).toEqual(['moveCursor:move', 'moveCursor:drag', 'beginForegroundGuard'])
    expect(moveCursor).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ x: 300, y: 250, action: 'move', persistent: true })
    )
    expect(moveCursor).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ fromX: 300, fromY: 250, x: 900, y: 650, action: 'drag', persistent: true })
    )

    // 4. 滚动：即使 Mos 反转开启，虚拟光标仍收到语义方向 down
    moveCursor.mockClear()
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 501, window_id: 502, direction: 'down', x: 200, y: 150, return_screenshot: false },
      'tc-vc-scroll',
      makeConfig('free'),
      exec,
      deps
    )
    expect(moveCursor).toHaveBeenCalledWith(
      expect.objectContaining({ x: 500, y: 350, action: 'scroll', scrollDirection: 'down', persistent: true })
    )
    // 滚动瞄准圈与虚拟光标均指向真实目标点 (500, 350)，不提前清除虚拟光标
    expect(beginForegroundGuard).toHaveBeenLastCalledWith(
      expect.objectContaining({
        highlightItems: [expect.objectContaining({ type: 'circle', x: 500, y: 350, scrollDirection: 'down' })],
      })
    )
    expect(deps.overlay!.clearCursor).not.toHaveBeenCalled()
    expect(deps.overlay!.clear).not.toHaveBeenCalled()

    // 5. 纯 AX (element_token)、from_zoom: true、按键/剪贴板/无坐标点击不乱动虚拟光标
    moveCursor.mockClear()
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 501, window_id: 502, element_token: 'btn-1', return_screenshot: false },
      'tc-vc-ax',
      makeConfig('free'),
      exec,
      deps
    )
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 501, window_id: 502, x: 50, y: 50, from_zoom: true, return_screenshot: false },
      'tc-vc-zoom',
      makeConfig('free'),
      exec,
      deps
    )
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 501, window_id: 502, key: 'Return', return_screenshot: false },
      'tc-vc-key',
      makeConfig('free'),
      exec,
      deps
    )
    await executeCuaTool(
      'cua_click',
      '',
      { return_screenshot: false },
      'tc-vc-nocoord',
      makeConfig('free'),
      exec,
      deps
    )
    expect(moveCursor).not.toHaveBeenCalled()
    expect(deps.overlay!.endPersistentSession).not.toHaveBeenCalled()
    finishRun?.({ aborted: false, failed: false })
    expect(deps.overlay!.endPersistentSession).toHaveBeenCalledTimes(1)

    // 纯函数校验：拖拽缺终点返回空数组
    expect(buildCursorMovesForTool('cua_drag', { from_x: 10, from_y: 20 })).toEqual([])
  })

  it('canUseBackgroundDelivery and shouldFallbackToForeground enforce platform, target context, and structured refusal boundaries', () => {
    // 平台与目标上下文边界
    expect(canUseBackgroundDelivery('click', { pid: 10, window_id: 20, x: 5, y: 6 }, 'darwin')).toBe(true)
    expect(canUseBackgroundDelivery('click', { element_token: 'el_1' }, 'darwin')).toBe(true)
    expect(canUseBackgroundDelivery('click', { pid: 10, window_id: 20, x: 5, y: 6 }, 'win32')).toBe(false)
    expect(canUseBackgroundDelivery('click', { x: 5, y: 6 }, 'darwin')).toBe(false)
    expect(canUseBackgroundDelivery('click', { pid: 10, scope: 'desktop', x: 5, y: 6 }, 'darwin')).toBe(false)
    expect(canUseBackgroundDelivery('click', { pid: 10, window_id: 20, modifier: 'cmd', x: 5, y: 6 }, 'darwin')).toBe(false)
    expect(canUseBackgroundDelivery('drag', { pid: 10, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }, 'darwin')).toBe(false)
    expect(
      canUseBackgroundDelivery('drag', { pid: 10, window_id: 20, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }, 'darwin')
    ).toBe(true)

    // 降级判定边界：失败或结构化拒绝才降级；unverifiable 或已取消绝不重发
    expect(shouldFallbackToForeground({ success: false })).toBe(true)
    expect(shouldFallbackToForeground({ success: false, aborted: true })).toBe(false)
    expect(shouldFallbackToForeground({ success: true, structuredContent: { effect: 'refused' } })).toBe(true)
    expect(
      shouldFallbackToForeground({ success: true, structuredContent: { error: 'background_unavailable' } })
    ).toBe(true)
    expect(
      shouldFallbackToForeground({ success: true, structuredContent: { reason: 'drag_and_drop_session' } })
    ).toBe(true)
    expect(
      shouldFallbackToForeground({
        success: true,
        structuredContent: { effect: 'unverifiable', escalation: { recommended: 'foreground' } },
      })
    ).toBe(false)
  })

  it('in default macOS foreground mode: fronts window once, delivers via background with virtual cursor, falls back single-step on failure/refusal without ghost cursor, and resumes virtual cursor afterwards', async () => {
    clearWindowAppNameCache()
    const moveCursor = vi.fn().mockResolvedValue(undefined)
    const clearCursor = vi.fn()
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'state',
        structuredContent: {
          pid: 901,
          window_id: 902,
          app_name: 'Safari',
          window_bounds: { x: 100, y: 50, width: 1000, height: 700 },
          screenshot_width: 1000,
          screenshot_height: 700,
        },
      })
      // 2. 首次交互自动 bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 3. 第一次点击：后台投递直接成功
      .mockResolvedValueOnce({ success: true, content: 'clicked bg' })
      // 4. 第二次点击：后台投递失败 -> 自动单步降级 foreground
      .mockResolvedValueOnce({ success: false, content: '', error: 'background_unavailable' })
      // 5. 第二次点击的 foreground 降级重试成功
      .mockResolvedValueOnce({ success: true, content: 'clicked fg fallback' })
      // 6. 第三次点击：后台返回结构化 refused -> 自动单步降级 foreground
      .mockResolvedValueOnce({
        success: true,
        content: 'refused',
        structuredContent: { effect: 'refused', error: 'select_menu_would_raise_window' },
      })
      // 7. 第三次点击的 foreground 降级重试成功
      .mockResolvedValueOnce({ success: true, content: 'clicked fg after refusal' })
      // 8. 第四次点击：恢复后台投递成功，虚拟光标重新出现
      .mockResolvedValueOnce({ success: true, content: 'clicked bg resumed' })
      // 9. 第五次热键：返回 unverifiable（已投递但无 read-back）-> 不重复触发降级
      .mockResolvedValueOnce({
        success: true,
        content: 'sent hotkey',
        structuredContent: { effect: 'unverifiable', escalation: { recommended: 'foreground' } },
      })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      sleep: async () => {},
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption: vi.fn(),
        endPersistentSession: vi.fn(),
        previewTarget: vi.fn().mockResolvedValue(undefined),
        moveCursor,
        revealCursor: vi.fn(),
        clearCursor,
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
        dispose: vi.fn(),
      },
    }

    const exec = makeExecutor(true)
    await executeCuaTool('cua_window_state', '', { pid: 901, window_id: 902 }, 'tc-bg-0', makeConfig('free'), exec, deps)

    // 1. 首次点击：切前台 + background 投递 + 虚拟光标正常移动，不调 clearCursor
    const res1 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 901, window_id: 902, x: 200, y: 150, return_screenshot: false },
      'tc-bg-1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(2, 'bring_to_front', { pid: 901, window_id: 902 }, expect.any(Object))
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'click',
      { pid: 901, window_id: 902, x: 200, y: 150, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(1)
    expect(clearCursor).not.toHaveBeenCalled()

    // 2. 第二次点击：后台失败 -> 单步降级 foreground（同窗不重复 bring_to_front），保持虚拟光标可见不误清
    const res2 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 901, window_id: 902, x: 220, y: 160, return_screenshot: false },
      'tc-bg-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    expect(res2.output).toBe('clicked fg fallback')
    expect(callTool).toHaveBeenNthCalledWith(
      4,
      'click',
      { pid: 901, window_id: 902, x: 220, y: 160, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      5,
      'click',
      { pid: 901, window_id: 902, x: 220, y: 160, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(2)
    expect(clearCursor).not.toHaveBeenCalled()

    // 3. 第三次点击：后台返回结构化 refused -> 单步降级 foreground，保持虚拟光标可见
    const res3 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 901, window_id: 902, x: 240, y: 170, return_screenshot: false },
      'tc-bg-3',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res3.success).toBe(true)
    expect(res3.output).toBe('clicked fg after refusal')
    expect(callTool).toHaveBeenNthCalledWith(
      7,
      'click',
      { pid: 901, window_id: 902, x: 240, y: 170, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(3)
    expect(clearCursor).not.toHaveBeenCalled()

    // 4. 第四次点击：恢复后台投递，虚拟光标继续正常移动且全程不误调 clearCursor
    moveCursor.mockClear()
    const res4 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 901, window_id: 902, x: 260, y: 180, return_screenshot: false },
      'tc-bg-4',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res4.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      8,
      'click',
      { pid: 901, window_id: 902, x: 260, y: 180, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(1)
    expect(clearCursor).not.toHaveBeenCalled()

    // 5. 第五次热键：返回 unverifiable，绝不重复重发
    const res5 = await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 901, window_id: 902, keys: ['cmd', 'v'], return_screenshot: false },
      'tc-bg-5',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res5.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(9)
    expect(callTool).toHaveBeenNthCalledWith(
      9,
      'hotkey',
      { pid: 901, window_id: 902, keys: ['cmd', 'v'], delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('keeps virtual cursor visible across explicit foreground clicks, desktop-level clicks, and macOS desktop-HID-scroll calls, while pure background mode never calls bring_to_front or escalates', async () => {
    clearWindowAppNameCache()
    const moveCursor = vi.fn().mockResolvedValue(undefined)
    const clearCursor = vi.fn()
    const makeOverlay = () => ({
      showAnnotations: vi.fn(),
      showActionHint: vi.fn(),
      setPersistentStatus: vi.fn(),
      updatePersistentCaption: vi.fn(),
      endPersistentSession: vi.fn(),
      previewTarget: vi.fn().mockResolvedValue(undefined),
      moveCursor,
      revealCursor: vi.fn(),
      clearCursor,
      clear: vi.fn(),
      beginForegroundGuard: vi.fn().mockReturnValue({
        signal: new AbortController().signal,
        isEmergencyStopped: () => false,
        release: vi.fn(),
      }),
      dispose: vi.fn(),
    })

    // A. 无 pid/element_token 的桌面级点击：直接走 foreground，但仍驱动虚拟光标滑向落点、不调用 clearCursor
    const desktopCallTool = vi.fn().mockResolvedValue({ success: true, content: 'desktop clicked' })
    const desktopDeps: CuaExecutorDeps = {
      client: { callTool: desktopCallTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      overlay: makeOverlay(),
    }
    await executeCuaTool(
      'cua_click',
      '',
      { x: 400, y: 300, return_screenshot: false },
      'tc-desk-1',
      makeConfig('free'),
      makeExecutor(true),
      desktopDeps
    )
    expect(desktopCallTool).toHaveBeenCalledWith(
      'click',
      { x: 400, y: 300, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(1)
    expect(moveCursor).toHaveBeenCalledWith(expect.objectContaining({ x: 400, y: 300, action: 'click' }))
    expect(clearCursor).not.toHaveBeenCalled()

    // A2. 真实回归场景：模型显式传 delivery_mode: 'foreground' 进行单击/双击（如 Excel 点击测试）时，仍必须显示虚拟光标
    moveCursor.mockClear()
    clearCursor.mockClear()
    const explicitFgCallTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'state',
        structuredContent: {
          pid: 47367,
          window_id: 79365,
          app_name: 'Microsoft Excel',
          window_bounds: { x: 0, y: 33, width: 1280, height: 737 },
          screenshot_width: 1280,
          screenshot_height: 737,
        },
      })
      .mockResolvedValue({ success: true, content: 'clicked fg' })
    const explicitFgDeps: CuaExecutorDeps = {
      ...desktopDeps,
      client: { callTool: explicitFgCallTool, dispose: vi.fn() },
    }
    const explicitFgExec = makeExecutor(true)
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 47367, window_id: 79365 },
      'tc-fg-explicit-0',
      makeConfig('free'),
      explicitFgExec,
      explicitFgDeps
    )
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 47367, window_id: 79365, x: 42, y: 181, delivery_mode: 'foreground', return_screenshot: false },
      'tc-fg-explicit-1',
      makeConfig('free'),
      explicitFgExec,
      explicitFgDeps
    )
    await executeCuaTool(
      'cua_click',
      '',
      {
        click_type: 'double',
        pid: 47367,
        window_id: 79365,
        x: 42,
        y: 190,
        delivery_mode: 'foreground',
        return_screenshot: false,
      },
      'tc-fg-explicit-2',
      makeConfig('free'),
      explicitFgExec,
      explicitFgDeps
    )
    expect(moveCursor).toHaveBeenCalledTimes(2)
    expect(moveCursor).toHaveBeenNthCalledWith(1, expect.objectContaining({ x: 42, y: 214, action: 'click' }))
    expect(moveCursor).toHaveBeenNthCalledWith(2, expect.objectContaining({ x: 42, y: 223, action: 'double_click' }))
    expect(clearCursor).not.toHaveBeenCalled()

    // B. macOS 桌面 HID 滚轮：仍调用 moveCursor(action:'scroll') 触发到达后暂隐与波流结束后浮现，不调用 clearCursor
    moveCursor.mockClear()
    clearCursor.mockClear()
    const scrollCallTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'state',
        structuredContent: {
          pid: 950,
          window_id: 951,
          app_name: 'Chrome',
          window_bounds: { x: 0, y: 0, width: 1000, height: 800 },
          screenshot_width: 1000,
          screenshot_height: 800,
        },
      })
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      .mockResolvedValueOnce({
        success: true,
        content: 'Main display: 1512x982 points @ 2x',
        structuredContent: { width: 1512, height: 982, scale_factor: 2 },
      })
      .mockResolvedValueOnce({ success: true, content: 'Scrolled desktop down by line × 9 at (300.0, 200.0).' })
    const scrollDeps: CuaExecutorDeps = {
      ...desktopDeps,
      client: { callTool: scrollCallTool, dispose: vi.fn() },
      isMacosScrollInverted: async () => false,
    }
    const scrollExec = makeExecutor(true)
    await executeCuaTool('cua_window_state', '', { pid: 950, window_id: 951 }, 'tc-scr-0', makeConfig('free'), scrollExec, scrollDeps)
    await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 950, window_id: 951, direction: 'down', x: 300, y: 200, return_screenshot: false },
      'tc-scr-1',
      makeConfig('free'),
      scrollExec,
      scrollDeps
    )
    expect(moveCursor).toHaveBeenCalledTimes(1)
    expect(moveCursor).toHaveBeenCalledWith(expect.objectContaining({ x: 300, y: 200, action: 'scroll' }))
    expect(clearCursor).not.toHaveBeenCalled()

    // C. 纯后台模式（background）：绝不调用 bring_to_front，且后台失败也不擅自降级回 foreground 抢鼠标
    moveCursor.mockClear()
    clearCursor.mockClear()
    const bgCallTool = vi.fn().mockResolvedValue({ success: false, content: '', error: 'background_unavailable' })
    const bgDeps: CuaExecutorDeps = {
      ...desktopDeps,
      client: { callTool: bgCallTool, dispose: vi.fn() },
      getWorkMode: () => 'background',
    }
    const bgRes = await executeCuaTool(
      'cua_click',
      '',
      { pid: 960, window_id: 961, x: 100, y: 120, return_screenshot: false },
      'tc-pure-bg',
      makeConfig('free'),
      makeExecutor(true),
      bgDeps
    )
    expect(bgRes.success).toBe(false)
    expect(bgCallTool).toHaveBeenCalledTimes(1)
    expect(bgCallTool).toHaveBeenCalledWith(
      'click',
      { pid: 960, window_id: 961, x: 100, y: 120, delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('bypasses own overlay and retries background (never falling back to foreground) when cua-driver returns target_occluded for ownPid, and auto-fills missing pid from window cache', async () => {
    clearWindowAppNameCache()

    // 1. isSelfOverlayOcclusion 精确匹配 ownPid 的 target_occluded
    expect(
      isSelfOverlayOcclusion(
        {
          success: false,
          structuredContent: { code: 'target_occluded', effect: 'refused', covering_pid: 6523 },
        },
        6523
      )
    ).toBe(true)
    expect(
      isSelfOverlayOcclusion(
        {
          success: false,
          structuredContent: { code: 'target_occluded', effect: 'refused', covering_pid: 9999 },
        },
        6523
      )
    ).toBe(false)
    expect(
      isSelfOverlayOcclusion(
        {
          success: true,
          structuredContent: { code: 'target_occluded', covering_pid: 6523 },
        },
        6523
      )
    ).toBe(false)

    // 2. 自身浮层遮挡（covering_pid === ownPid）：先调 withOcclusionBypassed，再以 background 重试，绝不降级到 foreground
    const bypassCalls: string[] = []
    const withOcclusionBypassed = vi.fn(async <T,>(fn: () => Promise<T>): Promise<T> => {
      bypassCalls.push('enter')
      try {
        return await fn()
      } finally {
        bypassCalls.push('exit')
      }
    })
    const callTool = vi
      .fn()
      // 观测窗口，写入 windowMetaCache（pid=6523, window_id=80361）
      .mockResolvedValueOnce({
        success: true,
        content: 'window_id=80361 pid=6523 size=1280x853',
        structuredContent: {
          pid: 6523,
          window_id: 80361,
          window_bounds: { x: 100, y: 50, width: 1200, height: 800 },
          screenshot_width: 1280,
          screenshot_height: 853,
        },
      })
      // bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'Brought to front' })
      // 第 1 次 click（background）被自身全屏浮层遮挡拒绝
      .mockResolvedValueOnce({
        success: false,
        content: 'Background pointer press refused: window 80362 of pid 6523 is drawn over window 80361',
        error: 'target_occluded',
        structuredContent: {
          code: 'target_occluded',
          effect: 'refused',
          covering_pid: 6523,
          covering_window: 80362,
          target_window: 80361,
        },
      })
      // 绕开自身浮层后，第 2 次 click 仍走 background 并成功
      .mockResolvedValueOnce({
        success: true,
        content: 'Sent, effect not verified: Posted click to pid 6523 (background)',
        structuredContent: { delivery: { mode: 'background' }, effect: 'unverifiable', route: 'synthetic_events' },
      })
      // 第 3 次：仅传 window_id 漏传 pid，应从缓存自动补齐 pid=6523 并走 background
      .mockResolvedValueOnce({
        success: true,
        content: 'Sent, effect not verified: Posted click to pid 6523 (background)',
        structuredContent: { delivery: { mode: 'background' }, effect: 'unverifiable', route: 'synthetic_events' },
      })
      // 第 4 次：外部应用自己的真实弹窗遮挡（covering_pid !== ownPid），不应绕开浮层，应单步降级回 foreground
      .mockResolvedValueOnce({
        success: false,
        content: 'Background pointer press refused: popup covers point',
        error: 'target_occluded',
        structuredContent: {
          code: 'target_occluded',
          effect: 'refused',
          covering_pid: 7777,
          covering_window: 8888,
          target_window: 80361,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        content: 'Sent via foreground fallback',
        structuredContent: { delivery: { mode: 'foreground' }, route: 'global_input' },
      })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({
        platform: 'darwin',
        screenRecording: 'granted',
        accessibility: 'granted',
        allGranted: true,
      }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      ownPid: 6523,
      overlay: {
        showAnnotations: vi.fn().mockResolvedValue({ count: 0, durationMs: 0 }),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        moveCursor: vi.fn().mockResolvedValue(undefined),
        clearCursor: vi.fn(),
        withOcclusionBypassed,
        beginForegroundGuard: vi.fn(() => ({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        })),
        dispose: vi.fn(),
      },
    }

    const exec = makeExecutor(true)
    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 6523, window_id: 80361 },
      'tc-self-obs',
      makeConfig('free'),
      exec,
      deps
    )

    const selfClickRes = await executeCuaTool(
      'cua_click',
      '',
      { pid: 6523, window_id: 80361, x: 400, y: 300, return_screenshot: false },
      'tc-self-click',
      makeConfig('free'),
      exec,
      deps
    )
    expect(selfClickRes.success).toBe(true)
    expect(withOcclusionBypassed).toHaveBeenCalledTimes(1)
    expect(bypassCalls).toEqual(['enter', 'exit'])
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'click',
      { pid: 6523, window_id: 80361, x: 400, y: 300, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      4,
      'click',
      { pid: 6523, window_id: 80361, x: 400, y: 300, delivery_mode: 'background' },
      expect.any(Object)
    )

    // 漏传 pid 仅传 window_id 时自动从缓存补齐 pid=6523 并走 background
    const missingPidRes = await executeCuaTool(
      'cua_click',
      '',
      { window_id: 80361, x: 420, y: 320, return_screenshot: false },
      'tc-missing-pid',
      makeConfig('free'),
      exec,
      deps
    )
    expect(missingPidRes.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      5,
      'click',
      { pid: 6523, window_id: 80361, x: 420, y: 320, delivery_mode: 'background' },
      expect.any(Object)
    )

    // 非自身进程弹窗遮挡（covering_pid !== ownPid）：不绕开自身浮层，按原策略单步降级回 foreground
    withOcclusionBypassed.mockClear()
    const externalOccludedRes = await executeCuaTool(
      'cua_click',
      '',
      { pid: 6523, window_id: 80361, x: 450, y: 350, return_screenshot: false },
      'tc-ext-occluded',
      makeConfig('free'),
      exec,
      deps
    )
    expect(externalOccludedRes.success).toBe(true)
    expect(withOcclusionBypassed).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenNthCalledWith(
      7,
      'click',
      { pid: 6523, window_id: 80361, x: 450, y: 350, delivery_mode: 'foreground' },
      expect.any(Object)
    )
  })

  it('strips foreground retry hint on background success and coerces reflexive foreground clicks back to background except same-spot retries', async () => {
    clearWindowAppNameCache()
    const callTool = vi.fn().mockImplementation(async (tool: string, args: Record<string, unknown>) => {
      if (tool === 'get_window_state') {
        const pid = Number(args.pid)
        const wid = Number(args.window_id)
        return {
          success: true,
          content: `window_id=${wid} pid=${pid}`,
          structuredContent: {
            pid,
            window_id: wid,
            app_name: pid === 5273 ? 'Microsoft Excel' : 'SailFish',
            window_bounds: { x: 0, y: 30, width: 1200, height: 800 },
            screenshot_width: 1200,
            screenshot_height: 800,
          },
        }
      }
      if (tool === 'bring_to_front') {
        return { success: true, content: 'brought to front' }
      }
      return {
        success: true,
        content:
          'Sent, effect not verified: Posted click to pid 14837 (background CGEvent routed to the pid; the hardware pointer was not moved, so apps that read the pointer position may not receive it at the target; retry with delivery_mode:"foreground" if nothing changed)',
      }
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({
        platform: 'darwin',
        screenRecording: 'granted',
        accessibility: 'granted',
        allGranted: true,
      }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        updatePersistentCaption: vi.fn(),
        endPersistentSession: vi.fn(),
        moveCursor: vi.fn().mockResolvedValue(undefined),
        revealCursor: vi.fn(),
        clearCursor: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
        dispose: vi.fn(),
      },
    }
    const exec = makeExecutor(true)

    await executeCuaTool('cua_window_state', '', { pid: 14837, window_id: 80827 }, 'tc-r0', makeConfig('free'), exec, deps)
    await executeCuaTool('cua_window_state', '', { pid: 5273, window_id: 80302 }, 'tc-r0b', makeConfig('free'), exec, deps)

    // 1. 首次后台点击：清理回执中诱导切换 foreground 的提示语
    const click1 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 14837, window_id: 80827, x: 700, y: 660, return_screenshot: false },
      'tc-r1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(click1.success).toBe(true)
    expect(click1.output).not.toContain('retry with delivery_mode:"foreground"')

    // 2. 紧接在同落点 (700, 660) 显式传 delivery_mode:'foreground' 重试：放行单次前台重试
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 14837, window_id: 80827, x: 700, y: 660, delivery_mode: 'foreground', return_screenshot: false },
      'tc-r2',
      makeConfig('free'),
      exec,
      deps
    )
    const clickCallsAfter2 = callTool.mock.calls.filter(([t]) => t === 'click')
    expect(clickCallsAfter2[1]?.[1]).toEqual(
      expect.objectContaining({ pid: 14837, window_id: 80827, x: 700, y: 660, delivery_mode: 'foreground' })
    )

    // 3. 切到新落点 (220, 188) 但模型惯性仍传 delivery_mode:'foreground'：强制拉回 background，不抢物理鼠标
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 14837, window_id: 80827, x: 220, y: 188, delivery_mode: 'foreground', return_screenshot: false },
      'tc-r3',
      makeConfig('free'),
      exec,
      deps
    )
    const clickCallsAfter3 = callTool.mock.calls.filter(([t]) => t === 'click')
    expect(clickCallsAfter3[2]?.[1]).toEqual(
      expect.objectContaining({ pid: 14837, window_id: 80827, x: 220, y: 188, delivery_mode: 'background' })
    )

    // 4. 切到 Excel (pid 5273) 模型仍惯性传 delivery_mode:'foreground'：同样强制走 background
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 5273, window_id: 80302, x: 700, y: 620, delivery_mode: 'foreground', return_screenshot: false },
      'tc-r4',
      makeConfig('free'),
      exec,
      deps
    )
    const clickCallsAfter4 = callTool.mock.calls.filter(([t]) => t === 'click')
    expect(clickCallsAfter4[3]?.[1]).toEqual(
      expect.objectContaining({ pid: 5273, window_id: 80302, x: 700, y: 620, delivery_mode: 'background' })
    )
  })

  it('defaults follow-up settle_ms to 120ms and still respects explicit settle_ms', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined)
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'screenshot_width: 1280, screenshot_height: 800',
          images: ['data:image/png;base64,FOLLOW_UP'],
        }
      }
      return { success: true, content: 'ok' }
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep,
    }
    const exec = makeExecutor()

    await executeCuaTool('cua_click', '', { pid: 10, window_id: 20, x: 50, y: 60 }, 'tc-settle-120', makeConfig('free'), exec, deps)
    expect(sleep).toHaveBeenNthCalledWith(1, 120, expect.anything())

    await executeCuaTool('cua_click', '', { pid: 10, window_id: 20, x: 50, y: 60, settle_ms: 450 }, 'tc-settle-450', makeConfig('free'), exec, deps)
    expect(sleep).toHaveBeenNthCalledWith(2, 450, expect.anything())
  })

  it('reuses fresh beforeWindows snapshot cache within 4s across consecutive clicks and cua_list_windows', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const popupWin = { pid: 200, windowId: 88001, appName: 'Firefox', title: '登录页', index: 0 }
    const listVisibleWindows = vi
      .fn()
      .mockResolvedValueOnce([mainWin]) // click 1 before
      .mockResolvedValueOnce([mainWin]) // click 1 after -> 写入缓存
      .mockResolvedValueOnce([popupWin, { ...mainWin, index: 1 }]) // click 2 after（复用缓存省掉 before！）
      .mockResolvedValueOnce([popupWin, { ...mainWin, index: 1 }]) // click 3 after（cua_list_windows 刷新缓存后省掉 before！）

    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'list_windows') {
        return {
          success: true,
          content: '- 元信 (pid 100) "元信" [window_id: 72500]',
          structuredContent: {
            windows: [{ pid: 100, window_id: 72500, app: '元信', title: '元信', bounds: { x: 0, y: 0, width: 1000, height: 700 } }],
          },
        }
      }
      return { success: true, content: 'clicked' }
    })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      listVisibleWindows,
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const exec = makeExecutor()

    // 第 1 次点击：无缓存，调 2 次 listVisibleWindows（before + after）
    await executeCuaTool('cua_click', '', { pid: 100, window_id: 72500, x: 50, y: 60, return_screenshot: false }, 'tc-cache-1', makeConfig('free'), exec, deps)
    expect(listVisibleWindows).toHaveBeenCalledTimes(2)

    // 第 2 次点击（4 秒内）：直接复用第 1 次的 afterWindows 作为 beforeWindows，只调 1 次（after）
    const res2 = await executeCuaTool('cua_click', '', { pid: 100, window_id: 72500, x: 60, y: 70, return_screenshot: false }, 'tc-cache-2', makeConfig('free'), exec, deps)
    expect(listVisibleWindows).toHaveBeenCalledTimes(3)
    expect(res2.output).toContain('Firefox「登录页」')

    // 新会话先调用 cua_list_windows 刷新缓存，随后点击同样复用缓存仅调 1 次 listVisibleWindows
    const exec2 = makeExecutor()
    await executeCuaTool('cua_list_windows', '', {}, 'tc-cache-list', makeConfig('free'), exec2, deps)
    const callsBeforeClick3 = listVisibleWindows.mock.calls.length
    await executeCuaTool('cua_click', '', { pid: 100, window_id: 72500, x: 70, y: 80, return_screenshot: false }, 'tc-cache-3', makeConfig('free'), exec2, deps)
    expect(listVisibleWindows).toHaveBeenCalledTimes(callsBeforeClick3 + 1)
  })

  it('displays args.intent in chat tool_call step when provided and falls back to mapped stepLabel', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
    }
    const exec = makeExecutor()

    await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 50, y: 60, intent: '点击发送按钮', return_screenshot: false },
      'tc-intent-step-1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(exec.addStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_call',
        content: '点击发送按钮',
        toolName: 'cua_click',
      })
    )

    await executeCuaTool(
      'cua_press_key',
      '',
      { key: 'Return', return_screenshot: false },
      'tc-intent-step-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(exec.addStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_call',
        content: '按下回车键',
        toolName: 'cua_press_key',
      })
    )
  })

  it('cua_batch executes multi-step actions with shared bring_to_front/guard, virtual cursor, and single follow-up screenshot + crosshair', async () => {
    clearWindowAppNameCache()
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'screenshot_width: 1000, screenshot_height: 700',
          structuredContent: {
            pid: 301,
            window_id: 302,
            app_name: 'Notes',
            window_bounds: { x: 100, y: 50, width: 1000, height: 700 },
            screenshot_width: 1000,
            screenshot_height: 700,
          },
          images: ['data:image/png;base64,BATCH_SHOT'],
        }
      }
      return { success: true, content: `${tool} ok` }
    })

    const moveCursor = vi.fn().mockResolvedValue(undefined)
    const beginForegroundGuard = vi.fn().mockReturnValue({
      signal: new AbortController().signal,
      isEmergencyStopped: () => false,
      release: vi.fn(),
    })
    const applyScreenshotRuler = vi.fn(async (img: string, opts?: { clickMarker?: { x: number; y: number } }) =>
      opts?.clickMarker ? `${img}#marker:${opts.clickMarker.x},${opts.clickMarker.y}` : img
    )
    const sleep = vi.fn().mockResolvedValue(undefined)
    const listVisibleWindows = vi
      .fn()
      .mockResolvedValueOnce([{ pid: 301, windowId: 302, appName: 'Notes', title: 'Notes', index: 0 }])
      .mockResolvedValueOnce([{ pid: 301, windowId: 302, appName: 'Notes', title: 'Notes', index: 0 }])

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      applyScreenshotRuler,
      listVisibleWindows,
      sleep,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard,
        moveCursor,
        dispose: vi.fn(),
      },
    }
    const exec = makeExecutor()

    // 先缓存一次窗口信息
    await executeCuaTool('cua_window_state', '', { pid: 301, window_id: 302 }, 'tc-batch-init', makeConfig('free'), exec, deps)
    callTool.mockClear()

    // 1. 校验空 steps 与超长 steps 报错
    const emptyRes = await executeCuaTool('cua_batch', '', { steps: [] }, 'tc-batch-empty', makeConfig('free'), exec, deps)
    expect(emptyRes.success).toBe(false)
    expect(emptyRes.error).toContain('1–10')

    // 2. 连续执行 4 步（click -> type_text -> sleep -> click），整批只截 1 次图、只置前 1 次、只启 1 次 guard
    const res = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 301,
        window_id: 302,
        intent: '输入并点击保存',
        steps: [
          { action: 'click', x: 200, y: 150 },
          { action: 'type_text', text: 'hello' },
          { action: 'sleep', ms: 80 },
          { action: 'click', x: 500, y: 400 },
        ],
      },
      'tc-batch-ok',
      makeConfig('free'),
      exec,
      deps
    )

    expect(res.success).toBe(true)
    expect(res.output).toContain('已完成全部 4/4 步')
    expect(res.output).toContain('红色空心十字标出本次点击落点 (500, 400)')
    expect(res.images).toEqual(['data:image/png;base64,BATCH_SHOT#marker:500,400'])

    // 工具条展示 args.intent
    expect(exec.addStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_call',
        content: '输入并点击保存',
        toolName: 'cua_batch',
      })
    )

    // 整批只调用 1 次 bring_to_front、1 次 beginForegroundGuard、1 次 get_window_state
    expect(callTool.mock.calls.filter(([t]) => t === 'bring_to_front')).toHaveLength(1)
    expect(callTool.mock.calls.filter(([t]) => t === 'get_window_state')).toHaveLength(1)
    expect(beginForegroundGuard).toHaveBeenCalledTimes(1)

    // 虚拟光标按步移动了 2 次（两次 click）
    expect(moveCursor).toHaveBeenCalledTimes(2)
    expect(moveCursor).toHaveBeenNthCalledWith(1, expect.objectContaining({ x: 300, y: 200, action: 'click' }))
    expect(moveCursor).toHaveBeenNthCalledWith(2, expect.objectContaining({ x: 600, y: 450, action: 'click' }))

    // sleep 被调用了 3 次：第 1 步 click 后 60ms 缓冲 + 第 3 步 sleep(80) + 末尾默认 settle_ms(120)
    expect(sleep).toHaveBeenNthCalledWith(1, 60, expect.any(Object))
    expect(sleep).toHaveBeenNthCalledWith(2, 80, expect.any(Object))
    expect(sleep).toHaveBeenNthCalledWith(3, 120, expect.any(Object))
  })

  it('cua_batch stops immediately on step failure or emergency stop and reports completed k/n steps', async () => {
    // 1. 第 2 步失败，立即停止且不执行第 3 步、不截跟进图
    const callToolFail = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'clicked' }) // step 1 click
      .mockResolvedValueOnce({ success: false, content: '', error: 'input blocked' }) // step 2 type_text

    const depsFail: CuaExecutorDeps = {
      client: { callTool: callToolFail, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'background',
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const failRes = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 10,
        window_id: 20,
        steps: [
          { action: 'click', x: 50, y: 50 },
          { action: 'type_text', text: 'abc' },
          { action: 'press_key', key: 'Return' },
        ],
      },
      'tc-batch-fail',
      makeConfig('free'),
      makeExecutor(),
      depsFail
    )
    expect(failRes.success).toBe(false)
    expect(failRes.error).toContain('第 2/3 步')
    expect(failRes.error).toContain('已完成 1/3 步')
    expect(failRes.error).toContain('input blocked')
    expect(callToolFail.mock.calls.filter(([t]) => t === 'press_key')).toHaveLength(0)
    expect(callToolFail.mock.calls.filter(([t]) => t === 'get_window_state')).toHaveLength(0)

    // 2. 双击 Esc 急停在第 1 步后触发，第 2 步开始前立即中止
    let stopped = false
    const ac = new AbortController()
    const callToolEsc = vi.fn(async (tool: string) => {
      if (tool === 'click') {
        stopped = true
        ac.abort()
        return { success: true, content: 'clicked' }
      }
      return { success: true, content: 'ok' }
    })
    const depsEsc: CuaExecutorDeps = {
      client: { callTool: callToolEsc, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: ac.signal,
          isEmergencyStopped: () => stopped,
          release: vi.fn(),
        }),
        dispose: vi.fn(),
      },
    }

    const escRes = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 10,
        window_id: 20,
        steps: [
          { action: 'click', x: 50, y: 50 },
          { action: 'press_key', key: 'Return' },
        ],
      },
      'tc-batch-esc',
      makeConfig('free'),
      makeExecutor(),
      depsEsc
    )
    expect(escRes.success).toBe(false)
    expect(escRes.error).toContain('连按两次 Esc')
    expect(escRes.error).toContain('已完成 0/2 步')
    expect(callToolEsc.mock.calls.filter(([t]) => t === 'press_key')).toHaveLength(0)
  })

  it('allows explicit foreground retry for cua_drag within 48px of previous background drag start and coerces far drag back to background', async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'size=1280x737',
          structuredContent: { screenshot_width: 1280, screenshot_height: 737 },
          images: ['data:image/png;base64,SHOT'],
        }
      }
      return { success: true, content: 'Posted drag' }
    })
    const exec = makeExecutor()
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    // 1. 首次拖拽走后台投递
    await executeCuaTool(
      'cua_drag',
      '',
      { pid: 5273, window_id: 80302, from_x: 1030, from_y: 666, to_x: 30, to_y: 666, return_screenshot: false },
      'tc-drag-1',
      makeConfig('free'),
      exec,
      deps
    )
    // 2. 同落点（起点偏移 8px <= 48px）显式要求 foreground 重试，应放行
    await executeCuaTool(
      'cua_drag',
      '',
      {
        pid: 5273,
        window_id: 80302,
        from_x: 1022,
        from_y: 666,
        to_x: 20,
        to_y: 666,
        delivery_mode: 'foreground',
        return_screenshot: false,
      },
      'tc-drag-2',
      makeConfig('free'),
      exec,
      deps
    )
    // 3. 紧接着换到一个远距离新起点（from_x=440）继续带 foreground，应恢复后台优先
    await executeCuaTool(
      'cua_drag',
      '',
      {
        pid: 5273,
        window_id: 80302,
        from_x: 440,
        from_y: 666,
        to_x: 12,
        to_y: 666,
        delivery_mode: 'foreground',
        return_screenshot: false,
      },
      'tc-drag-3',
      makeConfig('free'),
      exec,
      deps
    )

    const dragCalls = callTool.mock.calls.filter(([t]) => t === 'drag')
    expect(dragCalls).toHaveLength(3)
    expect(dragCalls[0][1]).toMatchObject({ delivery_mode: 'background' })
    expect(dragCalls[1][1]).toMatchObject({ delivery_mode: 'foreground' })
    expect(dragCalls[2][1]).toMatchObject({ delivery_mode: 'background' })
  })

  it('cua_batch preserves last click crosshair across type_text/press_key, strips type_text foreground hint, and allows same-spot foreground retry', async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'size=1280x737',
          structuredContent: { screenshot_width: 1280, screenshot_height: 737 },
          images: ['data:image/png;base64,SHOT'],
        }
      }
      if (tool === 'type_text') {
        return {
          success: true,
          content:
            'Sent (unverified) 4 char(s) via CGEvent — driver could not confirm the text landed; verify via screenshot, and re-call with delivery_mode:"foreground" if it didn\'t.',
        }
      }
      return { success: true, content: 'ok' }
    })
    const applyScreenshotRuler = vi.fn(
      async (dataUrl: string, opts?: { clickMarker?: { x: number; y: number } }) =>
        opts?.clickMarker ? `${dataUrl}#marker:${opts.clickMarker.x},${opts.clickMarker.y}` : dataUrl
    )
    const exec = makeExecutor()
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
      applyScreenshotRuler,
    }

    // 1. 首次 batch：click -> type_text -> press_key（应保留 click 的红十字准星，并清理 type_text 的 foreground 诱导语）
    const res1 = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 5273,
        window_id: 80302,
        steps: [
          { action: 'click', x: 105, y: 187 },
          { action: 'type_text', text: '=1+2*3' },
          { action: 'press_key', key: 'Return' },
        ],
      },
      'tc-batch-marker',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(res1.output).toContain('红色空心十字标出本次点击落点 (105, 187)')
    expect(res1.output).not.toContain('re-call with delivery_mode:"foreground"')
    expect(res1.images).toEqual(['data:image/png;base64,SHOT#marker:105,187'])

    // 2. 同落点（105, 187）显式带 delivery_mode:'foreground' 重试 batch，应整批放行 foreground
    const res2 = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 5273,
        window_id: 80302,
        return_screenshot: false,
        steps: [
          { action: 'click', x: 105, y: 187, delivery_mode: 'foreground' },
          { action: 'double_click', x: 105, y: 187, delivery_mode: 'foreground' },
          { action: 'type_text', text: '重试', delivery_mode: 'foreground' },
        ],
      },
      'tc-batch-fg-retry',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    const clickCalls = callTool.mock.calls.filter(([t]) => t === 'click')
    const dblCalls = callTool.mock.calls.filter(([t]) => t === 'double_click')
    const typeCalls = callTool.mock.calls.filter(([t]) => t === 'type_text')
    expect(clickCalls[0][1]).toMatchObject({ delivery_mode: 'background' })
    expect(clickCalls[1][1]).toMatchObject({ delivery_mode: 'foreground' })
    expect(dblCalls[0][1]).toMatchObject({ delivery_mode: 'foreground' })
    expect(typeCalls[1][1]).toMatchObject({ delivery_mode: 'foreground' })
  })

  it('sanitizeBackgroundDeliveryHint 清理真实 cua-driver 的 "and retry with delivery_mode" 时不遗留悬空 "and"', () => {
    const raw =
      'Sent, effect not verified: Posted click to pid 39233 (background CGEvent routed to the pid; the hardware pointer was not moved, so apps that read the pointer position may not receive it at the target; not driver-verified — confirm via screenshot and retry with delivery_mode: "foreground" if nothing changed).'
    const cleaned = sanitizeBackgroundDeliveryHint(raw)
    expect(cleaned).not.toContain('retry with delivery_mode')
    expect(cleaned).not.toContain('confirm via screenshot and)')
    expect(cleaned).toContain('confirm via screenshot).')
  })
})
