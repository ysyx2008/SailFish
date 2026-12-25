import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OfficeCli,
  extractOfficeCliBatchWarnings,
  formatOfficeCliBatchWarningsHint,
  stripOfficeCliBatchWarningLines,
} from '../officecli'

const HAS_OFFICECLI = Boolean(OfficeCli.locate())

describe('OfficeCli batch WARNING 提取与格式化', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('从 results[].output 提取并去重 WARNING 行，保留已有 warnings', () => {
    const warnings = extractOfficeCliBatchWarnings({
      warnings: ['UNSUPPORTED props: foo'],
      results: [
        {
          index: 0,
          success: true,
          output: 'Added shape at /slide[1]/shape[@id=1]\nWARNING: UNSUPPORTED props: zzzBogus',
        },
        {
          index: 1,
          success: true,
          output: 'Added shape at /slide[1]/shape[@id=2]\nWARNING: UNSUPPORTED props: zzzBogus\nWARNING: UNSUPPORTED props: foo',
        },
      ],
    })
    expect(warnings).toEqual([
      'UNSUPPORTED props: foo',
      'UNSUPPORTED props: zzzBogus',
    ])
  })

  it('stripOfficeCliBatchWarningLines 剥离告警行并保留正文', () => {
    expect(
      stripOfficeCliBatchWarningLines('Added shape at /slide[1]/shape[@id=1]\nWARNING: UNSUPPORTED props: zzzBogus')
    ).toBe('Added shape at /slide[1]/shape[@id=1]')
    expect(stripOfficeCliBatchWarningLines('WARNING: only warning')).toBe('')
  })

  it('formatOfficeCliBatchWarningsHint 对空数组返回空串，超过 10 条时收口', () => {
    expect(formatOfficeCliBatchWarningsHint([])).toBe('')
    expect(formatOfficeCliBatchWarningsHint(undefined)).toBe('')

    const list = Array.from({ length: 12 }, (_, i) => `warn-${i + 1}`)
    const hint = formatOfficeCliBatchWarningsHint(list)
    expect(hint).toContain('警告（部分属性或选项未生效）：')
    expect(hint).toContain('- warn-1')
    expect(hint).toContain('- warn-10')
    expect(hint).not.toContain('- warn-11')
    expect(hint).toContain('另有 2 条告警')
  })

  it.runIf(HAS_OFFICECLI)('真实 officecli batch 传入未知 props 时，cli.batch 返回结构化 warnings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-batch-warn-'))
    tempDirs.push(dir)
    const pptxPath = path.join(dir, 'warn.pptx')
    const cli = OfficeCli.create()
    await cli.createBlank(pptxPath, { force: true })
    const res = await cli.batch(pptxPath, [
      { command: 'add', parent: '/', type: 'slide' },
      {
        command: 'add',
        parent: '/slide[1]',
        type: 'shape',
        props: { text: 'hi', zzzBogus: '1', x: '1cm', y: '1cm', width: '5cm', height: '2cm' },
      },
    ])
    expect(res.warnings?.some(w => w.includes('UNSUPPORTED props: zzzBogus'))).toBe(true)
  }, 15_000)
})
