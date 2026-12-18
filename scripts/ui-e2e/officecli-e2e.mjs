/**
 * OfficeCLI 全套增强真实窗口端到端验收脚本（隔离数据目录，隐身静音窗口）
 * 覆盖：
 *  1. Word 高保真预览（黑体字体，验证零 CSP / 外链字体拦截报错）
 *  2. 改后自动高亮（highlightPaths → .sf-doc-changed-flash）与 data-path 选区精准捕获
 *  3. Word 内置修订审阅栏全闭环（列表 → 展开 → 点击定位闪烁 → 单条接受 + .bak → 全部拒绝 → 审阅栏自动消失）
 *  4. PPT 原位编辑（改标题/克隆页/写备注）+ 网格拼图体检 + 画布高保真预览
 *  5. Excel OfficeCLI 原位写格 + 公式错误体检 + 画布表格预览（验证命名空间归一化后非空白）
 *  6. 批量套模板多文件生成验证
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { launchApp, REPO } from './launch.mjs'

const bin = path.join(REPO, 'resources', 'officecli', 'mac-arm64', 'officecli')
assert.ok(fs.existsSync(bin), `缺少内置 officecli 二进制: ${bin}`)

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-officecli-e2e-'))
const dataDir = path.join(workDir, 'user-data')
const docsDir = path.join(workDir, 'docs')
const shotDir = process.env.E2E_SHOT || path.join(workDir, 'shots')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(docsDir, { recursive: true })
fs.mkdirSync(shotDir, { recursive: true })

function runCli(args, stdinText) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    input: stdinText,
    env: { ...process.env, OFFICECLI_RESIDENT_FLUSH: 'each' },
  })
}

const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) throw new Error(`E2E 断言失败: ${name} (${detail})`)
}

// ---------- 1. 准备真实 Office 测试文档 ----------
const docxPath = path.join(docsDir, 'contract.docx')
runCli(['create', docxPath])
runCli([
  'batch', docxPath, '--json',
], JSON.stringify([
  { command: 'add', parent: '/body', type: 'paragraph', props: { text: '年度服务合作协议（端到端验收稿）', font: '黑体', size: '18', bold: 'true' } },
  { command: 'add', parent: '/body', type: 'paragraph', props: { text: '第一条：原合同总价为人民币壹拾万元整，按季度结算。', font: '黑体', size: '12' } },
  { command: 'add', parent: '/body', type: 'paragraph', props: { text: '第二条：乙方应在收到通知后五个工作日内完成系统交付与培训。', font: 'Calibri', size: '12' } },
  { command: 'add', parent: '/body', type: 'table', props: { rows: '2', cols: '2' } },
  { command: 'set', path: '/body/tbl[1]/tr[1]/tc[1]', props: { text: '交付阶段' } },
  { command: 'set', path: '/body/tbl[1]/tr[1]/tc[2]', props: { text: '验收标准' } },
  { command: 'set', path: '/body/tbl[1]/tr[2]/tc[1]', props: { text: '一期上线' } },
  { command: 'set', path: '/body/tbl[1]/tr[2]/tc[2]', props: { text: '核心模块全量通过' } },
  // 写入真实 Track Changes 修订（1 条删除+插入，1 条新增修订文本）
  { command: 'set', path: '/body/p[2]', props: { find: '壹拾万元整', replace: '壹拾贰万元整', 'revision.author': '法务审阅' } },
  { command: 'set', path: '/body/p[3]', props: { find: '五个工作日', replace: '三个工作日', 'revision.author': '法务审阅' } },
]))
runCli(['close', docxPath])

// 准备 PPT 并做原位编辑 + 网格截图
const pptxPath = path.join(docsDir, 'deck.pptx')
runCli(['create', pptxPath])
runCli([
  'batch', pptxPath, '--json',
], JSON.stringify([
  { command: 'add', parent: '/', type: 'slide', props: { title: '旗鱼 OfficeCLI 产品发布', subtitle: '端到端自动化验收演示' } },
  { command: 'add', parent: '/', type: 'slide', props: { title: '旧标题待原位替换' } },
  { command: 'add', parent: '/', type: 'slide', props: { title: '核心能力一览' } },
]))
// 原位修改第 2 页标题 + 克隆第 3 页作为第 4 页
runCli([
  'batch', pptxPath, '--json',
], JSON.stringify([
  { command: 'set', path: '/slide[2]/shape[1]', props: { text: '原位修改后的第 2 页标题' } },
  { command: 'add', parent: '/', type: 'slide', from: '/slide[3]' },
]))
const pptGridPng = path.join(shotDir, '05-ppt-grid-inspect.png')
runCli(['view', pptxPath, 'screenshot', '--grid', '2', '-o', pptGridPng])
const gridBuf = fs.readFileSync(pptGridPng)
record('PPT 原位编辑与 --grid 视觉拼图生成', gridBuf.length > 1000 && gridBuf[0] === 0x89 && gridBuf[1] === 0x50, `PNG ${gridBuf.length} bytes`)
runCli(['close', pptxPath])

// 准备 Excel 并原位写格 + 写 #DIV/0! 校验 view issues
const xlsxPath = path.join(docsDir, 'budget.xlsx')
runCli(['create', xlsxPath])
runCli([
  'batch', xlsxPath, '--json',
], JSON.stringify([
  { command: 'add', parent: '/', type: 'sheet', props: { name: '预算汇总' } },
  { command: 'set', path: '/预算汇总/A1', props: { value: '项目' } },
  { command: 'set', path: '/预算汇总/B1', props: { value: '预算(元)' } },
  { command: 'set', path: '/预算汇总/A2', props: { value: '研发投入' } },
  { command: 'set', path: '/预算汇总/B2', props: { value: '88000' } },
  { command: 'set', path: '/预算汇总/A3', props: { value: '故障率校验' } },
  { command: 'set', path: '/预算汇总/C4', props: { formula: '=1/0' } },
]))
const excelIssuesRaw = runCli(['view', xlsxPath, 'issues', '--json'])
record('Excel view issues 检出 #DIV/0! 公式错误', excelIssuesRaw.includes('DIV/0') && excelIssuesRaw.includes('C4'))
runCli(['close', xlsxPath])

// 准备 Word 批量套模板验证
const tplPath = path.join(docsDir, 'notice-tpl.docx')
runCli(['create', tplPath])
runCli(['add', tplPath, '/body', '--type', 'paragraph', '--prop', 'text=尊敬的{{姓名}}（{{部门}}）：请于周五参加复盘会。'])
runCli(['close', tplPath])
const batchPeople = [
  { 姓名: '张三', 部门: '研发部' },
  { 姓名: '李四', 部门: '产品部' },
  { 姓名: '王五', 部门: '设计部' },
]
for (const p of batchPeople) {
  const dataJson = path.join(workDir, `data-${p.姓名}.json`)
  const outDoc = path.join(docsDir, `通知-${p.部门}-${p.姓名}.docx`)
  fs.writeFileSync(dataJson, JSON.stringify(p), 'utf8')
  runCli(['merge', tplPath, outDoc, '--data', dataJson, '--json'])
  const txt = runCli(['view', outDoc, 'text'])
  assert.ok(txt.includes(p.姓名) && txt.includes(p.部门) && !txt.includes('{{'))
  runCli(['close', outDoc])
}
record('Word 批量套模板生成 3 份独立文档且占位符清零', true, '3/3 文件校验通过')

// ---------- 2. 启动真实 Electron 窗口（隐身、静音、隔离数据） ----------
const cspErrors = []
const pageErrors = []
const consoleErrors = []

const app = await launchApp(dataDir)
try {
  const page = await app.firstWindow()
  await page.setViewportSize({ width: 1440, height: 900 })

  page.on('console', msg => {
    const text = msg.text()
    if (/Content Security Policy|d\.officecli\.ai|fonts\.googleapis\.com/i.test(text)) {
      cspErrors.push(text)
    }
    if (msg.type() === 'error') {
      consoleErrors.push(text)
    }
  })
  page.on('pageerror', err => {
    pageErrors.push(String(err))
  })

  // 自动记录并关闭隔离环境启动后异步弹出的全局引导/更新 ConfirmDialog
  await page.addLocatorHandler(page.locator('.confirm-overlay'), async overlay => {
    const dlgText = (await overlay.textContent().catch(() => ''))?.trim().replace(/\s+/g, ' ').slice(0, 120)
    console.log('INFO | 关闭隔离环境弹窗:', dlgText)
    const cancelBtn = overlay.locator('button').first()
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click({ force: true })
    } else {
      await page.keyboard.press('Escape')
    }
  })

  await page.waitForFunction(() => !!window.electronAPI?.config && !!window.electronAPI?.wordReview, undefined, { timeout: 60000 })
  await page.evaluate(async () => {
    await window.electronAPI.config.setSetupCompleted(true)
    await window.electronAPI.config.set('agentOnboardingCompleted', true)
    await window.electronAPI.config.set('agentOnboardingShown', true)
    await window.electronAPI.config.setAiProfiles([
      { id: 'e2e', name: 'e2e', apiUrl: 'http://127.0.0.1:1/v1', apiKey: 'x', model: 'e2e' },
    ])
    await window.electronAPI.config.setActiveAiProfile('e2e')
  })

  await page.waitForFunction(() => !!document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('terminal'), undefined, { timeout: 60000 })

  const tabId = await page.evaluate(() => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const store = pinia._s.get('terminal')
    const id = store.createAssistantTab({ title: 'OfficeCLI 端到端验收' })
    store.markAssistantSkipOnboarding(id)
    store.focusHubConversation(id)
    return id
  })

  // ---------- 3. 验证 Word 高保真预览 + 改后高亮 + 内置修订审阅栏 ----------
  const listBefore = await page.evaluate(fp => window.electronAPI.wordReview.list(fp), docxPath)
  record('wordReview:list IPC 返回真实修订列表', listBefore.success && listBefore.revisions.length >= 2, `共 ${listBefore.revisions.length} 条修订`)

  await page.evaluate(({ tabId, filePath }) => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    artifacts.open(tabId, {
      renderer: 'document',
      artifactId: 'e2e-word-doc',
      title: 'contract.docx',
      filePath,
      contentFromFile: true,
      highlightPaths: ['/body/p[2]'],
      activate: true,
    })
  }, { tabId, filePath: docxPath })

  await page.locator('iframe.document-office-frame').waitFor({ state: 'visible', timeout: 30000 })
  await page.locator('.doc-review-bar').waitFor({ state: 'visible', timeout: 30000 })

  // 等待 iframe 内部渲染出真实正文、data-path 及 160ms 后的改后高亮
  await page.waitForFunction(() => {
    const iframe = document.querySelector('iframe.document-office-frame')
    const doc = iframe?.contentDocument
    return !!doc?.body?.textContent?.includes('年度服务合作协议')
      && !!doc.querySelector('[data-path]')
      && doc.querySelectorAll('.sf-doc-changed-flash').length >= 1
  }, undefined, { timeout: 20000 })

  const wordFrameInfo = await page.evaluate(() => {
    const iframe = document.querySelector('iframe.document-office-frame')
    const doc = iframe.contentDocument
    const flashed = doc.querySelectorAll('.sf-doc-changed-flash').length
    const hasTable = doc.body.textContent.includes('核心模块全量通过')
    const paths = Array.from(doc.querySelectorAll('[data-path]')).map(el => el.getAttribute('data-path'))
    return { flashed, hasTable, pathCount: paths.length, samplePaths: paths.slice(0, 5) }
  })
  record(
    'Word 高保真预览渲染 + 改后自动高亮',
    wordFrameInfo.hasTable && wordFrameInfo.pathCount > 0 && wordFrameInfo.flashed >= 1,
    `data-path=${wordFrameInfo.pathCount}, flashed=${wordFrameInfo.flashed}`
  )

  // 验证 iframe 内选区精准提取 data-path
  const selectedScope = await page.evaluate(() => {
    const iframe = document.querySelector('iframe.document-office-frame')
    const doc = iframe.contentDocument
    const targetP = Array.from(doc.querySelectorAll('p[data-path]')).find(el => el.textContent?.includes('系统交付与培训'))
    if (!targetP) return null
    const range = doc.createRange()
    range.selectNodeContents(targetP)
    const sel = doc.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    const rect = targetP.getBoundingClientRect()
    doc.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 8 }))
    return {
      path: targetP.getAttribute('data-path'),
      text: sel.toString().trim(),
    }
  })
  await page.waitForTimeout(250)
  const hintVisible = await page.locator('.selection-action-hint, .sf-selection-hint, [class*="selection-hint"]').first().isVisible().catch(() => false)
  record(
    'Word 预览选区命中精确 data-path',
    Boolean(selectedScope?.path && selectedScope.text.includes('系统交付与培训')),
    `path=${selectedScope?.path}, hintVisible=${hintVisible}`
  )

  // 展开修订审阅栏并点击第 1 条定位高亮
  await page.locator('.doc-review-toggle').click()
  await page.locator('.doc-review-list .doc-review-item').first().waitFor({ state: 'visible', timeout: 10000 })
  const itemCountBefore = await page.locator('.doc-review-list .doc-review-item').count()
  await page.locator('.doc-review-item-main').first().click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(shotDir, '01-word-review-expanded.png') })
  record('Word 内置审阅栏展开与点击定位', itemCountBefore >= 2, `展示 ${itemCountBefore} 条修订`)

  // 单条接受第 1 条修订，验证数量减少 + 生成 .bak 备份
  await page.locator('.doc-review-item .doc-review-icon-btn.is-accept').first().click()
  await page.waitForFunction(prev => {
    const items = document.querySelectorAll('.doc-review-list .doc-review-item')
    return items.length > 0 && items.length < prev
  }, itemCountBefore, { timeout: 20000 })
  const itemCountAfterOne = await page.locator('.doc-review-list .doc-review-item').count()
  const bakExists = fs.existsSync(`${docxPath}.bak`)
  record(
    'Word 审阅栏单条接受生效并自动创建 .bak 备份',
    itemCountAfterOne < itemCountBefore && bakExists,
    `修订数 ${itemCountBefore} -> ${itemCountAfterOne}, .bak=${bakExists}`
  )

  // 点击全部拒绝，验证审阅栏彻底消失且磁盘修订归零
  await page.locator('.doc-review-btn-reject').click()
  await page.locator('.doc-review-bar').waitFor({ state: 'hidden', timeout: 20000 })
  const listAfterAll = await page.evaluate(fp => window.electronAPI.wordReview.list(fp), docxPath)
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(shotDir, '02-word-review-cleared.png') })
  record(
    'Word 审阅栏全部拒绝后审阅栏自动消失（零占位）',
    listAfterAll.success && listAfterAll.revisions.length === 0,
    `剩余修订 ${listAfterAll.revisions.length}`
  )

  // ---------- 3b. 验证 Word 选区点击预览外部保持 + 修改刷新后保留 + 删空后清除 ----------
  const partialSelected = await page.evaluate(() => {
    const iframe = document.querySelector('iframe.document-office-frame')
    const doc = iframe?.contentDocument
    if (!doc) return null
    const targetP = Array.from(doc.querySelectorAll('p[data-path]')).find(el => el.textContent?.includes('完成系统交付与培训'))
    if (!targetP) return null
    const rect = targetP.getBoundingClientRect()
    targetP.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rect.left + 10, clientY: rect.top + 8 }))
    const walker = doc.createTreeWalker(targetP, NodeFilter.SHOW_TEXT)
    let hitNode = null
    let hitIdx = -1
    while (walker.nextNode()) {
      const node = walker.currentNode
      const idx = node.data.indexOf('完成系统交付与培训')
      if (idx >= 0) {
        hitNode = node
        hitIdx = idx
        break
      }
    }
    if (!hitNode) return null
    const range = doc.createRange()
    range.setStart(hitNode, hitIdx)
    range.setEnd(hitNode, hitIdx + '完成系统交付与培训'.length)
    const sel = doc.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    doc.dispatchEvent(new Event('selectionchange'))
    targetP.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rect.left + 20, clientY: rect.top + 8 }))
    return sel.toString().trim()
  })
  assert.equal(partialSelected, '完成系统交付与培训', '应先精确选中局部片段')

  // 点击预览窗体之外的当前可见聊天输入框，验证选中效果钉住不丢失
  const composerInput = page.locator('.composer-editor-content:visible, textarea:visible').first()
  await composerInput.click()
  await page.waitForTimeout(200)
  const stickyAfterOutsideClick = await page.evaluate(() => {
    const doc = document.querySelector('iframe.document-office-frame')?.contentDocument
    if (!doc) return ''
    return Array.from(doc.querySelectorAll('.sf-doc-sticky-mark')).map(el => el.textContent).join('').trim()
  })
  record(
    'Word 选中后点击预览外输入框仍保持选中高亮',
    stickyAfterOutsideClick === '完成系统交付与培训',
    `sticky="${stickyAfterOutsideClick}"`
  )

  // 真实修改 docx 磁盘文件并刷新预览（模拟 AI 原位改写完成）
  runCli(['set', docxPath, '/body/p[3]', '--prop', 'find=完成系统交付与培训', '--prop', 'replace=完成系统上线部署与全员培训'])
  runCli(['close', docxPath])
  await page.evaluate(async ({ tabId, fp }) => {
    const preview = await window.electronAPI.localFs.previewArtifact(fp, 'document')
    if (!preview.success || !preview.data) throw new Error('previewArtifact 失败')
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    artifacts.updateContent(tabId, preview.data, 'e2e-word-doc')
  }, { tabId, fp: docxPath })

  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe.document-office-frame')?.contentDocument
    if (!doc) return false
    const marked = Array.from(doc.querySelectorAll('.sf-doc-sticky-mark')).map(el => el.textContent).join('').trim()
    return marked === '完成系统上线部署与全员培训'
  }, undefined, { timeout: 20000 })
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(shotDir, '02b-word-selection-retained-after-edit.png') })
  record(
    'Word 选中内容被 AI 修改刷新后仍精准保留在新文字上',
    true,
    'sticky="完成系统上线部署与全员培训"'
  )

  // 真实删除选中片段并刷新预览，验证内容没了后选中高亮自动清除
  runCli(['set', docxPath, '/body/p[3]', '--prop', 'find=完成系统上线部署与全员培训', '--prop', 'replace='])
  runCli(['close', docxPath])
  await page.evaluate(async ({ tabId, fp }) => {
    const preview = await window.electronAPI.localFs.previewArtifact(fp, 'document')
    if (!preview.success || !preview.data) throw new Error('previewArtifact 失败')
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    artifacts.updateContent(tabId, preview.data, 'e2e-word-doc')
  }, { tabId, fp: docxPath })

  await page.waitForFunction(() => {
    const doc = document.querySelector('iframe.document-office-frame')?.contentDocument
    return Boolean(doc?.body?.textContent && !doc.body.textContent.includes('完成系统上线部署与全员培训'))
  }, undefined, { timeout: 20000 })
  await page.waitForTimeout(350)
  const stickyAfterDelete = await page.evaluate(() => {
    const doc = document.querySelector('iframe.document-office-frame')?.contentDocument
    return doc ? doc.querySelectorAll('.sf-doc-sticky-mark').length : -1
  })
  record(
    'Word 选中内容被删空后选中高亮自动清除',
    stickyAfterDelete === 0,
    `stickyMarks=${stickyAfterDelete}`
  )

  // ---------- 4. 验证 PPT 高保真预览 ----------
  await page.evaluate(({ tabId, filePath }) => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    artifacts.open(tabId, {
      renderer: 'html',
      artifactId: 'e2e-ppt-doc',
      title: 'deck.pptx',
      filePath,
      contentFromFile: true,
      activate: true,
    })
  }, { tabId, filePath: pptxPath })

  await page.waitForFunction(({ tabId }) => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    const art = artifacts.getArtifactById(tabId, 'e2e-ppt-doc')
    return Boolean(art?.content && art.content.includes('原位修改后的第 2 页标题') && !/d\.officecli\.ai|fonts\.googleapis\.com/i.test(art.content))
  }, { tabId }, { timeout: 25000 })
  await page.waitForTimeout(1200)
  await page.screenshot({ path: path.join(shotDir, '03-ppt-preview.png') })
  record('PPT 磁盘高保真预览加载成功且无外链脚本', true, '包含原位修改后的第 2 页标题')

  // ---------- 5. 验证 Excel OfficeCLI 写盘后的表格预览（命名空间归一化） ----------
  await page.evaluate(({ tabId, filePath }) => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const artifacts = pinia._s.get('assistantArtifact')
    artifacts.open(tabId, {
      renderer: 'spreadsheet',
      artifactId: 'e2e-excel-doc',
      title: 'budget.xlsx',
      filePath,
      contentFromFile: true,
      activate: true,
    })
  }, { tabId, filePath: xlsxPath })

  await page.waitForFunction(() => {
    const panel = document.querySelector('.canvas-panel')
    const text = panel?.textContent || ''
    return text.includes('预算汇总')
  }, undefined, { timeout: 25000 })
  // 切换到「预算汇总」工作表标签页并验证单元格数据可见
  const sheetTab = page.locator('.canvas-panel button, .canvas-panel [role="tab"]').filter({ hasText: '预算汇总' }).first()
  if (await sheetTab.isVisible().catch(() => false)) {
    await sheetTab.click()
  }
  await page.waitForFunction(() => {
    const panel = document.querySelector('.canvas-panel')
    const text = panel?.textContent || ''
    return text.includes('研发投入') && text.includes('88000')
  }, undefined, { timeout: 15000 })
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(shotDir, '04-excel-preview.png') })
  record('Excel OfficeCLI 写盘后画布预览完整显示单元格数据', true, '预算汇总 / 研发投入 / 88000 均可见')

  // ---------- 6. 全程零 CSP 报错与零未捕获异常断言 ----------
  record('全程零 CSP / 外链字体拦截报错', cspErrors.length === 0, cspErrors.length ? cspErrors.join(' | ') : '0 条 CSP 报错')
  record('全程零未捕获页面异常 (pageerror)', pageErrors.length === 0, pageErrors.length ? pageErrors.join(' | ') : '0 条异常')

  console.log(`\nSHOT_DIR=${shotDir}`)
  console.log(`CONSOLE_ERRORS=${consoleErrors.length}`)
  if (consoleErrors.length > 0) {
    console.log('CONSOLE_ERROR_SAMPLES:', consoleErrors.slice(0, 5))
  }
} finally {
  await app.close()
}
