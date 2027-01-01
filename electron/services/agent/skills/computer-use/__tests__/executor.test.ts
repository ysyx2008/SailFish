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
  buildKeyboardScrollPlan,
  isPointerMcpAction,
  validateMacosPointerTarget,
  validateWindowCoordinateBounds,
  sanitizeBackgroundDeliveryHint,
  formatClipboardReadOutput,
  isSentWithFocusChangeOutcome,
  formatFollowUpScreenshotFailureNote,
  isOutsideScreenshotRegionError,
  shouldTrackLaunchedWindow,
  enhanceCuaDriverError,
  formatScreenshotScaleMeta,
  type CuaExecutorDeps,
} from '../executor'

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
      'click',
      { element_token: 'el_1', count: 2, delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('routes cua_press_key to press_key with modifiers when keys array is provided', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const res = await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 11, window_id: 22, keys: ['cmd', 'v'] },
      'tc-5',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'press_key',
      { pid: 11, window_id: 22, key: 'v', modifiers: ['cmd'], delivery_mode: 'foreground' },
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

  it('allows desktop actions in relaxed mode without extra confirmation and enforces strict mode confirmation', async () => {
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

    // relaxed（替我审批）与 free 模式下不额外弹窗确认，但开启前台急停护栏；macOS 下滚动强制走 background 不移动物理鼠标
    const scrollExecutor = makeExecutor(true)
    const scrollRes = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 100, window_id: 200, direction: 'down', x: 300, y: 400, delivery_mode: 'foreground', return_screenshot: false },
      'tc-bg-fg-1',
      makeConfig('relaxed'),
      scrollExecutor,
      deps
    )
    expect(scrollExecutor.waitForConfirmation).not.toHaveBeenCalled()
    expect(scrollRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'scroll',
      { pid: 100, window_id: 200, direction: 'down', x: 300, y: 400, delivery_mode: 'background' },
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
      { pid: 100, window_id: 200, direction: 'down', delivery_mode: 'foreground', return_screenshot: false },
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
      { pid: 10, window_id: 20, text: 'hello', delivery_mode: 'foreground' },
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
      { pid: 10, window_id: 20, x: 420, y: 310, return_screenshot: false },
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

  it('shows green action hint banner on read-only observation tools', async () => {
    const showActionHint = vi.fn()
    const callTool = vi.fn().mockResolvedValue({ success: true, content: '[]' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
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
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint,
        setPersistentStatus: vi.fn(),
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

    const res = await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 100, y: 120, return_screenshot: false },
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
    await executeCuaTool('cua_press_key', '', { pid: 10, window_id: 20, key: 'Return' }, 'tc-k1', makeConfig('free'), executor, deps)
    await executeCuaTool('cua_press_key', '', { pid: 10, window_id: 20, key: 'PageDown' }, 'tc-k2', makeConfig('free'), executor, deps)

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
    await executeCuaTool('cua_click', '', { pid: 10, window_id: 20, x: 200, y: 200, return_screenshot: false }, 'tc-hold-2', makeConfig('free'), executor, deps)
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
    clearWindowAppNameCache()
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'zoom ok',
        images: ['data:image/png;base64,RAW_ZOOM'],
      })
      .mockResolvedValueOnce({
        success: true,
        content: 'brought to front',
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
      applyScreenshotRuler,
      overlay: {
        showAnnotations: vi.fn(),
        showActionHint: vi.fn(),
        setPersistentStatus: vi.fn(),
        endPersistentSession: vi.fn(),
        previewTarget,
        clear: vi.fn(),
        beginForegroundGuard: vi.fn().mockReturnValue({
          signal: new AbortController().signal,
          isEmergencyStopped: () => false,
          release: vi.fn(),
        }),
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
      'get_window_state',
      {
        pid: 10,
        window_id: 20,
        include_screenshot: true,
        include_accessibility_tree: false,
        region: { x: 420, y: 60, width: 320, height: 200 },
        max_image_dimension: 0,
      },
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
    expect(callTool).toHaveBeenCalledWith(
      'click',
      { pid: 10, window_id: 20, x: 600, y: 280, delivery_mode: 'background' },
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
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
      // 1. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'front' })
      // 2. cua_click
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      // 3. 原窗口跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,MAIN_WIN_RAW'],
      })
      // 4. 同应用新窗口自动补拍
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1000, screenshot_height: 700',
        images: ['data:image/png;base64,POPUP_WIN_RAW'],
      })
      // 5. 后续原窗口 cua_scroll 前置前（新 executor）
      .mockResolvedValueOnce({ success: true, content: 'front' })
      // 6. 后续原窗口 cua_scroll
      .mockResolvedValueOnce({ success: true, content: 'scrolled' })
      // 7. 原窗口 scroll 跟进截图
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
    expect(callTool).toHaveBeenCalledTimes(4)
    expect(callTool).toHaveBeenNthCalledWith(
      4,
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
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
    expect(callTool).toHaveBeenCalledTimes(4)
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
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
    expect(callTool).toHaveBeenCalledTimes(3)
    expect(res.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(res.output).toContain('当前附带的跟进截图仍为原目标窗口 #72500')
  })

  it('gracefully degrades to single screenshot and text notice when same-pid extra shot fails', async () => {
    const mainWin = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 0 }
    const popupWin = { pid: 100, windowId: 75151, appName: '元信', title: '微盘', index: 0 }
    const mainWinBack = { pid: 100, windowId: 72500, appName: '元信', title: '元信', index: 1 }

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
    expect(callTool).toHaveBeenCalledTimes(4)
    expect(res.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(res.output).toContain(
      '[窗口变化：操作后新出现可见窗口 元信「微盘」 (pid 100, window_id 75151)；当前附带的跟进截图仍为原目标窗口 #72500]'
    )
    expect(res.output).toContain('[跟进截图已用红色空心十字标出本次点击落点 (30, 200)]')

    // 抛异常同样静默降级
    const callToolThrow = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'front' })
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

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'front' })
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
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
    expect(callTool).toHaveBeenCalledTimes(2)
    expect(resNoShot.output).toContain('操作后新出现可见窗口 元信「微盘」 (pid 100, window_id 75151)')
    expect(resNoShot.output).not.toContain('图 2')

    // 原窗口跟进截图过程中信号被取消 → 不再额外补拍
    const controller = new AbortController()
    const callToolAbort = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
    expect(callToolAbort).toHaveBeenCalledTimes(3)
    expect(resAborted.images).toEqual(['data:image/png;base64,MAIN_WIN'])
    expect(resAborted.output).toContain('当前附带的跟进截图仍为原目标窗口 #72500')
  })

  it('passes clickMarker to applyScreenshotRuler on coordinate cua_click follow-up and skips for from_zoom/element_token', async () => {
    const rulerMock = vi.fn(async (img: string) => img)
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'front' })
      .mockResolvedValueOnce({ success: true, content: 'clicked' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,FOLLOW_UP_1'],
      })
      .mockResolvedValueOnce({ success: true, content: 'front' })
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

    // 2. from_zoom 点击：没有放大上下文时直接拒绝，避免把放大图局部坐标错画到整窗截图上
    const res2 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 100, window_id: 200, x: 120, y: 90, from_zoom: true },
      'tc-marker-2',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res2.success).toBe(false)
    expect(res2.error).toContain('cua_zoom')
    expect(rulerMock).toHaveBeenCalledTimes(1)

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
    expect(rulerMock).toHaveBeenNthCalledWith(2, 'data:image/png;base64,FOLLOW_UP_3')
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
      // 2. 第一次 cua_scroll：bring_to_front + scroll + 跟进截图（画面无变化 -> 应附带滚动检测提示）
      .mockResolvedValueOnce({ success: true, content: 'front' })
      .mockResolvedValueOnce({ success: true, content: 'scrolled' })
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1280, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_AFTER_SAME'],
      })
      // 3. 第二次 cua_scroll：bring_to_front + scroll + 跟进截图（画面明显变化 -> 不应附带无变化提示）
      .mockResolvedValueOnce({ success: true, content: 'front' })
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
      3,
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

  it('buildKeyboardScrollPlan maps direction, by, and amount into pure keyboard foreground scroll plans', () => {
    expect(buildKeyboardScrollPlan({ direction: 'down', by: 'page' })).toEqual({
      key: 'PageDown',
      repeatCount: 1,
      stepDelayMs: 50,
    })
    expect(buildKeyboardScrollPlan({ direction: 'up', by: 'page', amount: 3 })).toEqual({
      key: 'PageUp',
      repeatCount: 3,
      stepDelayMs: 50,
    })
    expect(buildKeyboardScrollPlan({ direction: 'down', by: 'line', amount: 3 })).toEqual({
      key: 'Down',
      repeatCount: 3,
      stepDelayMs: 35,
    })
    expect(buildKeyboardScrollPlan({ direction: 'up', amount: 16 })).toEqual({
      key: 'PageUp',
      repeatCount: 2,
      stepDelayMs: 50,
    })
    expect(buildKeyboardScrollPlan({ direction: 'left', amount: 4 })).toEqual({
      key: 'Left',
      repeatCount: 4,
      stepDelayMs: 35,
    })
    expect(buildKeyboardScrollPlan({ direction: 'right', amount: 25 })).toEqual({
      key: 'Right',
      repeatCount: 15,
      stepDelayMs: 35,
    })
    expect(buildKeyboardScrollPlan({ direction: 'invalid' })).toBeNull()
  })

  it('uses window-level background scroll on macOS (never desktop HID or foreground pointer) and falls back to pure keyboard press_key when background_unavailable', async () => {
    clearWindowAppNameCache()
    const sleep = vi.fn().mockResolvedValue(undefined)
    const callTool = vi
      .fn()
      // 1. cua_window_state 建立窗口缓存
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        structuredContent: {
          app_name: 'ElectronApp',
          window_bounds: { x: 100, y: 40, width: 1200, height: 800 },
          screenshot_width: 1200,
          screenshot_height: 800,
        },
        images: ['data:image/png;base64,RAW_1'],
      })
      // 2. bring_to_front
      .mockResolvedValueOnce({ success: true, content: 'fronted' })
      // 3. 首次窗口级后台 scroll 成功（如原生 AppKit 窗口）
      .mockResolvedValueOnce({ success: true, content: 'Scrolled window down by line × 3.' })
      // 4. 跟进截图
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_2'],
      })
      // 5. 第二次窗口级后台 scroll 返回 background_unavailable（模拟 Electron/Chromium 窗口）
      .mockResolvedValueOnce({
        success: false,
        content: '',
        error: 'background_unavailable',
        structuredContent: { code: 'background_unavailable', effect: 'refused' },
      })
      // 6-8. 自动改走纯键盘前台 Down × 3（绝不走 foreground scroll 或 scope: desktop）
      .mockResolvedValueOnce({ success: true, content: 'Pressed Down 1' })
      .mockResolvedValueOnce({ success: true, content: 'Pressed Down 2' })
      .mockResolvedValueOnce({ success: true, content: 'Pressed Down 3' })
      // 9. 跟进截图（画面无变化，触发键盘滚动无变化提示）
      .mockResolvedValueOnce({
        success: true,
        content: 'screenshot_width: 1200, screenshot_height: 800',
        images: ['data:image/png;base64,RAW_2'],
      })
      // 10. 第三次窗口级后台 scroll 返回结构化 refused (success:true, effect:'refused') + 大幅 amount: 16 -> 自动切 PageDown × 2
      .mockResolvedValueOnce({
        success: true,
        content: 'Refused: background_unavailable',
        structuredContent: { effect: 'refused', code: 'background_unavailable' },
      })
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageDown 1' })
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageDown 2' })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      compareScreenshots: vi.fn(async (before: string, after: string) =>
        before === after ? { meanDiff: 0.1, changedRatio: 0.001 } : { meanDiff: 18, changedRatio: 0.4 }
      ),
      sleep,
    }

    const exec = makeExecutor()
    await executeCuaTool('cua_window_state', '', { pid: 500, window_id: 600 }, 'tc-mac-scr-0', makeConfig('free'), exec, deps)

    // 1. 原生窗口后台滚轮直接成功，不调用 get_screen_size，绝不走 scope: desktop 或 delivery_mode: foreground
    const res1 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 600, direction: 'down', x: 400, y: 300, amount: 3 },
      'tc-mac-scr-1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'scroll',
      { pid: 500, window_id: 600, direction: 'down', x: 400, y: 300, amount: 3, delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(callTool.mock.calls.some(([name]) => name === 'get_screen_size')).toBe(false)

    // 2. 后台滚轮返回 background_unavailable -> 自动切纯键盘 Down × 3，且画面无变化时给出键盘/聚焦引导提示
    const res2 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 600, direction: 'down', x: 400, y: 300, amount: 3 },
      'tc-mac-scr-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    expect(res2.output).toContain('via foreground Down × 3')
    expect(res2.output).toContain('本次键盘滚动前后窗口画面几乎无变化')
    expect(res2.output).toContain('element_token')
    expect(res2.output).toContain('cua_press_key')
    for (const idx of [6, 7, 8]) {
      expect(callTool).toHaveBeenNthCalledWith(
        idx,
        'press_key',
        { pid: 500, window_id: 600, key: 'Down', delivery_mode: 'foreground' },
        expect.any(Object)
      )
    }

    // 3. 结构化 refused + 大幅滚动 (amount: 16) -> 自动切 PageDown × 2
    const res3 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 600, direction: 'down', amount: 16, return_screenshot: false },
      'tc-mac-scr-3',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res3.success).toBe(true)
    expect(res3.output).toContain('via foreground PageDown × 2')

    // 全程绝无任何 foreground scroll 或 scope: desktop 调用
    const scrollCalls = callTool.mock.calls.filter(([name]) => name === 'scroll')
    for (const [, scrollArgs] of scrollCalls) {
      expect(scrollArgs).not.toHaveProperty('scope', 'desktop')
      expect(scrollArgs).toHaveProperty('delivery_mode', 'background')
    }
  })

  it('keeps window-level foreground scroll on win32 and background AX element_token scroll on macOS', async () => {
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
      // 3. macOS element_token 走窗口后台 scroll
      .mockResolvedValueOnce({ success: true, content: 'ax scroll ok' })
      // 4. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER1'] })
      // 5. win32 平台继续走窗口级 foreground scroll
      .mockResolvedValueOnce({ success: true, content: 'win32 scroll ok' })
      // 6. 跟进截图
      .mockResolvedValueOnce({ success: true, content: 'ok', images: ['data:image/png;base64,AFTER2'] })

    const baseDeps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
      applyScreenshotRuler: vi.fn(async (img: string) => img),
      sleep: vi.fn().mockResolvedValue(undefined),
    }

    const exec = makeExecutor()
    await executeCuaTool('cua_window_state', '', { pid: 700, window_id: 800 }, 'tc-fb-init', makeConfig('free'), exec, baseDeps)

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
      3,
      'scroll',
      expect.objectContaining({ pid: 700, window_id: 800, element_token: 'el_123', direction: 'down', delivery_mode: 'background' }),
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
      5,
      'scroll',
      expect.objectContaining({ pid: 700, window_id: 800, direction: 'down', x: 200, y: 200, delivery_mode: 'foreground' }),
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

  it('passes semantic scrollDirection to overlay for window background scroll and falls back to window center when x/y omitted', async () => {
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
      // 3. 窗口后台 scroll
      .mockResolvedValueOnce({ success: true, content: 'Scrolled window down.' })
      // 4. follow-up screenshot
      .mockResolvedValueOnce({ success: true, content: 'shot1' })
      // 5. foreground_page_key (by='page' 且无 x/y) -> press_key(PageUp)
      .mockResolvedValueOnce({ success: true, content: 'Pressed PageUp' })
      // 6. page_key follow-up screenshot
      .mockResolvedValueOnce({ success: true, content: 'shot2' })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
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

    // 1. 有坐标窗口后台滚轮：驱动收到 background scroll，浮层收到原始语义方向 'down'
    const res1 = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 901, window_id: 902, direction: 'down', x: 200, y: 150, amount: 3 },
      'tc-scroll-bg',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res1.success).toBe(true)
    expect(callTool).toHaveBeenNthCalledWith(
      3,
      'scroll',
      expect.objectContaining({ pid: 901, window_id: 902, direction: 'down', delivery_mode: 'background' }),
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

  it('blocks macOS desktop/untargeted pointer calls (single and batch) while allowing pure keyboard, AX, and win32 calls', async () => {
    clearWindowAppNameCache()
    // 纯函数边界验证
    expect(isPointerMcpAction('click', { x: 1, y: 2 })).toBe(true)
    expect(isPointerMcpAction('double_click', { element_token: 'el_1' })).toBe(true)
    expect(isPointerMcpAction('right_click', { pid: 1, window_id: 2 })).toBe(true)
    expect(isPointerMcpAction('drag', { pid: 1, window_id: 2 })).toBe(true)
    expect(isPointerMcpAction('scroll', { pid: 1, window_id: 2 })).toBe(true)
    expect(isPointerMcpAction('type_text', { text: 'hi', x: 10, y: 20 })).toBe(true)
    expect(isPointerMcpAction('type_text', { text: 'hi', pid: 1, window_id: 2 })).toBe(false)
    expect(isPointerMcpAction('press_key', { key: 'Return' })).toBe(false)
    expect(isPointerMcpAction('hotkey', { keys: ['cmd', 'c'] })).toBe(false)
    expect(isPointerMcpAction('invoke_menu', { pid: 1, path: ['File', 'Save'] })).toBe(false)

    expect(validateMacosPointerTarget('click', { scope: 'desktop', x: 10, y: 20 }, 'darwin')).toContain('scope: "desktop"')
    expect(validateMacosPointerTarget('click', { x: 10, y: 20 }, 'darwin')).toContain('pid 与 window_id')
    expect(validateMacosPointerTarget('click', { pid: 10, x: 10, y: 20 }, 'darwin')).toContain('pid 与 window_id')
    expect(validateMacosPointerTarget('click', { element_token: 'el_1' }, 'darwin')).toBeNull()
    expect(validateMacosPointerTarget('click', { pid: 10, window_id: 20, x: 10, y: 20 }, 'darwin')).toBeNull()
    expect(validateMacosPointerTarget('drag', { pid: 10, from_x: 1, from_y: 2, to_x: 3, to_y: 4 }, 'darwin')).toContain('pid 与 window_id')
    expect(validateMacosPointerTarget('click', { x: 10, y: 20 }, 'win32')).toBeNull()

    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const macDeps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const exec = makeExecutor()

    // 1. macOS 拦截桌面级点击、无 window_id 点击、带坐标无目标 type_text、无目标 scroll、缺 window_id 拖拽
    const blockedCases: Array<[string, Record<string, unknown>]> = [
      ['cua_click', { scope: 'desktop', x: 100, y: 200 }],
      ['cua_click', { x: 100, y: 200 }],
      ['cua_click', { pid: 10, x: 100, y: 200 }],
      ['cua_type_text', { text: 'abc', x: 100, y: 200 }],
      ['cua_scroll', { direction: 'down', x: 100, y: 200 }],
      ['cua_drag', { pid: 10, from_x: 1, from_y: 2, to_x: 30, to_y: 40 }],
      ['cua_batch', { steps: [{ action: 'click', x: 100, y: 200 }] }],
    ]
    for (const [tool, toolArgs] of blockedCases) {
      const r = await executeCuaTool(tool, '', toolArgs, `tc-blk-${tool}`, makeConfig('free'), exec, macDeps)
      expect(r.success).toBe(false)
      expect(r.error).toContain('cua_list_windows')
    }
    expect(callTool).not.toHaveBeenCalled()

    // 2. macOS 放行带 pid 的纯键盘（无坐标 type_text、press_key）与带 element_token 的点击
    const kbMissingPid = await executeCuaTool('cua_type_text', '', { text: 'hello' }, 'tc-miss-kb', makeConfig('free'), exec, macDeps)
    expect(kbMissingPid.success).toBe(false)
    expect(kbMissingPid.error).toContain('pid')
    const kbRes = await executeCuaTool('cua_type_text', '', { pid: 10, window_id: 20, text: 'hello' }, 'tc-ok-kb', makeConfig('free'), exec, macDeps)
    expect(kbRes.success).toBe(true)
    const keyRes = await executeCuaTool('cua_press_key', '', { pid: 10, window_id: 20, key: 'Return' }, 'tc-ok-key', makeConfig('free'), exec, macDeps)
    expect(keyRes.success).toBe(true)
    const axRes = await executeCuaTool('cua_click', '', { element_token: 'el_btn' }, 'tc-ok-ax', makeConfig('free'), exec, macDeps)
    expect(axRes.success).toBe(true)
    expect(callTool).toHaveBeenLastCalledWith(
      'click',
      { element_token: 'el_btn', delivery_mode: 'background' },
      expect.any(Object)
    )

    // 3. Windows 不走 macOS 桌面指针拦截，但仍需 pid；带 pid 的坐标点击走 foreground
    const winMissingPid = await executeCuaTool(
      'cua_click',
      '',
      { x: 100, y: 200 },
      'tc-miss-win',
      makeConfig('free'),
      exec,
      { ...macDeps, platform: 'win32' }
    )
    expect(winMissingPid.success).toBe(false)
    expect(winMissingPid.error).toContain('pid')
    const winRes = await executeCuaTool(
      'cua_click',
      '',
      { pid: 10, window_id: 20, x: 100, y: 200, return_screenshot: false },
      'tc-ok-win',
      makeConfig('free'),
      exec,
      { ...macDeps, platform: 'win32' }
    )
    expect(winRes.success).toBe(true)
    expect(callTool).toHaveBeenLastCalledWith(
      'click',
      { pid: 10, window_id: 20, x: 100, y: 200, delivery_mode: 'foreground' },
      expect.any(Object)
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

  it('in default macOS mode: pointer clicks never fall back to foreground on failure/refusal, while pure keyboard/AX actions still support foreground fallback', async () => {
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
      // 4. 第二次点击：后台投递失败 -> 严禁降级 foreground，直接返回失败
      .mockResolvedValueOnce({ success: false, content: '', error: 'background_unavailable' })
      // 5. 第三次纯键盘快捷键：后台投递失败 -> 允许单步降级 foreground（纯键盘绝不移动物理鼠标）
      .mockResolvedValueOnce({ success: false, content: '', error: 'background_unavailable' })
      // 6. 第三次热键的 foreground 降级重试成功
      .mockResolvedValueOnce({ success: true, content: 'hotkey fg fallback' })
      // 7. 第四次纯 AX invoke_menu：后台返回 refused -> 允许单步降级 foreground
      .mockResolvedValueOnce({
        success: true,
        content: 'refused',
        structuredContent: { effect: 'refused', error: 'select_menu_would_raise_window' },
      })
      // 8. 第四次 invoke_menu 的 foreground 降级重试成功
      .mockResolvedValueOnce({ success: true, content: 'menu fg fallback' })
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

    // 2. 第二次点击：后台失败 -> 绝不降级到 foreground，直接返回失败
    const res2 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 901, window_id: 902, x: 220, y: 160, return_screenshot: false },
      'tc-bg-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(false)
    expect(res2.error).toContain('background_unavailable')
    expect(callTool).toHaveBeenCalledTimes(4)

    // 3. 无 window_id 的纯键盘快捷键（仅 element_token）：先走 background，失败后允许单步降级 foreground
    const res3 = await executeCuaTool(
      'cua_press_key',
      '',
      { element_token: 'el_input', keys: ['cmd', 'c'], return_screenshot: false },
      'tc-bg-3',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res3.success).toBe(true)
    expect(res3.output).toBe('hotkey fg fallback')
    expect(callTool).toHaveBeenNthCalledWith(
      5,
      'press_key',
      { element_token: 'el_input', key: 'c', modifiers: ['cmd'], delivery_mode: 'background' },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      6,
      'press_key',
      { element_token: 'el_input', key: 'c', modifiers: ['cmd'], delivery_mode: 'foreground' },
      expect.any(Object)
    )

    // 4. 纯 AX invoke_menu：后台 refused -> 允许单步降级 foreground
    const res4 = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'invoke_menu', pid: 901, window_id: 902, path: ['File', 'Save'], return_screenshot: false },
      'tc-bg-4',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res4.success).toBe(true)
    expect(res4.output).toBe('menu fg fallback')
    expect(callTool).toHaveBeenNthCalledWith(
      8,
      'invoke_menu',
      { pid: 901, window_id: 902, path: ['File', 'Save'], delivery_mode: 'foreground' },
      expect.any(Object)
    )

    // 5. 第五次无 window_id 热键：返回 unverifiable，绝不重复重发
    const res5 = await executeCuaTool(
      'cua_press_key',
      '',
      { element_token: 'el_input', keys: ['cmd', 'v'], return_screenshot: false },
      'tc-bg-5',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res5.success).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(9)
    expect(callTool).toHaveBeenNthCalledWith(
      9,
      'press_key',
      { element_token: 'el_input', key: 'v', modifiers: ['cmd'], delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('keeps virtual cursor visible across coerced-to-background clicks and macOS window-background scrolls, while blocking untargeted desktop clicks on macOS', async () => {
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

    // A. macOS 无 pid/window_id/element_token 的桌面级点击直接拦截，不调用驱动也不移动虚拟光标
    const desktopCallTool = vi.fn().mockResolvedValue({ success: true, content: 'desktop clicked' })
    const desktopDeps: CuaExecutorDeps = {
      client: { callTool: desktopCallTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
      overlay: makeOverlay(),
    }
    const blockedRes = await executeCuaTool(
      'cua_click',
      '',
      { x: 400, y: 300, return_screenshot: false },
      'tc-desk-1',
      makeConfig('free'),
      makeExecutor(true),
      desktopDeps
    )
    expect(blockedRes.success).toBe(false)
    expect(desktopCallTool).not.toHaveBeenCalled()

    // A2. 模型显式传 delivery_mode: 'foreground' 进行单击/双击时，macOS 强制走 background 且仍正常驱动虚拟光标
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
      .mockResolvedValue({ success: true, content: 'clicked bg' })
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
    expect(explicitFgCallTool).toHaveBeenCalledWith(
      'click',
      expect.objectContaining({ pid: 47367, window_id: 79365, delivery_mode: 'background' }),
      expect.any(Object)
    )
    expect(explicitFgCallTool).toHaveBeenCalledWith(
      'click',
      expect.objectContaining({ pid: 47367, window_id: 79365, count: 2, delivery_mode: 'background' }),
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledTimes(2)
    expect(moveCursor).toHaveBeenNthCalledWith(1, expect.objectContaining({ x: 42, y: 214, action: 'click' }))
    expect(moveCursor).toHaveBeenNthCalledWith(2, expect.objectContaining({ x: 42, y: 223, action: 'double_click' }))
    expect(clearCursor).not.toHaveBeenCalled()

    // B. macOS 窗口后台滚轮：仍调用 moveCursor(action:'scroll') 触发到达后暂隐与波流结束后浮现，不调用 clearCursor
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
      .mockResolvedValueOnce({ success: true, content: 'Scrolled window down by line × 3.' })
    const scrollDeps: CuaExecutorDeps = {
      ...desktopDeps,
      client: { callTool: scrollCallTool, dispose: vi.fn() },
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

    // 非自身进程弹窗遮挡（covering_pid !== ownPid）：不绕开自身浮层，且 macOS 指针点击绝不降级回 foreground 抢物理鼠标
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
    expect(externalOccludedRes.success).toBe(false)
    expect(withOcclusionBypassed).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledTimes(6)
  })

  it('strips foreground retry hint on background success and always coerces explicit foreground clicks back to background on macOS (even at same spot)', async () => {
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

    // 2. 即使紧接在同落点 (700, 660) 显式传 delivery_mode:'foreground' 重试：macOS 仍强制走 background，绝不抢物理鼠标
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
      expect.objectContaining({ pid: 14837, window_id: 80827, x: 700, y: 660, delivery_mode: 'background' })
    )

    // 3. 切到新落点 (220, 188) 传 delivery_mode:'foreground'：强制走 background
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

    // 4. 切到 Excel (pid 5273) 传 delivery_mode:'foreground'：强制走 background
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
      { pid: 10, window_id: 20, key: 'Return', return_screenshot: false },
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
    const callToolFail = vi.fn(async (tool: string) => {
      if (tool === 'bring_to_front') return { success: true, content: 'front' }
      if (tool === 'click') return { success: true, content: 'clicked' }
      if (tool === 'type_text') return { success: false, content: '', error: 'input blocked' }
      return { success: true, content: 'ok' }
    })

    const depsFail: CuaExecutorDeps = {
      client: { callTool: callToolFail, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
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

  it('always forces macOS cua_drag to background even when foreground is explicitly requested at the same spot', async () => {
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
    // 2. 同落点显式要求 foreground 重试：macOS 仍强制走 background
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
    // 3. 新起点带 foreground：同样强制走 background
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
    expect(dragCalls[1][1]).toMatchObject({ delivery_mode: 'background' })
    expect(dragCalls[2][1]).toMatchObject({ delivery_mode: 'background' })
  })

  it('cua_batch enforces macOS zero-cursor-move: forces pointer steps to background, falls back scroll to keyboard, and keeps foreground allowed for pure keyboard steps', async () => {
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
      if (tool === 'scroll') {
        return {
          success: false,
          content: '',
          error: 'background_unavailable',
          structuredContent: { code: 'background_unavailable', effect: 'refused' },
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
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
      applyScreenshotRuler,
    }

    // 1. 首次 batch：click -> type_text -> press_key（保留 click 的红十字准星，清理 type_text 的 foreground 诱导语）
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

    // 2. 显式带 delivery_mode:'foreground' 的 batch：
    //    - 指针步骤（click / double_click / 带坐标 type_text / scroll）全部强制走 background；
    //    - 无坐标纯键盘 type_text 仍放行 foreground；
    //    - scroll 返回 background_unavailable 时自动走纯键盘 foreground press_key 兜底。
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
          { action: 'type_text', x: 105, y: 187, text: '坐标输入', delivery_mode: 'foreground' },
          { action: 'type_text', text: '纯键盘输入', delivery_mode: 'foreground' },
          { action: 'scroll', direction: 'down', amount: 2, delivery_mode: 'foreground' },
        ],
      },
      'tc-batch-zero-cursor',
      makeConfig('free'),
      exec,
      deps
    )
    expect(res2.success).toBe(true)
    const clickCalls = callTool.mock.calls.filter(([t]) => t === 'click')
    const typeCalls = callTool.mock.calls.filter(([t]) => t === 'type_text')
    const scrollCalls = callTool.mock.calls.filter(([t]) => t === 'scroll')
    const keyCalls = callTool.mock.calls.filter(([t]) => t === 'press_key')

    expect(clickCalls[0][1]).toMatchObject({ delivery_mode: 'background' })
    expect(clickCalls[1][1]).toMatchObject({ delivery_mode: 'background' })
    expect(clickCalls[2][1]).toMatchObject({ count: 2, delivery_mode: 'background' })
    expect(typeCalls[0][1]).toMatchObject({ text: '=1+2*3', delivery_mode: 'foreground' })
    expect(typeCalls[1][1]).toMatchObject({ text: '坐标输入', delivery_mode: 'background' })
    expect(typeCalls[2][1]).toMatchObject({ text: '纯键盘输入', delivery_mode: 'foreground' })
    expect(scrollCalls).toHaveLength(1)
    expect(scrollCalls[0][1]).toMatchObject({ delivery_mode: 'background' })
    expect(keyCalls[0][1]).toMatchObject({ key: 'Return', delivery_mode: 'foreground' })
    expect(keyCalls.slice(1)).toHaveLength(2)
    expect(keyCalls[1][1]).toMatchObject({ key: 'Down', delivery_mode: 'foreground' })
    expect(keyCalls[2][1]).toMatchObject({ key: 'Down', delivery_mode: 'foreground' })
  })

  it('defaults macOS pure keyboard actions with window_id to foreground (single & batch), respects explicit background, keeps background without window_id, keeps coordinate type_text in background, and preserves win32 behavior', async () => {
    clearWindowAppNameCache()
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const makePlatformDeps = (platform: NodeJS.Platform): CuaExecutorDeps => ({
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform, screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform,
      sleep: vi.fn().mockResolvedValue(undefined),
    })

    const macDeps = makePlatformDeps('darwin')
    const macExec = makeExecutor()

    // 1. macOS 带 window_id 的单步纯键盘：press_key、hotkey、无坐标 type_text 均默认走 foreground
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 100, window_id: 200, key: 'Return', return_screenshot: false },
      'tc-kb-fg-1',
      makeConfig('free'),
      macExec,
      macDeps
    )
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 100, window_id: 200, keys: ['cmd', 'shift', 'g'], return_screenshot: false },
      'tc-kb-fg-2',
      makeConfig('free'),
      macExec,
      macDeps
    )
    await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 100, window_id: 200, text: '/tmp/report.xlsx', return_screenshot: false },
      'tc-kb-fg-3',
      makeConfig('free'),
      macExec,
      macDeps
    )

    // 2. macOS 显式传 delivery_mode: "background" 时尊重显式参数
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 100, window_id: 200, keys: ['cmd', 's'], delivery_mode: 'background', return_screenshot: false },
      'tc-kb-bg-explicit-1',
      makeConfig('free'),
      macExec,
      macDeps
    )
    await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 100, window_id: 200, text: 'bg-text', delivery_mode: 'background', return_screenshot: false },
      'tc-kb-bg-explicit-2',
      makeConfig('free'),
      macExec,
      macDeps
    )

    // 3. macOS 不具备 window_id（仅 element_token 或仅 pid）时仍走 background
    await executeCuaTool(
      'cua_press_key',
      '',
      { element_token: 'el_save', key: 'Return', return_screenshot: false },
      'tc-kb-no-wid-1',
      makeConfig('free'),
      macExec,
      macDeps
    )
    await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 100, text: 'pid-only', return_screenshot: false },
      'tc-kb-no-wid-2',
      makeConfig('free'),
      macExec,
      macDeps
    )

    // 4. macOS 带坐标的 cua_type_text 仍强制走 background（即使显式传 foreground）
    await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 100, window_id: 200, x: 120, y: 80, text: 'coord-text', delivery_mode: 'foreground', return_screenshot: false },
      'tc-kb-coord',
      makeConfig('free'),
      macExec,
      macDeps
    )

    // 5. macOS cua_batch 内带 window_id 的纯键盘默认走 foreground，显式 background 被尊重，带坐标 type_text 仍走 background
    await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 100,
        window_id: 200,
        return_screenshot: false,
        steps: [
          { action: 'press_key', keys: ['cmd', 'n'] },
          { action: 'type_text', text: 'batch-fg' },
          { action: 'press_key', key: 'Tab', delivery_mode: 'background' },
          { action: 'type_text', x: 50, y: 60, text: 'batch-coord' },
        ],
      },
      'tc-kb-batch',
      makeConfig('free'),
      macExec,
      macDeps
    )

    // 6. Windows (win32) 兼容性不受影响：纯键盘、带坐标 type_text 默认走 foreground，显式 background 尊重显式值
    const winDeps = makePlatformDeps('win32')
    const winExec = makeExecutor()
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 300, key: 'Return', return_screenshot: false },
      'tc-win-1',
      makeConfig('free'),
      winExec,
      winDeps
    )
    await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 300, window_id: 400, x: 10, y: 20, text: 'win-coord', return_screenshot: false },
      'tc-win-2',
      makeConfig('free'),
      winExec,
      winDeps
    )

    const nonFrontCalls = callTool.mock.calls.filter(([tool]) => tool !== 'bring_to_front')
    expect(nonFrontCalls.map(([tool, args]) => [tool, (args as Record<string, unknown>).delivery_mode])).toEqual([
      ['press_key', 'foreground'],
      ['press_key', 'foreground'],
      ['type_text', 'foreground'],
      ['press_key', 'background'],
      ['type_text', 'background'],
      ['press_key', 'background'],
      ['type_text', 'background'],
      ['type_text', 'background'],
      ['press_key', 'foreground'],
      ['type_text', 'foreground'],
      ['press_key', 'background'],
      ['type_text', 'background'],
      ['press_key', 'foreground'],
      ['type_text', 'foreground'],
    ])
  })

  it('sanitizeBackgroundDeliveryHint 清理真实 cua-driver 的 "and retry with delivery_mode" 时不遗留悬空 "and"', () => {
    const raw =
      'Sent, effect not verified: Posted click to pid 39233 (background CGEvent routed to the pid; the hardware pointer was not moved, so apps that read the pointer position may not receive it at the target; not driver-verified — confirm via screenshot and retry with delivery_mode: "foreground" if nothing changed).'
    const cleaned = sanitizeBackgroundDeliveryHint(raw)
    expect(cleaned).not.toContain('retry with delivery_mode')
    expect(cleaned).not.toContain('confirm via screenshot and)')
    expect(cleaned).toContain('confirm via screenshot).')
  })

  it('syncs target window global bounds to overlay service on window_state and subsequent actions for multi-display routing', async () => {
    const setActiveTargetBounds = vi.fn()
    const secondaryBounds = { x: -1920, y: 80, width: 1280, height: 800 }
    const callTool = vi.fn().mockImplementation(async (tool: string) => {
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'window state ok',
          structuredContent: {
            app_name: 'WeCom',
            window_bounds: secondaryBounds,
            screenshot_width: 1280,
            screenshot_height: 800,
          },
        }
      }
      return { success: true, content: 'ok' }
    })
    const deps = {
      resolveBinaryPath: () => '/mock/cua-driver',
      checkPermissions: () => ({ platform: 'darwin' as const, screenRecording: 'granted' as const, accessibility: 'granted' as const, allGranted: true }),
      client: { callTool, dispose: vi.fn() },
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
        setActiveTargetBounds,
        dispose: vi.fn(),
      },
      platform: 'darwin' as const,
    }
    const exec = makeExecutor()

    await executeCuaTool(
      'cua_window_state',
      '',
      { pid: 777, window_id: 888, include_screenshot: false, include_accessibility_tree: false },
      'tc-multi-1',
      makeConfig('free'),
      exec,
      deps
    )
    expect(setActiveTargetBounds).toHaveBeenCalledWith(secondaryBounds)

    setActiveTargetBounds.mockClear()
    await executeCuaTool(
      'cua_press_key',
      '',
      { pid: 777, window_id: 888, key: 'Return', return_screenshot: false },
      'tc-multi-2',
      makeConfig('free'),
      exec,
      deps
    )
    expect(setActiveTargetBounds).toHaveBeenCalledWith(secondaryBounds)
  })

  it('maps right click to click button=right and remaps from_zoom coordinates after cua_zoom', async () => {
    clearWindowAppNameCache()
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: 'zoom ok',
        images: ['data:image/png;base64,RAW_ZOOM'],
        structuredContent: { screenshot_width: 320, screenshot_height: 200 },
      })
      .mockResolvedValueOnce({ success: true, content: 'front' })
      .mockResolvedValueOnce({ success: true, content: 'right clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'darwin',
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const executor = makeExecutor()
    await executeCuaTool(
      'cua_zoom',
      '',
      { pid: 10, window_id: 20, x1: 100, y1: 40, x2: 420, y2: 240 },
      'tc-zoom-map',
      makeConfig('free'),
      executor,
      deps
    )
    const clickRes = await executeCuaTool(
      'cua_click',
      '',
      { click_type: 'right', pid: 10, window_id: 20, x: 50, y: 20, from_zoom: true, return_screenshot: false },
      'tc-right-zoom',
      makeConfig('free'),
      executor,
      deps
    )
    expect(clickRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'click',
      { pid: 10, window_id: 20, x: 150, y: 60, button: 'right', delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('evaluates verify_state locally against list_windows and get_window_state', async () => {
    const callTool = vi.fn().mockImplementation(async (tool: string) => {
      if (tool === 'list_windows') {
        return {
          success: true,
          content: '',
          structuredContent: {
            windows: [{ pid: 9, window_id: 8, app: 'Demo', title: 'Main', bounds: { x: 10, y: 20, width: 300, height: 200 } }],
          },
        }
      }
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: '[1] AXButton "Save"',
          structuredContent: {
            elements: [{ role: 'AXButton', label: 'Save', enabled: true, selected: false, value: '' }],
          },
        }
      }
      return { success: true, content: 'ok' }
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const res = await executeCuaTool(
      'cua_window_action',
      '',
      {
        action: 'verify_state',
        pid: 9,
        window_id: 8,
        timeout_ms: 0,
        expect: [
          { window: { exists: true } },
          { element: { selector: { role: 'AXButton', label_contains: 'Save' }, exists: true, enabled: true } },
        ],
      },
      'tc-verify',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(res.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith('list_windows', expect.any(Object), expect.any(Object))
    expect(callTool).toHaveBeenCalledWith('get_window_state', expect.objectContaining({ tree_format: 'elements' }), expect.any(Object))
    expect(callTool.mock.calls.some(([name]) => name === 'verify_state')).toBe(false)
  })

  it('does not treat an empty verify_state selector as a match', async () => {
    const callTool = vi.fn().mockImplementation(async (tool: string) => {
      if (tool === 'list_windows') {
        return {
          success: true,
          content: '',
          structuredContent: {
            windows: [{ pid: 9, window_id: 8, app: 'Demo', title: 'Main', bounds: { x: 10, y: 20, width: 300, height: 200 } }],
          },
        }
      }
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: '',
          structuredContent: {
            elements: [{ role: 'AXButton', label: 'Save', enabled: true }],
          },
        }
      }
      return { success: true, content: 'ok' }
    })
    const res = await executeCuaTool(
      'cua_window_action',
      '',
      {
        action: 'verify_state',
        pid: 9,
        window_id: 8,
        timeout_ms: 0,
        expect: [{ element: { selector: {}, exists: true } }],
      },
      'tc-verify-empty',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        sleep: vi.fn().mockResolvedValue(undefined),
      }
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('role 或 label_contains')
  })

  it('extracts clipboard text and available types from structuredContent on cua_clipboard read', async () => {
    // 纯函数覆盖：普通文本、null 无文本、超长截断
    expect(
      formatClipboardReadOutput('Clipboard read succeeded (2 available type(s); text requested).', {
        supported: true,
        types: ['CF_UNICODETEXT', 'CF_TEXT'],
        text: '252',
      })
    ).toContain('252')
    expect(
      formatClipboardReadOutput('Clipboard read succeeded (1 available type(s); text requested).', {
        supported: true,
        types: ['CF_DIB'],
        text: null,
      })
    ).toContain('无纯文本内容')
    const longText = 'A'.repeat(20_000)
    const truncated = formatClipboardReadOutput('ok', { types: ['text/plain'], text: longText })
    expect(truncated).toContain('共 20000 字符')
    expect(truncated).toContain('已截断至前 16000 字符')

    // 端到端 executeCuaTool 验证
    const callTool = vi.fn().mockResolvedValue({
      success: true,
      content: 'Clipboard read succeeded (6 available type(s); text requested).',
      structuredContent: {
        supported: true,
        types: ['CF_UNICODETEXT', 'CF_TEXT', 'CF_LOCALE', 'CF_OEMTEXT', 'DataObject', 'Ole Private Data'],
        text: '252',
        privacy_sensitive: true,
        content_redacted_from_telemetry: true,
      },
    })
    const res = await executeCuaTool(
      'cua_clipboard',
      '',
      { action: 'read' },
      'tc-clip-read',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        platform: 'win32',
      }
    )
    expect(res.success).toBe(true)
    expect(res.output).toContain('可用剪贴板格式（6）：CF_UNICODETEXT')
    expect(res.output).toContain('剪贴板文本：\n252')
  })

  it('allows desktop-scope click/scroll/drag on win32 with bounds & scale annotations while blocking on macOS', async () => {
    clearWindowAppNameCache()
    const moveCursor = vi.fn().mockResolvedValue(undefined)
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'get_desktop_state') {
        return {
          success: true,
          content: 'Desktop captured.',
          structuredContent: {
            platform: 'windows',
            display: 'primary',
            screenshot_width: 1280,
            screenshot_height: 720,
            screen_width: 5120,
            screen_height: 2880,
            scale_factor: 2,
            screenshot_mime_type: 'image/png',
          },
          images: ['data:image/png;base64,DESK'],
        }
      }
      return { success: true, content: 'ok' }
    })

    const winDeps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'win32',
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
        moveCursor,
        dispose: vi.fn(),
      },
    }

    // 1. 先抓整屏桌面图：缓存尺寸与缩放比，并在回执中显式标注
    const deskRes = await executeCuaTool('cua_desktop_state', '', {}, 'tc-desk', makeConfig('free'), makeExecutor(), winDeps)
    expect(deskRes.success).toBe(true)
    expect(deskRes.output).toContain('桌面截图：1280×720 px（原屏 5120×2880 px，缩放 4.00×）')
    expect(deskRes.output).toContain('scope: "desktop"')

    // 2. Windows 下 scope: "desktop" 无需 pid/window_id，直接投递且虚拟光标换算到逻辑屏坐标 (2560×1440)
    const clickRes = await executeCuaTool(
      'cua_click',
      '',
      { scope: 'desktop', x: 640, y: 360 },
      'tc-desk-click',
      makeConfig('free'),
      makeExecutor(),
      winDeps
    )
    expect(clickRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'click',
      { scope: 'desktop', x: 640, y: 360, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledWith(expect.objectContaining({ x: 1280, y: 720, action: 'click' }))

    // 3. 桌面坐标越界被拦截
    const oobDesk = await executeCuaTool(
      'cua_click',
      '',
      { scope: 'desktop', x: 1400, y: 360 },
      'tc-desk-oob',
      makeConfig('free'),
      makeExecutor(),
      winDeps
    )
    expect(oobDesk.success).toBe(false)
    expect(oobDesk.error).toContain('超出桌面截图范围（宽 1280 × 高 720')

    // 4. Windows 下省略 pid 且漏传 scope: "desktop" 时，报错指明两种合法传法；不支持桌面作用域的工具不提 scope: "desktop"
    const missingPidClick = await executeCuaTool(
      'cua_click',
      '',
      { x: 640, y: 360 },
      'tc-desk-missing-scope',
      makeConfig('free'),
      makeExecutor(),
      winDeps
    )
    expect(missingPidClick.success).toBe(false)
    expect(missingPidClick.error).toContain('需要提供目标窗口 pid')
    expect(missingPidClick.error).toContain('scope: "desktop"')

    const missingPidType = await executeCuaTool(
      'cua_type_text',
      '',
      { text: 'hello' },
      'tc-type-missing-pid',
      makeConfig('free'),
      makeExecutor(),
      winDeps
    )
    expect(missingPidType.success).toBe(false)
    expect(missingPidType.error).toContain('需要提供目标窗口 pid')
    expect(missingPidType.error).not.toContain('scope: "desktop"')

    // 5. macOS 依然严格拦截 scope: "desktop"
    const macDeskClick = await executeCuaTool(
      'cua_click',
      '',
      { scope: 'desktop', x: 640, y: 360 },
      'tc-mac-desk',
      makeConfig('free'),
      makeExecutor(),
      { ...winDeps, platform: 'darwin' }
    )
    expect(macDeskClick.success).toBe(false)
    expect(macDeskClick.error).toContain('scope: "desktop"')
  })

  it('treats click-sent-with-focus-change as non-error success and cleans Nothing was done on window_not_found follow-up', async () => {
    clearWindowAppNameCache()
    // 1. 纯函数边界核对
    const focusChangedRes = {
      success: false,
      content: 'the click was sent, and 旗鱼 v11.19.0 (sailfish.exe), which the window did not open, is in front now. It may have taken effect: read the target again before you repeat it.',
      error: 'the click was sent, and 旗鱼 v11.19.0 (sailfish.exe), which the window did not open, is in front now. It may have taken effect: read the target again before you repeat it.',
    }
    expect(isSentWithFocusChangeOutcome(focusChangedRes)).toBe(true)
    expect(
      isSentWithFocusChangeOutcome({
        success: false,
        content: '',
        error: 'foreground_unavailable: Nothing was done.',
        structuredContent: { effect: 'refused' },
      })
    ).toBe(false)

    const closedNote = formatFollowUpScreenshotFailureNote(
      'window_not_found: pid 26496 has no window_id 788084. Nothing was done.',
      788084
    )
    expect(closedNote.windowClosed).toBe(true)
    expect(closedNote.note).toContain('#788084 已关闭')
    expect(closedNote.note).not.toContain('Nothing was done')

    // 2. 端到端：关闭对话框后驱动报 focus-changed 错误，应视为成功、不染红并继续回报窗口 diff
    let listCalls = 0
    const listVisibleWindows = vi.fn(async () => {
      listCalls++
      if (listCalls === 1) {
        return [
          { pid: 200, windowId: 300, appName: 'Notepad2', title: 'Save As', index: 0 },
          { pid: 200, windowId: 201, appName: 'Notepad2', title: 'doc.txt', index: 1 },
        ]
      }
      return [{ pid: 200, windowId: 201, appName: 'Notepad2', title: 'doc.txt', index: 0 }]
    })
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'bring_to_front') return { success: true, content: 'ok' }
      if (tool === 'click') return focusChangedRes
      return { success: true, content: 'ok' }
    })
    const res1 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 200, window_id: 300, x: 40, y: 20 },
      'tc-focus-changed',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        platform: 'win32',
        listVisibleWindows,
        sleep: vi.fn().mockResolvedValue(undefined),
      }
    )
    expect(res1.success).toBe(true)
    expect(res1.output).toContain('动作已发送，前台已切换')
    expect(res1.output).toContain('窗口变化')
    expect(callTool.mock.calls.some(([t]) => t === 'get_window_state')).toBe(false)

    // 3. 端到端：关闭计算器成功，跟进截图报 window_not_found ... Nothing was done.，输出应干净无误导
    const callToolClose = vi.fn(async (tool: string) => {
      if (tool === 'bring_to_front') return { success: true, content: 'ok' }
      if (tool === 'click') return { success: true, content: 'Clicked' }
      if (tool === 'get_window_state') {
        return {
          success: false,
          content: '',
          error: 'window_not_found: pid 26496 has no window_id 788084. Nothing was done.',
        }
      }
      return { success: true, content: 'ok' }
    })
    const res2 = await executeCuaTool(
      'cua_click',
      '',
      { pid: 26496, window_id: 788084, x: 100, y: 20 },
      'tc-close-win',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool: callToolClose, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        platform: 'win32',
        sleep: vi.fn().mockResolvedValue(undefined),
      }
    )
    expect(res2.success).toBe(true)
    expect(res2.output).toContain('#788084 已关闭')
    expect(res2.output).not.toContain('Nothing was done')
  })

  it('validates cua_scroll bounds and auto-refreshes stale window screenshot on outside-region error', async () => {
    clearWindowAppNameCache()
    // 1. 越界校验涵盖 cua_scroll
    expect(
      validateWindowCoordinateBounds('cua_scroll', { window_id: 15926110, x: 1400, y: 450 }, { screenshotWidth: 1279, screenshotHeight: 855 })
    ).toContain('超出目标窗口截图范围（宽 1279 × 高 855')
    expect(
      isOutsideScreenshotRegionError({
        success: false,
        content: '',
        error: 'scroll: point lies outside the screenshot region',
      })
    ).toBe(true)

    // 2. 端到端：旧窗口缓存 1279×855，首次 scroll 撞到驱动跨窗失效报错，自动轻刷 get_window_state 并带 coordinate_space 重试成功
    let scrollCalls = 0
    const callTool = vi.fn(async (tool: string, toolArgs: Record<string, unknown>) => {
      if (tool === 'bring_to_front') return { success: true, content: 'ok' }
      if (tool === 'get_window_state') {
        return {
          success: true,
          content: 'window state',
          structuredContent: {
            pid: 500,
            window_id: 15926110,
            window_bounds: { x: 0, y: 0, width: 2558, height: 1710 },
            screenshot_width: 1279,
            screenshot_height: 855,
          },
          images: ['data:image/png;base64,WIN'],
        }
      }
      if (tool === 'scroll') {
        scrollCalls++
        if (scrollCalls === 1) {
          return {
            success: false,
            content: '',
            error: 'scroll: point lies outside the screenshot region',
          }
        }
        return { success: true, content: `scrolled with ${JSON.stringify(toolArgs.coordinate_space)}` }
      }
      return { success: true, content: 'ok' }
    })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'win32',
      sleep: vi.fn().mockResolvedValue(undefined),
    }
    const exec = makeExecutor()

    // 先缓存窗口 15926110 截图尺寸，同时验证窗口截图缩放比标注
    const stateRes = await executeCuaTool('cua_window_state', '', { pid: 500, window_id: 15926110 }, 'tc-sc-state', makeConfig('free'), exec, deps)
    expect(stateRes.success).toBe(true)
    expect(stateRes.output).toContain('窗口截图：1279×855 px（原窗口 2558×1710 px，缩放 2.00×）')

    const scrollRes = await executeCuaTool(
      'cua_scroll',
      '',
      { pid: 500, window_id: 15926110, direction: 'down', x: 300, y: 450, return_screenshot: false },
      'tc-sc-retry',
      makeConfig('free'),
      exec,
      deps
    )
    expect(scrollRes.success).toBe(true)
    expect(scrollCalls).toBe(2)
    expect(callTool).toHaveBeenCalledWith(
      'scroll',
      expect.objectContaining({
        pid: 500,
        window_id: 15926110,
        x: 300,
        y: 450,
        coordinate_space: { width: 1279, height: 855 },
      }),
      expect.any(Object)
    )
  })

  it('tracks UWP hosted window when launch_app stub exits immediately and brings hosted window to front', async () => {
    clearWindowAppNameCache()
    expect(
      shouldTrackLaunchedWindow({
        success: true,
        content: 'Launched calc.exe (pid 30092), but it has already exited. It may have failed to start.',
      })
    ).toBe(true)

    let pollCount = 0
    const listVisibleWindows = vi.fn(async () => {
      pollCount++
      if (pollCount === 1) {
        return [{ pid: 100, windowId: 101, appName: 'Explorer', title: 'Files', index: 0 }]
      }
      return [
        { pid: 26496, windowId: 788084, appName: 'ApplicationFrameHost.exe', title: '计算器', index: 0 },
        { pid: 100, windowId: 101, appName: 'Explorer', title: 'Files', index: 1 },
      ]
    })
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'launch_app') {
        return {
          success: true,
          content: 'Launched calc.exe (pid 30092), but it has already exited. It may have failed to start.',
          structuredContent: { pid: 30092, windows: [] },
        }
      }
      if (tool === 'bring_to_front') return { success: true, content: 'ok' }
      return { success: true, content: 'ok' }
    })

    const res = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'launch', name: 'calc.exe' },
      'tc-launch-uwp',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        platform: 'win32',
        listVisibleWindows,
        sleep: vi.fn().mockResolvedValue(undefined),
      }
    )
    expect(res.success).toBe(true)
    expect(res.output).toContain('26496')
    expect(res.output).toContain('788084')
    expect(res.output).toContain('计算器')
    expect(res.output).not.toContain('failed to start')
    expect(callTool).toHaveBeenCalledWith(
      'bring_to_front',
      { pid: 26496, window_id: 788084 },
      expect.any(Object)
    )
  })

  it('supports drag inside cua_batch and lists supported actions on unsupported action error', async () => {
    clearWindowAppNameCache()
    const moveCursor = vi.fn().mockResolvedValue(undefined)
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'bring_to_front') return { success: true, content: 'front' }
      if (tool === 'drag') return { success: true, content: 'dragged' }
      return { success: true, content: 'ok' }
    })

    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      platform: 'win32',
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
        moveCursor,
        dispose: vi.fn(),
      },
    }

    // 1. 不支持的 action 报错必须列出所有合法 action（含 drag）
    const badRes = await executeCuaTool(
      'cua_batch',
      '',
      { pid: 10, window_id: 20, steps: [{ action: 'hover', x: 10, y: 10 }] },
      'tc-batch-bad',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(badRes.success).toBe(false)
    expect(badRes.error).toContain('drag')
    expect(badRes.error).toContain('click')

    // 2. 正常执行 drag 步骤
    const okRes = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 10,
        window_id: 20,
        return_screenshot: false,
        steps: [
          { action: 'click', x: 10, y: 20 },
          { action: 'drag', from_x: 10, from_y: 20, to_x: 200, to_y: 300 },
        ],
      },
      'tc-batch-drag',
      makeConfig('free'),
      makeExecutor(),
      deps
    )
    expect(okRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'drag',
      { pid: 10, window_id: 20, from_x: 10, from_y: 20, to_x: 200, to_y: 300, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(moveCursor).toHaveBeenCalledWith(expect.objectContaining({ action: 'drag', x: 200, y: 300 }))

    // 3. macOS 下 batch drag 仍强制 background
    const macCallTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const macRes = await executeCuaTool(
      'cua_batch',
      '',
      {
        pid: 10,
        window_id: 20,
        return_screenshot: false,
        steps: [{ action: 'drag', from_x: 10, from_y: 20, to_x: 80, to_y: 90, delivery_mode: 'foreground' }],
      },
      'tc-batch-drag-mac',
      makeConfig('free'),
      makeExecutor(),
      { ...deps, client: { callTool: macCallTool, dispose: vi.fn() }, platform: 'darwin' }
    )
    expect(macRes.success).toBe(true)
    expect(macCallTool).toHaveBeenCalledWith(
      'drag',
      { pid: 10, window_id: 20, from_x: 10, from_y: 20, to_x: 80, to_y: 90, delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('clarifies UWP input-queue foreground_unavailable error on cua_type_text without modifying clipboard', async () => {
    const rawErr =
      'foreground_unavailable: the driver could not attach to the window\'s input queue to pace the text. Nothing was done.'
    expect(enhanceCuaDriverError('cua_type_text', rawErr)).toContain('不代表窗口不可交互')
    expect(enhanceCuaDriverError('cua_type_text', rawErr)).toContain('cua_press_key')
    expect(formatScreenshotScaleMeta('window', { screenshot_width: 1274, screenshot_height: 1280, window_bounds: { x: 0, y: 0, width: 2716, height: 2730 } })).toContain('缩放 2.13×')

    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'bring_to_front') return { success: true, content: 'ok' }
      return { success: false, content: rawErr, error: rawErr }
    })
    const res = await executeCuaTool(
      'cua_type_text',
      '',
      { pid: 26496, window_id: 788084, text: '12*21=' },
      'tc-type-uwp-err',
      makeConfig('free'),
      makeExecutor(),
      {
        client: { callTool, dispose: vi.fn() },
        resolveBinaryPath: () => '/fake/cua-driver',
        checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
        platform: 'win32',
      }
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('输入队列')
    expect(res.error).toContain('cua_press_key')
    // 确认绝没有偷偷写剪贴板
    expect(callTool.mock.calls.some(([t]) => t === 'clipboard_write')).toBe(false)
  })
})
