// node scripts/cli-e2e/knowledge-time.mjs：用本地嵌入模型和临时库验证多版本召回，不借用桌面配置。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const dir = mkdtempSync(join(tmpdir(), 'sft-knowledge-time-'))
const year = new Date().getFullYear()

function library(source) {
  // 各用独立的库，避免文件名版本替文首版本提供关键词命中。
  return (...args) => execFileSync(process.execPath, ['electron/cli/main.js', ...args], {
    encoding: 'utf8',
    env: { ...process.env, SFT_DATA_DIR: join(dir, source), SFT_CLI_NO_BORROW: '1' },
    timeout: 90_000,
  })
}

function checkVersions(source, filename, heading) {
  const cli = library(source)
  for (const offset of [2, 0, 1]) {
    const file = join(dir, filename(offset))
    writeFileSync(file, `${heading(offset)}销售提成按合同实际回款金额的${5 - offset}%计算，按月结算。`)
    cli('knowledge:add', file)
  }
  assert.match(cli('knowledge:list'), /销售提成管理办法/)
  for (const [when, expected] of [['', year], ['去年', year - 1], [`${year - 2}年`, year - 2]]) {
    const query = `${when}销售提成管理办法里，销售提成怎么算？`
    const context = cli('knowledge:context', query)
    const search = cli('knowledge:search', query, '--limit', '1')
    const first = filename(year - expected)
    const rate = String(5 - (year - expected))
    for (const prefix of ['- ', '### ']) {
      const line = context.split('\n').find(text => text.startsWith(prefix))
      assert.ok(line?.startsWith(prefix + first) && line.includes(`${source}标注：${expected}`), context)
    }
    assert.equal(context.match(/实际回款金额的(\d+)%/)?.[1], rate, context)
    assert.deepEqual(Array.from(search.matchAll(/Doc: (\S+)/g), match => match[1]), [first], search)
    assert.equal(search.match(/实际回款金额的(\d+)%/)?.[1], rate, search)
    console.log(`${query} → 标题、摘录和主动搜索均为 ${first}`)
  }
}

function checkSharedPreamble() {
  const cli = library('相同总则')
  const preamble = '销售提成管理办法。为统一销售提成核算口径，规范销售合同回款与结算流程，制定本办法。' +
    '销售人员应按月提交合同、回款凭证和销售提成明细，由部门负责人复核后交财务核算。' +
    '销售提成以财务确认的实际到账金额为准，退款部分不计入销售提成。'
  assert.ok(preamble.length >= 100)
  // 同标题划分为独立片段：4% 在同一文件重复，6% 在两个版本中都有。
  for (const [version, rates] of [[year - 1, [4, 6, 4]], [year, [5, 6]]]) {
    const file = join(dir, `${version}年销售提成管理办法.md`)
    const sections = rates.map(rate => `# 销售提成管理办法\n${preamble}销售提成按合同实际回款金额的${rate}%计算。`)
    writeFileSync(file, sections.join('\n\n'))
    cli('knowledge:add', file)
  }
  const search = cli('knowledge:search', '对比去年和今年的销售提成管理办法，销售提成怎么算？')
  const hits = search.split('Doc: ').slice(1).map(hit => [hit.split(' ')[0], hit.match(/实际回款金额的(\d+)%/)?.[1]])
  assert.deepEqual(hits.sort(), [
    [`${year - 1}年销售提成管理办法.md`, '4'],
    [`${year - 1}年销售提成管理办法.md`, '6'],
    [`${year}年销售提成管理办法.md`, '5'],
    [`${year}年销售提成管理办法.md`, '6'],
  ], search)
  console.log('对比相同总则的两个版本 → 同时保留两份来源及各自比例')
}

try {
  checkSharedPreamble()
  checkVersions('文件名', offset => `${year - offset}年销售提成管理办法.md`, () => '销售提成管理办法：')
  checkVersions('文首', offset => `销售提成管理办法-${['新', '中', '旧'][offset]}.md`,
    offset => `# ${year - offset} 年销售提成管理办法\n`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
