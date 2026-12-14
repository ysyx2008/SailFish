import { describe, it, expect, vi } from 'vitest'
import type { AgentConfig } from '../../../types'
import type { ToolExecutorConfig } from '../../../tools/types'
import { BuiltinSkillEnablement } from '../../enablement'
import { getSkill } from '../../registry'
import '../index'
import { executeCuaTool, type CuaExecutorDeps } from '../executor'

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
    expect(skill?.tools.length).toBe(12)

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
    expect(executor.waitForConfirmation).toHaveBeenCalledOnce()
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
      { keys: ['cmd', 'v'], delivery_mode: 'background' },
      expect.any(Object)
    )
  })

  it('aborts a hung driver call immediately when user sends a new message', async () => {
    let userSpoke = false
    let signalAborted = false
    const callTool = vi.fn().mockImplementation((_name, _args, opts) => {
      return new Promise((_resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          signalAborted = true
        })
      })
    })
    const deps: CuaExecutorDeps = {
      client: { callTool, dispose: vi.fn() },
      resolveBinaryPath: () => '/fake/cua-driver',
      checkPermissions: () => ({ platform: 'darwin', screenRecording: 'granted', accessibility: 'granted', allGranted: true }),
    }
    const executor = {
      ...makeExecutor(),
      hasPendingUserSpeech: () => userSpoke,
    } as unknown as ToolExecutorConfig

    setTimeout(() => {
      userSpoke = true
    }, 50)

    const res = await executeCuaTool('cua_list_windows', '', {}, 'tc-6', makeConfig('free'), executor, deps)
    expect(res.success).toBe(false)
    expect(res.error).toContain('用户发来了新消息')
    expect(signalAborted).toBe(true)
  })
})
