/**
 * resolveToolExecutionTimeoutMs 测试：工具在 `_meta.executionTimeoutMs` 的放宽声明
 * 如何解析——只有声明了的工具拿到放宽、估算按参数走、一切声明值封顶 4 小时、
 * 估算出问题时回落默认（返回 undefined）而不是把回合拖死。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// 与 command-channel.test.ts 同款 mock：getAgentTools 会经 buildSkillTool 摸到
// ConfigService / electron，本机沙箱里写真实配置目录会 EPERM，必须隔离
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    getName: vi.fn().mockReturnValue('SailFish'),
    getVersion: vi.fn().mockReturnValue('1.0.0')
  },
  BrowserWindow: vi.fn(),
  ipcMain: { on: vi.fn(), handle: vi.fn() }
}))

vi.mock('../../im/im.service', () => ({
  getIMService: vi.fn().mockReturnValue(null)
}))

vi.mock('../../user-skill.service', () => ({
  getUserSkillService: () => ({ getEnabledSkills: () => [] })
}))

vi.mock('../../config.service', () => ({
  getConfigService: () => ({ get: () => undefined })
}))

import { resolveToolExecutionTimeoutMs } from '../tool-metadata'
import { getAgentTools, type ToolDefinitionWithMeta } from '../tools'
import { TOOL_EXECUTION_TIMEOUT_MS, MAX_TOOL_EXECUTION_TIMEOUT_MS } from '../tool-timeout'

const tools = getAgentTools(undefined, { mode: 'local' })

function syntheticTool(meta: ToolDefinitionWithMeta['_meta']): ToolDefinitionWithMeta[] {
  return [{
    type: 'function',
    function: {
      name: 'synthetic_tool',
      description: 'test',
      parameters: { type: 'object', properties: {} }
    },
    _meta: meta
  } as ToolDefinitionWithMeta]
}

const tmpFiles: string[] = []
function makeLocalFile(size: number, sparse = false): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-resolve-')), 'blob.bin')
  if (sparse) {
    const fd = fs.openSync(file, 'w')
    fs.ftruncateSync(fd, size)
    fs.closeSync(fd)
  } else {
    fs.writeFileSync(file, Buffer.alloc(size, 1))
  }
  tmpFiles.push(file)
  return file
}

afterEach(() => {
  for (const file of tmpFiles.splice(0)) {
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  }
})

describe('resolveToolExecutionTimeoutMs', () => {
  it('未声明放宽的工具返回 undefined（回落 600 秒默认）', () => {
    expect(resolveToolExecutionTimeoutMs(tools, 'read_file', { path: '/x' })).toBeUndefined()
    expect(resolveToolExecutionTimeoutMs(tools, 'sftp_get', { remote_path: '/x' })).toBeUndefined()
    expect(resolveToolExecutionTimeoutMs(tools, 'no_such_tool', {})).toBeUndefined()
    expect(resolveToolExecutionTimeoutMs(undefined, 'sftp_put', {})).toBeUndefined()
  })

  it('sftp_put 按文件大小放宽：小文件略高于默认，大文件显著更高', () => {
    const small = makeLocalFile(1024)
    const smallTimeout = resolveToolExecutionTimeoutMs(tools, 'sftp_put', { local_path: small })
    expect(smallTimeout).toBe(TOOL_EXECUTION_TIMEOUT_MS + 1000)

    const big = makeLocalFile(600 * 1024 * 1024, true) // 600MB 稀疏文件
    const bigTimeout = resolveToolExecutionTimeoutMs(tools, 'sftp_put', { local_path: big })
    expect(bigTimeout).toBeGreaterThan(TOOL_EXECUTION_TIMEOUT_MS)
    expect(bigTimeout).toBeLessThanOrEqual(MAX_TOOL_EXECUTION_TIMEOUT_MS)
  })

  it('sftp_put 的估算封顶 4 小时（超大文件也不越界）', () => {
    const huge = makeLocalFile(3 * 1024 * 1024 * 1024 * 1024, true) // 3TB 稀疏文件
    const timeout = resolveToolExecutionTimeoutMs(tools, 'sftp_put', { local_path: huge })
    expect(timeout).toBe(MAX_TOOL_EXECUTION_TIMEOUT_MS)
    expect(MAX_TOOL_EXECUTION_TIMEOUT_MS).toBe(4 * 60 * 60 * 1000)
  })

  it('sftp_put 拿不到本地文件信息时不放宽', () => {
    expect(resolveToolExecutionTimeoutMs(tools, 'sftp_put', {})).toBeUndefined()
    expect(resolveToolExecutionTimeoutMs(tools, 'sftp_put', { local_path: '/nonexistent/blob.bin' })).toBeUndefined()
    const empty = makeLocalFile(0)
    expect(resolveToolExecutionTimeoutMs(tools, 'sftp_put', { local_path: empty })).toBeUndefined()
  })

  it('固定数字声明：原样采用，超过 4 小时截断', () => {
    expect(resolveToolExecutionTimeoutMs(syntheticTool({ executionTimeoutMs: 10_000 }), 'synthetic_tool', {}))
      .toBe(10_000)
    expect(resolveToolExecutionTimeoutMs(
      syntheticTool({ executionTimeoutMs: MAX_TOOL_EXECUTION_TIMEOUT_MS * 2 }), 'synthetic_tool', {}
    )).toBe(MAX_TOOL_EXECUTION_TIMEOUT_MS)
  })

  it('函数声明：拿到本次参数；返回空/抛错/非法值都回落默认', () => {
    const byArgs = syntheticTool({
      executionTimeoutMs: (args) => (typeof args.ms === 'number' ? args.ms : undefined)
    })
    expect(resolveToolExecutionTimeoutMs(byArgs, 'synthetic_tool', { ms: 42_000 })).toBe(42_000)
    expect(resolveToolExecutionTimeoutMs(byArgs, 'synthetic_tool', {})).toBeUndefined()

    const throwing = syntheticTool({
      executionTimeoutMs: () => { throw new Error('estimator boom') }
    })
    expect(resolveToolExecutionTimeoutMs(throwing, 'synthetic_tool', {})).toBeUndefined()

    const nan = syntheticTool({ executionTimeoutMs: () => Number.NaN })
    expect(resolveToolExecutionTimeoutMs(nan, 'synthetic_tool', {})).toBeUndefined()

    const negative = syntheticTool({ executionTimeoutMs: -5 })
    expect(resolveToolExecutionTimeoutMs(negative, 'synthetic_tool', {})).toBeUndefined()
  })
})
