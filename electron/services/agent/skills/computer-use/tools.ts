/**
 * 操作电脑（Computer Use）技能 — 工具定义与说明书
 *
 * 文案遵循 agent-prompt-writing：客观中性描述能力、接口契约与环境限制。
 */
import type { ToolDefinitionWithMeta } from '../../tools'

const readOnlyMeta = {
  parallelizable: true,
  phase: 'idle' as const,
}

const intentProp = {
  intent: {
    type: 'string',
    description: '本次操作的简短意图说明（4–12 字，如「点击更新日志」「放大导航栏」），直接展示在底部状态胶囊与聊天工具条中；连续操作时用此字段交代步骤，无需在正文重复说明',
  },
} as const

const followUpScreenshotProps = {
  ...intentProp,
  return_screenshot: {
    type: 'boolean',
    description: '动作成功后是否自动附带目标窗口最新截图（提供 pid 和 window_id 时默认 true）',
  },
  settle_ms: {
    type: 'number',
    description: '动作后等待界面稳定的毫秒数（默认 120，范围 0–3000）',
  },
  include_accessibility_tree: {
    type: 'boolean',
    description: '跟进截图时是否一并返回无障碍元素树（默认 false）',
  },
} as const

export const computerUseTools: ToolDefinitionWithMeta[] = [
  {
    type: 'function',
    function: {
      name: 'cua_list_windows',
      description: '列出当前桌面上的应用窗口，返回应用名、pid、window_id、标题和位置尺寸。可按应用名或 pid 过滤。',
      parameters: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '按应用名筛选（可选）' },
          pid: { type: 'number', description: '按进程 pid 筛选（可选）' },
          on_screen_only: { type: 'boolean', description: '仅列出当前可见窗口（默认 true）' },
          ...intentProp,
        },
      },
    },
    _meta: {
      ...readOnlyMeta,
      streamDisplay: { customRender: () => '列出桌面窗口' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_window_state',
      description: '获取指定窗口的截图与无障碍元素树（含可用于点击/输入的 element_token）。通过 pid 和 window_id 指定窗口；query 可按文字筛选元素。',
      parameters: {
        type: 'object',
        properties: {
          pid: { type: 'number', description: '目标窗口所属进程 pid' },
          window_id: { type: 'number', description: '目标窗口 window_id' },
          include_screenshot: { type: 'boolean', description: '是否返回窗口截图（默认 true）' },
          include_accessibility_tree: { type: 'boolean', description: '是否返回无障碍元素树（默认 true）' },
          query: { type: 'string', description: '按元素文字或角色筛选（可选）' },
          max_elements: { type: 'number', description: '最多返回元素数量（可选）' },
          max_image_dimension: { type: 'number', description: '截图长边最大像素（默认 1280）' },
          ...intentProp,
        },
        required: ['pid', 'window_id'],
      },
    },
    _meta: {
      ...readOnlyMeta,
      streamDisplay: { customRender: () => '读取窗口画面与元素' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_desktop_state',
      description: '截取整屏桌面画面并列出顶层窗口概览，适用于定位未知窗口或跨应用弹窗。',
      parameters: {
        type: 'object',
        properties: {
          max_image_dimension: { type: 'number', description: '截图长边最大像素（默认 1280）' },
          ...intentProp,
        },
      },
    },
    _meta: {
      ...readOnlyMeta,
      streamDisplay: { customRender: () => '截取桌面画面' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_zoom',
      description: '按指定窗口截图坐标裁切局部矩形区域（x1, y1, x2, y2）并返回该区域画面，用于看清密集控件或小号文字。返回图片保持放大图自身像素尺寸与 (0, 0) 原点，按该图坐标点击或输入时需传 from_zoom: true。',
      parameters: {
        type: 'object',
        properties: {
          pid: { type: 'number', description: '目标窗口所属进程 pid' },
          window_id: { type: 'number', description: '目标窗口 window_id' },
          x1: { type: 'number', description: '左上角 X 坐标（基于最近一次窗口截图的像素尺寸）' },
          y1: { type: 'number', description: '左上角 Y 坐标（基于最近一次窗口截图的像素尺寸）' },
          x2: { type: 'number', description: '右下角 X 坐标（基于最近一次窗口截图的像素尺寸）' },
          y2: { type: 'number', description: '右下角 Y 坐标（基于最近一次窗口截图的像素尺寸）' },
          ...intentProp,
        },
        required: ['pid', 'window_id', 'x1', 'y1', 'x2', 'y2'],
      },
    },
    _meta: {
      ...readOnlyMeta,
      streamDisplay: { customRender: () => '局部放大截图' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_click',
      description: '在桌面或指定窗口上点击。支持 element_token（来自 cua_window_state）或坐标 (x, y)。',
      parameters: {
        type: 'object',
        properties: {
          click_type: { type: 'string', enum: ['single', 'double', 'right'], description: '点击类型：single（默认）、double、right' },
          scope: { type: 'string', enum: ['window', 'desktop'], description: '坐标作用域：window（默认，窗口内截图坐标，需提供 pid/window_id 或 element_token）或 desktop（整屏截图坐标，基于最近一次 cua_desktop_state，不传 pid/window_id；仅 Windows/Linux 可用，macOS 禁止 desktop 作用域）' },
          pid: { type: 'number', description: '目标窗口 pid（scope 为 window 时提供；scope 为 desktop 时省略）' },
          window_id: { type: 'number', description: '目标窗口 window_id（scope 为 window 时提供；scope 为 desktop 时省略）' },
          element_token: { type: 'string', description: '无障碍元素 token（优先使用）' },
          x: { type: 'number', description: 'X 像素坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高；from_zoom 为 true 时基于最近一次 cua_zoom 放大图自身宽高；未提供 element_token 时使用）' },
          y: { type: 'number', description: 'Y 像素坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高；from_zoom 为 true 时基于最近一次 cua_zoom 放大图自身宽高；未提供 element_token 时使用）' },
          from_zoom: { type: 'boolean', description: '坐标 (x, y) 来自最近一次 cua_zoom 放大图时传 true，执行器会换算回窗口坐标' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递方式（可选；macOS 下指针操作固定走 background 不移动真实鼠标，传 foreground 也会按 background 执行；Windows 走 foreground）' },
          ...followUpScreenshotProps,
        },
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '点击桌面元素' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_type_text',
      description: '向指定元素或坐标位置输入文本。长段中文或需要直接替换输入框内容时，也可使用 cua_set_value 或剪贴板粘贴。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要输入的文本' },
          pid: { type: 'number', description: '目标窗口 pid（可选）' },
          window_id: { type: 'number', description: '目标窗口 window_id（可选）' },
          element_token: { type: 'string', description: '目标输入框的 element_token（可选）' },
          x: { type: 'number', description: 'X 像素坐标（默认基于最近一次窗口截图的宽高；from_zoom 为 true 时基于最近一次 cua_zoom 放大图自身宽高；可选）' },
          y: { type: 'number', description: 'Y 像素坐标（默认基于最近一次窗口截图的宽高；from_zoom 为 true 时基于最近一次 cua_zoom 放大图自身宽高；可选）' },
          from_zoom: { type: 'boolean', description: '坐标 (x, y) 来自最近一次 cua_zoom 放大图时传 true，执行器会换算回窗口坐标' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递方式（可选；macOS 下带坐标输入固定走 background 不移动真实鼠标；无坐标纯键盘输入在提供 window_id 时默认走 foreground（不移动物理鼠标），未提供 window_id 时优先 background 并按需降级 foreground）' },
          ...followUpScreenshotProps,
        },
        required: ['text'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '输入文本' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_set_value',
      description: '通过系统无障碍接口直接设置输入框的值（无需模拟逐字按键，适合中文与长文本替换）。部分非原生或自绘套件（如 Microsoft Office）及 WebKit 网页输入框可能不接受无障碍写值（回执提示未获焦点或 unproven），此时需改用坐标点击配合 cua_type_text 或剪贴板粘贴。',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string', description: '要写入的值' },
          pid: { type: 'number', description: '目标窗口 pid（可选）' },
          window_id: { type: 'number', description: '目标窗口 window_id（可选）' },
          element_token: { type: 'string', description: '目标输入框的 element_token' },
          ...followUpScreenshotProps,
        },
        required: ['value', 'element_token'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '设置输入框内容' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_press_key',
      description: '按下单个按键或组合快捷键。单键传 key（如 Return、Escape、Tab）；组合键传 keys（如 ["cmd", "v"] 或 ["ctrl", "c"]）。',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: '单个按键名（如 Return、Escape、Tab、Backspace）' },
          keys: { type: 'array', items: { type: 'string' }, description: '组合键列表（如 ["cmd", "c"]）' },
          pid: { type: 'number', description: '目标窗口 pid（可选）' },
          window_id: { type: 'number', description: '目标窗口 window_id（可选）' },
          element_token: { type: 'string', description: '目标元素 token（可选）' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递方式（可选；macOS 下提供 window_id 的纯键盘操作默认走 foreground（不移动物理鼠标），未提供 window_id 时优先 background 并按需降级 foreground）' },
          ...followUpScreenshotProps,
        },
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '发送按键' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_scroll',
      description: '在指定窗口、元素或坐标处滚动。macOS 下优先走窗口后台滚轮，不支持后台滚轮时自动改走纯键盘前台滚动，全程不移动真实鼠标。',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: '滚动方向' },
          amount: { type: 'number', description: '滚动幅度：滚轮格数或按键重复次数（整数 1–50，默认 3；内嵌网页或长列表可使用更大数值）' },
          by: { type: 'string', enum: ['line', 'page'], description: '无目标按键滚动粒度：line（方向键，默认）或 page（翻页键）' },
          scope: { type: 'string', enum: ['window', 'desktop'], description: '坐标作用域：window（默认）或 desktop（整屏截图坐标，仅 Windows/Linux 可用，macOS 禁止）' },
          pid: { type: 'number', description: '目标窗口 pid（scope 为 window 时提供；scope 为 desktop 时省略）' },
          window_id: { type: 'number', description: '目标窗口 window_id（scope 为 window 时提供；scope 为 desktop 时省略）' },
          element_token: { type: 'string', description: '目标元素 token（可选）' },
          x: { type: 'number', description: '像素 X 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高；可选）' },
          y: { type: 'number', description: '像素 Y 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高；可选）' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递方式（可选；macOS 下滚动不走前台指针，优先窗口后台滚轮并自动以纯键盘滚动兜底；Windows 走 foreground）' },
          ...followUpScreenshotProps,
        },
        required: ['direction'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '滚动窗口' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_drag',
      description: '从起点坐标 (from_x, from_y) 拖拽到终点坐标 (to_x, to_y)。',
      parameters: {
        type: 'object',
        properties: {
          from_x: { type: 'number', description: '起点像素 X 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高）' },
          from_y: { type: 'number', description: '起点像素 Y 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高）' },
          to_x: { type: 'number', description: '终点像素 X 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高）' },
          to_y: { type: 'number', description: '终点像素 Y 坐标（scope 为 window 时基于最近一次窗口截图宽高；scope 为 desktop 时基于最近一次 cua_desktop_state 整屏截图宽高）' },
          scope: { type: 'string', enum: ['window', 'desktop'], description: '坐标作用域：window（默认）或 desktop（整屏截图坐标，仅 Windows/Linux 可用，macOS 禁止）' },
          pid: { type: 'number', description: '目标窗口 pid（scope 为 window 时提供；scope 为 desktop 时省略）' },
          window_id: { type: 'number', description: '目标窗口 window_id（scope 为 window 时提供；scope 为 desktop 时省略）' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '投递方式（可选；macOS 下拖拽固定走 background 不移动真实鼠标，需同时提供 pid 与 window_id；Windows 走 foreground）' },
          ...followUpScreenshotProps,
        },
        required: ['from_x', 'from_y', 'to_x', 'to_y'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '拖拽桌面元素' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_batch',
      description:
        '按顺序连续执行 1–10 个轻量桌面动作（点击、输入、按键、滚动、拖拽、等待），整批共享一次窗口置前，仅在末尾做一次等待、跟进截图与窗口变化比对。任一步失败或用户急停时立即停止并报告已完成步数。',
      parameters: {
        type: 'object',
        properties: {
          pid: { type: 'number', description: '整批默认目标窗口所属进程 pid（单步可覆盖；可选）' },
          window_id: { type: 'number', description: '整批默认目标窗口 window_id（单步可覆盖；可选）' },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            description: '有序动作列表（1–10 步）',
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['click', 'double_click', 'right_click', 'type_text', 'press_key', 'scroll', 'drag', 'sleep'],
                  description: '单步动作类型',
                },
                scope: { type: 'string', enum: ['window', 'desktop'], description: '坐标作用域（click/double_click/right_click/scroll/drag 可选；仅 Windows/Linux 支持 desktop）' },
                pid: { type: 'number', description: '覆盖本步目标窗口 pid（可选）' },
                window_id: { type: 'number', description: '覆盖本步目标窗口 window_id（可选）' },
                element_token: { type: 'string', description: '无障碍元素 token（click/double_click/right_click/type_text/press_key/scroll 可选）' },
                x: { type: 'number', description: '像素 X 坐标（click/double_click/right_click/type_text/scroll 可选）' },
                y: { type: 'number', description: '像素 Y 坐标（click/double_click/right_click/type_text/scroll 可选）' },
                from_x: { type: 'number', description: 'drag 起点像素 X 坐标' },
                from_y: { type: 'number', description: 'drag 起点像素 Y 坐标' },
                to_x: { type: 'number', description: 'drag 终点像素 X 坐标' },
                to_y: { type: 'number', description: 'drag 终点像素 Y 坐标' },
                from_zoom: { type: 'boolean', description: '坐标来自最近一次 cua_zoom 放大图时传 true（可选）' },
                text: { type: 'string', description: 'type_text 要输入的文本' },
                key: { type: 'string', description: 'press_key 单个按键名（如 Return、Tab、Escape）' },
                keys: { type: 'array', items: { type: 'string' }, description: 'press_key 组合键列表（如 ["cmd", "v"]）' },
                direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll 滚动方向' },
                amount: { type: 'number', description: 'scroll 滚动幅度（整数 1–50，默认 3）' },
                by: { type: 'string', enum: ['line', 'page'], description: 'scroll 按键滚动粒度：line（默认）或 page' },
                ms: { type: 'number', description: 'sleep 等待毫秒数（0–2000）' },
                delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: '本步投递方式（可选）' },
              },
              required: ['action'],
            },
          },
          ...followUpScreenshotProps,
        },
        required: ['steps'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '连续执行桌面动作' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_window_action',
      description: '对应用或窗口执行动作：launch（启动应用）、bring_to_front（将窗口置前）、invoke_menu（触发菜单项路径）、verify_state（等待窗口满足期望状态）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['launch', 'bring_to_front', 'invoke_menu', 'verify_state'], description: '动作类型' },
          name: { type: 'string', description: 'launch 时的应用名（Windows 商店/内置应用可传显示名如 Calculator，传 .exe 短名时会自动追踪托管窗口；可选）' },
          bundle_id: { type: 'string', description: 'launch 时的 macOS bundle_id 或 Windows AUMID（可选）' },
          pid: { type: 'number', description: '目标进程 pid' },
          window_id: { type: 'number', description: '目标窗口 window_id' },
          path: {
            type: 'array',
            items: { type: 'string' },
            description: 'invoke_menu 时的顶部系统菜单栏完整命令路径，需精确匹配原生菜单标题并精确到最终菜单项，如 ["File", "Save"]（1–16 级；Windows 上部分菜单项含制表符快捷键后缀且菜单展开时可能触发同名歧义；仅传顶层菜单名不会展开下拉列表，窗口内自绘工具栏/Ribbon 选项卡不走此接口）',
          },
          expect: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            description: 'verify_state 时的期望断言数组（1–8 项，逻辑 AND 组合）。每项为 { window: { exists?, bounds? } } 或 { element: { selector: { role?, label_contains? }, exists?, enabled?, selected?, value_equals? } }（不支持按窗口标题匹配，element.exists 不可为 false）',
            items: {
              type: 'object',
              properties: {
                window: {
                  type: 'object',
                  properties: {
                    exists: { type: 'boolean', description: '窗口是否存在' },
                    bounds: {
                      type: 'object',
                      properties: {
                        x: { type: 'number' },
                        y: { type: 'number' },
                        width: { type: 'number' },
                        height: { type: 'number' },
                        tolerance_px: { type: 'number', description: '位置与尺寸容差像素（0–100）' },
                      },
                      required: ['x', 'y', 'width', 'height'],
                    },
                  },
                },
                element: {
                  type: 'object',
                  properties: {
                    selector: {
                      type: 'object',
                      properties: {
                        role: { type: 'string', description: '元素无障碍角色' },
                        label_contains: { type: 'string', description: '元素标签包含的子串' },
                      },
                    },
                    exists: { type: 'boolean', description: '是否存在匹配元素（仅支持 true）' },
                    enabled: { type: 'boolean', description: '是否启用' },
                    selected: { type: 'boolean', description: '是否选中' },
                    value_equals: { type: 'string', description: '元素当前值精确匹配' },
                  },
                  required: ['selector'],
                },
              },
            },
          },
          timeout_ms: { type: 'number', description: 'verify_state 超时毫秒数（默认 5000，范围 0–10000，0 表示单次采样）' },
          delivery_mode: { type: 'string', enum: ['background', 'foreground'], description: 'invoke_menu 时的投递方式（可选）' },
          ...followUpScreenshotProps,
        },
        required: ['action'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '执行窗口动作' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_clipboard',
      description: '读取或写入系统剪贴板文本。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write'], description: 'read 读取剪贴板，write 写入文本' },
          text: { type: 'string', description: 'write 时要写入的文本' },
          ...intentProp,
        },
        required: ['action'],
      },
    },
    _meta: {
      streamDisplay: { customRender: () => '读写剪贴板' },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cua_annotate',
      description:
        '在全屏透明穿透浮层上绘制屏幕指路标注（画圈、框选、箭头、文字气泡）或清除标注。不抢占窗口焦点，不操作键鼠，且在系统截屏时自动排除。默认停留 8 秒后淡出，用户按 Esc 可立即清除。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['show', 'clear'],
            description: 'show 显示标注（默认），clear 立即清除当前标注',
          },
          items: {
            type: 'array',
            description: '要绘制的标注列表（action 为 show 时必填）',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['circle', 'rect', 'arrow', 'label'],
                  description: '标注类型：circle（圆圈）、rect（矩形框）、arrow（箭头）、label（文字气泡）',
                },
                x: { type: 'number', description: '屏幕 X 坐标（circle/rect/label 使用）' },
                y: { type: 'number', description: '屏幕 Y 坐标（circle/rect/label 使用）' },
                radius: { type: 'number', description: 'circle 半径像素（默认 28）' },
                width: { type: 'number', description: 'rect 宽度像素' },
                height: { type: 'number', description: 'rect 高度像素' },
                from_x: { type: 'number', description: 'arrow 起点 X 坐标' },
                from_y: { type: 'number', description: 'arrow 起点 Y 坐标' },
                to_x: { type: 'number', description: 'arrow 终点 X 坐标' },
                to_y: { type: 'number', description: 'arrow 终点 Y 坐标' },
                label: { type: 'string', description: '附在 circle/rect/arrow 旁的简短文字说明（可选）' },
                text: { type: 'string', description: 'label 类型的气泡文字内容' },
                color: {
                  type: 'string',
                  enum: ['accent', 'blue', 'green'],
                  description: '高亮色（默认 accent 珊瑚橙）',
                },
              },
              required: ['type'],
            },
          },
          duration_ms: {
            type: 'number',
            description: '自动淡出前的停留毫秒数（默认 8000，范围 1000–30000）',
          },
          origin_x: {
            type: 'number',
            description: '可选基准 X 偏移（传入窗口左上角 X 后，items 可使用窗口内相对坐标）',
          },
          origin_y: {
            type: 'number',
            description: '可选基准 Y 偏移（传入窗口左上角 Y 后，items 可使用窗口内相对坐标）',
          },
          banner: {
            type: 'string',
            description: '屏幕底部字幕条提示文案（可选，默认「旗鱼指路 · 按 Esc 清除」）',
          },
          ...intentProp,
        },
      },
    },
    _meta: {
      ...readOnlyMeta,
      streamDisplay: { customRender: () => '绘制屏幕指路标注' },
    },
  },
]

export const computerUseSkillContent = `# 操作电脑（Computer Use）

通过本机桌面截图与系统无障碍接口查看并操作图形界面应用，适用于没有命令行、API、MCP 或浏览器入口的桌面软件。

## 环境与机制

- **连续操作与输出约定（替代全局的「调用工具前简要说明意图」）**：连续调用桌面工具推进操作时，直接发出工具调用并将本步意图填入 \`intent\` 参数（会同步展示在底部状态胶囊与聊天工具条中），正文保持为空，不复述截图画面、点击坐标或下一步计划；仅在最终汇报结果、遇阻需调整路线或需要用户确认时输出正文。
- **窗口置前与输入投递**：首次对目标窗口执行桌面交互（或切换目标窗口、启动应用）时，执行器会自动将目标窗口置前保持可见，整轮结束后如曾切窗会自动拉回旗鱼窗口。macOS 下所有指针类操作（点击、拖拽、滚动、带坐标输入）严格禁止走 \`foreground\` 物理指针通道，固定走窗口后台投递（配合独立虚拟光标）且不自动降级到前台指针，同时拦截缺少 \`pid\`/\`window_id\`（且无 \`element_token\`）或 \`scope: "desktop"\` 的指针调用；滚动在后台滚轮不可用时自动切到纯键盘前台滚动。纯键盘操作（无坐标 \`cua_press_key\` / \`cua_type_text\`）与纯无障碍操作（\`invoke_menu\` / \`set_value\`）不移动物理鼠标；窗口交互与读取需要 \`pid\`，仅传 \`window_id\` 时执行器会从已列出的窗口缓存补齐。macOS 下提供 \`window_id\` 的纯键盘操作默认直接走 \`foreground\`（可直达系统 XPC 面板与 Electron 窗口），未提供 \`window_id\` 的纯键盘与纯无障碍操作优先 \`background\` 并按需降级 \`foreground\`。
- **元素定位与坐标定位**：\`cua_window_state\` 返回的无障碍元素带有 \`element_token\`，不依赖视觉估点，在界面微调、高分屏或窄小标签场景下比像素坐标更稳定。部分跨平台或自绘桌面套件（如 Microsoft Office）虽暴露无障碍树，但可能不响应 \`element_token\` 点击聚焦或 \`cua_set_value\` 写值，遇到未获焦点或 \`unproven\` 回执时需改用像素坐标点击配合 \`cua_type_text\` 或剪贴板粘贴。像素坐标 \`(x, y)\` 默认以目标窗口最近一次截图的像素宽高为基准（非屏幕绝对坐标、窗口逻辑尺寸或 0–1000 归一化坐标），截图回执会标注截图像素宽高、原尺寸与缩放比；点击回执中附带的 \`screen-point\` 为系统屏幕绝对坐标，仅作参考，与工具入参属不同坐标系；页面跳转或布局变化后旧截图坐标会失效。Windows/Linux 下支持传 \`scope: "desktop"\`（省略 \`pid\`/\`window_id\`）按最近一次 \`cua_desktop_state\` 整屏截图像素坐标点击、滚动或拖拽（macOS 禁止 \`scope: "desktop"\`）。返回的窗口截图、桌面截图与 \`cua_zoom\` 局部放大图均保持原始像素尺寸与 \`(0, 0)\` 原点、无额外边距或遮挡；\`cua_zoom\` 放大图坐标对应放大图自身像素宽高，按放大图位置调用 \`cua_click\` 或 \`cua_type_text\` 时需传 \`from_zoom: true\` 由执行器换算回窗口坐标。
- **透明浮层指路与护栏**：\`cua_annotate\` 可在全屏透明穿透浮层上画圈、框选、画箭头或放文字气泡，不操作键鼠、不抢焦点，且在截屏时自动排除（不会出现在后续截图中）；默认停留 8 秒自动淡出，按 \`Esc\` 可立即清除。执行桌面交互动作时，底部状态胶囊会实时播报当前步骤并高亮坐标目标，用户连按两次 \`Esc\` 可立即中止当前操作。
- **动作后自动附带截图**：调用点击、输入、按键、滚动、拖拽、批量动作或置前/触发菜单并传入 \`pid\` 与 \`window_id\` 时，动作完成后默认等待 120ms 并自动附带目标窗口最新截图（长边默认 1280，返回文本标明截图宽高，默认不拉元素树），无需额外再调 \`cua_window_state\`；\`cua_click\`（或 \`cua_batch\` 最后一步为点击）使用整窗像素坐标 \`(x, y)\`（非 \`from_zoom\`）时，跟进截图会在落点处叠加中心留空的红色细十字准星与坐标标签。网页跳转或重页面加载耗时较长时，默认 120ms 可能截到未渲染完的画面，可通过 \`settle_ms\`（0–3000ms）延长等待，也可传 \`return_screenshot: false\` 关闭或 \`include_accessibility_tree: true\` 一并返回元素树。
- **连续动作批量执行**：\`cua_batch\` 可在单次调用内按顺序执行 1–10 个轻量动作（\`click\` / \`double_click\` / \`right_click\` / \`type_text\` / \`press_key\` / \`scroll\` / \`drag\` / \`sleep\`），共享一次窗口置前并在末尾只做一次等待、跟进截图与窗口变化比对；单步失败或用户双击 \`Esc\` 急停时立即中止并汇报已完成步数。每步之间不单独截图，适用于步骤确定且无需中途看图决策的连续操作；依赖上一步界面反馈的步骤需分步调用。
- **新窗口与焦点切换**：点击、按键或触发菜单可能打开独立窗口、激活同应用的其他窗口或切换到外部应用；跟进截图默认先截取原目标窗口。工具会在操作前后比对可见窗口列表，发现新出现或被置前的窗口时在回执中标出其 \`pid\` 与 \`window_id\`；若变化窗口与原目标同属一个应用（相同 \`pid\`）且已取得原窗口跟进截图，工具会在原窗口截图后追加一张该窗口的截图（不含无障碍树），并在回执中分别标明图 1 与图 2 对应的 \`window_id\`；跨应用窗口仅作文字提示，不自动补拍。若弹窗异步冷启动耗时超过当前 \`settle_ms\`，本次回执可能尚未包含该窗口，可通过 \`cua_list_windows\` 获取最新窗口列表。
- **内嵌网页与自绘控件特性**：桌面客户端内嵌网页（如 Electron / WebView 业务系统）的菜单、弹窗与下拉框常不暴露无障碍 \`element_token\`；部分原生或自绘右键菜单也不进入目标窗口无障碍树，且不作为独立窗口出现在 \`cua_list_windows\` 中（Windows/Linux 下可用 \`cua_desktop_state\` 查看整屏位置后通过 \`scope: "desktop"\` 点击，或改用键盘方向键与快捷键操作）。带二级悬停子菜单的窄侧栏在鼠标停到文字项上时会弹出浮层并可能截走滚轮事件，靠近滚动条或空白侧滚动、加大 \`amount\`、拖拽滚动条滑块或点击轨道可避开悬停拦截；合成滚轮与键盘滚动走不同事件通道，部分页面或组件会拦截滚轮或 \`PageDown\` 但响应浏览器内核级键盘滚动（翻页：\`Space\` / \`PageDown\`，macOS 还可走 \`["option", "Down"]\` / \`["option", "Up"]\`；页底/页顶：macOS \`["cmd", "Down"]\` / \`["cmd", "Up"]\`，Windows \`["ctrl", "End"]\` / \`["ctrl", "Home"]\`），新打开标签页或未聚焦正文时键盘滚动需先点击正文空白处取焦点；\`cua_scroll\` 附带跟进截图时，工具会自动比对前后画面并在几乎无变化时给出提示。弹窗表单内通过 \`Tab\` / \`Shift+Tab\`、方向键与回车流转焦点不依赖像素落点；部分搜索型下拉框初始候选项为空，聚焦后输入关键词才会加载列表。
- **macOS 系统打开/保存面板**：\`NSSavePanel\` / \`NSOpenPanel\` 运行在独立系统进程中，发往宿主应用 \`pid\` 的坐标点击与滚动不会生效；面板内控件可通过 \`element_token\`（\`cua_set_value\` 填写文件名或路径、\`cua_click\` 点击保存或取消）配合 \`cua_press_key\`（如 \`["cmd", "shift", "g"]\` 打开「前往文件夹」、\`Return\` 确认）操作，若需直接定位面板独立窗口，可调用无过滤的 \`cua_list_windows\` 获取面板自身的 \`pid\` 与 \`window_id\`。
- **自绘入口替代路径**：欢迎页、模板卡片等自绘入口可能不响应后台坐标点击，可通过快捷键（如 \`["cmd", "n"]\`）或顶部系统菜单 \`cua_window_action(invoke_menu)\` 进入目标界面。
- **截图上下文窗口**：单轮对话内工具返回的截图按批保留最近 3–8 张（不超过 8 张时不做裁剪以保持上下文稳定，超过 8 张时一次性省略更早截图至保留最新 3 张）。
- **防截图限制**：开启了系统级防截图保护的应用（如新版微信设置 \`NSWindowSharingNone\`）无法被捕获窗口画面。
- **第三方反自动化风控**：微信、QQ、游戏、金融等客户端通常带有反外挂或反自动化检测机制，读取无障碍树或投递合成键鼠事件（包括后台投递）可能触发对方风控，导致验证、限制登录甚至封号；操作此类软件前应先告知用户风险并由用户决定是否继续。
- **外部副作用**：在第三方软件中点击发送、提交审批、删除或支付等按钮会产生真实外部后果，执行前可先向用户确认。
- **与其他能力的边界**：普通网页有「浏览器自动化」技能，本机文件与命令有文件和终端工具，速度更快且消耗更低；本技能面向桌面图形界面应用。
`
