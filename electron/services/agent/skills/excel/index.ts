/**
 * Excel 技能模块
 * 提供会话式 Excel 文件读写能力
 */

import { registerSkill } from '../registry'
import type { Skill } from '../types'
import { excelTools } from './tools'
import { closeAllSessions } from './session'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('ExcelSkill')

const excelSkill: Skill = {
  id: 'excel',
  name: 'Excel 处理',
  description: 'Excel / WPS 表格读写、保结构原位编辑（保留透视表与图表）、公式体检与批量套模板。',
  tools: excelTools,
  content: [
    '## Excel 工具选择参考',
    '- **修改含透视表、图表、条件格式或复杂模板的已有表格**：使用 `excel_edit`（无状态原位编辑，支持批量改单元格/写公式/增删改 Sheet/`import_csv` 导入 CSV，不经全量重写，写前自动留 `.bak` 备份）。',
    '- **常规会话式精编或从零生成**：使用 `excel_open`/`excel_modify`/`excel_save` 或 `excel_from_markdown`。',
    '- **交付前公式与结构自检**：使用 `excel_inspect` 检出 `#DIV/0!`/`#REF!` 等公式报错；批量套模板生成多份报表可用 `excel_merge_template` 的 `records` + `output_pattern`。',
  ].join('\n'),
  
  async init() {
    // exceljs 会在执行时动态 import，这里不需要预加载
    log.info('Initialized')
  },
  
  async cleanup() {
    // 关闭所有打开的 Excel 文件
    await closeAllSessions()
    log.info('Cleaned up')
  }
}

// 注册技能
registerSkill(excelSkill)

export { excelSkill }

