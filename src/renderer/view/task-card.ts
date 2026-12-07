import { t } from '../../shared/i18n/translate.ts'
import { permissionCard } from '../prompt-card.ts'
import { formatListTime } from '../selectors.ts'
import { taskPreview } from '../tasks-state.ts'
import { h } from './dom.ts'
import { displayModelName, sessionModelTag } from './session-model.ts'

/**
 * A background task, said the same way everywhere (its line in the conversation, the island, the 后台 page):
 * 在后台, 等你处理, 做完了, 出错了, 停下了, 已中断. The conversation keeps one line per task under the words that started it.
 */
export const taskStatusNames = (): Readonly<Record<string, string>> => ({
  running: t("island-tasks.in.background"), waiting: t("task.status.waiting"), done: t("island-view.done"), stopped: t("island-view.stopped.2"), error: t("island-view.something.went.wrong"), interrupted: t("task-card.interrupted"),
})
const LIVE = new Set(['running', 'waiting'])
const MINUTE_MS = 60_000

const minutesSince = (at: number | undefined, now: number) => {
  const minutes = Math.floor((now - (at ?? now)) / MINUTE_MS)
  return minutes < 1 ? t("island-tasks.just.started") : t("island-tasks.minutes", { minutes: minutes })
}

const elapsedText = (at: number | undefined, now: number) => {
  const minutes = Math.floor((now - (at ?? now)) / MINUTE_MS)
  return minutes < 1 ? t("island-tasks.just.started") : t("task-card.elapsed", { value1: t("island-tasks.minutes", { minutes }) })
}

/** Where a task stands in the 后台 sidebar list: concise status and time without volatile tool-step noise. */
export function standing(task: BackgroundTask, now: number): string {
  if (task.status === 'waiting') return taskStatusNames().waiting
  if (task.status === 'running') return `${taskStatusNames().running} · ${minutesSince(task.startedAt, now)}`
  return `${taskStatusNames()[task.status] ?? taskStatusNames().done} · ${formatListTime(task.endedAt ?? now, now)}`
}

/** Where a task stands in its detail header: shows the active step while running because steps start folded. */
export function detailStanding(task: BackgroundTask, now: number): string {
  if (task.status === 'running' && task.now) return `${task.now} · ${minutesSince(task.startedAt, now)}`
  return standing(task, now)
}

/** A small grey mark before a task's name: a ring turning while it works, an open ring while it waits, how it ended. */
export const statusMark = (status: string) => h('span', { class: 'task-mark', 'data-status': status, 'aria-hidden': 'true' })

/** What a task's line says of where it stands, and one line of it. */
type CardParts = { said: string, line: string }

/** What it waits on: the approval asked for, or the first question. */
function waitingLine(task: BackgroundTask): string {
  if (task.permission) return t("task.confirm.action", { p0: permissionCard(task.permission).title })
  return task.question?.questions[0]?.question ?? ''
}

function partsOf(task: BackgroundTask, now: number): CardParts {
  if (task.status === 'interrupted') return { said: taskStatusNames().interrupted, line: t("task-card.assistant.disconnected.task.has.not.resumed") }
  if (task.status === 'waiting') return { said: taskStatusNames().waiting, line: waitingLine(task) }
  if (task.status === 'running') {
    return { said: taskStatusNames().running, line: elapsedText(task.startedAt, now) }
  }
  return { said: taskStatusNames()[task.status] ?? taskStatusNames().done, line: task.endedAt === null ? '' : taskPreview(task.view) }
}

/** Where the line in the conversation leads: to answer it, to see how it goes, to read what it came back with. */
const leads = () => ({ waiting: t('task.take.action'), interrupted: t('task.take.look'), running: t('task.take.look') } as Record<string, string>)

/** The conversation's line shows status, not the task's streaming answer or per-step tool churn. Keep its node while those words agree. */
export function taskCardInputs(task: BackgroundTask, now: number): readonly unknown[] {
  return [task.id, task.title, task.status, task.model ?? null,
    task.status === 'running' ? elapsedText(task.startedAt, now) : null,
    task.status === 'waiting' ? task.permission : null,
    task.status === 'waiting' ? task.question : null,
    LIVE.has(task.status) ? null : taskPreview(task.view)]
}

/** Recovery actions for an interrupted task. */
function inlineActions(task: BackgroundTask, handlers: Handlers): HTMLElement | null {
  if (task.status === 'interrupted') {
    return h('div', { class: 'task-inline', 'data-task': task.id, 'data-kind': 'interrupted' },
      h('div', { class: 'task-inline-actions' },
        h('button', {
          class: 'btn btn-primary task-inline-btn',
          type: 'button',
          text: t('task-card.resume'),
          onClick: () => handlers.resumeTask(task.id),
        }),
        h('button', {
          class: 'btn btn-secondary task-inline-btn',
          type: 'button',
          text: t('task-card.close'),
          onClick: () => handlers.closeTask(task.id),
        })))
  }
  return null
}

/**
 * A task's line in the conversation, under the words that started it, changing in place as it goes: where it
 * stands and one line of it. Clicking the line opens its page. Interrupted tasks also offer recovery actions.
 */
export function taskCard(task: BackgroundTask, handlers: Handlers, now: number): View {
  const parts = partsOf(task, now)
  const model = displayModelName(task.model)
  const line = h('button', {
    class: 'task-line task-card', type: 'button', 'data-status': task.status, 'data-task': task.id,
    title: t("task.open.background"), onClick: () => handlers.openTasks(task.id),
  },
  statusMark(task.status),
  h('span', { class: 'task-name', text: `#${task.title}` }),
  model ? sessionModelTag(model) : null,
  h('span', { class: 'task-state', text: parts.said }),
  parts.line ? h('span', { class: 'task-line-text', text: parts.line }) : null,
  h('span', { class: 'task-line-go', text: leads()[task.status] ?? t("task.view.result") }))
  const actions = inlineActions(task, handlers)
  return actions ? [line, actions] : line
}

/** Ended tasks restored from the last launch, put back under the message they hung from. */
export function restoredTaskAnchors(state: Pick<State, 'taskCards' | 'messages' | 'tasks' | 'conversationId'> & { historyOffset?: number }): Array<{ taskId: string, at: number }> {
  if (state.tasks.list.length === 0) return []
  const conversationId = String(state.conversationId)
  const candidates = state.tasks.list.filter(task => task.host?.conversationId === conversationId
    && Number.isSafeInteger(task.host.at) && task.host.at >= 0)
  if (candidates.length === 0) return []
  const hosted = hostedTaskIds(state)
  const total = (state.historyOffset ?? 0) + state.messages.length
  return candidates.filter(task => !hosted.has(task.id))
    .toSorted((a, b) => a.host!.order - b.host!.order)
    .map(task => ({ taskId: task.id, at: Math.min(task.host!.at, total) }))
}

function hostedTaskIds(state: Pick<State, 'taskCards' | 'messages'>): Set<string> {
  const hosted = new Set<string>(state.taskCards)
  for (const message of state.messages) {
    if (message.taskId) hosted.add(message.taskId)
    if (message.cardsAfter) for (const id of message.cardsAfter) hosted.add(id)
  }
  return hosted
}

/** The tasks with a line in the conversation on screen. */
export function cardedTasks(state: Pick<State, 'taskCards' | 'messages' | 'tasks' | 'conversationId'>): BackgroundTask[] {
  if (state.tasks.list.length === 0) return []
  const hosted = hostedTaskIds(state)
  const conversationId = String(state.conversationId)
  return state.tasks.list.filter(task => hosted.has(task.id)
    || (task.host?.conversationId === conversationId && Number.isSafeInteger(task.host.at) && task.host.at >= 0))
}
