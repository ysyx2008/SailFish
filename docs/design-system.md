# 旗鱼界面设计规范

- 日期：2026-12-14（依据 develop `a991ea34` 时的界面整理）
- 适用：桌面端所有界面——侧栏、对话、输入框、首页、终端页、弹窗、浮层、全屏页、设置。
- 读者：要新做或改动界面的人和智能体。照着本文做，应当得到与现有界面同一种观感。

本文是「这一版界面长什么样、为什么这样」的总规范。专项细则不在这里重复，以各自文档为准：

| 范围 | 细则所在 |
|---|---|
| 控制面板（设置） | `src/components/Settings/SPEC.md`（设计目标与行为契约）、`src/components/Settings/kit/`（基础件） |
| 窗口壳层、第一排、侧栏开合、顶栏按钮 | `src/APP_SPEC.md` |
| 对话面板、输入框、折叠、滚动与发送动画 | `src/components/AIPANEL_SPEC.md` |
| 颜色、尺寸令牌的真实取值 | `src/styles/main.css`（主题块与 `:root`） |
| 主题预览与终端配色 | `src/themes/ui-themes.ts`、`src/themes/index.ts` |

产品层面的取舍（主动、少打扰、不让用户动脑）见 `docs/product-philosophy.md`，本文只管视觉与交互形态。

---

## 一、一句话风格

**安静、扁平、跟着主题走的桌面工具。** 参照对象是 Cursor、Linear、Raycast 一类：纯色平面加一道发丝边分层，层级靠字号、字重和文字深浅，颜色只花在真正要用户注意或动手的地方。

整屏的色彩预算留给主行动（输入框、主按钮、当前选中）。卡片、菜单、列表平时都是中性的，鼠标指上去或选中了才透出颜色。只有少数「品牌时刻」（首页吉祥物、首页快速入口悬停）允许一点装饰性的光和浮动。

这一版的方向是从早期的「炫酷」风格（渐变按钮、扫光、发光、悬停放大、字母头像）收敛过来的。最近几次改动都在往同一个方向走：首次引导页整页去掉渐变和光晕、顶栏按钮去掉常驻描边和放大发光、首页标题从渐变字改成纯色、快速入口卡片静态时去掉色相。**新写的界面一律按扁平风格做；仓库里残留的旧风格写法见第七节，不要照抄。**

---

## 二、设计原则

每条后面是它要防的问题，判断拿不准时回到这里。

1. **扁平优先。** 纯色平面 + 1px 边框 + 至多一层很淡的阴影。不用渐变底、渐变字、扫光、外发光，可操作的控件悬停时不放大、不上浮。渐变字在某些主题下会整段透明读不出来；发光和位移多了，界面就显得廉价、躁。
2. **静止时中性，有交互才透出颜色。** 品牌色和强调色出现在悬停边框、选中态、图标底板上，不铺在静止的大块面上。
3. **一块内容只由一层盒子承载。** 里面的东西本身就是卡片或带边框的盒子时，外面那层就不该有。判断方法：去掉外层，读者理解不受影响，它就是多余的。（出处：设置 SPEC）
4. **层级靠排版，不靠色块。** 页名、分组标题、条目名三级依次在字号、字重或文字深浅上递减。分组标题明显比条目名退后。
5. **一个视觉信号只有一种含义。**
   - 强调色边框只表示「这是当前生效 / 选中的那一个」。
   - 连接、运行、失败这类状态用**状态点 + 文字**，不借边框颜色。
   - 红色只给不可逆操作和「放弃一道保护」的选项（如自由模式）。
6. **在全部主题下成立。** 共 12 套主题，深浅都有。只在某一套主题下修好的问题不算修好，不为单个主题打专用补丁（赛博朋克、极光的特效是主题本身的身份，不算补丁）。
7. **尺寸从档位里取。** 间距、圆角、字号各只有几档。取不到合适的值，说明设计意图没想清楚，而不是该加一档。
8. **同一种东西只有一种画法。** 开关、按钮、菜单、浮层提示、输入框各只有一套外观。不为单个页面自制。
9. **文案能让人据此行动。** 行名用名词，按钮用动词；提示要说出具体后果或下一步，否则不写；说明挂在它解释的那一项上，就近出现，不铺成文字墙。报错说清发生了什么、下一步怎么办。
10. **动效只为反馈和空间连续性服务。** 推拉、淡入、轻微缩放可以；呼吸、脉动、无限循环只用在品牌时刻或确实要引起注意的一次性场合。

---

## 三、令牌

组件里**不写裸的十六进制颜色**，颜色一律取 `main.css` 里的变量。唯一的例外是阴影和遮罩用的黑色半透明（`rgba(0, 0, 0, a)`）。

### 3.1 颜色分层

| 层 | 变量 | 用途 |
|---|---|---|
| 结构·底色 | `--bg-primary` `--bg-secondary` `--bg-tertiary` `--bg-surface` `--bg-hover` | 页面骨架、面板、卡片、悬停 |
| 结构·文字 | `--text-primary` `--text-secondary` `--text-tertiary` `--text-muted` | 见下方用法 |
| 结构·边框 | `--border-color` | 所有发丝边与分隔线 |
| 强调 | `--accent-primary` `--accent-secondary` `--accent-rgb` `--accent-contrast` | 主按钮、选中、焦点边框、链接 |
| 装饰 | `--accent-decorative-primary` / `-secondary` / `-rgb` / `-secondary-rgb` | 只用于纯氛围：吉祥物投影、首页背景光斑、柔光 |
| 语义 | `--color-success` `--color-warning` `--color-error` `--color-info`，各带 `-rgb` | 通用反馈，随主题降饱和 |
| 品牌识别 | `--brand-assistant`（紫）`--brand-local`（绿）`--brand-ssh`（蓝），各带 `-end` `-rgb` | 区分助手 / 本机 / 远程，用在图标底板、悬停边框 |
| 产品级固定 | `--brand-vital`（活力绿）`--brand-caution`（警示橙）`--brand-alert`（警戒红） | 跨主题不变的风险三档：低风险允许 / 中风险确认 / 不可逆与危险模式 |
| 对话气泡 | `--chat-user-bubble-bg` `--chat-user-bubble-color` `--chat-user-bubble-border` | 用户气泡，每套主题手工挑色 |

**底色怎么选：**

- 卡片、抬起的块面一律用 `--bg-surface`。它是全部主题里**唯一**稳定亮于面板底 `--bg-secondary` 的底色。别用 `--bg-tertiary` 做卡片：在浅色主题里它和面板同色（卡片看不见），在多数深色主题里它更暗（卡片陷进去）。
- 悬停用 `--bg-hover`；选中项在悬停色基础上加粗文字或加强调色，不另造底色。
- 菜单、弹窗、浮层容器用 `--bg-secondary`，靠边框和阴影从下层分出来。
- 输入框、代码块这类「凹进去」的区域用 `--bg-tertiary`。
- 不要假设五层底色在所有主题里亮度单调递增——蓝色主题就不是。只依赖上面这几条用法。

**文字色怎么选：**

- `--text-primary`：正文、条目名、标题。
- `--text-secondary`：描述、说明、次要信息。**要让人读的字最浅到这一档。**
- `--text-tertiary`：分组标题（眉标）这类结构性弱文字，由 secondary 自动派生。
- `--text-muted`：只给占位符、禁用态、可看可不看的元信息。它在深色卡片上对比度不足 3:1，不能用来写需要阅读的说明。
- 强调色底上的文字用 `--accent-contrast`，不要写死白色——金黄、樱花等主题的强调色很亮，要配深字。

**半透明的写法：**

```css
background: rgba(var(--color-error-rgb), 0.1);
background: color-mix(in srgb, var(--brand-ssh) 12%, transparent);
```

`color-mix` 适合从任意颜色变量派生淡色，不依赖 `-rgb` 变量是否存在。

### 3.2 尺寸档位

定义在 `main.css` 的 `:root`，不随主题变化：

```css
--sp-1: 4px;  --sp-2: 8px;  --sp-3: 12px;
--sp-4: 16px; --sp-5: 24px; --sp-6: 32px;

--radius-sm: 6px;     /* 控件：按钮、输入框、分段项、菜单项 */
--radius-md: 10px;    /* 容器：卡片、面板 */
--radius-full: 999px; /* 药丸、计数徽标 */

--fs-title: 15px;  /* 页面级标题、弹窗标题 */
--fs-label: 13px;  /* 条目名 */
--fs-body: 13px;   /* 正文 */
--fs-desc: 12px;   /* 描述、辅助说明 */
--fs-meta: 11px;   /* 分组标签、徽标、时间等元信息 */
```

新写的样式优先用这些变量。字号按「角色」取，不按像素取，将来整体调字号时不用改调用处。

**档位之外、现行界面里固定使用的几个值**（照现状用，不要再发明新的）：

| 元素 | 取值 |
|---|---|
| 首页大标题 | 26px / 700，字距 -0.4px |
| 引导页步骤标题等次级大标题 | 18px / 600 |
| 菜单、弹窗、浮层容器圆角 | 12px（较小的下拉、提示可用 10px） |
| 首页快速入口卡片圆角 | 12px |
| 输入框外壳圆角 | 16px |
| 顶栏操作按钮圆角 | 5px |
| 侧栏导航项、菜单项圆角 | 8px（紧凑菜单项 6px） |

**字重**只用三档：400 正文；500 条目名、按钮；600 标题、选中项、分组标签。700 只给首页大标题和头像字母这类品牌位。

**不写半像素字号**（12.5px、13.5px 这类）。仓库里残留的几处是旧写法。

数字计数用 `font-variant-numeric: tabular-nums`，让位数变化时不跳动。等宽内容用 `var(--font-mono)`。

### 3.3 阴影

阴影令牌（`--shadow-xs` 到 `--shadow-xl`）定义在 `main.css` 的 `:root`。用法：

| 场景 | 阴影 |
|---|---|
| 静止的卡片 | 无，或 `--shadow-sm` |
| 首页快速入口悬停 | `--shadow-lg` |
| 下拉菜单、弹出面板 | `0 8px 24px rgba(0,0,0,.18)` 到 `0 12px 32px rgba(0,0,0,.35)`，即 `--shadow-lg` 一档 |
| 弹窗 | `0 20px 40px rgba(0,0,0,.3)` 左右，即 `--shadow-xl` 一档 |

`--shadow-glow` / `--shadow-glow-strong` 是旧风格的发光，新界面不用。

### 3.4 动效

| 场景 | 时长与曲线 |
|---|---|
| 悬停换底色、换字色 | 0.12–0.15s，`ease` |
| 控件状态切换（开关、选中） | 0.15–0.2s，`ease` |
| 弹窗、浮层进出 | 0.2s，淡入 + 从 0.97 缩放到 1 |
| 侧栏、抽屉开合 | `--shell-drawer-duration`（0.36s）+ `--shell-drawer-ease` |
| 页面或区块入场 | 0.25–0.3s，`cubic-bezier(0.16, 1, 0.3, 1)`，只做淡入加 ≤12px 位移 |

规矩：

- 写明过渡哪些属性（`background-color`、`color`、`border-color`、`transform`），不写 `transition: all`。
- 开合是推拉，不是闪现；但用户拖边框改宽度时严格跟手，不加惯性。
- 折叠区展开可以平滑撑开，收起不做动画（出处：对话面板 SPEC）。
- 不让东西自己冒出来又消失。系统主动的变化要克制；用户亲手触发的才给明确反馈。
- 有呼吸、弹跳、循环的动画必须处理 `prefers-reduced-motion: reduce`。

---

## 四、基础件与通用形态

### 4.1 按钮

**新界面的通用按钮**（与设置面板、首次引导页同一套）：

```css
.btn {
  display: inline-flex; align-items: center; justify-content: center;
  gap: 6px;
  padding: 6px 14px;
  font-size: var(--fs-body); font-weight: 500;
  color: var(--text-primary);
  background: transparent;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  box-shadow: none; transform: none;
  transition: background-color .2s ease, border-color .2s ease, filter .2s ease;
}
.btn::before { display: none; }              /* 关掉全局按钮的扫光 */
.btn:hover:not(:disabled) { background: var(--bg-hover); }
.btn:disabled { opacity: .5; cursor: not-allowed; }

.btn-primary {                              /* 平的强调色 */
  color: var(--accent-contrast);
  background: var(--accent-primary);
  border-color: var(--accent-primary);
}
.btn-primary:hover:not(:disabled) { filter: brightness(1.1); }

.btn-sm { padding: 4px 10px; font-size: var(--fs-desc); }
```

变体：

- **危险**：透明底、`--color-error` 字、40% 透明度的同色边；悬停加 10% 同色底。会整份毁掉且无法恢复的操作，确认时要用户亲手打出指定文字。
- **警示**：同上，换成 `--color-warning`。
- **次要文字按钮**：无边框，`--text-secondary`，悬停变 `--text-primary`。
- **设置面板内的主按钮**是中性的（`--bg-secondary` 底），因为面板里的主次差异不靠强调色表达；这条只在 `.settings-scope` 内生效，由全局样式统一处理。

一组按钮右对齐，间距 8px，主按钮在最右。按钮文字是动词，不重复行名。

**顶栏操作按钮**（面板铺满、侧栏开合、刷新、新建终端、关闭独立面板等）统一用全局的 `.btn-header` / `.btn-icon.btn-icon-header`：22px 方形、16px 图标、5px 圆角，默认无描边、`--text-secondary`；悬停提亮并显示悬停底色，不放大、不发光；键盘焦点显示 2px 强调色描边。导航的前进 / 后退、页签内的小关闭键、系统窗口键不接入这一套。顶栏按钮必须带 `-webkit-app-region: no-drag`（全局类已带）。

**内容区的图标按钮**：28px 方形、6px 圆角、`--text-secondary`，悬停 `--bg-hover` 加 `--text-primary`，不缩放。

### 4.2 图标

- 只用 `lucide-vue-next` 的线性图标，颜色继承文字色（`currentColor`）。
- 常用尺寸：14（行内、标签里）、16（按钮、菜单项、顶栏）、18–20（卡片、空状态）。描边用默认值，只在需要强调的小勾号上加粗。
- 界面里不用 emoji 当图标（设置侧栏现存的 emoji 是待替换的遗留）。
- 分组标题只用文字，不配图标。
- 一排里每个都一样的图标不加——它只占宽度、不帮人区分。

**图标底板**（首页快速入口、引导页卖点、配置卡片的同一做法）：

```css
.icon-tile {
  --tone: var(--brand-assistant);           /* 按用途取品牌色 */
  width: 40px; height: 40px;
  border-radius: 11px;
  display: flex; align-items: center; justify-content: center;
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--tone) 24%, transparent);
}
```

线稿图标 + 极淡同色底 + 一圈发丝边，不加彩色投影。

### 4.3 卡片与列表行

- **卡片**：`--bg-surface` 底、1px `--border-color`、`--radius-md`。静止时不带色相、不带阴影或只有 `--shadow-sm`。
- **可点击卡片**的悬停：边框换成该卡片的品牌色或强调色，底色叠 5% 同色。首页快速入口额外允许上浮 3px + `--shadow-lg`，这是品牌时刻，其他地方的卡片不上浮。边框宽度始终 1px，悬停不加粗（加粗会引起内容抖动）。
- **设置行**：左边名称（13px / 500）+ 描述（12px，`--text-secondary`，限宽约 46em），右边控件；最小高度 44px，行间用发丝分隔线，最后一行不画线。
- **相关的项归入同一张卡**，不一项一卡。一张卡里只放扁平的行，不再套带边框的盒子。

### 4.4 导航与分组标签

- **侧栏导航项**：高 34px、左右内边距 10px、图标与文字间距 10px、圆角 8px；默认 `--text-secondary`，悬停 `--bg-hover` + `--text-primary`，当前项保持悬停底色并加粗到 600。
- **分组标签（眉标）**：11–12px、600、字距 0.05em、`--text-tertiary`。侧栏、设置、首页用同一套。不用 `text-transform: uppercase`——对中文没用，只留下多余字距。
- **计数徽标**：高 18px 药丸，底色 `color-mix(in srgb, var(--text-secondary) 16%, transparent)`，字 11px / 500、`--text-secondary`、等宽数字。
- **提醒点**：6–8px 圆点。打在头像上的加一圈 2px 底色描边把它从头像里抠出来。
- **页内标签条**：只有文字加一道标示当前位置的线，不占强调色块，看起来像导航。别拿分段选择器充当标签条——分段选择说的是「这个设置取这个值」，标签条说的是「你正在看这一块」。

### 4.5 菜单与弹出面板

```css
.menu {
  padding: 6px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, .35);
}
.menu-item {
  display: flex; align-items: center; gap: 10px;
  height: 34px; padding: 0 10px;          /* 紧凑菜单：32px / 0 8px / gap 8px */
  border-radius: 8px;
  font-size: var(--fs-body);
  color: var(--text-primary);
  background: transparent;
  transition: background .12s ease;
}
.menu-item svg { color: var(--text-muted); }
.menu-item:hover, .menu-item:focus-visible { background: var(--bg-hover); outline: none; }
.menu-item:hover svg { color: var(--text-primary); }
.menu-sep { height: 1px; margin: 4px 6px; background: var(--border-color); }
```

- 右侧的快捷键、提示用 11px `--text-tertiary`。
- 二级菜单与主菜单之间留桥接区，鼠标斜着滑过去时不收起。
- 点外面、按 Esc 就收起，包括点到会拦截点击的入口（进设置、开别的菜单）。
- 弹出面板挂到 `body`（Teleport），避免被父级 `overflow` 裁掉。

### 4.6 弹窗

- 遮罩：`rgba(0, 0, 0, .5)`，最多加 4px 背景模糊（大面积模糊会拖慢动画，设置里的模型配置弹窗已经去掉了）。
- 容器：`--bg-secondary`（全屏式向导可用 `--bg-primary`）、1px 边框、12px 圆角（大弹窗 14px）、`--shadow-xl` 一档阴影。确认框宽 360px，带输入或第三个按钮时 420px。
- 结构：头部（内边距 14px 18px、下分隔线、标题 15px / 600，可带一枚状态色图标）→ 正文（16px 18px、13px、`--text-secondary`、行高 1.55）→ 底部（12px 18px、上分隔线、按钮右对齐、间距 8px）。
- 进出：0.2s 淡入加 0.97 缩放。
- 层级：确认框高于所有二级窗口（项目里确认框用 200000，二级窗口 10000）。

### 4.7 悬浮提示

Electron 下原生 `title` 不可靠，也会被裁切。需要提示时用 `useHoverTip`（`src/composables/useHoverTip.ts`）配合 `HoverTipOverlay`：

- 按钮类提示延迟 500–700ms，接近系统提示；文件图标、能力标记这类「看到就想知道」的提示即时出现。
- 样式：`--bg-secondary`、1px 边框、6px 圆角、12px 字、轻阴影；单行默认截断，较长说明开 `wrap`。
- 必须让键盘和读屏也能拿到同样的信息（`aria-label` 或可见文字）。

### 4.8 输入控件

- **输入框 / 下拉**：`--bg-tertiary` 底、1px 边框、`--radius-sm`；聚焦时边框变 `--accent-primary`，不加大面积光晕。占位符 `--text-muted`。
- **开关**：40×22，关时 `--bg-secondary` 底 + 边框、滑块 `--text-muted`；开时强调色填充、滑块 `--accent-contrast`；有 `focus-visible` 描边。单个开 / 关一律用开关，只有多选才用勾选框。
- **分段选择**：外框 `--bg-secondary` + 边框 + 2px 内边距；选项等宽（最小约 76–88px）、12px 字；选中项强调色底 + `--accent-contrast` 字；「放弃保护」的档位选中时用警示红。选项不超过三四个且文字短才摊开，否则用下拉。
- **滑块**：常驻显示当前读数。
- **密钥输入**：用 `src/components/common/SecretInput.vue`，行为见设置 SPEC。
- 下拉优先用 `src/components/common/AppSelect.vue`，不用系统原生下拉（外观无法跟主题）。

设置页里这些控件一律用 `Settings/kit` 的基础件（`SettingToggle`、`SettingSegmented`、`SettingInput`、`SettingSelect`、`SettingSlider` 等），不要在页面里重写。

### 4.9 状态与提示信息

- **状态**：6–8px 状态点 + 一个词的文字，点和字放一起，不只靠颜色。现行配色（以连接状态为准）：全部正常 `--brand-vital`、连接中 `--accent-primary`、部分异常 `--color-warning`、断开或失败 `--color-error`、未配置 `--text-muted`。
- **只读的现状信息**（「上次异常退出过」「已连接三台」）：有自己的固定形态（设置里是 `SettingNotice`），默认不上颜色；只在真有情况时出现，一切正常时不占位置。
- **告警条**省着用。用多了它就不再意味着「这里要当心」。
- **空状态**：和首页是一家人，沿用首页的卡片与主机块样式，不另起一套（出处：壳层 SPEC「终端页」）。

---

## 五、主要界面的版式

这些是现有界面里定型的做法，新界面在同类位置上照此对齐。

### 5.1 窗口与第一排

- 没有系统标题栏。每个面板顶到窗口上沿的那一排既是功能行，也是拖窗口的区域；行里的按钮让出来能点（`-webkit-app-region: no-drag`）。
- 第一排高 38px（与对话顶栏同源）；侧栏顶与主区顶必须齐平。
- macOS 最左的一排给红绿灯让位：`--mac-traffic-light-inset`（68px）；紧挨红绿灯的是文字标题时多留一档呼吸。同排图标与红绿灯在同一水平中线上。
- Windows 的三个窗口键浮在第一排右侧，该排自己让位。
- 详细规则见 `src/APP_SPEC.md`「没有标题栏」一节。

### 5.2 侧栏

- 默认宽 320px（`--sidebar-width`），可整块收起（不是收成图标窄栏），开合走抽屉节奏。
- 上部是「地方」导航（新对话、联络、终端……），中部是最近对话，底部是秘书行（头像 28px 圆形、名字 13px / 600、下方一行 11px `--text-tertiary` 的低频信息）。
- 已觉醒状态用头像外一圈 1px `--brand-vital` 表示，不另写文字。

### 5.3 对话

- 气泡最大宽度 85%，内边距 10px 14px，13px，行高 1.5。
- 用户气泡：`--chat-user-bubble-bg` 底、`--chat-user-bubble-color` 字，圆角 `12px 12px 4px 12px`（右下收尖）。
- 助手气泡：`--bg-surface` 底，圆角 `12px 12px 12px 4px`（左下收尖）。
- 气泡里的代码块用等宽字 12px；Markdown 正文样式统一在 `src/styles/markdown-content.css`，不在组件里另写一套。
- 过程折叠不加装饰：没有左侧图标、没有底色，左边缘与正文对齐，箭头紧跟文字右侧。

### 5.4 输入框

- 外壳 `--bg-surface`、16px 圆角、无边框，一层很轻的投影（`0 2px 8px rgba(0,0,0,.15)`）加 1px 顶部内高光。
- 有附件、引用、排队条目时，外面统一一层 `--bg-secondary` + 边框 + 16px 圆角的容器，内部各区用分隔线隔开，不再各自带框。
- 主操作键落在右下角，四边内边距相等，让它到右边和下边的距离一致。
- 加号菜单、技能面板与普通菜单是一家人（第 4.5 节）。

### 5.5 首页

- 内容列最大宽 760px，上下左右居中，四边至少 40px 留白。
- 头部：吉祥物 88px（带 `--accent-decorative-rgb` 轮廓投影、轻浮动）+ 26px 标题 + 13px 副标题。标题用纯色，不用渐变字。
- 快速入口：4 列等宽网格、间距 14px；卡片静止时全中性，悬停透出品牌色边框（第 4.3 节）。
- 背景只允许极淡的装饰色光斑（透明度 0.03–0.04）。

### 5.6 设置

完全按 `src/components/Settings/SPEC.md` 和 `Settings/kit` 做：`SettingsPage`（页头：页名 + 一句说明 + 整页操作）→ `SettingsGroup`（眉标在卡片外）→ `SettingRow`。新设置页只拼基础件，不写本页样式。基础件缺能力时补基础件，不让页面绕过去。

---

## 六、文案

- 用用户的词，同一件事全应用一个叫法；页名与侧栏名取同一个来源。
- 行名是名词（这是什么），按钮是动词（对它做什么）。
- 只在特定场合才用得上的动作，说明里交代场合，且只交代一遍。
- 不写用户没法据此行动的提示（「请确保设备安全」这类）。
- 所有界面文字走 i18n（`src/i18n/locales/zh-CN`、`en-US`），不在模板里写死中文或英文。英文通常更长，按钮和档位要能容纳。
- 给模型看的文案（提示词、工具描述）不属于界面文案，改之前用 `agent-prompt-writing` 技能。

---

## 七、遗留写法：不要照抄

仓库里还能看到下面这些，属于收敛前的旧风格或已知问题。新代码不要用；顺手经过时可以收掉，但不要为此单独大改。

| 遗留 | 现状 | 新代码怎么做 |
|---|---|---|
| 全局 `.btn` / `.btn-primary` 默认样式 | 渐变底、扫光、悬停上浮和发光，仍有 30 多个文件直接使用 | 按第 4.1 节的扁平按钮写（待对齐：是否把全局默认样式整体换成扁平版） |
| `main.css`「动画效果库」「全局视觉效果」「UI 现代感增强 v8.5」三段 | 毛玻璃、发光、渐变字、闪光按钮、卡片悬浮、涟漪等工具类 | 不使用；需要动效按第 3.4 节写 |
| 输入框全局聚焦光晕 | `.input:focus` 带两层装饰柔光 | 聚焦只换边框色 |
| 未定义的颜色变量 | `--accent`、`--bg-active`、`--danger`、`--color-danger`、`--success-color`、`--accent-color`、`--hover-bg`、`--accent-green` 等在组件里被引用，但从未定义，实际一直在用写死的兜底色，不跟主题 | 只用第 3.1 节列出的变量；写 `var(--x, 兜底)` 前先确认 `--x` 真的存在 |
| 半像素字号、零散圆角 | 12.5px、13.5px、9px、7px 等 | 取第 3.2 节的档位或固定值 |
| 设置侧栏 emoji 图标 | 设置导航用 emoji | 待换成单色线性图标 |
| 注释里的「stylelint 强制」 | `main.css` 与设置方案文档写着有 stylelint 约束令牌，仓库里实际没有这份配置 | 目前靠审查把关（第八节清单） |
| `main.css` 注释说默认主题是 blue | 实际默认是 `dark`，并默认跟随系统深浅 | 以 `packages/shared-types/src/theme.ts` 为准 |

---

## 八、交付前自查

改完界面，逐条过一遍：

- [ ] 颜色全部来自第 3.1 节的变量；没有裸十六进制、没有引用不存在的变量。
- [ ] 卡片用 `--bg-surface`；要读的字最浅到 `--text-secondary`；强调色底上的字用 `--accent-contrast`。
- [ ] 尺寸取自档位；没有半像素字号；字重只有 400 / 500 / 600。
- [ ] 没有渐变、扫光、发光、悬停放大或上浮（品牌时刻除外）。
- [ ] 没有盒子套盒子；相关的项在同一张卡里。
- [ ] 边框颜色只表示选中 / 生效；状态用点加文字。
- [ ] 按钮、菜单、开关、提示、输入框用现成的形态或基础件，没有自制一套。
- [ ] 可点的控件有悬停态、禁用态，键盘可达且焦点看得见。
- [ ] 带循环或弹跳的动画处理了「减少动态效果」。
- [ ] 文字走 i18n；英文下不溢出、不截断关键信息。
- [ ] 顶到窗口上沿的那一排可拖窗口、按钮可点、给红绿灯或窗口键让了位。
- [ ] 至少在默认深色、浅色和一套彩色深色主题（如蓝色）下截图看过。

**怎么看界面**：AI 不自己跑 `npm run dev`，用 `ui-e2e-quiet` 技能（`scripts/ui-e2e/launch.mjs` 的 `launchApp` + 临时数据目录）启动隐身、静音的真实窗口截图；切主题后再截一张对比。需要用户亲眼确认的，交付时给 `review <名字>` 命令。
