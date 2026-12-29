/**
 * 联络工作台贡献给 Agent 的专属工具（仅 __companion__ 注册，见 sailfish.getAvailableTools）。
 *
 * 信任模型（转述制）：confirm 只把用户的决定传达给任务 Agent；
 * create 的 full_auto 只在用户明确声明时使用。
 */

import type { AgentRoleToolDefinition } from '@sailfish/workbench-sdk/role'

export const MANAGE_TASKS = 'manage_tasks'

export const COMPANION_WORKBENCH_AGENT_TOOLS: readonly AgentRoleToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: MANAGE_TASKS,
      description: `管理这台电脑上所有的任务，不限联络自己创建的。

- list：任务摘要（标题、状态、待确认详情、task_id）。正在跑和待确认的排在最前，其余按最后活跃，已结束的也在里面。每页 20 条，用 page 翻页。给 query 时只列出标题、用户交代的话、结果或对用户说过的话里含这个词的任务，与 search_history 的关键字搜索同一套；给 start_date / end_date 时按任务最后活跃的日期筛（与侧栏分组一致），格式同 search_history。
- inspect：某个任务最近的步骤摘要与产出物清单。需要 task_id。需要读取任务的完整最终答复（例如回执超长仅带预览时），传 include_result=true，可配合 result_offset（字符偏移，默认 0）和 result_limit（单次最多返回字符数，默认 8000）分段只读拉取。
- create：新开一场无终端的助手任务。需要 title（一句话标题）和 brief（目标、要求、必要上下文）。可选 cwd（本地已存在的目录路径；未传时默认用户主目录；用户明确指定了项目或路径时传入，仅说「当前目录」且上下文无明确项目路径时可说明默认在用户主目录或先确认）和 attachments（本地文件路径数组，含文档与图片路径，作为附件/文档/图片上下文传给任务，不适用于目录）。任务看不到这条对话，本轮对话信息仅通过 brief 和传入的 attachments 传递，也没有这个工具；任务自身独立加载执行工具、内置技能（含 Word/Excel/PPT 等）、用户技能与 MCP、用户规则与记忆，以及子智能体/专家团能力，批量可并行工作写入同一份 brief 即可。由你开头的这一轮，做完、失败、被停、要用户确认、向用户提问，都会以回执交给你，用户不会直接收到。派出之后这一轮默认直接结束，任务在后台独立运行；回执到了会再叫醒你（若你正在对话则送进当前轮）。没设 full_auto 时，要用户确认的操作先由独立评审员对照任务里交代过的话判断，看不准才问用户；full_auto=true 时不再询问用户，只在用户明确这样说过时使用。
- instruct：往已有任务里再交代一句。需要 task_id 和 message，可选 attachments（本地文件路径数组，作为本次补充消息的附件/文档/图片传给任务）。任务在跑时当场送进；已经停了或只在历史里时，仍是原来那场接着做。message 与 attachments 只有那场任务看得到。由你再交代而接着做的这一轮，回执同样交给你；任务正在跑时这句是补进那一轮，回执仍跟着那一轮原来由谁开头（用户开头的那一轮不送回执）。远程终端的窗口已经关掉时送不进去。
- confirm：把用户对待确认操作的批准或拒绝传到任务。需要 task_id、tool_call_id（回执和 list 里都有）、approve。批不批由用户决定。
- stop：停止正在执行的任务，会话保留。需要 task_id。
- delete：删掉自己派出的一场任务。需要 task_id。只删当初由你派出的；用户自己开的、以及记得出身之前的老任务，删不掉。正在做的会先停掉。删掉之后这场从列表里消失，对话记录不再留着。`,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'inspect', 'create', 'instruct', 'confirm', 'stop', 'delete'],
            description: '要执行的操作'
          },
          task_id: {
            type: 'string',
            description: '目标任务 ID（inspect/instruct/confirm/stop/delete 必填，list 里有）'
          },
          include_result: {
            type: 'boolean',
            description: 'inspect 专用：是否附带任务最终答复正文（默认 false）'
          },
          result_offset: {
            type: 'number',
            description: 'inspect 专用：配合 include_result=true，读取最终答复的起始字符偏移（默认 0）'
          },
          result_limit: {
            type: 'number',
            description: 'inspect 专用：配合 include_result=true，单次最多返回的字符数（默认 8000）'
          },
          tool_call_id: {
            type: 'string',
            description: '待确认的工具调用 ID（confirm 必填）'
          },
          approve: {
            type: 'boolean',
            description: 'confirm 专用：true=用户批准，false=用户拒绝'
          },
          title: {
            type: 'string',
            description: 'create 专用：一句话任务标题'
          },
          brief: {
            type: 'string',
            description: 'create 专用：任务简报（目标、要求、必要上下文）'
          },
          cwd: {
            type: 'string',
            description: 'create 专用：任务工作目录（本地已存在的目录路径；未传时默认用户主目录）'
          },
          attachments: {
            type: 'array',
            items: { type: 'string' },
            description: 'create / instruct 专用：转交给任务的本地文件路径数组（支持文档与图片路径）'
          },
          full_auto: {
            type: 'boolean',
            description: 'create 专用：全自动执行（仅用户显式声明时才为 true）'
          },
          message: {
            type: 'string',
            description: 'instruct 专用：再交代的这一句（只给这场任务看）'
          },
          page: {
            type: 'number',
            description: 'list 专用：第几页，从 1 开始，默认 1'
          },
          query: {
            type: 'string',
            description: 'list 专用：关键字'
          },
          start_date: {
            type: 'string',
            description: 'list 专用：最后活跃不早于这天（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）'
          },
          end_date: {
            type: 'string',
            description: 'list 专用：最后活跃不晚于这天'
          }
        },
        required: ['action']
      }
    },
    _meta: {
      streamDisplay: { titleKey: 'taskmgr.step', progressFields: ['brief'] }
    }
  }
]
