import { describe, it, expect, vi } from 'vitest'
import type { AgentConfig } from '../../../types'
import type { ToolExecutorConfig } from '../../../tools/types'
import { BuiltinSkillEnablement } from '../../enablement'
import { getSkill } from '../../registry'
import '../index'
import { executeCuaTool, type CuaExecutorDeps } from '../executor'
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
    expect(skill?.tools.length).toBe(13)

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

  it('defaults interactive clicks to background delivery and maps double click', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'clicked' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'win32', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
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
      { element_token: 'el_1', delivery_mode: 'foreground' },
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

  it('requires one-time user confirmation for foreground delivery or bring_to_front in background work mode', async () => {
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

    // 即使在 free 模式下，临时借用前台也必须经用户确认；拒绝时不调用驱动
    const rejectedExecutor = makeExecutor(false)
    const rejectedRes = await executeCuaTool(
      'cua_scroll',
      '',
      { direction: 'down', delivery_mode: 'foreground' },
      'tc-bg-reject',
      makeConfig('free'),
      rejectedExecutor,
      deps
    )
    expect(rejectedExecutor.waitForConfirmation).toHaveBeenCalledOnce()
    expect(rejectedRes.success).toBe(false)
    expect(rejectedRes.error).toContain('拒绝了本次临时借用前台')
    expect(callTool).not.toHaveBeenCalled()

    // 用户同意后，按 foreground 投递并开启前台急停护栏
    const approvedExecutor = makeExecutor(true)
    const approvedScroll = await executeCuaTool(
      'cua_scroll',
      '',
      { direction: 'down', x: 300, y: 400, delivery_mode: 'foreground' },
      'tc-bg-approve-1',
      makeConfig('free'),
      approvedExecutor,
      deps
    )
    expect(approvedExecutor.waitForConfirmation).toHaveBeenCalledWith(
      'tc-bg-approve-1',
      'cua_scroll',
      expect.objectContaining({ _foregroundNotice: expect.stringContaining('临时把目标窗口置前') }),
      'safe'
    )
    expect(approvedScroll.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'scroll',
      { direction: 'down', x: 300, y: 400, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(beginForegroundGuard).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()

    // bring_to_front 在后台模式下同样走一次性确认
    const frontExecutor = makeExecutor(true)
    const frontRes = await executeCuaTool(
      'cua_window_action',
      '',
      { action: 'bring_to_front', pid: 100, window_id: 200, return_screenshot: false },
      'tc-bg-approve-2',
      makeConfig('free'),
      frontExecutor,
      deps
    )
    expect(frontExecutor.waitForConfirmation).toHaveBeenCalledOnce()
    expect(frontRes.success).toBe(true)
    expect(callTool).toHaveBeenCalledWith(
      'bring_to_front',
      { pid: 100, window_id: 200 },
      expect.any(Object)
    )
  })

  it('uses foreground delivery by default and allows bring_to_front in foreground work mode', async () => {
    const callTool = vi.fn().mockResolvedValue({ success: true, content: 'ok' })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
      getWorkMode: () => 'foreground',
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
      { element_token: 'el_2', delivery_mode: 'foreground' },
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
      { pid: 100, window_id: 200, path: ['File', 'Save'], delivery_mode: 'foreground' },
      expect.any(Object)
    )
  })

  it('captures follow-up screenshot after interactive action when pid and window_id are given', async () => {
    const callTool = vi
      .fn()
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
      'click',
      { pid: 10, window_id: 20, x: 50, y: 60, delivery_mode: 'foreground' },
      expect.any(Object)
    )
    expect(callTool).toHaveBeenNthCalledWith(
      2,
      'get_window_state',
      {
        pid: 10,
        window_id: 20,
        include_screenshot: true,
        include_accessibility_tree: false,
        max_image_dimension: 1024,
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
    expect(callTool).toHaveBeenCalledTimes(1)
    expect(callTool).toHaveBeenCalledWith(
      'type_text',
      { pid: 10, window_id: 20, text: 'hello', delivery_mode: 'foreground' },
      expect.any(Object)
    )
  })

  it('includes accessibility tree in follow-up output when requested', async () => {
    const callTool = vi
      .fn()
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
      2,
      'get_window_state',
      expect.objectContaining({ include_accessibility_tree: true }),
      expect.any(Object)
    )
  })

  it('keeps primary action successful if follow-up screenshot fails', async () => {
    const callTool = vi
      .fn()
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
        highlightItems: [{ type: 'circle', x: 420, y: 310, radius: 24, color: 'accent' }],
        banner: expect.stringContaining('点击桌面元素'),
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
        banner: '旗鱼后台操作 · 向下滚动窗口',
        tone: 'blue',
        highlightItems: [{ type: 'circle', x: 500, y: 360, radius: 24, color: 'blue' }],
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
      banner: '旗鱼正在查看 · 读取窗口 #20 画面与元素',
      tone: 'green',
    })
    expect(showActionHint).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        banner: '旗鱼已完成 · 读取窗口 #20 画面与元素',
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
        banner: '旗鱼操作出错 · 目标窗口已关闭',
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
        banner: '正在查看 · 读取窗口 #20 画面与元素',
        subtitle: '连按两次 Esc 急停 · 双击回旗鱼',
        tone: 'green',
        pulse: true,
      })
    )
    expect(setPersistentStatus).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        banner: '旗鱼已完成 · 读取窗口 #20 画面与元素',
        tone: 'green',
        transitionToThinkingAfterMs: 1_200,
        thinkingBanner: '旗鱼正在思考下一步…',
      })
    )
    expect(endPersistentSession).not.toHaveBeenCalled()
    expect(finishListeners).toHaveLength(1)

    // 整轮任务结束后自动收尾
    finishListeners[0]({ aborted: false, failed: false })
    expect(endPersistentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        banner: '旗鱼已完成本次操作',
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

  it('caches app names from cua_list_windows and previews aim target before cua_click', async () => {
    const previewTarget = vi.fn().mockResolvedValue(undefined)
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        content: JSON.stringify([{ pid: 777, window_id: 888, app: 'Firefox' }]),
      })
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
    const executor = makeExecutor(true)
    await executeCuaTool('cua_list_windows', '', {}, 'tc-list-app', makeConfig('free'), executor, deps)
    await executeCuaTool(
      'cua_click',
      '',
      { pid: 777, window_id: 888, x: 320, y: 240, return_screenshot: false },
      'tc-click-app',
      makeConfig('free'),
      executor,
      deps
    )

    expect(executor.addStep).toHaveBeenCalledWith(expect.objectContaining({ content: '点击「Firefox」元素' }))
    expect(previewTarget).toHaveBeenCalledWith(
      [{ type: 'circle', x: 320, y: 240, radius: 24, color: 'accent', aim: true }],
      180
    )
  })
})
