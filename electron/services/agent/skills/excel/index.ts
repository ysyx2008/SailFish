/**
 * Excel 技能模块
 * 基于 OfficeCLI 的无状态 Excel / WPS 表格读写、保结构原位编辑与全量体检能力
 */

import { registerSkill } from '../registry'
import type { Skill } from '../types'
import { excelTools } from './tools'
import { createLogger } from '../../../../utils/logger'

const log = createLogger('ExcelSkill')

const excelSkill: Skill = {
  id: 'excel',
  name: 'Excel 处理',
  description: 'Excel / WPS 表格无状态读写、保结构原位编辑（保留透视表与图表，支持新增图表/批注/结构化表/条件格式）、公式体检与批量套模板。',
  tools: excelTools,
  content: [
    '## Excel 工具选择参考（全无状态，无需 open/save/close）',
    '- **读表与查结构**：直接调用 `excel_read`（不传 `sheet` 返回概览，传 `sheet` / `range` 返回带 Excel 行号的 Markdown 表格并推送预览）。',
    '- **从零生成新表**：使用 `excel_from_markdown`（支持预设/自定义主题、百分比与前导零保护、`<br>` 换行与 `column_types`）。',
    '- **编辑已有表格**：统一使用 `excel_edit`（支持 `expected_originals` 写前校验、写前自动留 `.bak` 备份；单次可执行单元格/公式/样式、合并、数据验证、自动筛选、条件格式、图表、批注、结构化表、超链接、插删行、中文拼音排序、增删改 Sheet、`import_csv`）。',
    '- **体检与数据分析**：使用 `excel_inspect` 一次完成 OpenXML 校验、公式报错求值、重复行、结构异常与列统计摘要；批量套模板可用 `excel_merge_template`。',
  ].join('\n'),

  async init() {
    log.info('Initialized')
  },

  async cleanup() {
    log.info('Cleaned up')
  }
}

// 注册技能
registerSkill(excelSkill)

export { excelSkill }

