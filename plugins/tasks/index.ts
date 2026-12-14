import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { HostPluginPort } from '../host/lib/service.ts'
import { createTasksChannel } from './lib/channel.ts'
import { LONG_TOOL_TIMEOUT_MS } from '../../src/shared/request-budget.ts'
export const name = 'viva-tasks'
export const inject = ['tools', 'vivaHost']
export const Config = z.object({})
export function apply(ctx: Context, _config: object, port?: HostPluginPort | NodeJS.Process) {
  const channelPort = port ?? ctx.get?.('vivaHost')?.createPluginPort() ?? null
  if (!channelPort || typeof channelPort.send !== 'function') return
  const channel = createTasksChannel({ send: channelPort.send.bind(channelPort), on: channelPort.on.bind(channelPort), off: channelPort.off.bind(channelPort) })
  channelPort.channel?.unref?.()
  ctx.effect(() => () => channel.close(), 'tasks channel')
  const output = {
    schema: { type: 'object' as const, additionalProperties: false, properties: { text: { type: 'string' as const, required: true as const } } },
    render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
  }
  ctx.tools.register(defineTool({
    name: 'list_background_tasks',
    description: '查询 Viva 后台任务快照（含各任务 cwd 与查询时间）。传 query 可按标题、目标、隔离分支与摘要检索全部任务（含 <work-list> 未展开的冷却与归档任务）；主会话可跨工作目录只读查询，后台任务仅能查自身。返回结果仅代表本次查询范围。',
    parameters: { status: { type: 'string', description: '可选：running、waiting、done、stopped、error、interrupted' }, cwd: { type: 'string', description: '可选：按工作目录路径过滤' }, query: { type: 'string', description: '可选：关键词检索（匹配标题、目标、分支与摘要）' }, limit: { type: 'number', description: '默认10，最多30' }, offset: { type: 'number', description: '分页起点，默认0；继续时用 nextOffset' } },
    output,
    execute: async (args, exec) => ({ text: await channel.request({ ...args, op: 'list' }, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
  ctx.tools.register(defineTool({
    name: 'get_background_task',
    description: '只读查询指定后台任务的状态、等待原因、目录及按需读取原始请求与输出；waitingFor="answer" 时附带 pendingQuestion。includeOutput=true 支持按 outputOffset/outputLimit 分段读取（有 nextOutputOffset 时继续翻页，遇到 outputUnavailable=true 表示全文不可用须如实说明）；查看执行步骤与中断点请调 get_session_state。',
    parameters: { taskId: { type: 'string', required: true, description: '任务ID' }, includeRequest: { type: 'boolean', description: '是否读取原始请求，默认false' }, includeOutput: { type: 'boolean', description: '是否读取输出，默认false' }, outputOffset: { type: 'number', description: 'includeOutput=true 时的字符起点，默认0；续读用上次返回的 nextOutputOffset' }, outputLimit: { type: 'number', description: 'includeOutput=true 时单次最多返回的字符数，默认4000，最多4000' } },
    output,
    execute: async (args, exec) => ({ text: await channel.request({ ...args, op: 'get' }, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
  ctx.tools.register(defineTool({
    name: 'get_session_state',
    description: '按后台任务 ID 只读查询该会话的执行状态与过程：checkpoint、todo 进度、隔离工作树与已改文件，以及最近工具步骤（支持 beforeSeq 向前翻页）。',
    parameters: {
      sessionId: { type: 'string', required: true, description: '后台会话ID（即后台任务的 taskId）' },
      limit: { type: 'number', description: '返回的最近工具步骤条数，默认20，最多50' },
      beforeSeq: { type: 'number', description: '向前翻看更早步骤的游标，传上次返回的 steps.nextBeforeSeq' },
    },
    output,
    execute: async (args, exec) => ({ text: await channel.request({ ...args, op: 'state' }, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
  const act = (request: object, exec: { agent?: { session: { id: unknown } }, signal?: AbortSignal }) =>
    channel.request(request, String(exec.agent?.session.id ?? ''), exec.signal, LONG_TOOL_TIMEOUT_MS)
  ctx.tools.register(defineTool({
    name: 'answer_background_task', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    description: '仅当用户在主会话里明确给出了对某个等待回答（waitingFor="answer"）后台任务的回答时，把用户的回答提交给该任务让它继续执行。调用前必须先用 get_background_task 查看该任务的 pendingQuestion（获取 questionId、各问题 id 和合法选项 label）。绝不能替用户猜测回答，也绝不能用于权限审批（waitingFor="permission" 必须由用户在界面卡片或「后台」页亲自确认）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '等待回答的后台任务 ID' },
      questionId: { type: 'string', required: true, description: 'get_background_task 返回的 pendingQuestion.questionId' },
      answers: {
        type: 'array' as const, required: true as const,
        description: '与 pendingQuestion.questions 一一对应的回答列表',
        items: {
          type: 'object' as const, additionalProperties: false,
          properties: {
            id: { type: 'string' as const, required: true as const, description: '问题项 ID' },
            selected: { type: 'array' as const, items: { type: 'string' as const }, description: '所选选项的 label 列表；无匹配选项或跳过时传空数组' },
            custom: { type: 'string' as const, description: '可选：用户给出的自定义回答文本' },
          },
        },
      },
    },
    output,
    execute: async (args, exec) => ({ text: await act({ op: 'answer_background_task', taskId: args.taskId, questionId: args.questionId, answers: args.answers }, exec) }),
  }))
  // Schedules (system-design §12.2): a time and a prompt, run unattended at the user's permission level when due, its answer reported to the main conversation.
  // A rule from flat arguments, as dsh-schedule takes it; the app checks it again (tasks-channel.ts).
  const ruleOf = (args: Record<string, unknown>, proposal = false) => {
    const kind = String(args.kind ?? '')
    if (kind === 'at') return { kind, at: args.at }
    // Match the editable card's local default only for new proposals. Updates require an explicit zone.
    const time_zone = args.time_zone === undefined && proposal ? Intl.DateTimeFormat().resolvedOptions().timeZone : args.time_zone
    if (kind === 'cron') return { kind, cron: { expression: args.expression, time_zone } }
    if (kind === 'weekly') return { kind, weekly: { time: args.time, time_zone, weekdays: args.weekdays } }
    return { kind, daily: { time: args.time, time_zone } }
  }
  const timeParameters = {
    kind: { type: 'string', enum: ['at', 'daily', 'weekly', 'cron'], description: '触发方式' },
    at: { type: 'string', description: 'kind=at 时：带时区的绝对时间，如 2026-11-07T16:00:00+08:00，必须在未来' },
    time: { type: 'string', description: 'kind=daily/weekly 时：当地时间 HH:mm:ss' },
    time_zone: { type: 'string', description: 'kind=daily/weekly/cron 时：IANA 时区，新建时省略则采用设备时区' },
    weekdays: { type: 'array', items: { type: 'number' }, description: 'kind=weekly 时：ISO 星期，周一 1 到周日 7' },
    expression: { type: 'string', description: 'kind=cron 时：五段 cron 表达式' },
  } as const
  ctx.tools.register(defineTool({
    name: 'schedule_create', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    description: '用户要求未来执行且给出时间或期限时，用可编辑卡片提议合理的执行时间，未指定时区按设备本地时间提议，经用户同意才保存。到点时 prompt 会在无人值守会话按当前权限档位运行（需弹窗确认的操作自动拒绝），结果发回主对话。prompt 须自成一体（运行时看不到主对话），纯提醒写「用一句话提醒用户……」。',
    parameters: { title: { type: 'string', required: true, description: '简短标题，120 字以内' }, prompt: { type: 'string', required: true, description: '到点时运行的完整提示词' }, ...timeParameters, kind: { ...timeParameters.kind, required: true } },
    output,
    execute: async (args, exec) => ({ text: await act({ op: 'schedule_create', title: args.title, prompt: args.prompt, rule: ruleOf(args, true) }, exec) }),
  }))
  ctx.tools.register(defineTool({
    name: 'schedule_list',
    description: '列出 Viva 里已保存的定时任务（未结束的）：id、标题、提示词、下次时间、是否暂停。用户问定了哪些、要改或删某个时先调用它拿 id。',
    parameters: {},
    output,
    execute: async (_args, exec) => ({ text: await channel.request({ op: 'schedule_list' }, String(exec.agent?.session.id ?? ''), exec.signal) }),
  }))
  ctx.tools.register(defineTool({
    name: 'schedule_update', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    description: '按用户的话修改一个定时任务：改标题、提示词或时间（时间参数同 schedule_create，给了 kind 才改时间），或 paused=true 暂停、false 恢复。先用 schedule_list 拿 id。',
    parameters: { id: { type: 'string', required: true, description: '定时任务 id' }, title: { type: 'string', description: '新标题' }, prompt: { type: 'string', description: '新提示词' }, paused: { type: 'boolean', description: 'true 暂停，false 恢复' }, ...timeParameters },
    output,
    execute: async (args, exec) => ({ text: await act({ op: 'schedule_update', id: args.id, ...(args.title ? { title: args.title } : {}), ...(args.prompt ? { prompt: args.prompt } : {}), ...(typeof args.paused === 'boolean' ? { paused: args.paused } : {}), ...(args.kind ? { rule: ruleOf(args) } : {}) }, exec) }),
  }))
  ctx.tools.register(defineTool({
    name: 'schedule_delete', timeoutMs: LONG_TOOL_TIMEOUT_MS,
    description: '按用户的话删除一个定时任务。先用 schedule_list 拿 id。',
    parameters: { id: { type: 'string', required: true, description: '定时任务 id' } },
    output,
    execute: async (args, exec) => ({ text: await act({ op: 'schedule_delete', id: args.id }, exec) }),
  }))
}
