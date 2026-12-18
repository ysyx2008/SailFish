import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OfficeCli } from '../officecli'

class MockOfficeCli extends OfficeCli {
  readonly calls: string[][] = []

  constructor() {
    super('/mock/officecli')
  }

  protected override async execRaw(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    this.calls.push([...args])
    return { stdout: '{}', stderr: '', code: 0 }
  }
}

describe('OfficeCli 常驻缓存失效检测', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件被外部覆写后，下次调用前自动执行 close 释放旧缓存', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-officecli-cache-'))
    tmpDirs.push(dir)
    const filePath = path.join(dir, 'deck.pptx')
    fs.writeFileSync(filePath, 'v1-4-slides')

    const cli = new MockOfficeCli()

    // 首次读取：不触发 close
    await cli.view(filePath, 'outline')
    expect(cli.calls.map(c => c[0])).toEqual(['view'])

    // 磁盘未变，再次读取：不触发 close
    await cli.view(filePath, 'outline')
    expect(cli.calls.map(c => c[0])).toEqual(['view', 'view'])

    // 模拟 pptxgenjs 外部覆盖写盘（文件大小和 mtime 均变化）
    fs.writeFileSync(filePath, 'v2-8-slides-extended-content')

    // 下次读取前应自动 close 释放旧常驻缓存
    await cli.view(filePath, 'outline')
    expect(cli.calls.map(c => c[0])).toEqual(['view', 'view', 'close', 'view'])
    expect(cli.calls[2]).toEqual(['close', filePath])

    // closeQuietly 清理记录后，再次外部修改不重复触发多余 close
    await cli.closeQuietly(filePath)
    fs.writeFileSync(filePath, 'v3-more-slides-content-here')
    await cli.view(filePath, 'outline')
    expect(cli.calls.map(c => c[0])).toEqual(['view', 'view', 'close', 'view', 'close', 'view'])
  })
})
