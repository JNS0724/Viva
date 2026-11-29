/**
 * What the fake model says in the showcase run (test/smoke/smoke-showcase.ts), which makes the README's pictures
 * and demo: answers that read like real use, on a few fixed prompts. Anything else falls back to fake-llm.ts's
 * rules. Under viva-routing, the main conversation delegates shell cleanup to a background task, where the shell
 * permission card is shown.
 */
import { requestsIn } from '../../src/shared/request-routing/header.ts'
import { objectOf } from '../../src/shared/unknown-value.ts'
import { lastWords, questionOf } from './fake-llm.ts'

export const SHOWCASE_PROMPTS = Object.freeze({
  report: '把这周的进展整理成一页，用表格列出各模块',
  followup: '周五下班前要交周报，到时候帮我按上周的格式起草',
  cleanup: '把 drafts 里的临时文件清理掉',
})

const FRIDAY = 5
const ROUTE = 'commit_route'
const TASK_REPORT = /^【后台任务结束】/

const REPORT = `## 本周进展 · 对账系统重构

整体**按计划推进**，接口联调还差一步，上线从周三改到**周五**。

- [x] 完成数据迁移（1,284 万条，校验一致）
- [x] 结算口径与财务对齐
- [ ] 补齐退款链路的回归测试

| 模块 | 负责人 | 进度 | 风险 |
|---|---|---|---|
| 结算 | 张三 | 80% | 低 |
| 退款 | 李四 | 45% | 回归用例不足 |
| 对账报表 | 王五 | 60% | 等口径确认 |

**下周重点**：退款回归测试补到 90% 覆盖，周五 18:00 前灰度上线。`

interface ShowcasePart {
  readonly type?: string
  readonly text?: string
  readonly name?: string
  readonly input?: Record<string, unknown>
}

export interface ShowcaseMessage {
  readonly role?: string
  readonly content?: unknown
}

export interface ShowcaseRequest {
  readonly system?: unknown
  readonly messages?: readonly ShowcaseMessage[]
  readonly tools?: ReadonlyArray<{ readonly name: string }>
}

type ShowcaseAnswer =
  | { readonly text: string }
  | { readonly tool: { readonly name: string, readonly input: Record<string, unknown> } }

function toPart(raw: unknown): ShowcasePart | null {
  const record = objectOf(raw)
  if (!record) return null
  return {
    type: typeof record.type === 'string' ? record.type : undefined,
    text: typeof record.text === 'string' ? record.text : undefined,
    name: typeof record.name === 'string' ? record.name : undefined,
    input: objectOf(record.input) ?? undefined,
  }
}

const systemText = (request: ShowcaseRequest): string => (Array.isArray(request.system)
  ? request.system.map((part: unknown) => {
      const text = objectOf(part)?.text
      return typeof text === 'string' ? text : ''
    }).join('\n')
  : String(request.system ?? ''))

const partsOf = (message: ShowcaseMessage | undefined): ShowcasePart[] =>
  (Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content }])
    .flatMap((item: unknown) => {
      const part = toPart(item)
      return part ? [part] : []
    })

const hasTool = (request: ShowcaseRequest, name: string): boolean =>
  (request.tools ?? []).some((tool) => tool.name === name)

const afterTool = (messages: readonly ShowcaseMessage[]): boolean =>
  partsOf(messages.at(-1)).some((part) => part.type === 'tool_result')

/** The tool the model called most recently in this turn. */
function lastToolBeforeResult(messages: readonly ShowcaseMessage[]): string | null {
  if (!afterTool(messages)) return null
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const use = partsOf(messages[i]).find((part) => part.type === 'tool_use')
    if (use?.name) return use.name
  }
  return null
}

function hasUnroutedRequest(messages: readonly ShowcaseMessage[]): boolean {
  const routed = new Set(
    messages
      .flatMap((message) => partsOf(message))
      .filter((part) => part.type === 'tool_use' && part.name === ROUTE)
      .map((part) => part.input?.requestId)
      .filter((id): id is string => typeof id === 'string'),
  )
  const requests = messages
    .filter((message) => message.role === 'user')
    .flatMap((message) => partsOf(message))
    .flatMap((part) => (part.type === 'text' && part.text ? requestsIn(part.text) : []))
  return requests.some((entry) => !routed.has(entry.id))
}

function hasTaskReport(messages: readonly ShowcaseMessage[]): boolean {
  let start = messages.length
  while (start > 0 && messages[start - 1]?.role === 'user') start -= 1
  return messages.slice(start)
    .flatMap((message) => partsOf(message))
    .some((part) => part.type === 'text' && typeof part.text === 'string' && TASK_REPORT.test(part.text.trimStart()))
}

/** What the user said in this turn, reading routed request headers first and falling back to plain task words. */
function wordsOf(messages: readonly ShowcaseMessage[]): string {
  const fromHeader = messages
    .filter((message) => message.role === 'user')
    .flatMap((message) => partsOf(message))
    .flatMap((part) => (part.type === 'text' && part.text ? requestsIn(part.text) : []))
    .at(-1)?.words
  if (fromHeader) return fromHeader.trim()
  return afterTool(messages) ? lastWords(messages) : questionOf(messages)
}

/** A schedule for the weekly report: every Friday at 16:00, its prompt written from what was said. */
function scheduleAnswer(tool: string | null): ShowcaseAnswer {
  if (tool === 'schedule_create') {
    return { text: '好。时间和要做的事写在卡片上了，你点「定时」才会记下。到时候我按你选的权限起草，结果直接发回对话里，不会发送。' }
  }
  return {
    tool: {
      name: 'schedule_create',
      input: {
        title: '周报',
        prompt: '按上周的模板起草本周周报：本周进展、风险、下周计划。材料是工作区里的《本周进展.md》和《周报模板.md》。只写草稿，不发送。',
        kind: 'weekly',
        time: '16:00:00',
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        weekdays: [FRIDAY],
      },
    },
  }
}

function cleanupTaskAnswer(request: ShowcaseRequest, tool: string | null): ShowcaseAnswer | null {
  if (tool === 'bash' || tool === 'pwsh') {
    return { text: '清理好了：删除了 drafts 里的 3 个临时文件，正式稿都还在。' }
  }
  const shell = (request.tools ?? []).find((candidate) => candidate.name === 'bash' || candidate.name === 'pwsh')
  if (!shell) return null
  const command = shell.name === 'pwsh' ? 'Remove-Item drafts\\*.tmp' : 'rm -rf drafts/*.tmp'
  return { tool: { name: shell.name, input: { command, description: '删除 drafts 里的临时文件' } } }
}

/** Returns an answer for a showcase prompt, or null to let fake-llm.ts decide. */
export function showcaseDecide(raw: object): ShowcaseAnswer | null {
  const request = raw as ShowcaseRequest
  const system = systemText(request)
  // dsh's Auto review of a pending step: fake-llm.ts plays the reviewer.
  if (system.includes('REVIEW_POLICY') || JSON.stringify(request.messages ?? []).includes('REVIEW_POLICY')) return null
  const messages = request.messages ?? []
  const mainSession = hasTool(request, ROUTE)
  const unrouted = mainSession && hasUnroutedRequest(messages)
  if (hasTaskReport(messages)) {
    return unrouted ? null : { text: '后台清理好了：删除了 drafts 里的 3 个临时文件，正式稿都还在。' }
  }

  const tool = lastToolBeforeResult(messages)
  const words = wordsOf(messages)

  if (tool === 'schedule_create') return scheduleAnswer(tool)
  if (tool === 'bash' || tool === 'pwsh') return cleanupTaskAnswer(request, tool)

  if (words.includes(SHOWCASE_PROMPTS.followup)) return scheduleAnswer(tool)

  if (words.includes(SHOWCASE_PROMPTS.cleanup)) {
    if (mainSession) {
      return unrouted
        ? { tool: { name: 'start_background_task', input: { title: '清理临时文件', brief: SHOWCASE_PROMPTS.cleanup } } }
        : { text: '已经交给后台清理 drafts 里的临时文件。' }
    }
    return cleanupTaskAnswer(request, tool)
  }

  if (words.includes(SHOWCASE_PROMPTS.report)) {
    // Let fake-llm commit the reply route first, then emit the Markdown summary.
    return unrouted ? null : { text: REPORT }
  }

  return null
}
