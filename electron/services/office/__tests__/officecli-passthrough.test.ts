import { describe, expect, it } from 'vitest'
import {
  classifyOfficeCliArgs,
  isOfficeCliExitSuccess,
  rewriteArgRef,
  truncatePassthroughOutput,
} from '../officecli-passthrough'

describe('classifyOfficeCliArgs', () => {
  it('拦截全部黑名单子命令（常驻/预览服务 + 本机环境修改）', () => {
    const blocked = [
      'open',
      'close',
      'save',
      'watch',
      'unwatch',
      'install',
      'mcp',
      'skills',
      'plugins',
    ]
    for (const cmd of blocked) {
      const res = classifyOfficeCliArgs([cmd, 'doc.docx'])
      expect(res.kind, cmd).toBe('forbidden')
      if (res.kind === 'forbidden') {
        expect(res.subcommand).toBe(cmd)
        expect(res.reason).toContain('禁用')
      }
    }
  })

  it('黑名单子命令前带全局 flag 或后带 --help 仍会被拦截', () => {
    expect(classifyOfficeCliArgs(['--json', 'open', 'a.docx']).kind).toBe('forbidden')
    expect(classifyOfficeCliArgs(['watch', 'a.docx', '--help']).kind).toBe('forbidden')
    expect(classifyOfficeCliArgs(['INSTALL']).kind).toBe('forbidden')
  })

  it('非法入参返回 invalid', () => {
    expect(classifyOfficeCliArgs([]).kind).toBe('invalid')
    expect(classifyOfficeCliArgs(['--json']).kind).toBe('invalid')
    expect(classifyOfficeCliArgs(['view', 'a.docx', 'screenshot', '-o']).kind).toBe('invalid')
    expect(classifyOfficeCliArgs(['view', 'a.docx', 'html', '--out=']).kind).toBe('invalid')
  })

  it('只读子命令与全局信息参数按 read 分类并提取 sourcePath', () => {
    expect(classifyOfficeCliArgs(['--help'])).toMatchObject({ kind: 'read', subcommand: null })
    expect(classifyOfficeCliArgs(['-h'])).toMatchObject({ kind: 'read', subcommand: null })
    expect(classifyOfficeCliArgs(['--version'])).toMatchObject({ kind: 'read', subcommand: null })
    expect(classifyOfficeCliArgs(['help', 'docx', 'bookmark'])).toMatchObject({
      kind: 'read',
      subcommand: 'help',
      sourcePath: undefined,
    })

    for (const cmd of ['get', 'query', 'dump', 'raw', 'validate']) {
      const res = classifyOfficeCliArgs(['--json', cmd, 'docs/测试.docx', '/body/p[1]'])
      expect(res.kind, cmd).toBe('read')
      if (res.kind === 'read') {
        expect(res.subcommand).toBe(cmd)
        expect(res.sourcePath).toEqual({ argIndex: 2, value: 'docs/测试.docx', prefix: '' })
      }
    }

    // 非黑名单写命令带 --help 时按只读处理
    expect(classifyOfficeCliArgs(['set', 'a.docx', '--help']).kind).toBe('read')
  })

  it('view 无输出标志按 read；带 -o/--out/--output 按 write 且只将输出路径作为 targetPath', () => {
    const readView = classifyOfficeCliArgs(['view', 'a.wps', 'outline'])
    expect(readView).toMatchObject({
      kind: 'read',
      subcommand: 'view',
      sourcePath: { argIndex: 1, value: 'a.wps', prefix: '' },
    })

    const screenshotNoOut = classifyOfficeCliArgs(['view', 'a.docx', 'screenshot', '--page', '1'])
    expect(screenshotNoOut.kind).toBe('read')

    const shotShort = classifyOfficeCliArgs(['view', 'a.wps', 'screenshot', '-o', 'out/p1.png'])
    expect(shotShort).toMatchObject({
      kind: 'write',
      subcommand: 'view',
      sourcePath: { argIndex: 1, value: 'a.wps', prefix: '' },
      targetPath: { argIndex: 4, value: 'out/p1.png', prefix: '' },
      proxyWriteTarget: false,
    })

    const shotLongEq = classifyOfficeCliArgs(['view', 'a.docx', 'pdf', '--out=out/doc.pdf'])
    expect(shotLongEq).toMatchObject({
      kind: 'write',
      sourcePath: { argIndex: 1, value: 'a.docx', prefix: '' },
      targetPath: { argIndex: 3, value: 'out/doc.pdf', prefix: '--out=' },
      proxyWriteTarget: false,
    })

    const shotOutputAlias = classifyOfficeCliArgs(['view', 'a.docx', 'html', '--output', 'out.html'])
    expect(shotOutputAlias).toMatchObject({
      kind: 'write',
      targetPath: { argIndex: 4, value: 'out.html', prefix: '' },
    })

    const shotAttached = classifyOfficeCliArgs(['view', 'a.docx', 'screenshot', '-oout.png'])
    expect(shotAttached).toMatchObject({
      kind: 'write',
      targetPath: { argIndex: 3, value: 'out.png', prefix: '-o' },
    })
  })

  it('已知写命令正确提取 targetPath / sourcePath / extraInputPaths / hasForce', () => {
    const setRes = classifyOfficeCliArgs(['--json', 'set', 'a.docx', '/body/p[1]', '--prop', 'bold=true'])
    expect(setRes).toMatchObject({
      kind: 'write',
      subcommand: 'set',
      targetPath: { argIndex: 2, value: 'a.docx', prefix: '' },
      proxyWriteTarget: true,
      isCreate: false,
      isMerge: false,
    })

    const batchRes = classifyOfficeCliArgs(['batch', 'a.wps', '--input', 'ops.json', '--json'])
    expect(batchRes).toMatchObject({
      kind: 'write',
      subcommand: 'batch',
      targetPath: { argIndex: 1, value: 'a.wps', prefix: '' },
      extraInputPaths: [{ argIndex: 3, value: 'ops.json', prefix: '' }],
      proxyWriteTarget: true,
    })

    const importRes = classifyOfficeCliArgs(['import', 'book.xlsx', '/Sheet1', 'data.csv', '--json'])
    expect(importRes).toMatchObject({
      kind: 'write',
      subcommand: 'import',
      targetPath: { argIndex: 1, value: 'book.xlsx', prefix: '' },
      extraInputPaths: [{ argIndex: 3, value: 'data.csv', prefix: '' }],
    })

    const createNoForce = classifyOfficeCliArgs(['create', 'new.docx'])
    expect(createNoForce).toMatchObject({
      kind: 'write',
      isCreate: true,
      hasForce: false,
      targetPath: { argIndex: 1, value: 'new.docx', prefix: '' },
      proxyWriteTarget: false,
    })

    const createForce = classifyOfficeCliArgs(['create', 'new.docx', '--force', '--json'])
    expect(createForce).toMatchObject({
      kind: 'write',
      isCreate: true,
      hasForce: true,
    })

    const mergeRes = classifyOfficeCliArgs([
      'merge',
      'tpl.wps',
      'out.wps',
      '--data',
      'data.json',
      '--force',
    ])
    expect(mergeRes).toMatchObject({
      kind: 'write',
      isMerge: true,
      hasForce: true,
      sourcePath: { argIndex: 1, value: 'tpl.wps', prefix: '' },
      targetPath: { argIndex: 2, value: 'out.wps', prefix: '' },
      extraInputPaths: [{ argIndex: 4, value: 'data.json', prefix: '' }],
      proxyWriteTarget: true,
    })

    // 内联 JSON --data 不当作文件路径
    const mergeInline = classifyOfficeCliArgs([
      'merge',
      'tpl.docx',
      'out.docx',
      '--data',
      '{"name":"旗鱼"}',
    ])
    expect(mergeInline.kind).toBe('write')
    if (mergeInline.kind === 'write') {
      expect(mergeInline.extraInputPaths).toEqual([])
    }
  })

  it('带 value-taking flag 在位置参数之前时仍能定位正确文件参数', () => {
    const res = classifyOfficeCliArgs(['set', '--prop', 'bold=true', 'doc.docx', '/body/p[1]'])
    expect(res).toMatchObject({
      kind: 'write',
      targetPath: { argIndex: 3, value: 'doc.docx', prefix: '' },
    })

    const viewRes = classifyOfficeCliArgs(['view', '--grid', '-o', 'out.png', 'deck.pptx', 'screenshot'])
    expect(viewRes).toMatchObject({
      kind: 'write',
      targetPath: { argIndex: 3, value: 'out.png', prefix: '' },
    })
  })

  it('未知新子命令不拒绝，保守按 write 对待并按需识别文件参数', () => {
    const withDoc = classifyOfficeCliArgs(['future-cmd', 'report.docx', '--flag'])
    expect(withDoc).toMatchObject({
      kind: 'write',
      subcommand: 'future-cmd',
      isUnknownSubcommand: true,
      targetPath: { argIndex: 1, value: 'report.docx', prefix: '' },
      proxyWriteTarget: true,
    })

    const withExisting = classifyOfficeCliArgs(
      ['future-cmd', 'weird.ext'],
      p => p === 'weird.ext'
    )
    expect(withExisting).toMatchObject({
      kind: 'write',
      isUnknownSubcommand: true,
      targetPath: { argIndex: 1, value: 'weird.ext', prefix: '' },
    })

    const noFile = classifyOfficeCliArgs(['future-cmd', '--status'])
    expect(noFile).toMatchObject({
      kind: 'write',
      isUnknownSubcommand: true,
      targetPath: undefined,
      proxyWriteTarget: false,
    })
  })
})

describe('rewriteArgRef / truncatePassthroughOutput / isOfficeCliExitSuccess', () => {
  it('rewriteArgRef 保留 -o / --out= 等前缀', () => {
    expect(
      rewriteArgRef(['view', 'a.docx', 'html', '--out=out.html'], { argIndex: 3, value: 'out.html', prefix: '--out=' }, '/abs/out.html')
    ).toEqual(['view', 'a.docx', 'html', '--out=/abs/out.html'])

    expect(
      rewriteArgRef(['view', 'a.docx', 'screenshot', '-oout.png'], { argIndex: 3, value: 'out.png', prefix: '-o' }, '/abs/out.png')
    ).toEqual(['view', 'a.docx', 'screenshot', '-o/abs/out.png'])
  })

  it('truncatePassthroughOutput 在超出上限时附带截断提示', () => {
    const short = truncatePassthroughOutput('hello', 100)
    expect(short.truncated).toBe(false)
    expect(short.text).toBe('hello')

    const long = truncatePassthroughOutput('a'.repeat(500), 200)
    expect(long.truncated).toBe(true)
    expect(long.originalLength).toBe(500)
    expect(long.text.length).toBeLessThanOrEqual(200)
    expect(long.text).toContain('输出已截断')
  })

  it('isOfficeCliExitSuccess 正确处理 exit code 0 / 1 / 2 caveats', () => {
    expect(isOfficeCliExitSuccess(0, null)).toBe(true)
    expect(isOfficeCliExitSuccess(1, { success: true })).toBe(false)
    expect(isOfficeCliExitSuccess(null, null)).toBe(false)
    expect(isOfficeCliExitSuccess(2, { success: true, warnings: ['x'] })).toBe(true)
    expect(isOfficeCliExitSuccess(2, { success: false, warnings: ['all refused'] })).toBe(false)
    expect(isOfficeCliExitSuccess(2, null)).toBe(true)
  })
})
