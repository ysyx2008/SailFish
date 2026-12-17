/**
 * 首页旗鱼头像气泡的实用能力提示池（中英双语，按第一人称秘书口吻编写）。
 * 每条均基于 SailFish 已实现的真实功能，并附带 contextHint，便于用户点击气泡进「联络」时无缝接住上下文。
 */

export interface MascotTipEntry {
  text: string
  contextHint: string
  /** 可选：该能力引入的版本号（如 '11.17.0'）；用户升级到该版本后的 7 天内会优先介绍一次，之后自动并入常规池 */
  sinceVersion?: string
}

export const MASCOT_TIPS_ZH: readonly MascotTipEntry[] = [
  // 一、高频核心能力（原有 6 条）
  {
    text: '文件或文档直接拖进输入框就行，我帮你读和整理。',
    contextHint: '提示用户可以直接把文件或文档拖进输入框让旗鱼阅读和整理',
  },
  {
    text: '终端报错时，选中那段内容就能直接叫我帮你排查。',
    contextHint: '提示用户可以在终端里选中报错内容直接请旗鱼排查',
  },
  {
    text: '有重要的事顺口告诉我记下来，之后再聊我都记得。',
    contextHint: '提示用户可以随时让旗鱼记住重要事项，后续对话会延续记忆',
  },
  {
    text: '想长期盯某件事，可以让我建个关切在后台替你看着。',
    contextHint: '提示用户可以请旗鱼创建后台关切（定时巡检/监控）长期盯着某件事',
  },
  {
    text: '手头有一堆杂事的话，直接丢给我帮你拆成待办。',
    contextHint: '提示用户可以把零散事项直接发给旗鱼拆解并记入待办',
  },
  {
    text: '远程服务器要是出状况，也可以直接让我上去查日志。',
    contextHint: '提示用户可以请旗鱼通过 SSH 检查远程服务器日志和状态',
  },

  // 二、对话、输入与操控效率
  {
    text: '点输入框加号就能直接截图圈画，有问题拍给我看。',
    contextHint: '提示用户可以通过输入框加号菜单或快捷键截屏并标注，直接发给旗鱼分析',
  },
  {
    text: '截屏快捷键全局生效，在别的软件里按下也能直接截完送进输入框。',
    contextHint: '提示用户全局截屏快捷键（默认 CmdOrCtrl+Shift+X）在任意应用中均可呼出并投递到旗鱼输入框',
  },
  {
    text: '截屏时除了画红框和箭头，还能用马赛克把隐私信息遮住再发给我。',
    contextHint: '提示用户旗鱼内置截屏标注工具支持红框、箭头、画笔和可调粗细的马赛克打码',
  },
  {
    text: '需要截软件背后别的窗口时，加号菜单的截图里可以选「隐藏窗口截图」。',
    contextHint: '提示用户输入框加号菜单「截图」二级浮层提供「隐藏窗口截图」，方便截取主窗口背后的画面',
  },
  {
    text: '剪贴板里复制的图片直接粘贴进输入框就行，我能立刻看图分析。',
    contextHint: '提示用户可以直接在输入框粘贴剪贴板图片让旗鱼进行视觉识别与分析',
  },
  {
    text: '只拖文件进来不打字也行，发出去我就知道先帮你看看里面是什么。',
    contextHint: '提示用户输入框里只放文件或图片不附带文字也能直接发送给旗鱼处理',
  },
  {
    text: '发进对话里的文件胶囊右键能直接打开、看所在目录或另存为。',
    contextHint: '提示用户输入框和对话气泡中的文件胶囊支持双击打开及右键查看目录、复制路径和另存为',
  },
  {
    text: '刚才发错词不用重开对话，点一下自己发的气泡就能改完重发。',
    contextHint: '提示用户在任务对话中单击自己发出的消息气泡即可原地编辑并重新发送',
  },
  {
    text: '我干活跑着的时候你也能先补充一句，或者把下一件事排进队列等着。',
    contextHint: '提示用户在任务执行过程中可随时插话补充，或用排队快捷键把下一条指令排到结束后执行',
  },
  {
    text: '发现我哪步跑偏了随时点停止打断，改完要求接着往下做就行。',
    contextHint: '提示用户在任务运行中可随时停止打断，调整思路后在同一会话继续推进',
  },
  {
    text: '懒得打字时直接按语音说，我听完就能接着干活。',
    contextHint: '提示用户可以使用语音输入直接口述任务，无需手动打字',
  },
  {
    text: '语音输入既能装离线本地模型，也能直接配合系统自带的听写用。',
    contextHint: '提示用户语音输入支持安装本地语音识别模型，也可直接使用 macOS 听写或 Win+H',
  },
  {
    text: '点输入框左下角加号能随时挂技能，需要啥本事现装就行。',
    contextHint: '提示用户可以通过输入框加号菜单按需为当前对话挂载技能',
  },
  {
    text: '一场对话聊太长的话，发个 /compact 我帮你把前文浓缩一下。',
    contextHint: '提示用户可以发送 /compact（或 /压缩）压缩当前长对话上下文',
  },
  {
    text: '同一场对话里随时可以切换模型，前文上下文都会原样接着。',
    contextHint: '提示用户可在输入框底部随时切换不同 AI 模型，当前对话上下文不会丢失',
  },
  {
    text: '碰到硬骨头可以在模型菜单调高思考深度，简单活儿用快档就行。',
    contextHint: '提示用户可以在输入框模型选择器中按任务难度切换不同思考深度',
  },
  {
    text: '首页输入框写到一半切去别处也不怕丢，回来时草稿还在原位等你。',
    contextHint: '提示用户欢迎页输入框会自动暂存未发送的文字和图片草稿，返回首页自动恢复',
  },
  {
    text: '关掉对话标签页后记录不会丢，侧栏「最近对话」里随时能翻回来。',
    contextHint: '提示用户关闭任务标签页不会删除历史，所有会话均保存在侧栏「最近对话」中可随时恢复',
  },
  {
    text: '以前聊过的事找不着了？侧栏搜索框按回车能全文检索，还能置顶。',
    contextHint: '提示用户在侧栏对话搜索框按回车可全文搜索历史记录，重要对话支持置顶',
  },
  {
    text: '重要对话在侧栏右键可以改个顺口的名字，以后一眼就能翻到。',
    contextHint: '提示用户在侧栏最近对话列表右键可重命名或置顶会话',
  },
  {
    text: '点一下我头顶冒出的任何气泡，都能带着这句话直接进联络接着聊。',
    contextHint: '提示用户点击首页旗鱼头顶的任意对话气泡即可引用该句进入联络展开沟通',
  },
  {
    text: '在联络里聊着聊着想正式立项，顺口说声开个任务我就单开一页去办。',
    contextHint: '提示用户在联络中交代具体事项时，旗鱼可以单独派出隔离的任务会话推进并回报结果',
  },
  {
    text: '输入框里按回车是直接发还是换行，都能去快捷键设置里按习惯改。',
    contextHint: '提示用户可在「设置 → 快捷键」自定义消息发送与换行的回车组合键',
  },

  // 三、日程与待办统一工作台
  {
    text: '在「日程与待办」里，把待办直接拖进时间轴就能分配时段，还能拉边改时长。',
    contextHint: '提示用户在「日程与待办」工作台可将左侧待办池的待办直接拖入日/周时间轴或月历日格排期，并可拉边调整时长',
    sinceVersion: '11.17.0',
  },
  {
    text: '在日程空白时段直接单击或拖拽框选，就能原地秒建日程，不用到处找按钮。',
    contextHint: '提示用户在日/周视图空白网格单击或拖拽框选即可原地快速创建日程',
    sinceVersion: '11.17.0',
  },
  {
    text: '今天截止的待办会挂在日程顶部，顺手往下拖进小时格就能排好时间。',
    contextHint: '提示用户日程顶部全天/截止区的待办既可就地编辑，也可直接向下拖入当天小时格分配时段',
  },
  {
    text: '把待办拖进日程排好时段后，还能一键同步占住外部日历，防别人撞时间。',
    contextHint: '提示用户排好的本地待办时间块可在右侧详情一键「同步占住日历」写入 CalDAV 外部日历',
    sinceVersion: '11.17.0',
  },
  {
    text: '排进日程里的待办块带着小圆圈，做完直接在日历上打勾就行。',
    contextHint: '提示用户日历上与待办关联的时间块带完成勾选框，可直接勾选完成或重开待办',
  },
  {
    text: '在待办列表右键任意一条，可以直接点「帮我办」把活儿整条交给我。',
    contextHint: '提示用户在待办面板右键待办项可选择「帮我办」直接带完整原文与出处新开任务交给旗鱼，或选「分配时间」',
  },
  {
    text: '日程里的会议要改期或准备材料，点开详情直接选「找秘书处理」。',
    contextHint: '提示用户在外部日程详情中可点「找秘书处理」，带着完整会议上下文新开任务交给旗鱼处理',
  },
  {
    text: '就算没绑外部日历，也能在「日程与待办」里用本地时间块排好一整天。',
    contextHint: '提示用户未绑定外部日历账户时，依然可以使用「日程与待办」工作台的待办池和本地时间块来规划时间',
  },
  {
    text: '日程里自己建的重复会议拖改时间时，能选只改这一场还是改全部。',
    contextHint: '提示用户在日程面板拖拽修改自己发起的重复日程时，可选择仅修改本次或同步调整全部场次',
  },
  {
    text: '日程左侧的迷你月历可以先翻别的月份看看，点中哪天再切过去。',
    contextHint: '提示用户日程工作台左侧迷你月历支持翻月预览而不打断当前视图，点击日期即刻跳转',
  },
  {
    text: '控制面板的「日程」里能自定义每日显示时段，让常用时间一屏装下。',
    contextHint: '提示用户可在「控制面板 → 日程」设置每日显示时段（默认 08:00–22:00）与默认日程时长',
  },
  {
    text: '周视图里点一下表头的日期数字，就能立刻切进那一天的单日详细视图。',
    contextHint: '提示用户在日程周视图点击列头日期数字可直接跳转至该日的单日时间轴视图',
  },
  {
    text: '切到月视图时，也能把左侧待办池里的事项直接拖进某一天日格里排期。',
    contextHint: '提示用户在日程月视图中同样支持从左侧待办池拖拽待办到具体日期格进行排期',
  },
  {
    text: '绑了多个日历也没关系，日程里会按不同颜色聚在一起，还能勾选显隐。',
    contextHint: '提示用户多日历账户会在日程视图中按颜色区分聚合，并支持逐个勾选显示或隐藏',
  },
  {
    text: '自己发起的日程拖改完会自动和服务端回读核对，没生效会立刻告诉你。',
    contextHint: '提示用户拖拽修改外部日历日程后，旗鱼会自动回读服务端结果核对，失败则弹回并提示原因',
  },
  {
    text: '别人发起的会议在日程里默认锁定防误拖，要调整点开找我处理就行。',
    contextHint: '提示用户他人发起的会议或只读日历在日程面板禁止直接拖拽，可通过详情里的「找秘书处理」协同',
  },
  {
    text: '待办按紧急度自动分好区，行底的红橙绿进度条一眼就能看出还剩几天。',
    contextHint: '提示用户待办面板会自动按已逾期、即将到期等分区排序，并用红橙绿底色进度条呈现剩余时间',
  },
  {
    text: '鼠标停在待办行上会弹出速览卡，不用点开详情就能看备注和排期。',
    contextHint: '提示用户在待办列表中悬停任意条目即可通过速览卡快速查看备注、标签、截止与排期',
  },
  {
    text: '对话里让我记的待办会自动带出处，之后右键「帮我办」能顺藤摸瓜。',
    contextHint: '提示用户对话中创建的待办会自动记录来源出处，交办时旗鱼可顺着出处找回完整上下文',
  },
  {
    text: '接上日历之后，临近开会或日程变动我都会提前惦记着提醒你。',
    contextHint: '提示用户配置日历后，旗鱼可以关注日程并提前提醒即将开始的会议',
  },
  {
    text: '有还没看过的逾期待办时，日程与待办入口会亮起提示，防你忙忘了。',
    contextHint: '提示用户当存在未查看的逾期待办时，「日程与待办」入口会显示红点与提示提醒',
  },

  // 四、目标模式、审批与专家协同
  {
    text: '大活儿可以在输入框用 /goal 定个目标，我帮你一步步推进。',
    contextHint: '提示用户可以用 /goal 斜杠命令设定阶段目标，让旗鱼围绕目标持续推进',
  },
  {
    text: '挂上 /goal 目标后，输入框上方胶囊会实时显示进度、耗时和用量。',
    contextHint: '提示用户设定目标后，输入框上方胶囊会展示目标正文、状态、耗时与 Token 用量，并可随时暂停或恢复',
  },
  {
    text: '任务太大太杂的话，我可以多派几个伙计分头帮你干。',
    contextHint: '提示用户复杂任务可以让旗鱼派出子智能体（伙计）分头并行处理',
  },
  {
    text: '派出专家团干活时，点开卡片能在旁边看完整群聊，还能点头像 @ 某位专家。',
    contextHint: '提示用户派出多专家团队时，可在右侧群聊面板实时查看协作过程并 @ 指定专家发言',
  },
  {
    text: '嫌老弹确认卡，可以在输入框右下角把审批切到「替我审批」。',
    contextHint: '提示用户可在输入框右下角审批模式中切换为「替我审批」，减少重复确认打扰',
  },
  {
    text: '在输入框右下角能切严格、宽松、替我审批或自由模式，松紧随你定。',
    contextHint: '提示用户可随时在严格、宽松、替我审批、自由四种审批模式间切换命令执行确认策略',
  },
  {
    text: '常用命令老要弹窗确认的话，可以直接在确认卡里把它加进放行规则。',
    contextHint: '提示用户在命令确认弹窗中可将安全常用命令加入自定义放行规则，减少重复弹窗',
  },
  {
    text: '侧栏里带小纸飞机图标的任务，都是从「联络」那边派出来推进的。',
    contextHint: '提示用户在侧栏对话列表中，带纸飞机标志的条目表示由联络派出的任务会话',
  },
  {
    text: '某场任务挂过的技能我都会记着，下次从侧栏翻开继续聊不用重挂。',
    contextHint: '提示用户历史任务会话会记住已挂载的技能清单，重新打开继续对话时自动恢复',
  },

  // 五、办公文档、表格、PPT 与图表
  {
    text: '写正式报告或方案可以直接交给我，生成 Word 还能顺手转 PDF。',
    contextHint: '提示用户可以让旗鱼直接创建和编辑 Word 文档，并支持导出为 PDF',
  },
  {
    text: '给我一份现成的 Word 模板，我能照着原有版式帮你把新内容填进去。',
    contextHint: '提示用户旗鱼的 Word 技能支持参考现有模板版式生成或合并内容',
  },
  {
    text: '我生成的文档可以直接划选某一段，右键就能让我就地润色或改写。',
    contextHint: '提示用户在产出物文档中划选文字即可右键改写、润色或针对选区提要求',
  },
  {
    text: '写中文公文、周报或润色长稿，直接把零散要点发给我就能成文。',
    contextHint: '提示用户旗鱼内置中文写作与润色能力，可直接根据要点起草或打磨周报、公文与文章',
  },
  {
    text: '乱糟糟的表格发给我就行，清洗、汇总、算公式我都能直接做。',
    contextHint: '提示用户可以让旗鱼处理 Excel 表格，包括数据清洗、汇总分析和公式计算',
  },
  {
    text: '让我改 Excel 表格不用怕改串行，写之前我会自动核对原单元格内容。',
    contextHint: '提示用户旗鱼编辑 Excel 时自带写前校验机制，防止定位错行误改原有数据',
  },
  {
    text: '修改重要 Word 或 Excel 前我会自动留个备份，改完不满意随时退回。',
    contextHint: '提示用户旗鱼在覆盖修改本机 Office 文档前会自动创建备份，降低误改风险',
  },
  {
    text: '要做汇报 PPT 也可以直接找我，先看预览再导出可编辑文件。',
    contextHint: '提示用户可以让旗鱼制作 PPT 幻灯片，支持预览并导出原生可编辑 .pptx',
  },
  {
    text: '手里有数据想画柱状图、地图甚至 K 线，直接让我出矢量图。',
    contextHint: '提示用户旗鱼内置图表能力，可生成柱状图、折线图、地图、K 线等 9 种矢量图表',
  },
  {
    text: '我画出来的图表会在产出物面板里活图预览，支持缩放看每个数据点。',
    contextHint: '提示用户旗鱼生成的 ECharts 图表支持在产出物面板交互式预览与缩放查看明细',
  },
  {
    text: '画地区分布图不用自己找边界文件，我自带世界和中国省市地图数据。',
    contextHint: '提示用户图表技能内置世界、中国各省及地市 GeoJSON，可直接绘制区域地图',
  },
  {
    text: '看股票或期货数据时，我能直接画红涨绿跌的专业 K 线图。',
    contextHint: '提示用户图表技能支持中式红涨绿跌与美式绿涨红跌风格的 K 线图绘制',
  },
  {
    text: '扫描件或图片型 PDF 也能发给我，我能逐页看懂里面的内容。',
    contextHint: '提示用户旗鱼支持渲染并阅读扫描版或图片型 PDF 页面内容',
  },
  {
    text: '几份合同或方案想找差异，一起拖进对话框让我横向对比最省事。',
    contextHint: '提示用户可一次拖入多份文档，让旗鱼提取要点并做横向差异对比',
  },
  {
    text: '产出物面板里支持多页签并行对照，点一下还能用系统默认软件打开。',
    contextHint: '提示用户在右侧产出物面板可同时切换多份文件页签，并一键用本机默认应用打开',
  },
  {
    text: '直接把整个文件夹拖进对话框，我可以帮你分类、找重或做摘要。',
    contextHint: '提示用户可以直接拖入整个文件夹，让旗鱼批量整理、去重或汇总',
  },

  // 六、终端、研发与多机运维
  {
    text: '老的 Xshell 连接配置能直接导进来，不用一台台重配。',
    contextHint: '提示用户支持一键导入 Xshell 会话配置到旗鱼的 SSH 连接列表',
  },
  {
    text: '内网机器也能直接配好跳板机连进去，不用每次手动二次登录。',
    contextHint: '提示用户可以在 SSH 连接中配置跳板机直连内网服务器',
  },
  {
    text: '服务器多了可以在 SSH 列表里按分组整理，双击哪台就能直接连上。',
    contextHint: '提示用户 SSH 会话支持分组管理与双击快速连接',
  },
  {
    text: '老机器终端出现中文乱码的话，可以给那台 SSH 主机单独指定字符编码。',
    contextHint: '提示用户支持为每台 SSH 服务器单独设置字符编码以解决乱码问题',
  },
  {
    text: '连上服务器后打开文件栏，本地文件直接拖进去就能上传。',
    contextHint: '提示用户在 SSH 会话的 SFTP 文件栏中支持拖拽上传和下载文件',
  },
  {
    text: '在 SFTP 面板按 Tab 切窗格，按 Ctrl+Enter 就能直接传文件。',
    contextHint: '提示用户 SFTP 双窗格文件管理器支持键盘快捷键（Tab 切窗格、Ctrl+Enter 传输、F2 重命名）',
  },
  {
    text: '终端支持左右和上下分屏，一边盯滚动日志一边敲命令互不耽误。',
    contextHint: '提示用户本机和 SSH 终端均支持水平/垂直分屏多窗格操作',
  },
  {
    text: '同时管多台机时，用批量操作面板能一次把命令发给多个终端。',
    contextHint: '提示用户在终端中可用批量操作面板（Ctrl+Shift+B）同时向多个标签页发送命令',
  },
  {
    text: '好几台服务器要统一查磁盘或日志？试试「智能巡检」一起看。',
    contextHint: '提示用户可以使用智能巡检功能，由 AI 一次巡检多台服务器状态',
  },
  {
    text: '我在对话里给你的命令不用来回复制，点一下就能直接发进终端跑。',
    contextHint: '提示用户在终端会话中，AI 回复里的代码块可一键发送到终端执行',
  },
  {
    text: '连过一次的服务器我会记住系统环境和工具，下次排查更快进入状态。',
    contextHint: '提示用户旗鱼会自动记录各台主机的系统画像与环境信息，后续运维排查更高效',
  },
  {
    text: '服务器断线重连或日志疯狂刷屏时，窗口也不会卡死，随时能继续操作。',
    contextHint: '提示用户旗鱼终端对海量输出与断线重连做了防阻塞保护，不会冻住主窗口',
  },
  {
    text: '代码项目卡壳了直接告诉我目录，我能查调用链、改代码再跑测试。',
    contextHint: '提示用户可以把本地代码目录交给旗鱼排查代码、修改实现并运行测试',
  },
  {
    text: '我帮项目改代码前会自动打检查点，要是不满意随时能一键回滚。',
    contextHint: '提示用户旗鱼编码技能支持自动创建文件检查点，方便随时回滚改动',
  },
  {
    text: '改完代码我会自动过一遍语法检查，尽量不把低级语法错留给你。',
    contextHint: '提示用户编码技能内置多语言语法检查守护，编辑代码后会及时发现语法错误',
  },
  {
    text: '想盘点项目最近改了啥，把 Git 仓库目录告诉我就能出提交统计简报。',
    contextHint: '提示用户可以让旗鱼分析本地 Git 仓库提交历史并按作者或模块汇总变更',
  },
  {
    text: '终端字号、字体、光标样式和回滚行数，都能在设置里调到最顺眼。',
    contextHint: '提示用户可在「设置 → 终端」自定义终端字体、字号、光标样式与回滚缓冲区行数',
  },

  // 七、浏览器、桌面操控、关切与记忆
  {
    text: '装上「浏览器助手」扩展，我能直接复用你浏览器里的登录态干活。',
    contextHint: '提示用户可在设置中安装浏览器助手扩展，让旗鱼直接操作已登录的浏览器标签页',
  },
  {
    text: '浏览器助手兼容 Chrome、Edge、Arc、Firefox，装一次就能连。',
    contextHint: '提示用户浏览器助手扩展兼容主流 Chromium 浏览器及 Firefox',
  },
  {
    text: '想抓网页数据、看榜单或填表，直接丢给我链接让我自己去跑。',
    contextHint: '提示用户旗鱼具备浏览器自动化能力，可打开网页提取信息或协助操作',
  },
  {
    text: '碰到没接口的桌面软件，开启桌面操控后我也能帮你点界面办事。',
    contextHint: '提示用户在授权桌面操控（Computer Use）后，旗鱼可直接操作独立桌面应用',
  },
  {
    text: '有网页公告或价格想长期盯变动，让我设个监控有变化就提醒你。',
    contextHint: '提示用户可以请旗鱼创建网页变更监控关切，发现变动自动通知',
  },
  {
    text: '像下载目录自动归档这种重复活儿，可以让我定时在后台替你盯。',
    contextHint: '提示用户可以创建文件变动或定时关切，让旗鱼自动整理下载目录等重复事务',
  },
  {
    text: '关切不只能按时间跑，还能按新邮件、文件变动或接口状态自动触发。',
    contextHint: '提示用户后台关切支持定时、心跳、文件变动、邮件、HTTP 与命令探针等多种触发方式',
  },
  {
    text: '后台关切跑出重要结果时，可以直接推送到你绑定的微信或飞书上。',
    contextHint: '提示用户关切的输出可配置为推送到 IM 渠道或应用内通知，出门也能及时收到',
  },
  {
    text: '配好邮箱后，有重要新邮件进来我可以顺手帮你瞄一眼摘要。',
    contextHint: '提示用户配置邮箱后，旗鱼可以关注新邮件并在需要时帮忙汇总摘要',
  },
  {
    text: '邮箱关切支持按主题或发件人过滤，只盯关键邮件不拿垃圾邮件吵你。',
    contextHint: '提示用户邮件类关切可设置主题与发件人过滤条件，精准关注重要来信',
  },
  {
    text: '常用资料存进本地知识库后，以后聊天我会自己翻出来参考。',
    contextHint: '提示用户把文档存入本地知识库后，旗鱼在后续对话中会自动检索引用',
  },
  {
    text: '知识库里要放敏感文档的话，可以在设置里设密码加密存着。',
    contextHint: '提示用户可以在「记忆与知识库」设置中为知识库启用密码加密保护',
  },
  {
    text: '知识库能指定只从某个子目录里自动想起，资料再多也不会串台。',
    contextHint: '提示用户在知识库设置中可配置召回目录范围，限定自动检索的知识子集',
  },
  {
    text: '知识库支持单独打包导出和恢复，换机器也能带着积累的资料走。',
    contextHint: '提示用户可在知识库管理中创建快照备份、导出或从备份恢复知识库数据',
  },
  {
    text: '我记下的关于你的习惯和主机笔记，随时都能在「记忆与知识库」里翻改。',
    contextHint: '提示用户可在「记忆与知识库」面板透明查看、编辑或清理旗鱼保存的个人记忆与主机笔记',
  },
  {
    text: '要是发现我记岔了你的某个习惯，直接开口纠正我就立刻改过来。',
    contextHint: '提示用户可随时在对话中纠正旗鱼的长期记忆，旗鱼会即时更新保存的内容',
  },
  {
    text: '经常联系的人可以让我记进通讯录，以后提名字我就知道找谁。',
    contextHint: '提示用户可以让旗鱼维护联系人通讯录，方便发邮件或协同联系时直接指代',
  },
  {
    text: '临时断网时连接器不会瞎空转，等网络恢复我会自动帮你静默连回。',
    contextHint: '提示用户网络断开或系统休眠唤醒后，已启用的 MCP 工具连接器会在通网时自动静默重连',
  },

  // 八、多端协同、模型、扩展与个性化
  {
    text: '出门不在电脑前，也可以在微信里直接找我办事。',
    contextHint: '提示用户绑定微信等远程联络渠道后，不在电脑旁也能随时指挥旗鱼干活',
  },
  {
    text: '除了微信，还能接入飞书、企业微信和钉钉，在办公软件里直接喊我。',
    contextHint: '提示用户旗鱼支持对接微信、飞书、企业微信、钉钉等多种 IM 远程办公渠道',
  },
  {
    text: '给飞书完成授权后，我能直接以你的身份读写飞书文档、表格和日历。',
    contextHint: '提示用户配置并授权飞书集成后，旗鱼可直接操作飞书云文档、电子表格、日历和消息',
  },
  {
    text: '开启 Web 服务后，局域网里拿手机或别的电脑开浏览器也能找我。',
    contextHint: '提示用户在设置中开启 Web 服务后，可通过浏览器远程与本机旗鱼交互',
  },
  {
    text: '不止桌面窗口，在系统终端里也能直接用旗鱼命令行工具喊我办事。',
    contextHint: '提示用户旗鱼提供 CLI 命令行入口，可在系统终端中直接发起任务或联络对话',
  },
  {
    text: '在设置里接上外部工具连接器，我能帮你联动的软件会多不少。',
    contextHint: '提示用户可以在设置中配置 MCP 工具连接器，扩展旗鱼可调用的外部工具',
  },
  {
    text: '除了自带本事，还能去技能市场搜一搜，按需装上更多社区技能。',
    contextHint: '提示用户可以在技能市场搜索并安装更多扩展技能，增强旗鱼的专业能力',
  },
  {
    text: '有自己独一份的工作流，直接告诉我需求，我能现给你造个新技能。',
    contextHint: '提示用户可以用内置的技能创建能力，让旗鱼按个人工作流封装专属技能',
  },
  {
    text: '除了云端模型，还能接本地 Ollama 模型跑完全离线的私密任务。',
    contextHint: '提示用户支持配置本地 Ollama 等私有模型接口，离线处理敏感数据',
  },
  {
    text: '在设置里配好网页搜索后，碰到新资讯或查资料我会自己上网核对。',
    contextHint: '提示用户在「语音与搜索」设置中配置搜索服务后，旗鱼可自主联网检索最新信息',
  },
  {
    text: '纠结哪个模型快又稳？设置里可以直接对已配模型跑一遍测速对比。',
    contextHint: '提示用户可在设置中使用模型测速工具对比不同 AI 配置的延迟与响应速度',
  },
  {
    text: '想知道最近花了多少额度，设置里有按模型归类的 Token 用量账本。',
    contextHint: '提示用户可在设置中查看独立 Token 用量统计，按模型了解消耗情况',
  },
  {
    text: '在设置里写好专属「AI 规则」，你偏好的语气和习惯我次次都会照办。',
    contextHint: '提示用户可在设置中配置全局 AI 规则，让旗鱼在所有对话中持续遵循个人偏好与规范',
  },
  {
    text: '觉得我说话太严肃或太跳脱，随时可以在觉醒设置里调我的性格。',
    contextHint: '提示用户可以在觉醒设置里调整旗鱼的 MBTI 性格与说话风格',
  },
  {
    text: '心跳唤醒时我该关注什么，也能在觉醒设置里按你的节奏自己改。',
    contextHint: '提示用户可在觉醒设置中自定义心跳唤醒指令模板，决定旗鱼定时巡检时优先关注哪些事项',
  },
  {
    text: '忙得顾不上盯屏幕时，设置里开语音播报，我可以把回复念给你听。',
    contextHint: '提示用户可以在设置中开启语音合成（TTS）自动播报，让旗鱼朗读文字回复',
  },
  {
    text: '想换个语音播报音色或接自己的 TTS，去设置里的「语音与搜索」就能调。',
    contextHint: '提示用户可在「设置 → 语音与搜索」中配置语音识别模型与语音合成（TTS）音色',
  },
  {
    text: '看腻了当前配色可以在设置里换主题，终端和界面会跟着整套换。',
    contextHint: '提示用户在设置中切换界面主题时，终端配色会自动联动保持统一视觉风格',
  },
  {
    text: '界面主题可以设为跟随系统自动切换深浅色，晚上干活不刺眼。',
    contextHint: '提示用户可在主题设置中开启「跟随系统」，随操作系统自动切换深色与浅色外观',
  },
  {
    text: '字太小或太大都能随时调界面缩放，点一下缩放百分比就能回到 100%。',
    contextHint: '提示用户支持调整界面缩放档位，点击缩放比例数字可一键恢复 100%',
  },
  {
    text: '所有常用快捷键都能在设置里按习惯重绑，按键冲突了还会提醒你。',
    contextHint: '提示用户可在「设置 → 快捷键」自定义几乎所有常用操作的快捷键并自动检测冲突',
  },
  {
    text: '嫌系统盘空间紧张，可以在设置里把整个数据目录一键迁到别的盘。',
    contextHint: '提示用户可在设置中更改旗鱼数据存储目录，系统会自动迁移数据并重启生效',
  },
  {
    text: '怕换电脑丢配置和记忆？设置里有一键全量打包备份，随时能带走。',
    contextHint: '提示用户可在设置中使用一键全量备份功能，将配置、会话、关切与记忆打包保存',
  },
  {
    text: '换主题、配邮箱或接工具连接器，不用自己翻菜单，直接开口让我帮你配。',
    contextHint: '提示用户旗鱼内置应用配置技能，可直接通过对话协助调整设置、邮箱、日历与 MCP 连接器',
  },
]

export const MASCOT_TIPS_EN: readonly MascotTipEntry[] = [
  // 1. Core everyday capabilities
  {
    text: 'Drop any file into the input box and I will read it for you.',
    contextHint: 'Tip: user can drag files or documents into the input box for analysis',
  },
  {
    text: 'Select any terminal error and ask me to diagnose it right away.',
    contextHint: 'Tip: user can select terminal error output to ask for troubleshooting',
  },
  {
    text: 'Tell me anything important to remember and I will keep it in mind.',
    contextHint: 'Tip: user can ask SailFish to remember important facts across sessions',
  },
  {
    text: 'Need me to monitor something? I can set up a background watch.',
    contextHint: 'Tip: user can create a background watch to monitor webpages, emails, or checks',
  },
  {
    text: 'Got a pile of tasks? Toss them here and I will break them down.',
    contextHint: 'Tip: user can hand over messy tasks to organize into todos',
  },
  {
    text: 'If a remote server acts up, I can hop in and inspect its logs.',
    contextHint: 'Tip: user can ask SailFish to inspect remote server logs via SSH',
  },

  // 2. Chat, input & workflow efficiency
  {
    text: 'Hit + in the composer to capture and annotate a screenshot for me.',
    contextHint: 'Tip: user can capture and annotate screenshots via the composer plus menu or shortcut',
  },
  {
    text: 'The screenshot shortcut works globally—grab any app screen straight into chat.',
    contextHint: 'Tip: the global screenshot shortcut (default CmdOrCtrl+Shift+X) works from any app',
  },
  {
    text: 'Besides boxes and arrows, the screenshot tool has a blur brush for private info.',
    contextHint: 'Tip: built-in screenshot annotation supports red boxes, arrows, freehand pen, and mosaic blur',
  },
  {
    text: 'Need to capture a window behind me? Pick "Hide window" under the + screenshot menu.',
    contextHint: 'Tip: the plus menu screenshot submenu includes "Hide window screenshot" for capturing behind SailFish',
  },
  {
    text: 'Paste any copied image straight into the composer and I will read it right away.',
    contextHint: 'Tip: user can paste clipboard images directly into the composer for visual analysis',
  },
  {
    text: 'You can send just a file or image with no text—I will inspect it first.',
    contextHint: 'Tip: user can send attachments alone without typing a prompt',
  },
  {
    text: 'Right-click any file chip in chat to open it, reveal its folder, or save a copy.',
    contextHint: 'Tip: file chips support double-click to open and right-click for folder reveal, copy path, and save as',
  },
  {
    text: 'Sent a typo? Click your own message bubble to edit and resend it.',
    contextHint: 'Tip: user can click a sent message bubble in a task chat to edit and resend in place',
  },
  {
    text: 'Even while I am mid-task, you can chime in or queue the next instruction.',
    contextHint: 'Tip: user can send follow-ups during a run or queue the next task to run after completion',
  },
  {
    text: 'If I head the wrong way, hit Stop anytime and steer me in the same chat.',
    contextHint: 'Tip: user can interrupt a running task anytime and continue with adjusted instructions',
  },
  {
    text: 'Tired of typing? Use voice input and I will jump right on it.',
    contextHint: 'Tip: user can dictate tasks via voice input instead of typing',
  },
  {
    text: 'Voice input works with our offline local speech pack or your OS dictation.',
    contextHint: 'Tip: voice input supports an optional local speech model as well as macOS Dictation or Win+H',
  },
  {
    text: 'Click + at the bottom left to attach extra skills whenever you need.',
    contextHint: 'Tip: user can attach on-demand skills to a conversation from the composer plus menu',
  },
  {
    text: 'Chat getting long? Send /compact and I will trim the history neatly.',
    contextHint: 'Tip: user can send /compact to summarize and compress a long conversation context',
  },
  {
    text: 'You can switch AI models mid-conversation without losing any prior context.',
    contextHint: 'Tip: user can switch models in the composer footer anytime while keeping conversation history',
  },
  {
    text: 'Dial up thinking depth in the model menu when a task gets tricky.',
    contextHint: 'Tip: user can adjust thinking depth in the model selector based on task complexity',
  },
  {
    text: 'Leave the home composer half-typed? Your draft text and images wait right here.',
    contextHint: 'Tip: the home composer automatically preserves unsent text and image drafts',
  },
  {
    text: 'Closing a task tab never deletes it—reopen anytime from Recent Conversations.',
    contextHint: 'Tip: closed task chats remain saved in the sidebar Recent Conversations list',
  },
  {
    text: 'Lost an old chat? Press Enter in sidebar search for full-text lookup.',
    contextHint: 'Tip: user can press Enter in the sidebar search box for full-text history search and pin chats',
  },
  {
    text: 'Right-click any chat in the sidebar to rename or pin it for quick access.',
    contextHint: 'Tip: sidebar conversations can be renamed or pinned via right-click menu',
  },
  {
    text: 'Click any speech bubble above my head to jump into Companion and reply to it.',
    contextHint: 'Tip: clicking any mascot bubble on the home screen opens Companion with that quote attached',
  },
  {
    text: 'Chatting in Companion and want real work done? Ask me to spin off a task tab.',
    contextHint: 'Tip: Companion can dispatch isolated task conversations and report back when done',
  },
  {
    text: 'Prefer Enter to send or to add a newline? Customize it in Shortcut Settings.',
    contextHint: 'Tip: user can configure Enter vs modifier-Enter for sending messages in Shortcut Settings',
  },

  // 3. Schedule & Todos workspace
  {
    text: 'Drag any todo straight onto the calendar timeline to block time and resize it.',
    contextHint: 'Tip: user can drag todos from the sidebar pool onto the day/week timeline or month grid to schedule and resize time blocks',
    sinceVersion: '11.17.0',
  },
  {
    text: 'Click or drag across any free slot on the calendar to create an event in place.',
    contextHint: 'Tip: user can click or drag-select empty slots on the day/week calendar grid to create events directly in place',
    sinceVersion: '11.17.0',
  },
  {
    text: 'Due-today todos sit at the top of the schedule—drag them down to pick a slot.',
    contextHint: 'Tip: user can drag due-today todos from the top all-day strip down into hourly slots to schedule them',
  },
  {
    text: 'Sync a scheduled todo block to your external calendar in one click to hold it.',
    contextHint: 'Tip: user can sync a local scheduled todo block to an external CalDAV calendar in one click from its detail drawer',
    sinceVersion: '11.17.0',
  },
  {
    text: 'Scheduled todo blocks come with a checkbox—tick them off right on the calendar.',
    contextHint: 'Tip: user can check off or reopen scheduled todo blocks directly on the calendar',
  },
  {
    text: 'Right-click any todo and pick "Handle it for me" to hand the whole task over.',
    contextHint: 'Tip: user can right-click a todo item to hand it directly to SailFish with full context or schedule time for it',
  },
  {
    text: 'Open any calendar event and click "Ask Secretary" to reschedule or prep for it.',
    contextHint: 'Tip: user can click "Ask Secretary" in an event detail drawer to start a task with full meeting context',
  },
  {
    text: 'Even without an external calendar, you can plan your day with local todo blocks.',
    contextHint: 'Tip: user can use the Schedule & Todos workspace with local time blocks even without connecting an external calendar',
  },
  {
    text: 'Dragging your own recurring event lets you update just that instance or the series.',
    contextHint: 'Tip: moving a recurring event you organized prompts whether to update only this occurrence or all occurrences',
  },
  {
    text: 'Browse other months in the mini-calendar first—click a date when ready to jump.',
    contextHint: 'Tip: the mini-calendar in Schedule & Todos lets you preview other months before jumping',
  },
  {
    text: 'Set your visible daily hours in Schedule Settings so your workday fits one screen.',
    contextHint: 'Tip: user can customize daily visible hours (default 08:00–22:00) and default duration in Schedule Settings',
  },
  {
    text: 'Click any date number in Week view to jump straight into that single day.',
    contextHint: 'Tip: clicking a day header number in Week view opens that day in Day view',
  },
  {
    text: 'In Month view, you can also drag todos from the sidebar straight onto any day.',
    contextHint: 'Tip: Month view supports dragging todos from the sidebar pool onto specific calendar days',
  },
  {
    text: 'Multiple calendars show up color-coded together, and you can toggle each on or off.',
    contextHint: 'Tip: multiple calendar accounts are color-coded in Schedule & Todos with per-calendar visibility toggles',
  },
  {
    text: 'Calendar edits read back from the server to verify—if rejected, they snap back.',
    contextHint: 'Tip: external calendar writes are verified against the server and automatically rolled back with a reason on failure',
  },
  {
    text: 'Meetings organized by others stay locked from accidental drag—open to ask me.',
    contextHint: 'Tip: events organized by others or read-only calendars are drag-locked and offer "Ask Secretary" in details',
  },
  {
    text: 'Todos auto-sort by urgency with red, amber, and green bars showing time left.',
    contextHint: 'Tip: the Todo list groups items by urgency and uses color-coded progress bars for remaining time',
  },
  {
    text: 'Hover any todo row for an instant card with notes, tags, and scheduled blocks.',
    contextHint: 'Tip: hovering over a todo row opens a quick preview card without opening the detail drawer',
  },
  {
    text: 'Todos created in chat keep their source link so I can trace the original context.',
    contextHint: 'Tip: todos created during a chat automatically record their provenance for later handoff',
  },
  {
    text: 'Link your calendar and I will watch upcoming meetings for you.',
    contextHint: 'Tip: user can connect a calendar so SailFish reminds them of upcoming events',
  },
  {
    text: 'Unseen overdue todos light up a badge on Schedule & Todos so nothing slips by.',
    contextHint: 'Tip: Schedule & Todos shows a badge alert whenever new overdue todos appear',
  },

  // 4. Goals, approvals & multi-agent teamwork
  {
    text: 'Start big work with /goal so I can keep pushing it step by step.',
    contextHint: 'Tip: user can use the /goal slash command to set an ongoing objective',
  },
  {
    text: 'Active /goal capsules track elapsed time and token spend, with pause and resume.',
    contextHint: 'Tip: the goal capsule above the composer displays live status, elapsed time, token usage, and pause/resume controls',
  },
  {
    text: 'For sprawling jobs, I can dispatch helper agents to work in parallel.',
    contextHint: 'Tip: user can let SailFish dispatch sub-agents to split and parallelize complex work',
  },
  {
    text: 'When a specialist team runs, open their group chat to watch or @mention anyone.',
    contextHint: 'Tip: multi-agent teams have a live group chat panel where users can follow along and @mention specialists',
  },
  {
    text: 'Too many approval prompts? Switch to auto-review at the bottom right.',
    contextHint: 'Tip: user can switch approval mode at the composer bottom-right to delegate routine checks',
  },
  {
    text: 'Pick Strict, Relaxed, Auto-Review, or Free mode anytime at the bottom right.',
    contextHint: 'Tip: four approval modes are available in the composer footer to control command confirmation strictness',
  },
  {
    text: 'Tired of confirming the same safe command? Add it to allow rules from the card.',
    contextHint: 'Tip: users can add trusted commands to custom allow rules directly from the confirmation dialog',
  },
  {
    text: 'Tasks with a paper-plane icon in the sidebar were dispatched from Companion.',
    contextHint: 'Tip: sidebar chats marked with a paper-plane icon indicate tasks created by Companion',
  },
  {
    text: 'Reopening an older task automatically restores the skills you attached to it.',
    contextHint: 'Tip: task conversations remember their attached skills when reopened from history',
  },

  // 5. Docs, spreadsheets, slides & charts
  {
    text: 'Need a polished Word report or PDF? Just describe it and I will draft it.',
    contextHint: 'Tip: user can ask SailFish to create or edit Word documents and export them as PDF',
  },
  {
    text: 'Share an existing Word template and I can fill new content into its exact layout.',
    contextHint: 'Tip: SailFish Word skill supports merging new content into existing .docx templates',
  },
  {
    text: 'Select any passage in my generated docs and right-click to polish it.',
    contextHint: 'Tip: user can highlight text in artifact documents and right-click to rewrite or polish',
  },
  {
    text: 'Send rough bullet points and I can draft or polish reports, memos, and articles.',
    contextHint: 'Tip: SailFish can turn rough notes into structured reports, weekly summaries, and polished prose',
  },
  {
    text: 'Send me messy spreadsheets—I can clean, summarize, and build formulas.',
    contextHint: 'Tip: user can hand Excel files to SailFish for cleanup, analysis, and formula work',
  },
  {
    text: 'I verify original cells before editing Excel so rows never get shifted by mistake.',
    contextHint: 'Tip: Excel edits include pre-write cell verification to prevent off-by-one overwrites',
  },
  {
    text: 'Before overwriting local Word or Excel files, I keep an automatic backup copy.',
    contextHint: 'Tip: SailFish automatically backs up local Office files before making edits',
  },
  {
    text: 'Need a slide deck? I can preview slides first and export editable PPTX.',
    contextHint: 'Tip: user can ask SailFish to build presentations with live preview and editable .pptx export',
  },
  {
    text: 'Got numbers to plot? I can draw vector charts, maps, and K-lines directly.',
    contextHint: 'Tip: user can ask SailFish to render 9 kinds of SVG charts including maps and candlesticks',
  },
  {
    text: 'Charts open as live interactive previews in the artifact panel—zoom any point.',
    contextHint: 'Tip: ECharts artifacts render interactively in the right panel with zoom and hover inspection',
  },
  {
    text: 'Need a regional map? World, China province, and city GeoJSON maps are built in.',
    contextHint: 'Tip: built-in GeoJSON data enables instant world and China provincial/city map charts',
  },
  {
    text: 'Tracking stocks or futures? I can draw candlestick charts in CN or US color styles.',
    contextHint: 'Tip: chart skill supports both Chinese (red-up) and US (green-up) K-line candlestick charts',
  },
  {
    text: 'Scanned or image-only PDFs work too—I can read them page by page.',
    contextHint: 'Tip: user can share scanned or image-based PDFs for SailFish to inspect visually',
  },
  {
    text: 'Drop multiple contracts or drafts at once and I will compare differences side by side.',
    contextHint: 'Tip: users can attach multiple documents at once for cross-document diffing and comparison',
  },
  {
    text: 'The artifact panel supports multiple tabs and one-click open in your default app.',
    contextHint: 'Tip: users can switch between multiple generated files in the artifact panel or open them externally',
  },
  {
    text: 'Drop an entire folder into chat and I can sort, dedupe, or summarize it.',
    contextHint: 'Tip: user can drag a whole folder into chat for batch organization or deduplication',
  },

  // 6. Terminal, coding & server ops
  {
    text: 'You can import existing Xshell sessions in one go—no manual setup.',
    contextHint: 'Tip: user can import Xshell SSH session configs directly into SailFish',
  },
  {
    text: 'Set up a jump host once and I will reach your internal servers directly.',
    contextHint: 'Tip: user can configure an SSH jump host to connect to internal servers seamlessly',
  },
  {
    text: 'Group your SSH hosts by environment and double-click any server to connect.',
    contextHint: 'Tip: SSH sessions support folder grouping and double-click quick connect',
  },
  {
    text: 'Garbled text on an older server? Set a custom character encoding per SSH host.',
    contextHint: 'Tip: each SSH connection can specify its own character encoding to prevent garbled output',
  },
  {
    text: 'Open the SFTP panel on an SSH tab to drag and drop files right over.',
    contextHint: 'Tip: user can drag and drop files in the SFTP panel for uploads and downloads',
  },
  {
    text: 'In the SFTP manager, hit Tab to switch panes and Ctrl+Enter to transfer files.',
    contextHint: 'Tip: the dual-pane SFTP manager supports Tab pane switching, Ctrl+Enter transfers, and F2 rename',
  },
  {
    text: 'Split any terminal horizontally or vertically to watch logs while running commands.',
    contextHint: 'Tip: both local and SSH terminals support horizontal and vertical split panes',
  },
  {
    text: 'Managing multiple terminals? Open batch input to send one command to all.',
    contextHint: 'Tip: user can use the batch command panel (Ctrl+Shift+B) across multiple terminal tabs',
  },
  {
    text: 'Checking several servers at once? Try Smart Patrol to inspect them together.',
    contextHint: 'Tip: user can run Smart Patrol to inspect multiple servers in one pass',
  },
  {
    text: 'No need to copy my commands—click to send code blocks straight to terminal.',
    contextHint: 'Tip: user can send code blocks from AI replies straight into the active terminal',
  },
  {
    text: 'I remember each server OS and installed tools so future checks start faster.',
    contextHint: 'Tip: SailFish builds host profiles automatically to speed up future troubleshooting',
  },
  {
    text: 'Heavy log floods or SSH drops will not freeze the window—keep working smoothly.',
    contextHint: 'Tip: terminal rendering and SSH reconnection are protected against UI blocking',
  },
  {
    text: 'Stuck in a codebase? Point me to the folder to trace, edit, and run tests.',
    contextHint: 'Tip: user can point SailFish at a local repo to investigate code, make edits, and test',
  },
  {
    text: 'I take automatic checkpoints before editing code so you can roll back cleanly.',
    contextHint: 'Tip: the coding skill creates file checkpoints before edits for safe rollback',
  },
  {
    text: 'After code edits, I run syntax checks automatically to catch typos early.',
    contextHint: 'Tip: built-in multi-language syntax checking runs after coding edits',
  },
  {
    text: 'Point me at a Git repo to summarize recent commits by author or module.',
    contextHint: 'Tip: SailFish can inspect local Git history and generate contributor or module summaries',
  },
  {
    text: 'Tune terminal font, cursor style, and scrollback depth anytime in Settings.',
    contextHint: 'Tip: Terminal Settings let you customize font family, size, cursor style, and scrollback lines',
  },

  // 7. Browser, desktop control, watches & memory
  {
    text: 'Install the Browser Bridge extension so I can reuse your logged-in tabs.',
    contextHint: 'Tip: user can install the Browser Bridge extension in Settings to reuse active browser sessions',
  },
  {
    text: 'Browser Bridge works with Chrome, Edge, Arc, and Firefox—install once and go.',
    contextHint: 'Tip: Browser Bridge supports Chromium-based browsers as well as Firefox',
  },
  {
    text: 'Drop a URL and I can browse, extract tables, or walk through web forms.',
    contextHint: 'Tip: user can use SailFish browser automation to fetch data or interact with web pages',
  },
  {
    text: 'For desktop apps without APIs, enable Computer Use so I can click for you.',
    contextHint: 'Tip: user can enable Computer Use so SailFish can operate standalone desktop apps',
  },
  {
    text: 'Watching a webpage for updates? I can monitor changes and alert you.',
    contextHint: 'Tip: user can set up a webpage change watch so SailFish alerts them on updates',
  },
  {
    text: 'Repetitive chores like sorting downloads? Set a watch and let me handle it.',
    contextHint: 'Tip: user can create a file-change or scheduled watch to automate local folder chores',
  },
  {
    text: 'Watches can trigger on schedules, new emails, file changes, or HTTP probes.',
    contextHint: 'Tip: background watches support cron, interval, heartbeat, email, file-change, HTTP, and command triggers',
  },
  {
    text: 'Route important watch alerts straight to your WeChat or Feishu while away.',
    contextHint: 'Tip: watch outputs can be pushed to linked IM channels or desktop notifications',
  },
  {
    text: 'Hook up your email and I can skim new messages for key highlights.',
    contextHint: 'Tip: user can configure email so SailFish can summarize important incoming messages',
  },
  {
    text: 'Filter email watches by sender or subject so only important mail pings you.',
    contextHint: 'Tip: email watches support sender and subject filters to avoid noisy alerts',
  },
  {
    text: 'Save reference docs in the local Knowledge Base and I will recall them.',
    contextHint: 'Tip: user can store docs in the local Knowledge Base for automatic retrieval in chat',
  },
  {
    text: 'Storing sensitive docs? Lock your local Knowledge Base with a password.',
    contextHint: 'Tip: user can enable password encryption for the Knowledge Base in Settings',
  },
  {
    text: 'Scope Knowledge Base auto-recall to a specific folder so topics stay focused.',
    contextHint: 'Tip: users can restrict automatic Knowledge Base recall to a chosen folder subtree',
  },
  {
    text: 'Export or snapshot your Knowledge Base anytime to move it across machines.',
    contextHint: 'Tip: Knowledge Base supports snapshot backup, export, and restore',
  },
  {
    text: 'View, edit, or clean up what I remember about you anytime in Memory & Docs.',
    contextHint: 'Tip: users can inspect and edit stored personal memories and host notes in Memory & Knowledge Base',
  },
  {
    text: 'If I ever misremember a preference, just correct me in chat and I will update it.',
    contextHint: 'Tip: telling SailFish to correct a remembered fact updates long-term memory right away',
  },
  {
    text: 'Save frequent contacts with me so you can just mention them by name.',
    contextHint: 'Tip: user can keep a contact book with SailFish for quick email and collaboration lookups',
  },
  {
    text: 'If you go offline, connectors pause cleanly and reconnect automatically once back.',
    contextHint: 'Tip: enabled MCP connectors avoid noisy retries offline and auto-reconnect when network returns',
  },

  // 8. Multi-channel, models, extensions & personalization
  {
    text: 'Away from your desk? Message me on WeChat to get things done.',
    contextHint: 'Tip: user can reach SailFish remotely through linked IM channels like WeChat',
  },
  {
    text: 'Beyond WeChat, link Feishu, WeCom, or DingTalk to reach me from work chat.',
    contextHint: 'Tip: SailFish supports WeChat, Feishu, WeCom, and DingTalk remote IM channels',
  },
  {
    text: 'Authorize Feishu and I can read and edit your Feishu docs, sheets, and calendar.',
    contextHint: 'Tip: Feishu OAuth lets SailFish operate Feishu docs, spreadsheets, calendars, and messages',
  },
  {
    text: 'Enable Web Service in Settings to reach me from any browser on your LAN.',
    contextHint: 'Tip: user can enable the built-in Web Service to chat with SailFish from another device',
  },
  {
    text: 'You can also invoke me from any system terminal using the SailFish CLI.',
    contextHint: 'Tip: SailFish includes a CLI command for running tasks or chatting from a system shell',
  },
  {
    text: 'Connect MCP tools in Settings to give me reach into more apps.',
    contextHint: 'Tip: user can configure MCP connectors in Settings to extend available tools',
  },
  {
    text: 'Browse the Skill Market anytime to install community skills on demand.',
    contextHint: 'Tip: users can discover and install additional skills from the Skill Market',
  },
  {
    text: 'Have a custom workflow? Describe it and I can build a reusable skill for it.',
    contextHint: 'Tip: user can use the built-in skill creator to turn recurring workflows into custom skills',
  },
  {
    text: 'Run private offline tasks by connecting a local Ollama model in Settings.',
    contextHint: 'Tip: SailFish supports local Ollama and self-hosted endpoints for offline privacy',
  },
  {
    text: 'Set up Web Search in Settings so I can verify fresh facts online for you.',
    contextHint: 'Tip: configuring Web Search in Voice & Search Settings lets SailFish look up live web info',
  },
  {
    text: 'Unsure which model is fastest? Run the built-in speed benchmark in Settings.',
    contextHint: 'Tip: Settings includes an LLM benchmark tool to compare latency across configured models',
  },
  {
    text: 'Curious about API spend? Check the per-model Token Usage ledger in Settings.',
    contextHint: 'Tip: Settings provides an independent Token Usage breakdown grouped by model',
  },
  {
    text: 'Add your own AI Rules in Settings and I will follow your style in every chat.',
    contextHint: 'Tip: global AI Rules in Settings persist preferred tone, formatting, and working conventions',
  },
  {
    text: 'Want a different vibe from me? Tweak my MBTI style in Awaken settings.',
    contextHint: 'Tip: user can customize SailFish MBTI personality and tone in Awaken settings',
  },
  {
    text: 'Customize my heartbeat checklist in Awaken settings to match your routine.',
    contextHint: 'Tip: users can edit the heartbeat wakeup prompt in Awaken settings',
  },
  {
    text: 'Hands busy? Turn on TTS in Settings and I will read my replies aloud.',
    contextHint: 'Tip: user can enable auto-speak TTS in Settings to hear SailFish replies read aloud',
  },
  {
    text: 'Switch TTS voices or hook up your own speech engine under Voice & Search.',
    contextHint: 'Tip: Voice & Search Settings lets users pick TTS voices or configure custom speech providers',
  },
  {
    text: 'Want a fresh look? Switching UI themes updates terminal colors to match.',
    contextHint: 'Tip: user can switch themes in Settings and terminal colors automatically harmonize',
  },
  {
    text: 'Set the theme to Follow System so light and dark mode switch with your OS.',
    contextHint: 'Tip: Follow System mode automatically toggles dark and light themes with the OS',
  },
  {
    text: 'Zoom the interface up or down anytime—click the percentage to reset to 100%.',
    contextHint: 'Tip: UI zoom can be adjusted anytime and reset to 100% by clicking the zoom percentage',
  },
  {
    text: 'Rebind almost any shortcut in Settings—it warns you right away on conflicts.',
    contextHint: 'Tip: Shortcut Settings allows customizing keybindings with built-in conflict detection',
  },
  {
    text: 'Low on system drive space? Move the entire SailFish data folder in one click.',
    contextHint: 'Tip: Settings supports migrating the SailFish data directory to another drive automatically',
  },
  {
    text: 'Switching machines? Use one-click full backup in Settings to pack it all.',
    contextHint: 'Tip: user can export a full backup zip of configs, chats, watches, and memory in Settings',
  },
  {
    text: 'Skip digging through menus—just ask me to change themes, email, or MCP setup.',
    contextHint: 'Tip: SailFish can modify app settings, email/calendar accounts, and MCP connectors via chat',
  },
]
