/**
 * userData 访问守卫测试
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sft-userdata-guard-${Date.now()}`)

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return mockUserData
      throw new Error(`unexpected getPath: ${name}`)
    },
  },
}))

import {
  isUserDataForbidden,
  setUserDataGuardForTest,
  resetUserDataGuardForTest,
} from '../userdata-guard'
import { isSystemPath } from '../workspace-guard'
import { ensureAgentWorkspaceDirs, getScratchPath } from '../../tools/file'
import { assessCommandRisk } from '../../risk-assessor'

describe('userdata-guard', () => {
  beforeEach(() => {
    fs.mkdirSync(mockUserData, { recursive: true })
    setUserDataGuardForTest(mockUserData)
    ensureAgentWorkspaceDirs()
  })

  afterEach(() => {
    resetUserDataGuardForTest()
    fs.rmSync(mockUserData, { recursive: true, force: true })
  })

  it('历史 agent-allowlist.json 在 userData 下应 forbidden', () => {
    const p = path.join(mockUserData, 'agent-allowlist.json')
    expect(isUserDataForbidden(p)).toBe(true)
    expect(isSystemPath(p)).toBe(true)
  })

  it('agent-command-rules.json 在 userData 下应 forbidden', () => {
    const p = path.join(mockUserData, 'agent-command-rules.json')
    expect(isUserDataForbidden(p)).toBe(true)
  })

  it('credentials.json 应 forbidden', () => {
    const p = path.join(mockUserData, 'credentials.json')
    expect(isUserDataForbidden(p)).toBe(true)
  })

  it('agent-workspace/scratch 应允许', () => {
    const scratch = getScratchPath()
    fs.writeFileSync(path.join(scratch, 'x.txt'), 'ok')
    expect(isUserDataForbidden(path.join(scratch, 'x.txt'))).toBe(false)
  })

  it('agent-workspace/templates 应允许', () => {
    const templates = path.join(mockUserData, 'agent-workspace', 'templates')
    fs.mkdirSync(templates, { recursive: true })
    const p = path.join(templates, 'x.md')
    expect(isUserDataForbidden(p)).toBe(false)
  })

  it('userData 外路径不拦截', () => {
    expect(isUserDataForbidden('/tmp/outside.txt')).toBe(false)
  })

  it('logs 只允许读、禁止写', () => {
    const p = path.join(mockUserData, 'logs', '2026-08-21.log')
    expect(isUserDataForbidden(p, undefined, 'read')).toBe(false)
    expect(isUserDataForbidden(p, undefined, 'write')).toBe(true)
    expect(isUserDataForbidden(p)).toBe(true)
  })

  it('history 只允许读、禁止写', () => {
    const p = path.join(mockUserData, 'history', 'agent', 'x.jsonl')
    expect(isUserDataForbidden(p, undefined, 'read')).toBe(false)
    expect(isUserDataForbidden(p, undefined, 'write')).toBe(true)
  })

  it('凭据即使只读也 forbidden', () => {
    const p = path.join(mockUserData, 'credentials.json')
    expect(isUserDataForbidden(p, undefined, 'read')).toBe(true)
    expect(isUserDataForbidden(p, undefined, 'write')).toBe(true)
  })
})

describe('assessCommandRisk userData forbidden paths', () => {
  beforeEach(async () => {
    fs.mkdirSync(mockUserData, { recursive: true })
    setUserDataGuardForTest(mockUserData)
    ensureAgentWorkspaceDirs()
    const { ensureShellAstReady } = await import('../parser')
    await ensureShellAstReady()
  })

  afterEach(() => {
    resetUserDataGuardForTest()
    fs.rmSync(mockUserData, { recursive: true, force: true })
  })

  it('cat 历史 agent-allowlist.json 应为 blocked', async () => {
    const target = path.join(mockUserData, 'agent-allowlist.json')
    const level = await assessCommandRisk(`cat "${target}"`)
    expect(level).toBe('blocked')
  })

  it('rm credentials.json 应为 blocked', async () => {
    const target = path.join(mockUserData, 'credentials.json')
    const level = await assessCommandRisk(`rm "${target}"`)
    expect(level).toBe('blocked')
  })

  it('cat 日志应为放行（非 blocked）', async () => {
    const target = path.join(mockUserData, 'logs', 'today.log')
    const level = await assessCommandRisk(`cat "${target}"`)
    expect(level).not.toBe('blocked')
  })

  it('rm 日志应为 blocked', async () => {
    const target = path.join(mockUserData, 'logs', 'today.log')
    const level = await assessCommandRisk(`rm "${target}"`)
    expect(level).toBe('blocked')
  })

  it('cat 会话历史应为放行（非 blocked）', async () => {
    const target = path.join(mockUserData, 'history', 'agent-index.json')
    const level = await assessCommandRisk(`cat "${target}"`)
    expect(level).not.toBe('blocked')
  })

  it('cp 从 history 粘贴图到 scratch 不硬拒', async () => {
    const src = path.join(mockUserData, 'history', 'images', 'pasted', 'pasted.png')
    const dest = path.join(getScratchPath(), 'frames', 'user_dog_raw.png')
    const level = await assessCommandRisk(`cp "${src}" "${dest}"`)
    expect(level).not.toBe('blocked')
  })

  it('cd 进 scratch 后 cp 粘贴图到相对路径不硬拒', async () => {
    const scratch = getScratchPath()
    const src = path.join(mockUserData, 'history', 'images', 'pasted', 'pasted.png')
    const level = await assessCommandRisk(`cd "${scratch}" && cp "${src}" ./frames/user_dog_raw.png`)
    expect(level).not.toBe('blocked')
  })

  it('cp 多个来源只把最后一个当写入', async () => {
    const a = path.join(mockUserData, 'history', 'images', 'pasted', 'a.png')
    const b = path.join(mockUserData, 'history', 'images', 'pasted', 'b.png')
    const dest = path.join(getScratchPath(), 'frames')
    const level = await assessCommandRisk(`cp "${a}" "${b}" "${dest}"`)
    expect(level).not.toBe('blocked')
  })

  it('cp 写入 history 仍硬拒', async () => {
    const src = path.join(getScratchPath(), 'a.png')
    const dest = path.join(mockUserData, 'history', 'images', 'pasted', 'out.png')
    const level = await assessCommandRisk(`cp "${src}" "${dest}"`)
    expect(level).toBe('blocked')
  })

  it('cp 读取凭据仍硬拒', async () => {
    const src = path.join(mockUserData, 'credentials.json')
    const dest = path.join(getScratchPath(), 'out.json')
    const level = await assessCommandRisk(`cp "${src}" "${dest}"`)
    expect(level).toBe('blocked')
  })

  it('cp 只有一个路径时按写入检查', async () => {
    const src = path.join(mockUserData, 'history', 'images', 'pasted', 'a.png')
    const level = await assessCommandRisk(`cp "${src}"`)
    expect(level).toBe('blocked')
  })

  it('cp -t 指向 history 仍硬拒', async () => {
    const dest = path.join(mockUserData, 'history', 'images', 'pasted')
    const src = path.join(getScratchPath(), 'a.png')
    expect(await assessCommandRisk(`cp -t "${dest}" "${src}"`)).toBe('blocked')
    expect(await assessCommandRisk(`cp --target-directory="${dest}" "${src}"`)).toBe('blocked')
  })

  it('cp -t 时来源也按写入检查', async () => {
    const src = path.join(mockUserData, 'history', 'images', 'pasted', 'a.png')
    const dest = path.join(getScratchPath(), 'out')
    expect(await assessCommandRisk(`cp -t "${dest}" "${src}"`)).toBe('blocked')
  })
})
