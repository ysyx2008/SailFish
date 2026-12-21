import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import JSZip from 'jszip'
import { OfficeCli } from '../../../../office/officecli'
import {
  compilePptSlidesToBatch,
  getPptSlideCount,
  type PptSlideSpec,
} from '../officecli-create'
import { applyPptEditOperations } from '../officecli-ops'

const tempFiles: string[] = []

function makeTempPptx(prefix: string): string {
  const filePath = path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pptx`
  )
  tempFiles.push(filePath)
  return filePath
}

afterEach(() => {
  while (tempFiles.length > 0) {
    const f = tempFiles.pop()!
    if (fs.existsSync(f)) {
      try {
        fs.unlinkSync(f)
      } catch {
        // ignore
      }
    }
  }
})

describe('compilePptSlidesToBatch（纯编译单测）', () => {
  it('编译 theme、渐变背景、转场、shape 默认无边框、connector 自动按 name 映射路径', () => {
    const slides: PptSlideSpec[] = [
      {
        background: '#0B1120-#1E293B-135',
        transition: 'fade',
        notes: '开场备注',
        elements: [
          {
            type: 'shape',
            name: 'StepA',
            geometry: 'roundRect',
            fill: '#1E293B',
            text: '数据采集',
            color: '#F8FAFC',
            x: '2cm',
            y: '5cm',
            width: '7cm',
            height: '3cm',
          },
          {
            type: 'shape',
            name: 'StepB',
            geometry: 'roundRect',
            fill: '#38BDF8',
            text: '模型推理',
            color: '#0B1120',
            x: '13cm',
            y: '5cm',
            width: '7cm',
            height: '3cm',
          },
          {
            type: 'connector',
            from: 'StepA',
            to: 'StepB',
            line: '#38BDF8',
            line_width: '2pt',
          },
        ],
      },
    ]

    const cmds = compilePptSlidesToBatch(slides, 1, {
      heading_font: 'Georgia',
      body_font: 'Calibri',
      heading_font_ea: 'PingFang SC',
      accent1: '#38BDF8',
    })

    // /theme 命令
    expect(cmds[0]).toEqual({
      command: 'set',
      path: '/theme',
      props: {
        headingFont: 'Georgia',
        bodyFont: 'Calibri',
        'headingFont.ea': 'PingFang SC',
        accent1: '#38BDF8',
      },
    })

    // slide 命令
    expect(cmds[1]).toEqual({
      command: 'add',
      parent: '/',
      type: 'slide',
      props: {
        layout: 'blank',
        background: '#0B1120-#1E293B-135',
        transition: 'fade',
      },
    })

    // shape 默认 line=none
    expect(cmds[2].props?.line).toBe('none')
    expect(cmds[3].props?.line).toBe('none')

    // connector 自动将 name 映射为位置路径，且默认 tailEnd=triangle
    expect(cmds[4]).toEqual({
      command: 'add',
      parent: '/slide[1]',
      type: 'connector',
      props: {
        shape: 'straight',
        from: '/slide[1]/shape[1]',
        to: '/slide[1]/shape[2]',
        line: '#38BDF8',
        lineWidth: '2pt',
        tailEnd: 'triangle',
      },
    })

    // notes
    expect(cmds[5]).toEqual({
      command: 'add',
      parent: '/slide[1]',
      type: 'notes',
      props: { text: '开场备注' },
    })
  })

  it('支持 append 起始页码偏移、原生图表、逐格表格与高亮行、picture 两步 alt', () => {
    const slides: PptSlideSpec[] = [
      {
        background: '#FAF7F2',
        elements: [
          {
            type: 'chart',
            chart_type: 'line',
            title: 'ARR 趋势',
            categories: ['Q1', 'Q2', 'Q3'],
            series: [{ name: 'ARR', values: [10, 25, 48], color: '#C2410C' }],
            axis_min: 0,
            x: '1.5cm',
            y: '4cm',
            width: '18cm',
            height: '11cm',
          },
          {
            type: 'table',
            rows: [
              ['方案', '耗时', '成本（含税,元）'],
              ['旧版', '12m', '1,200'],
              ['新版', '90s', '380'],
            ],
            header_fill: '#1C1917',
            highlight_row: 3,
            highlight_fill: '#FDE68A',
            x: '20.5cm',
            y: '4cm',
            width: '11.8cm',
            height: '8cm',
          },
          {
            type: 'picture',
            src: '/tmp/demo.png',
            alt: '产品截图',
            x: '1.5cm',
            y: '15.5cm',
            width: '4cm',
            height: '2.5cm',
          },
        ],
      },
    ]

    const cmds = compilePptSlidesToBatch(slides, 4)
    expect(cmds[0].type).toBe('slide')

    const chartCmd = cmds.find(c => c.type === 'chart')
    expect(chartCmd?.parent).toBe('/slide[4]')
    expect(chartCmd?.props?.categories).toBe('Q1,Q2,Q3')
    expect(chartCmd?.props?.['series1.values']).toBe('10,25,48')
    expect(chartCmd?.props?.axismin).toBe('0')

    // 表头自动白字加粗
    const headerCell = cmds.find(c => c.path === '/slide[4]/table[1]/tr[1]/tc[1]')
    expect(headerCell?.props).toMatchObject({ text: '方案', bold: 'true', color: '#FFFFFF' })

    // 含逗号单元格原样写入
    const commaCell = cmds.find(c => c.path === '/slide[4]/table[1]/tr[2]/tc[3]')
    expect(commaCell?.props?.text).toBe('1,200')

    // 高亮第 3 行
    const highlightCell = cmds.find(c => c.path === '/slide[4]/table[1]/tr[3]/tc[1]')
    expect(highlightCell?.props).toMatchObject({ text: '新版', bold: 'true', fill: '#FDE68A' })

    // picture 两步 alt
    const picAlt = cmds.find(c => c.command === 'set' && c.path === '/slide[4]/picture[1]')
    expect(picAlt?.props).toEqual({ alt: '产品截图' })
  })

  it('编译深色页 chart 文字色/背景填充与 table body_fill/body_color', () => {
    const slides: PptSlideSpec[] = [
      {
        background: '#0B1120',
        elements: [
          {
            type: 'chart',
            chart_type: 'column',
            title: '深色图表',
            categories: ['Q1', 'Q2'],
            series: [{ name: '收入', values: [10, 20], color: '#38BDF8' }],
            legend: 'bottom',
            data_labels: true,
            title_color: '#F8FAFC',
            axis_color: '#CBD5E1',
            legend_color: '#E2E8F0',
            label_color: '#FFFFFF',
            chart_fill: 'none',
            plot_fill: 'none',
            x: '1.5cm',
            y: '4cm',
            width: '15cm',
            height: '10cm',
          },
          {
            type: 'table',
            rows: [
              ['指标', '数值'],
              ['营收', '490万'],
              ['总计', '800万'],
            ],
            header_fill: '#334155',
            body_fill: '#1E293B',
            body_color: '#E2E8F0',
            highlight_row: 3,
            highlight_fill: '#FDE68A',
            x: '18cm',
            y: '4cm',
            width: '14cm',
            height: '6cm',
          },
          {
            type: 'table',
            rows: [
              ['指标', '数值'],
              ['毛利', '310万'],
            ],
            body_fill: '#1E293B',
            body_color: '#E2E8F0',
            highlight_row: 2,
            x: '18cm',
            y: '11cm',
            width: '14cm',
            height: '4cm',
          },
        ],
      },
    ]

    const cmds = compilePptSlidesToBatch(slides, 1)

    const chartCmd = cmds.find(c => c.type === 'chart')
    expect(chartCmd?.props).toMatchObject({
      'title.color': '#F8FAFC',
      axisfont: ':CBD5E1',
      legendFont: ':E2E8F0',
      labelfont: ':FFFFFF',
      chartareafill: 'none',
      plotFill: 'none',
    })

    const tableCmds = cmds.filter(c => c.type === 'table')
    expect(tableCmds[0].props?.bodyFill).toBe('#1E293B')

    // 表头保持白字，普通数据行套用 body_color
    const bodyCell = cmds.find(c => c.path === '/slide[1]/table[1]/tr[2]/tc[1]')
    expect(bodyCell?.props).toMatchObject({ text: '营收', color: '#E2E8F0' })

    // 高亮行自带浅色 highlight_fill 且未指定 highlight_color 时，不覆盖成浅色 body_color
    const lightHighlightCell = cmds.find(c => c.path === '/slide[1]/table[1]/tr[3]/tc[1]')
    expect(lightHighlightCell?.props?.fill).toBe('#FDE68A')
    expect(lightHighlightCell?.props?.color).toBeUndefined()

    // 高亮行未指定 highlight_fill 时，沿用 body_color 并加粗
    const plainHighlightCell = cmds.find(c => c.path === '/slide[1]/table[2]/tr[2]/tc[1]')
    expect(plainHighlightCell?.props).toMatchObject({ text: '毛利', bold: 'true', color: '#E2E8F0' })
  })
})

const hasOfficeCli = Boolean(OfficeCli.locate())

describe.skipIf(!hasOfficeCli)('OfficeCLI 原生 PPT 建稿与原位增强（真实二进制端到端）', () => {
  it('生成多风格 3 页 PPT（渐变封面 + 原生图表/流程图 + 高亮表格/Mermaid），支持 append 与 ppt_edit 增强，且 validate 0 错误', async () => {
    const cli = OfficeCli.create()
    const filePath = makeTempPptx('ppt-officecli-e2e')

    const initialSlides: PptSlideSpec[] = [
      // 第 1 页：暖纸杂志风深炭渐变封面
      {
        background: '#1C1917-#292524-135',
        transition: 'fade',
        notes: '暖纸杂志风格封面',
        elements: [
          {
            type: 'shape',
            geometry: 'rect',
            fill: '#C2410C',
            x: '2cm',
            y: '4.8cm',
            width: '3.2cm',
            height: '0.28cm',
          },
          {
            type: 'shape',
            text: '2026 品牌增长复盘',
            font: 'PingFang SC',
            size: 46,
            bold: true,
            color: '#FAF7F2',
            x: '2cm',
            y: '5.8cm',
            width: '29cm',
            height: '3cm',
          },
          {
            type: 'shape',
            text: '暖纸编辑风 · 原生图表与矢量流程演示',
            font: 'PingFang SC',
            size: 20,
            color: '#D6D3D1',
            x: '2cm',
            y: '9.4cm',
            width: '29cm',
            height: '1.5cm',
          },
        ],
      },
      // 第 2 页：左原生图表 + 右侧解读卡 + 顶部流程连接线
      {
        background: '#FAF7F2',
        transition: 'morph',
        elements: [
          {
            type: 'shape',
            text: '季度转化率与核心漏斗',
            font: 'PingFang SC',
            size: 32,
            bold: true,
            color: '#1C1917',
            x: '1.5cm',
            y: '1.1cm',
            width: '30cm',
            height: '2cm',
          },
          {
            type: 'shape',
            name: 'NodeAcquire',
            geometry: 'roundRect',
            fill: '#F0EAE1',
            text: '内容获客',
            color: '#1C1917',
            size: 16,
            bold: true,
            align: 'center',
            valign: 'middle',
            x: '1.5cm',
            y: '3.5cm',
            width: '5.5cm',
            height: '1.6cm',
          },
          {
            type: 'shape',
            name: 'NodeConvert',
            geometry: 'roundRect',
            fill: '#C2410C',
            text: '私域转化',
            color: '#FFFFFF',
            size: 16,
            bold: true,
            align: 'center',
            valign: 'middle',
            x: '9.5cm',
            y: '3.5cm',
            width: '5.5cm',
            height: '1.6cm',
          },
          {
            type: 'connector',
            shape: 'straight',
            from: 'NodeAcquire',
            to: 'NodeConvert',
            line: '#1C1917',
            line_width: '1.5pt',
          },
          {
            type: 'chart',
            chart_type: 'column',
            title: '各季度留存营收（万元）',
            categories: ['Q1', 'Q2', 'Q3', 'Q4'],
            series: [
              { name: '2025', values: [120, 165, 210, 280], color: '#78716C' },
              { name: '2026', values: [190, 260, 355, 490], color: '#C2410C' },
            ],
            axis_min: 0,
            x: '1.5cm',
            y: '6cm',
            width: '18.5cm',
            height: '11.5cm',
          },
          {
            type: 'shape',
            geometry: 'roundRect',
            fill: '#1C1917',
            x: '21.5cm',
            y: '6cm',
            width: '10.8cm',
            height: '11.5cm',
          },
          {
            type: 'shape',
            text: '+75%',
            font: 'Georgia',
            size: 56,
            bold: true,
            color: '#FAF7F2',
            align: 'center',
            x: '21.5cm',
            y: '7.5cm',
            width: '10.8cm',
            height: '3cm',
          },
          {
            type: 'shape',
            text: '年度留存营收同比增幅',
            font: 'PingFang SC',
            size: 18,
            color: '#E7DFD5',
            align: 'center',
            x: '21.5cm',
            y: '11cm',
            width: '10.8cm',
            height: '2cm',
          },
        ],
      },
      // 第 3 页：对比表 + Mermaid 原生架构图
      {
        background: '#FAF7F2',
        elements: [
          {
            type: 'shape',
            text: '渠道效率对比与自动化链路',
            font: 'PingFang SC',
            size: 32,
            bold: true,
            color: '#1C1917',
            x: '1.5cm',
            y: '1.1cm',
            width: '30cm',
            height: '2cm',
          },
          {
            type: 'table',
            rows: [
              ['渠道', 'CAC（元）', '复购率'],
              ['传统投放', '320', '18%'],
              ['内容矩阵', '110', '44%'],
            ],
            header_fill: '#1C1917',
            highlight_row: 3,
            highlight_fill: '#FED7AA',
            x: '1.5cm',
            y: '4cm',
            width: '14cm',
            height: '7cm',
          },
          {
            type: 'diagram',
            mermaid: 'flowchart LR\n  A[内容种草] --> B[体验转化]\n  B --> C[会员复购]',
            render: 'native',
            x: '17cm',
            y: '4cm',
            width: '15cm',
            height: '11cm',
          },
        ],
      },
    ]

    await cli.createBlank(filePath, { force: true })
    const cmds = compilePptSlidesToBatch(initialSlides, 1, {
      heading_font: 'Georgia',
      body_font: 'Calibri',
      heading_font_ea: 'PingFang SC',
      body_font_ea: 'PingFang SC',
      accent1: '#C2410C',
    })
    await cli.batch(filePath, cmds)

    expect(await getPptSlideCount(cli, filePath)).toBe(3)
    const v1 = await cli.validate(filePath)
    expect(v1.valid).toBe(true)

    // append 追加第 4 页（结尾页）
    const appendSlides: PptSlideSpec[] = [
      {
        background: '#1C1917',
        transition: 'fade',
        elements: [
          {
            type: 'shape',
            text: '感谢聆听',
            font: 'PingFang SC',
            size: 48,
            bold: true,
            color: '#FAF7F2',
            align: 'center',
            x: '2cm',
            y: '7.5cm',
            width: '29.87cm',
            height: '3cm',
          },
        ],
      },
    ]
    const appendCmds = compilePptSlidesToBatch(appendSlides, 4)
    await cli.batch(filePath, appendCmds)
    expect(await getPptSlideCount(cli, filePath)).toBe(4)

    // 验证 ppt_edit 的 set_slide + add_element 增强操作
    const editSummary = await applyPptEditOperations(cli, filePath, [
      { op: 'set_slide', slide: 4, background: '#1C1917-#C2410C-135', transition: 'push-right' },
      {
        op: 'add_element',
        slide: 4,
        element: {
          type: 'shape',
          text: 'Q&A · 欢迎交流',
          font: 'PingFang SC',
          size: 20,
          color: '#FDE68A',
          align: 'center',
          x: '2cm',
          y: '11.2cm',
          width: '29.87cm',
          height: '1.5cm',
        },
      },
    ])
    expect(editSummary.succeededOps).toBe(2)

    const v2 = await cli.validate(filePath)
    expect(v2.valid).toBe(true)
  })

  it('深色页 chart 与 table 显式配色参数真实写入 OpenXML 且校验通过', async () => {
    const cli = OfficeCli.create()
    const filePath = makeTempPptx('ppt-dark-chart-table')

    const slides: PptSlideSpec[] = [
      {
        background: '#0B1120',
        elements: [
          {
            type: 'chart',
            chart_type: 'column',
            title: '深色主题营收',
            categories: ['Q1', 'Q2', 'Q3'],
            series: [{ name: '收入', values: [10, 20, 35], color: '#38BDF8' }],
            legend: 'bottom',
            data_labels: true,
            title_color: '#F8FAFC',
            axis_color: '#CBD5E1',
            legend_color: '#E2E8F0',
            label_color: '#FFFFFF',
            chart_fill: 'none',
            plot_fill: 'none',
            x: '1.5cm',
            y: '3.5cm',
            width: '15cm',
            height: '12cm',
          },
          {
            type: 'table',
            rows: [
              ['指标', '数值'],
              ['营收', '490万'],
              ['毛利', '310万'],
            ],
            header_fill: '#334155',
            body_fill: '#1E293B',
            body_color: '#E2E8F0',
            x: '18cm',
            y: '3.5cm',
            width: '14cm',
            height: '8cm',
          },
        ],
      },
    ]

    await cli.createBlank(filePath, { force: true })
    await cli.batch(filePath, compilePptSlidesToBatch(slides, 1))

    const validation = await cli.validate(filePath)
    expect(validation.valid).toBe(true)

    const zip = await JSZip.loadAsync(fs.readFileSync(filePath))
    const chartEntry = Object.keys(zip.files).find(n => n.includes('chart') && n.endsWith('.xml'))
    expect(chartEntry).toBeTruthy()
    const chartXml = await zip.files[chartEntry!].async('string')
    expect(chartXml).toContain('val="F8FAFC"')
    expect(chartXml).toContain('val="CBD5E1"')
    expect(chartXml).toContain('val="E2E8F0"')
    expect(chartXml).toContain('val="FFFFFF"')
    expect(chartXml).toContain('<a:noFill')

    const html = await cli.renderHtml(filePath)
    expect(html.toUpperCase()).toContain('1E293B')
    expect(html.toUpperCase()).toContain('E2E8F0')
  })
})
