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
import {
  applyPptEditOperations,
  formatPptAnnotatedTree,
  formatPptOutlineFromTree,
} from '../officecli-ops'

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

  it('校验 scatter 非数值 categories、chart 边界参数/未知字段、waterfall/combo 新字段与 diagram.background', () => {
    // scatter 非数值 categories 应报错
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'scatter',
        categories: ['Q1', 'Q2'],
        series: [{ name: 'S1', values: [1, 2] }],
      }],
    }])).toThrow(/纯数字/)

    // scatter 数值 categories 正常编译
    const scatterCmds = compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'scatter',
        categories: ['1', '2.5', '4'],
        series: [{ name: 'S1', values: [10, 20, 30] }],
      }],
    }])
    expect(scatterCmds.find(c => c.type === 'chart')?.props?.categories).toBe('1,2.5,4')

    // axis_min >= axis_max 应报错
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'column',
        categories: ['A'],
        series: [{ name: 'S1', values: [10] }],
        axis_min: 100,
        axis_max: 50,
      }],
    }])).toThrow(/axis_min/)

    // 空 values 应报错
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'column',
        categories: ['A'],
        series: [{ name: 'S1', values: [] }],
      }],
    }])).toThrow(/values 不能为空/)

    // values 与 categories 数量不一致应报错
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'column',
        categories: ['A', 'B'],
        series: [{ name: 'S1', values: [10] }],
      }],
    }])).toThrow(/数量/)

    // 未知字段应报错（如 secondary）
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'combo',
        categories: ['A'],
        series: [{ name: 'S1', values: [10] }],
        secondary: [1],
      } as never],
    }])).toThrow(/不支持的字段.*secondary/)

    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'combo',
        categories: ['A'],
        series: [{ name: 'S1', values: [10], secondary: true } as never],
      }],
    }])).toThrow(/secondary_axis/)

    // waterfall / combo 新字段 + diagram.background 正确映射
    const extraCmds = compilePptSlidesToBatch([{
      elements: [
        {
          type: 'chart',
          chart_type: 'waterfall',
          categories: ['A', 'B'],
          series: [{ name: 'S1', values: [10, -5] }],
          increase_color: '#10B981',
          decrease_color: '#EF4444',
          total_color: '#1E293B',
        },
        {
          type: 'chart',
          chart_type: 'combo',
          categories: ['A', 'B'],
          series: [
            { name: '量', values: [100, 200] },
            { name: '率', values: [0.1, 0.2] },
          ],
          secondary_axis: [2],
          combo_types: ['column', 'line'],
          combo_split: 1,
        },
        {
          type: 'diagram',
          mermaid: 'flowchart LR\n  A-->B',
          render: 'image',
          theme: 'dark',
          background: '#0B1120',
        },
      ],
    }])
    const charts = extraCmds.filter(c => c.type === 'chart')
    expect(charts[0].props).toMatchObject({
      increaseColor: '#10B981',
      decreaseColor: '#EF4444',
      totalColor: '#1E293B',
    })
    expect(charts[1].props).toMatchObject({
      secondaryaxis: '2',
      combotypes: 'column,line',
      combosplit: '1',
    })
    expect(extraCmds.find(c => c.type === 'diagram')?.props?.background).toBe('#0B1120')
  })

  it('校验 table col_widths 同步 width、越界拦截与 connector 自引用拦截', () => {
    const tableCmds = compilePptSlidesToBatch([{
      elements: [{
        type: 'table',
        rows: [['A', 'B'], ['1', '2']],
        x: '2cm',
        width: '24cm',
        col_widths: ['3cm', '5cm'],
      }],
    }])
    expect(tableCmds.find(c => c.type === 'table')?.props).toMatchObject({
      width: '8cm',
      colWidths: '3cm,5cm',
    })

    // col_widths 超出画布宽
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'table',
        rows: [['A', 'B'], ['1', '2']],
        col_widths: ['20cm', '25cm'],
      }],
    }])).toThrow(/超出 16:9 画布宽度/)

    // x + col_widths 超出画布宽
    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'table',
        rows: [['A', 'B'], ['1', '2']],
        x: '30cm',
        col_widths: ['3cm', '3cm'],
      }],
    }])).toThrow(/超出 16:9 画布宽度/)

    // connector 自引用（通过 name）
    expect(() => compilePptSlidesToBatch([{
      elements: [
        { type: 'shape', name: 'BoxA', geometry: 'rect', x: '1cm', y: '1cm', width: '3cm', height: '2cm' },
        { type: 'connector', from: 'BoxA', to: 'BoxA' },
      ],
    }])).toThrow(/自引用/)
  })

  it('formatPptAnnotatedTree 与 formatPptOutlineFromTree 保留 name/table/chart 并支持无占位符标题回退', () => {
    const tree = [
      '/slide[1] (slide) layout=Blank',
      '/slide[1]/shape[@id=100] (textbox) "季度复盘" name=TitleBox size=36pt font=PingFang SC',
      '/slide[1]/shape[@id=101] (textbox) "正文说明" name=BodyBox size=16pt',
      '/slide[1]/table[@id=102] (table) name=Table 1 id=102 rows=3 cols=2 colWidths=4cm,6cm',
      '/slide[1]/shape[@id=104] (textbox) "副标题" name=TextBox 2 size=18pt',
      '/slide[1]/chart[@id=103] (chart) name=RevChart chartType=column title=季度 营收 categories=Q1,Q2 series1=S1:10,20',
      '/slide[2] (slide) layout=Blank',
      '/slide[2]/shape[@id=200] (textbox) "第二页标题" size=32pt',
    ].join('\n')

    const annotated = formatPptAnnotatedTree(tree, { start: 1, end: 1 })
    expect(annotated).toContain('name=TitleBox')
    expect(annotated).toContain('name="Table 1"')
    expect(annotated).toContain('name="TextBox 2"')
    expect(annotated).toContain('title=季度 营收')
    expect(annotated).toContain('3x2')
    expect(annotated).toContain('/slide[1]/table[@id=102]/tr[1..3]/tc[1..2]')
    expect(annotated).toContain('type=column')
    expect(annotated).toContain('series1=S1:10,20')
    expect(annotated).not.toContain('第二页标题')

    const outline = formatPptOutlineFromTree(tree, { start: 1, end: 2 })
    expect(outline).toContain('Slide 1: "季度复盘"')
    expect(outline).toContain('Slide 2: "第二页标题"')
    const outlineLimited = formatPptOutlineFromTree(tree, { maxLines: 1 })
    expect(outlineLimited).toContain('Slide 1: "季度复盘"')
    expect(outlineLimited).toContain('已按 max_lines=1 截断')
    expect(outlineLimited).toContain('可调大 max_lines')
  })

  it('校验无单位裸数字拦截、margin=0/px 放行、doughnut3d 与 stock 系列数拦截', () => {
    expect(() => compilePptSlidesToBatch([{
      elements: [{ type: 'shape', x: '2', y: '1cm', width: '5cm', height: '2cm' }],
    }])).toThrow(/缺少单位/)

    expect(() => compilePptSlidesToBatch([{
      elements: [{ type: 'shape', x: '1cm', y: '1cm', width: '5', height: '2cm' }],
    }])).toThrow(/缺少单位/)

    expect(() => compilePptSlidesToBatch([{
      elements: [{ type: 'table', rows: [['A', 'B']], col_widths: ['5', '5'] }],
    }])).toThrow(/缺少单位/)

    expect(() => compilePptSlidesToBatch([{
      elements: [{ type: 'shape', x: '10px', y: '10px', width: '100px', height: '40px', margin: '0' }],
    }])).not.toThrow()

    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'doughnut3d',
        categories: ['A', 'B'],
        series: [{ name: 'S1', values: [1, 2] }],
      }],
    }])).toThrow(/3D 圆环图/)

    expect(() => compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'stock',
        categories: ['D1', 'D2'],
        series: [
          { name: 'S1', values: [10, 11] },
          { name: 'S2', values: [9, 10] },
        ],
      }],
    }])).toThrow(/3 或 4 个系列/)
  })

  it('formatPptOutlineFromTree 指标卡页回退优先选非纯数字标题而非 56pt KPI 数字', () => {
    const kpiTree = [
      '/slide[1] (slide) layout=Blank',
      '/slide[1]/shape[@id=1] (shape) "关键指标" isTitle=false y=1.2cm size=34pt bold=true',
      '/slide[1]/shape[@id=2] (shape) "已上线智能体" isTitle=false y=5.2cm size=16pt',
      '/slide[1]/shape[@id=3] (shape) "42" isTitle=false y=6.4cm size=56pt bold=true',
      '/slide[1]/shape[@id=4] (shape) "21 倍" isTitle=false y=6.4cm size=56pt bold=true',
      '/slide[2] (slide) layout=Blank',
      '/slide[2]/shape[@id=5] (shape) "100%" isTitle=false y=5cm size=48pt',
    ].join('\n')

    const outline = formatPptOutlineFromTree(kpiTree)
    expect(outline).toContain('Slide 1: "关键指标"')
    expect(outline).toContain('Slide 2: "100%"')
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
  }, 15_000)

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

  it('clone_slide after/before 按精确位置插入、set_shape 转发 line/line_width、table a:ext cx 与 col_widths 同步', async () => {
    const cli = OfficeCli.create()
    const filePath = makeTempPptx('ppt-fixes-e2e')

    await cli.createBlank(filePath, { force: true })
    await cli.batch(filePath, compilePptSlidesToBatch([
      { elements: [{ type: 'shape', text: 'SlideOne', x: '1cm', y: '1cm', width: '10cm', height: '2cm' }] },
      { elements: [{ type: 'shape', text: 'SlideTwo', x: '1cm', y: '1cm', width: '10cm', height: '2cm' }, {
        type: 'table',
        rows: [['H1', 'H2'], ['V1', 'V2']],
        x: '1cm',
        y: '4cm',
        width: '24cm',
        col_widths: ['3cm', '5cm'],
      }] },
      { elements: [{ type: 'shape', text: 'SlideThree', x: '1cm', y: '1cm', width: '10cm', height: '2cm' }] },
    ]))

    await applyPptEditOperations(cli, filePath, [
      { op: 'clone_slide', from: '/slide[1]', after: 2 },
      { op: 'set_shape', path: '/slide[3]/shape[1]', text: 'ClonedAfterTwo', line: '#DC2626', line_width: '2pt' },
      { op: 'clone_slide', from: '/slide[4]', before: 2 },
      { op: 'set_shape', path: '/slide[2]/shape[1]', text: 'ClonedBeforeTwo' },
    ])

    const text = await cli.view(filePath, 'text')
    const i1 = text.indexOf('SlideOne')
    const iBefore = text.indexOf('ClonedBeforeTwo')
    const i2 = text.indexOf('SlideTwo')
    const iAfter = text.indexOf('ClonedAfterTwo')
    const i3 = text.indexOf('SlideThree')
    expect(i1).toBeLessThan(iBefore)
    expect(iBefore).toBeLessThan(i2)
    expect(i2).toBeLessThan(iAfter)
    expect(iAfter).toBeLessThan(i3)

    // 按内容定位 XML 文件（OOXML 部件文件名按创建顺序编号，而非 sldIdLst 播放顺序）
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath))
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .map(n => zip.files[n].async('string'))
    )
    const tableSlideXml = slideXmls.find(x => x.includes('H1'))
    expect(tableSlideXml).toBeTruthy()
    expect(tableSlideXml).toContain('cx="2880000"')

    // 校验 set_shape line/lineWidth 已落盘到克隆页
    const styledSlideXml = slideXmls.find(x => x.includes('ClonedAfterTwo'))
    expect(styledSlideXml).toBeTruthy()
    expect(styledSlideXml!.toUpperCase()).toContain('DC2626')
  })

  it('combo_split=2 将前两个系列放入主绘图区（barChart），第 3 个放入次绘图区（lineChart）', async () => {
    const cli = OfficeCli.create()
    const filePath = makeTempPptx('ppt-combo-split')

    await cli.createBlank(filePath, { force: true })
    await cli.batch(filePath, compilePptSlidesToBatch([{
      elements: [{
        type: 'chart',
        chart_type: 'combo',
        categories: ['Q1', 'Q2', 'Q3'],
        series: [
          { name: 'S1', values: [10, 20, 30] },
          { name: 'S2', values: [15, 25, 35] },
          { name: 'S3', values: [5, 10, 15] },
        ],
        combo_split: 2,
        x: '1cm',
        y: '1cm',
        width: '18cm',
        height: '10cm',
      }],
    }]))

    const zip = await JSZip.loadAsync(fs.readFileSync(filePath))
    const chartEntry = Object.keys(zip.files).find(n => n.includes('chart') && n.endsWith('.xml'))
    expect(chartEntry).toBeTruthy()
    const chartXml = await zip.files[chartEntry!].async('string')
    const barBlock = chartXml.match(/<c:barChart>[\s\S]*?<\/c:barChart>/)?.[0] ?? ''
    const lineBlock = chartXml.match(/<c:lineChart>[\s\S]*?<\/c:lineChart>/)?.[0] ?? ''
    expect(barBlock).toContain('S1')
    expect(barBlock).toContain('S2')
    expect(barBlock).not.toContain('S3')
    expect(lineBlock).toContain('S3')
  })

  it('clone_slide after/before 越界报错，delete 删除连接端点时提示悬空连接线', async () => {
    const cli = OfficeCli.create()
    const filePath = makeTempPptx('ppt-round2-ops')

    await cli.createBlank(filePath, { force: true })
    await cli.batch(filePath, compilePptSlidesToBatch([{
      elements: [
        { type: 'shape', name: 'A', geometry: 'roundRect', text: '起点', x: '2cm', y: '4cm', width: '4cm', height: '2cm' },
        { type: 'shape', name: 'B', geometry: 'roundRect', text: '终点', x: '10cm', y: '4cm', width: '4cm', height: '2cm' },
        { type: 'connector', from: 'A', to: 'B' },
      ],
    }]))

    await expect(
      applyPptEditOperations(cli, filePath, [{ op: 'clone_slide', from: 1, after: 9 }])
    ).rejects.toThrow(/超出页码范围/)

    await expect(
      applyPptEditOperations(cli, filePath, [{ op: 'clone_slide', from: 1, before: 5 }])
    ).rejects.toThrow(/超出页码范围/)

    const tree = await cli.getTree(filePath, '/slide[1]', 1)
    const idMatch = tree.match(/\/slide\[1\]\/shape\[@id=(\d+)\][^\n]*"终点"/)
    expect(idMatch).toBeTruthy()
    const summary = await applyPptEditOperations(cli, filePath, [
      { op: 'delete', path: `/slide[1]/shape[@id=${idMatch![1]}]` },
    ])
    expect(summary.details.some(d => d.includes('悬空'))).toBe(true)
  })
})
