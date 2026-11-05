# command-audit SPEC

> 命令执行风险审计模块：评估 Agent 要执行的命令是否安全。
> 供 `exec` / `execute_command` 工具调用。

## 设计目标

- **日志和会话历史可以只读**：秘书要能打开应用日志和会话记录，用来回溯对话、排查消息有没有到。不能改、不能删这两处。
- **其余应用数据仍完全不能碰**：凭据、安全规则、配置等照旧读和写都拦。不开放整个数据目录。
- **不做第二套查询口**：已有历史搜索；再放开只读文件访问即可，不为日志另做专用接口。
- **硬墙只拦毁机，不拦改得回来的事**：在根目录或引导分区上改权限、改属主，先问再跑，不直接拒绝。删根、格式化根目录或引导分区、格式化 Windows 系统盘（C:），照旧硬拒。格式化某块数据盘或 U 盘先确认，不硬拒——`/dev/sdX` 看不出哪块是系统盘，不猜；C: 就是系统盘，不跟它们混。
- **用户可以加严硬拒，不能放松内置硬墙**：设置里可以把某条命令标成永远硬拒，也可以把已经认识的命令升成硬拒。删根、格式化系统盘、碰凭据这类内置硬墙关不掉。秘书看不见、也改不了这份名单。
- **硬拒回传原因**：命令被硬拒时，把审计原因原样告诉秘书，只陈述事实，不附加该怎么做。
- **会丢活的 git 操作宽松模式也先问**（2026-09-29）：git 不能只按命令名一刀切，要看子命令和参数。四类定高危：丢掉没提交的改动（强制重置到某次提交、把文件退回成已提交的样子、强制切分支、强制清掉未跟踪的文件）；丢掉存起来的改动或分支（删暂存、清空暂存、强删分支、把已有分支强制挪走）；改写远端（强推、删远端分支、镜像推送、推送时清掉远端多出来的分支、用 `+` 或 `:` 写法强推或删除）；清掉 git 的操作记录（清了之后前面丢掉的提交就找不回来）。
  - 普通推送不升级：会让别人看见，但不覆盖远端已有的提交，宽松模式照旧不问。
  - 提交、暂存、合并、变基、改上一次提交、把当前分支改名也不升级：不丢东西，或者还能从 git 的操作记录里找回来。
  - 只演示不做的清理和推送不算；只把文件移出暂存区、不动工作区的退回也不算。
  - 光看命令分不清「切到某个分支」和「把某个文件退回」时不猜，只拦能确定会丢改动的写法；因此不带 `--` 的单个文件退回会漏掉，这是已知代价。
- **查看用的子命令按安全算**（2026-10-21）：`systemctl`、`docker` 这类整条按中风险算的运维命令，查看状态的子命令（看服务状态、列容器、看容器日志）算安全；其余子命令照旧中风险，表上没列的子命令不认。一批常用的查看命令（看系统日志、看网络连接和地址、看负载和 IO）收进表里；会一直跑下去不自己结束的写法（跟着日志往下看）、会清东西的写法不算安全。严格模式照旧什么命令都问（安全级也问），这条只影响宽松模式、评审员核查和伙计远程。
- **只读判定比「安全」更严**（2026-10-21）：评审员在本机核查、伙计在远程跑命令，都只接受只读的命令。安全级不等于只读，所以另有四条：完整解析、没有不认识的命令；每个命令本身是安全级；没有写文件的重定向；会写文件的命令、带一段内联程序的命令（比如 `awk` 的程序里能写文件、调别的命令）一律不算只读。远程按远程的处境判：不把本机的临时目录、工作区、主目录当成远程的，用户为本机加的信任规则不算数。放到后台运行的写法（命令末尾加 `&`）不算只读；写文件的重定向不论目标是什么（包括看不出目标的 `>&`、目标是变量或替换结果）都不算，只有丢进 `/dev/null` 和复制到标准输出/错误的写法放行。
  - 远程另外不接受：`sudo`、`env` 这类转手执行别的命令的写法，带变量或命令替换、看不出值的参数；命令前面带变量赋值的写法（`LD_PRELOAD=… cmd` 这类）也不收；`git` 只收查看类子命令（状态、日志、差异），且不收 `-c`、`--git-dir`、`--work-tree` 这类能改变 git 行为或指向别处仓库的选项，`hostname`、`date`、`uniq` 这类「带参数就是在改东西」的写法也不收。
  - 已知限制：命令行解析会把单横线的连写拆成单个字母，`find -name`、`ip -brief` 这类选项认不出来，只能按不安全拒绝。
- **高危命令不因输出丢进黑洞或临时目录而降级**：把输出重定向到 `/dev/null` 或自由区，只说明写的那个文件无害，命令本身的危险不变，照样先问。

## 职责

1. **风险分级**：safe / moderate / dangerous / blocked
2. **双通道（AST）**：
   - Unix / Windows cmd 回退：命令经 `@questi0nm4rk/shell-ast` 解析为 AST
   - **Windows PowerShell（默认 shell）**：经官方 `Parser::ParseInput`（`pwsh-extract.ps1`）解析
   - 拆出子命令 + flags + 参数 + 重定向，再走白名单 + 路径分区
3. **路径分区审计**：根据 cwd + 路径所在 zone（free/protected/workspace/outside）调整风险；`resolveCommandPath` 会解开 shell 转义并展开 `~`/`~/`（避免 `~/Desktop` 相对 scratch 误入 free）
4. **Fail-Closed**：解析失败 / 未知命令按 `executionMode` + 用户可配 `commandRiskPolicy` 选档（默认 strict→dangerous、relaxed/free→moderate）；写操作动态路径 -> dangerous

## 模块结构

```
command-audit/
├── types.ts              # AuditedCall / AuditContext / CallRiskAssessment
├── whitelist.ts          # CommandRule + splitArgv + normalizeFlags + 内置白名单
├── user-command-rules.ts # 用户追加命令规则（持久化）
├── resolve-argv-rule.ts  # getArgvCommandRule：内置优先，其次用户规则
├── indirection-guard.ts  # 间接执行守卫（命中 -> dangerous）
├── assess-call.ts        # 单条 AuditedCall 评估（guard -> 规则 -> 路径分区）
├── assess-shell.ts       # 审计入口 + defaultAuditContext
├── extract-calls.ts      # bash shell-ast 解析 + unwrap（bash -c 递归）
├── extract-pwsh-calls.ts # PowerShell 官方 AST 提取（Windows 默认 shell）
├── pwsh-extract.ps1      # Parser::ParseInput 子进程脚本
├── confirm-policy.ts     # isHardBlocked + riskNeedsConfirm（blocked 硬拒；strict 全确认）
├── fail-closed-policy.ts # 解析失败 / 未知命令 按 mode+policy 选档
├── workspace-guard.ts    # 路径分区 zone 计算 + 系统路径黑名单
├── risk-level.ts         # maxRisk 聚合
└── __tests__/            # 单元测试
```

## 数据流

```
   shell 命令字符串
        │
        ▼
 ┌──────┴──────┐
 │ Win PS 默认? │
 └──────┬──────┘
   yes  │  no
        ▼       ▼
 extractPwsh   extractAuditedCalls (shell-ast)
   AuditedCalls
        │
        ▼
  assessAuditedCall
        │
        ▼
 ① indirection-guard   ← 命中标 dangerous（非 blocked）
        │
        ▼
 ② getArgvCommandRule  ← 内置 ARGV + 用户命令规则
        │
        ┌──────┴──────┐
        │ 无 rule     │ 有 rule
        ▼             ▼
   assessUnknownCall  assessCommandFlags -> 路径分区
        │             │
        └──────┬──────┘
               ▼
        CallRiskAssessment (level + reasons + pathZones)
               │
               ▼
        ③ 路径守卫（workspace-guard）
               │
               ┌──────┬──────┴──────┐
               │      │             │
               ▼      ▼             ▼
        userData   critical       hardened/其他
        禁区       系统路径
        (读+写)    (写)          
           │        │             │
           ▼        ▼             ▼
        blocked  blocked    dangerous/safe/...
```

## 核心不变量

### 1. 命令拦截是"安全性补充"，主防线是 executionMode

- 真正高风险场景 -> 用户切 strict（全确认）
- 日常使用 -> relaxed（危险命令确认）
- 信任 AI 自主 -> free（自担风险）

guard 把"确实危险的间接执行模式"鉴别出来标 dangerous，让 strict/relaxed 弹确认时理由清楚。**free 模式照常放行**--用户既然选了信任，不该由 guard 越俎代庖硬拦。

### 2. blocked 级别只留给不可逆伤害

`blocked` 表示"绝对禁止"，不受执行模式影响。触发条件：
- **删除或覆写** critical 系统路径（`/`、`/boot`）——不可逆系统灾难
- 访问 **userData 禁区**（凭据等安全文件读+写都拦；日志和会话历史只允许读）

在 critical 路径上**只改权限或属主**不是毁机：改得回来，标危险（先确认），不硬拒。
写 **hardened 系统路径**（`/etc`、`/dev`、`/sys` 等）仍标危险（弹确认放行）。间接执行也标危险，不标 blocked。

### 3. 自由区降级只认「执行前就能确定位置」的目标（写/删）

审计**不模拟 shell 的当前目录**（子 shell、PTY 实际所在目录都无法静态证明）。写/删操作降级为
safe（免确认）的前提是：目标的真实位置在执行前就能完全确定，并且落在自由区。能确定的只有两种：

1. 路径**词法上是绝对路径**（`/…`、`~/…`、Windows 盘符/UNC）；
2. 相对路径，但整条命令里**有且只有一个** `cd 绝对路径`，它位于最前面那串用 `&&` 连接的命令里，
   相对路径出现在这个 `cd` 之后。`cd` 失败时后面的命令不会执行，成功时后面的相对路径落在哪里
   是确定的，就按这个目录算。那一串后面可以接 `|| 备选命令`（`cd 目录 && rm x || echo 没有`，
   智能体最常写的收尾）：备选命令只在前面那串失败时才跑，不改变那一串里的目录；但备选命令里的命令
   自己不认这个目录（`cd` 失败时它们在原来的目录跑），相对路径照旧要确认。

除这两种以外，一律不降级，按「outside」处理、保持命令基线（`rm` → dangerous → relaxed 弹确认）：
没有 `cd` 的相对路径；用 `;` 连着的 `cd`，或 `||` 连在 `cd` 前面、中间（`cd` 失败了后面照样跑）；放在子 shell、花括号块、
函数、管道、后台里的 `cd`；`cd` 的目录里带变量、通配符或 `..`；整条命令里出现第二个
`cd`（含 pushd / popd）；`source`、`eval` 这类会在当前 shell 里执行不明内容的写法；定义了函数的命令。

路径里带花括号展开（`{a,b}`、`{x,../../y}`）的，不论绝对还是相对一律不降级：字面上落在自由区，
展开之后可能落到别处（`rm -rf /tmp/{x,../../Users/me/Desktop/foo}` 实际会删到桌面）。

做法是「只认一种写得死的形状，其余全部照旧」，而不是去逐个堵 shell 的花样。认错的后果只是多问一次，
不会少问一次。

`cd` 本身只是换目录、不碰任何文件，算只读的已知命令。以前它被当成未识别命令，带 `cd` 的命令整体
都会被拖到中危（用户开了「中危也确认」时，每条带 `cd` 的命令都要问）。

背景：曾出现 `cd ~/Desktop && rm foo.txt` 被按审计默认目录（scratch）解析成自由区、宽松模式免确认
删掉桌面文件。当时的结论是「跟踪 `cd` 是补丁式方案（子 shell、`bash -c`、变量仍会漏）」，于是一律只认
绝对路径。后来发现智能体几乎每条命令都写成 `cd 绝对路径 && rm 相对路径`，提示词里提醒了也不改，
每条都白白多问一次（开着替我审批时还多花一次评审）。所以改成上面的做法：`cd` 之后按它定下的目录算，
`cd ~/Desktop && rm foo.txt` 算出来就是桌面，仍然要确认。

已知局限（不在这里解决）：审计看的是命令执行之前的样子。同一条命令里前面的命令可能先改变目录结构
（比如先建一个指向别处的软链、再 `cd` 进去）；持久终端里之前装下的别名、函数也可能改变 `cd` 的含义。
这两类对绝对路径早就如此，直接跑一段脚本更是绕得过，这里不另行处理。

代价（已接受）：Agent 想在 scratch 免确认，写绝对路径，或先 `cd 绝对路径 &&` 再写相对路径；
system prompt 已同步此约定。
升级方向的检查（userData 禁区 / critical / hardened / protected / workspace）也按这个目录算，
比以前按默认目录猜得准：`cd` 进凭据目录再动相对路径，以前会算到 scratch 去，现在会被拦住。

### 4. normalizeFlags 只拆合并短 flag

`normalizeFlags` 只拆长度 ≤ 4 的短 flag 合并（`-rf` -> `-r -f` + 保留原 `-rf`），保留 `-print`/`-exec`/`-delete` 等多字母长 flag 不被误拆。`assessCommandFlags` 对未知 flag 回退检查"是否由已知单字符 flag 组合而成"（`-lart` 不误报）。

## 风险等级

| 等级 | 含义 | strict | relaxed | free |
|---|---|---|---|---|
| safe | 只读，工作区内 | 确认 | 放行 | 放行 |
| dangerous | 高危：不可逆破坏/提权/关机/防火墙/账户（dd/mkfs/sudo/reboot/iptables/userdel 等）/ 会丢掉没提交改动、删掉暂存或分支、改写远端的 git 操作 / 写 hardened 系统路径 / 在 / 或 /boot 上改权限或属主 / 解析失败与未知命令（strict 默认） | 确认 | 确认 | 放行 |
| moderate | 写 protected 或 workspace 内 / 未知命令（relaxed 默认）/ 轻度写（mv/touch/chmod 普通路径）/ 日常运维（pip/brew/docker/kill/systemctl/mount/crontab 等） | 确认 | 放行 | 放行 |
| **blocked** | 删除或覆写 critical 系统路径（/ /boot），或碰 userData 禁区（含改/删日志和会话历史） | **拒绝** | **拒绝** | **拒绝** |

注意：blocked 是硬墙（不可逆伤害），dangerous 是风险标记（先确认）。在根目录改权限不算毁机。

### Fail-Closed 兜底（解析失败 / 未知命令 / 间接执行 / 动态路径）

| 场景 | strict 默认 | relaxed / free 默认 | 可配置？ |
|---|---|---|---|
| AST 解析抛错 / 无可审计子命令 | dangerous | moderate | 是 |
| 白名单未命中 | dangerous | moderate | 是 |
| 间接执行（node -e / python -c 等） | dangerous | moderate | 是 |
| 动态路径（写命令） | dangerous | moderate* | 是 |

\* 高危命令（`baseLevel=dangerous`，如 rm）动态路径保底 dangerous，策略只能升级不能降级。

其它开关（同属 `CommandRiskPolicy`）：
- `relaxedConfirmModerate`：宽松模式是否也确认 moderate（默认 false）
- `outsideWritesUpgrade`：工作区外 safe 写是否升 moderate（默认 false）
- `extraFreeDirs`：额外自由区绝对路径列表
- `subAgentBlockDangerous`：额外禁止伙计做高风险（默认不禁止；不禁止时跟主人同一道门。硬墙仍拦）

用户可在「设置 → 安全与权限 → 风险策略」修改；`AuditContext` 经 `auditContextFromConfig` 注入。

### 系统路径分级（仅对写操作生效）

| severity | 路径 | 删除/覆写 | 改权限或属主 | 说明 |
|---|---|---|---|---|
| critical | `/`、`/boot` | blocked | dangerous | 删根、格式化这两处仍硬拒；Windows 格式化 C: 仍硬拒；格式化其它盘符或 `/dev/sdX` 先确认；改权限或属主先问再跑 |
| hardened | `/etc`、`/dev`、`/sys`、`/proc`、`/System`、`/Library`、`/root` 等 | dangerous | dangerous | 有风险但可恢复，或存在合法操作（如往设备里烧录） |

**黑洞设备豁免**：`/dev/null`、`/dev/stdout`、`/dev/stderr` 作为写重定向目标时直接判 safe（写它们等于丢弃或重定向输出）。命令参数中的 `/dev/null` 不受此豁免影响。

**userData 禁区**：userData 下默认读+写都 blocked（保护凭据、安全规则等）。例外：工作区与技能目录可读写；日志和会话历史只允许读，改或删仍 blocked。复制（`cp`）只把最后一个路径当作写入，前面的来源按读取检查，因此可以把会话历史里的粘贴图复制到工作区；写进历史目录仍然硬拒。用 `-t` 或 `--target-directory` 指定目标时，分不清哪个参数是写入，涉及的路径全部按写入检查；`--target-directory=路径` 里的目录同样按写入检查。

## 依赖

- `@shared/types/agent` -- RiskLevel / ExecutionMode
- `@questi0nm4rk/shell-ast` -- bash 通道 AST 解析（含 unwrap bash -c）
- PowerShell `System.Management.Automation.Language.Parser` -- Windows 默认 shell AST（`pwsh-extract.ps1`）
- `../tools/file` -- getScratchPath / getWorkspacePath

## 测试

```bash
npx vitest run electron/services/agent/command-audit/__tests__/
```

覆盖：
- 白名单匹配（safe/moderate/dangerous）
- 用户命令规则追加 / 内置冲突拒绝 / 合并查找
- 路径分区（free/protected/workspace/outside/system）
- indirection-guard（解释器内联 / 包装器 / 调度器 / 结构性 flag）
- shell 通道 unwrap + 递归审计
- confirm-policy：`blocked` 硬拒绝（`isHardBlocked`）；其余由 `riskNeedsConfirm` — strict 全确认；relaxed 确认 dangerous；free 不确认

## 变更历史

- 2026-11-05：`cp` 只把最后一个路径当写入，来源按读取检查。粘贴图在会话历史里，复制到工作区不再被当成改历史而硬拒；写进历史目录仍硬拒。`-t` / `--target-directory` 分不清目标，涉及的路径全部按写入检查
- 2026-10-23：认得 `cd 绝对路径 && … || 备选命令`（验收时发现智能体常在末尾接 `|| echo …`，整条被当成不认的写法）；备选命令里的命令不认锚点
- 2026-10-23：路径带花括号展开的写/删不再降级为免确认（修复 `rm -rf /tmp/{x,../../…}` 字面落在临时目录、实际删到别处）
- 2026-10-23：认得 `cd 绝对路径 && 相对路径`（不变量 3）。整条命令里只有一个 `cd 绝对路径`、在最前面的 `&&` 串里时，后面的相对路径按它定下的目录算；其余写法照旧不降级。同时 `cd` 之后的相对路径也按这个目录做凭据禁区、系统目录检查；`cd` 本身改为只读的已知命令，不再被当成未识别命令
- 2026-08-26：用户命令规则可标硬拒，并可把内置命令升成硬拒（不能放松内置硬墙）；格式化某块盘（`/dev/sdX`、非 C: 盘符）改为危险（先确认），格式化根目录、引导分区或 Windows 系统盘 C: 仍硬拒；硬拒回传审计原因；在 `/`、`/boot` 上改权限或属主改为危险
- 2026-07-18：自由区降级只认词法绝对路径（不变量 3）。相对路径写/删不再按审计 cwd 解析进 free，修复 `cd ~/Desktop && rm foo.txt` 在宽松模式免确认删除工作区外文件
- 2026-07-14：`resolveCommandPath` 展开 `~`/`~/`，修复宽松模式下 `rm ~/…` 误判 free/safe 不弹确认
- 2026-07-13：明确 blocked 不走确认弹窗（硬拒绝）；`riskNeedsConfirm('blocked')` 恒 false，新增 `isHardBlocked`
- 2026-07-13：`riskNeedsConfirm` 修正为 strict 含 safe 全确认（与产品「严格=全确认」一致）；`commandNeedsConfirm` 完全委托
- 2026-07-13：抽出 `riskNeedsConfirm`，文件/Office/邮件/日历/SFTP/技能安装/插件审批统一按 riskLevel × executionMode 决定是否弹窗；命令路径仍用 `commandNeedsConfirm`（strict 含 safe）
- 2026-07-12：Windows 默认 PowerShell 走官方 AST（`extract-pwsh-calls.ts` + `pwsh-extract.ps1`），复用白名单 + 路径分区；新增 cmdlet 规则；cmd 回退仍用 regex
- 2026-07-12：系统临时目录（/tmp、os.tmpdir 等）纳入自由区；确认原因区分「高危命令」与「工作区外升档」；outside 不再误标「需确认」
- 2026-07-12：扩展 ARGV 清单并分档——高危仅保留不可逆/提权/关机/防火墙/账户；chmod/mount/crontab/包管理/容器/kill/systemctl 等为 moderate（写系统路径仍由路径守卫升级）。`assessCommandFlags` 未知 flag 不得低于 baseLevel；indirection 命中且 ARGV 为 dangerous 时保底 dangerous（sudo 在 relaxed 下也确认）
- 2026-07-12：用户命令规则（`user-command-rules.ts`）：可追加未收录命令的 CommandRule；`getArgvCommandRule` 内置优先再查用户表
- 2026-07-12：确认弹窗「加入规则并允许」（`trust-command-offer.ts`）：未知单命令 → `PendingConfirmation.trustCommandOffer`
- 2026-07-12：扩展 CommandRiskPolicy（间接执行/动态路径档位、relaxedConfirmModerate、outsideWritesUpgrade、extraFreeDirs、subAgentBlockDangerous）；授权清单支持手动添加
- 2026-07-12：Fail-Closed 按 executionMode 分档。解析失败 / 未知命令默认 strict→dangerous、relaxed/free→moderate；新增 `CommandRiskPolicy`（配置可改）+ `fail-closed-policy.ts`；设置页「风险策略」可编辑四档
- 2026-07-09：系统路径分级。引入 `severity: critical | hardened` 字段，`/`、`/boot` 保持 blocked（critical），`/etc`、`/dev`、`/sys` 等降为 dangerous（hardened，弹确认放行）。新增 `DEV_NULL_EXEMPTIONS` 豁免 `/dev/null`、`/dev/stdout`、`/dev/stderr`（写重定向到黑洞设备直接 safe）。修复只读命令带写重定向时命令参数被误判为写路径的 bug（`find /tmp 2>/dev/null` 不再被拦）。修复 `whitelist.ts` 重复 `env` key 警告
- 2026-07-09：收口为单通道（AST）。砍掉 argv 通道入口（`assess-argv.ts` / `exec_argv` 工具 / `spawnArgv`），`defaultAuditContext` 移至 `assess-shell.ts`。理由：shell 通道已 AST 化，审计精度与 argv 通道趋同；Agent 场景无不可信输入注入，`shell:false` 的注入面优势不成立；双工具增加 AI 选择负担且 shell 通道是 bug 温床
- 2026-07-07：新增 indirection-guard，修 node -e / python -c / env bash -c 漏洞
- 2026-07-07：guard 返回值从 blocked 调整为 dangerous（命令拦截是安全性补充，
  主防线是 executionMode；blocked 只留给路径守卫）
