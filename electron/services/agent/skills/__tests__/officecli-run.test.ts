import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue(path.join(os.tmpdir(), 'sailfish-officecli-run-ud')),
    getName: () => 'SailFish',
    getVersion: () => '1.0.0',
    isPackaged: false,
  },
}))

vi.mock('../../../terminal-state.service', () => ({
  getTerminalStateService: () => ({
    getCwd: () => testCwd,
  }),
}))

let testCwd = os.tmpdir()

import { OfficeCli } from '../../../office/officecli'
import { executeOfficeCliRunTool, OFFICECLI_RUN_TOOL_NAME } from '../officecli-run'
import { officeBackupPath, resetOfficeBackupStateForTest, setOfficeBackupStateDirForTest } from '../office-file-backup'
import { createXmlSession, closeAllSessions as closeWordSessions } from '../word/session'
import { createSkillSession } from '../skill-loader'
import { wordTools } from '../word/tools'
import { excelTools } from '../excel/tools'
import { pptTools } from '../ppt/tools'
import { registerSkill } from '../registry'
import type { ToolExecutorConfig } from '../../tool-executor'
import type { AgentConfig } from '../../types'
import JSZip from 'jszip'

const HAS_OFFICECLI = Boolean(OfficeCli.locate())
const relaxedConfig = { executionMode: 'relaxed' } as AgentConfig

function makeExecutor(conversationId = 'conv-1'): ToolExecutorConfig & {
  waitForConfirmation: ReturnType<typeof vi.fn>
  addStep: ReturnType<typeof vi.fn>
} {
  const executor = {
    addStep: vi.fn().mockImplementation(step => ({ ...step, id: 's1', timestamp: Date.now() })),
    waitForConfirmation: vi.fn().mockResolvedValue(true),
    getDocumentConversationId: () => conversationId,
  }
  return executor as unknown as ToolExecutorConfig & {
    waitForConfirmation: ReturnType<typeof vi.fn>
    addStep: ReturnType<typeof vi.fn>
  }
}

function lastToolCallRisk(executor: { addStep: ReturnType<typeof vi.fn> }): string | undefined {
  const calls = executor.addStep.mock.calls.map(c => c[0] as { type?: string; riskLevel?: string })
  return [...calls].reverse().find(s => s.type === 'tool_call')?.riskLevel
}

function lastCanvasData(executor: { addStep: ReturnType<typeof vi.fn> }) {
  const calls = executor.addStep.mock.calls.map(c => c[0] as { type?: string; canvasData?: Record<string, unknown> })
  return [...calls].reverse().find(s => s.type === 'tool_result')?.canvasData
}

describe('officecli_run 注册去重', () => {
  it('同时加载 word / excel / ppt 技能时 officecli_run 只注册一次且 toolsAdded 不重复报告', async () => {
    registerSkill({ id: '__test_oc_word', name: 'w', description: 'w', tools: wordTools })
    registerSkill({ id: '__test_oc_excel', name: 'e', description: 'e', tools: excelTools })
    registerSkill({ id: '__test_oc_ppt', name: 'p', description: 'p', tools: pptTools })

    const session = createSkillSession([])
    const r1 = await session.loadSkill('__test_oc_word')
    const r2 = await session.loadSkill('__test_oc_excel')
    const r3 = await session.loadSkill('__test_oc_ppt')

    expect(r1.toolsAdded).toContain(OFFICECLI_RUN_TOOL_NAME)
    expect(r2.toolsAdded).not.toContain(OFFICECLI_RUN_TOOL_NAME)
    expect(r3.toolsAdded).not.toContain(OFFICECLI_RUN_TOOL_NAME)

    const names = session.getAvailableTools().map(t => t.function.name)
    expect(names.filter(n => n === OFFICECLI_RUN_TOOL_NAME)).toHaveLength(1)
  })
})

describe('officecli_run 拦截、风险与备份', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-oc-run-'))
    testCwd = tmpDir
    setOfficeBackupStateDirForTest(null)
  })

  afterEach(async () => {
    await closeWordSessions()
    resetOfficeBackupStateForTest()
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('拒绝黑名单子命令且不调用 OfficeCli', async () => {
    const spy = vi.spyOn(OfficeCli.prototype, 'runArgs')
    const exec = makeExecutor()

    for (const cmd of ['open', 'close', 'save', 'watch', 'unwatch', 'install', 'mcp', 'skills', 'plugins']) {
      const res = await executeOfficeCliRunTool('pty1', { args: [cmd, 'a.docx'] }, 'tc-ban', relaxedConfig, exec)
      expect(res.success, cmd).toBe(false)
      expect(res.error).toContain('禁用')
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it('拒绝直接 create WPS 扩展名', async () => {
    const spy = vi.spyOn(OfficeCli.prototype, 'runArgs')
    const exec = makeExecutor()
    const res = await executeOfficeCliRunTool(
      'pty1',
      { args: ['create', path.join(tmpDir, '新文档.wps')] },
      'tc-wps',
      relaxedConfig,
      exec
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('WPS')
    expect(spy).not.toHaveBeenCalled()
  })

  it('未知子命令且无法识别目标路径时保守按 dangerous 请求确认', async () => {
    const spy = vi.spyOn(OfficeCli.prototype, 'runArgs').mockResolvedValue({
      stdout: '{"ok":true}',
      stderr: '',
      code: 0,
      jsonPayload: { ok: true },
      succeeded: true,
    })
    const exec = makeExecutor()
    exec.waitForConfirmation.mockResolvedValue(false)

    const refused = await executeOfficeCliRunTool('pty1', { args: ['new-subcmd', '--flag'] }, 'tc-u1', relaxedConfig, exec)
    expect(refused.success).toBe(false)
    expect(exec.waitForConfirmation).toHaveBeenCalledTimes(1)
    expect(lastToolCallRisk(exec)).toBe('dangerous')
    expect(spy).not.toHaveBeenCalled()
  })

  it('旧 Word 会话存在未保存修改时阻止覆盖写入', async () => {
    const target = path.join(tmpDir, 'dirty.docx')
    fs.writeFileSync(target, 'placeholder')
    const zip = new JSZip()
    createXmlSession(target, zip, '<w:document/>')
    // 模拟脏会话
    const { updateDocumentXml } = await import('../word/session')
    updateDocumentXml(target, '<w:document><w:body/></w:document>')

    const exec = makeExecutor()
    const res = await executeOfficeCliRunTool(
      'pty1',
      { args: ['set', target, '/body/p[1]', '--prop', 'bold=true'] },
      'tc-dirty',
      relaxedConfig,
      exec
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('未保存')
  })

  it('view -o 只备份输出文件并只对输出文件做风险检查，不动源文档', async () => {
    const src = path.join(tmpDir, 'source.docx')
    const out = path.join(tmpDir, 'shot.png')
    fs.writeFileSync(src, 'SRC-CONTENT')
    fs.writeFileSync(out, 'OLD-PNG')

    vi.spyOn(OfficeCli.prototype, 'runArgs').mockResolvedValue({
      stdout: out,
      stderr: '',
      code: 0,
      jsonPayload: null,
      succeeded: true,
    })

    const exec = makeExecutor('conv-view')
    const res = await executeOfficeCliRunTool(
      'pty1',
      { args: ['view', 'source.docx', 'screenshot', '-o', 'shot.png'] },
      'tc-v',
      relaxedConfig,
      exec
    )
    expect(res.success).toBe(true)
    expect(exec.waitForConfirmation).toHaveBeenCalledTimes(1)
    expect(exec.waitForConfirmation.mock.calls[0][2]).toMatchObject({ path: out })
    expect(fs.existsSync(officeBackupPath(out))).toBe(true)
    expect(fs.readFileSync(officeBackupPath(out), 'utf-8')).toBe('OLD-PNG')
    expect(fs.existsSync(officeBackupPath(src))).toBe(false)
  })

  it('merge 只对输出文件做风险检查与 .bak 备份，不备份模板', async () => {
    const tpl = path.join(tmpDir, 'tpl.docx')
    const out = path.join(tmpDir, 'out.docx')
    fs.writeFileSync(tpl, 'TPL-CONTENT')
    fs.writeFileSync(out, 'OLD-OUT')

    vi.spyOn(OfficeCli.prototype, 'runArgs').mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
      code: 0,
      jsonPayload: { success: true },
      succeeded: true,
    })

    const exec = makeExecutor('conv-merge')
    const res = await executeOfficeCliRunTool(
      'pty1',
      { args: ['merge', 'tpl.docx', 'out.docx', '--data', '{"a":"1"}', '--force', '--json'] },
      'tc-m',
      relaxedConfig,
      exec
    )
    expect(res.success).toBe(true)
    expect(exec.waitForConfirmation).toHaveBeenCalledTimes(1)
    expect(exec.waitForConfirmation.mock.calls[0][2]).toMatchObject({ path: out })
    expect(fs.existsSync(officeBackupPath(out))).toBe(true)
    expect(fs.readFileSync(officeBackupPath(out), 'utf-8')).toBe('OLD-OUT')
    expect(fs.existsSync(officeBackupPath(tpl))).toBe(false)
  })

  it('create 已存在文件无 --force 时不弹确认不建备份，直接透传给 officecli 拒绝', async () => {
    const existing = path.join(tmpDir, 'exist.docx')
    fs.writeFileSync(existing, 'ORIG')

    const spy = vi.spyOn(OfficeCli.prototype, 'runArgs').mockResolvedValue({
      stdout: '{"success":false,"error":{"error":"File already exists"}}',
      stderr: '',
      code: 1,
      jsonPayload: { success: false, error: { error: 'File already exists' } },
      succeeded: false,
    })

    const exec = makeExecutor('conv-create')
    const res = await executeOfficeCliRunTool(
      'pty1',
      { args: ['create', existing, '--json'] },
      'tc-c1',
      relaxedConfig,
      exec
    )
    expect(res.success).toBe(false)
    expect(res.error).toContain('File already exists')
    expect(exec.waitForConfirmation).not.toHaveBeenCalled()
    expect(fs.existsSync(officeBackupPath(existing))).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe.runIf(HAS_OFFICECLI)('officecli_run 真实内置 OfficeCLI 集成测试', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-oc-real 含空格-'))
    testCwd = tmpDir
    setOfficeBackupStateDirForTest(null)
  })

  afterEach(async () => {
    await closeWordSessions()
    resetOfficeBackupStateForTest()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('help docx bookmark、create -> batch(stdin 含 [1]/$/引号/中文空格路径) -> query -> validate -> dump 全链路', async () => {
    const exec = makeExecutor('conv-real')

    const helpRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['help', 'docx', 'bookmark'] },
      'tc-help',
      relaxedConfig,
      exec
    )
    expect(helpRes.success).toBe(true)
    expect(helpRes.output.toLowerCase()).toContain('bookmark')
    expect(exec.waitForConfirmation).not.toHaveBeenCalled()

    const docPath = path.join(tmpDir, '测试 文档 [v1] $100.docx')
    const createRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['create', docPath, '--json'] },
      'tc-create',
      relaxedConfig,
      exec
    )
    expect(createRes.success).toBe(true)
    expect(fs.existsSync(docPath)).toBe(true)
    expect(fs.existsSync(officeBackupPath(docPath))).toBe(false)

    // 本场新建文档再 batch 编辑：免确认、不留 .bak，且 stdin 传入含特殊字符的段落
    const commands = [
      { command: 'add', parent: '/body', type: 'paragraph', props: { text: '价格 $100 "报价" [1]' } },
    ]
    const batchRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['batch', docPath, '--json'], stdin: JSON.stringify(commands) },
      'tc-batch',
      relaxedConfig,
      exec
    )
    expect(batchRes.success).toBe(true)
    expect(exec.waitForConfirmation).not.toHaveBeenCalled()
    expect(fs.existsSync(officeBackupPath(docPath))).toBe(false)
    expect(lastCanvasData(exec)).toMatchObject({
      renderer: 'document',
      filePath: docPath,
      contentFromFile: true,
    })

    // query 带方括号与中文空格路径（验证不走 Shell）
    const getRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['get', docPath, '/body/p[1]', '--json'] },
      'tc-get',
      relaxedConfig,
      exec
    )
    expect(getRes.success).toBe(true)
    expect(getRes.output).toContain('$100')
    expect(getRes.output).toContain('[1]')

    const queryRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['query', docPath, 'p', '--json'] },
      'tc-query',
      relaxedConfig,
      exec
    )
    expect(queryRes.success).toBe(true)
    expect(queryRes.output).toContain('$100')

    const validateRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['validate', docPath, '--json'] },
      'tc-val',
      relaxedConfig,
      exec
    )
    expect(validateRes.success).toBe(true)

    const dumpRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['dump', docPath, '/body', '--json'] },
      'tc-dump',
      relaxedConfig,
      exec
    )
    expect(dumpRes.success).toBe(true)
    const dumpJson = JSON.parse(dumpRes.output) as { success: boolean; data: Array<{ command: string; props?: { text?: string } }> }
    expect(dumpJson.success).toBe(true)
    expect(dumpJson.data.some(item => item.command === 'add' && item.props?.text === '价格 $100 "报价" [1]')).toBe(true)
  })

  it('WPS (.wps) 透明中转：只读 view 不写回，batch 写回并留 .bak，merge 支持 WPS 模板与输出', async () => {
    const cli = OfficeCli.create()
    const seedDocx = path.join(tmpDir, 'seed.docx')
    await cli.createBlank(seedDocx, { force: true })
    await cli.batch(seedDocx, [
      { command: 'add', parent: '/body', type: 'paragraph', props: { text: '您好 {{name}}' } },
    ])

    const wpsPath = path.join(tmpDir, '合同.wps')
    fs.copyFileSync(seedDocx, wpsPath)
    const beforeMtime = fs.statSync(wpsPath).mtimeMs

    // 只读 view 不改原文件
    const execRead = makeExecutor('conv-wps-1')
    const viewRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['view', wpsPath, 'text'] },
      'tc-wv',
      relaxedConfig,
      execRead
    )
    expect(viewRes.success).toBe(true)
    expect(viewRes.output).toContain('{{name}}')
    expect(fs.statSync(wpsPath).mtimeMs).toBe(beforeMtime)
    expect(fs.existsSync(officeBackupPath(wpsPath))).toBe(false)

    // merge: WPS 模板 -> WPS 输出
    const mergedWps = path.join(tmpDir, '已填充.wps')
    const mergeRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['merge', wpsPath, mergedWps, '--data', '{"name":"旗鱼"}', '--json'] },
      'tc-wm',
      relaxedConfig,
      execRead
    )
    expect(mergeRes.success).toBe(true)
    expect(fs.existsSync(mergedWps)).toBe(true)
    expect(fs.existsSync(officeBackupPath(wpsPath))).toBe(false)

    const verifyMerge = await executeOfficeCliRunTool(
      'pty1',
      { args: ['view', mergedWps, 'text'] },
      'tc-wm-v',
      relaxedConfig,
      execRead
    )
    expect(verifyMerge.success).toBe(true)
    expect(verifyMerge.output).toContain('旗鱼')

    // 换场修改已有 wps：弹确认、留 .bak、原子写回
    const execEdit = makeExecutor('conv-wps-2')
    const editRes = await executeOfficeCliRunTool(
      'pty1',
      {
        args: ['batch', wpsPath, '--json'],
        stdin: JSON.stringify([{ command: 'add', parent: '/body', type: 'paragraph', props: { text: '追加条款' } }]),
      },
      'tc-wb',
      relaxedConfig,
      execEdit
    )
    expect(editRes.success).toBe(true)
    expect(execEdit.waitForConfirmation).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(officeBackupPath(wpsPath))).toBe(true)

    const verifyEdit = await executeOfficeCliRunTool(
      'pty1',
      { args: ['view', wpsPath, 'text'] },
      'tc-wb-v',
      relaxedConfig,
      execEdit
    )
    expect(verifyEdit.success).toBe(true)
    expect(verifyEdit.output).toContain('追加条款')
  })

  it('create --force 覆盖已有文件时触发确认、留 .bak 并重建', async () => {
    const cli = OfficeCli.create()
    const target = path.join(tmpDir, 'old.docx')
    await cli.createBlank(target, { force: true })
    await cli.batch(target, [
      { command: 'add', parent: '/body', type: 'paragraph', props: { text: '旧内容' } },
    ])

    // 无 --force：不确认不备份，直接失败
    const execNoForce = makeExecutor('conv-cf-1')
    const noForceRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['create', target, '--json'] },
      'tc-nf',
      relaxedConfig,
      execNoForce
    )
    expect(noForceRes.success).toBe(false)
    expect(execNoForce.waitForConfirmation).not.toHaveBeenCalled()
    expect(fs.existsSync(officeBackupPath(target))).toBe(false)

    // 有 --force：确认 + 备份 + 覆盖成功
    const execForce = makeExecutor('conv-cf-2')
    const forceRes = await executeOfficeCliRunTool(
      'pty1',
      { args: ['create', target, '--force', '--json'] },
      'tc-f',
      relaxedConfig,
      execForce
    )
    expect(forceRes.success).toBe(true)
    expect(execForce.waitForConfirmation).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(officeBackupPath(target))).toBe(true)

    const afterText = await executeOfficeCliRunTool(
      'pty1',
      { args: ['view', target, 'text'] },
      'tc-af',
      relaxedConfig,
      execForce
    )
    expect(afterText.success).toBe(true)
    expect(afterText.output).not.toContain('旧内容')
  })
})
