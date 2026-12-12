import { t } from '../../shared/i18n/translate.ts'
import { permissionCard } from '../prompt-card.ts'
import { formatListTime } from '../selectors.ts'
import { h } from './dom.ts'

/** Shared labels for task status in the island, progress panel and task details. */
export const taskStatusNames = (): Readonly<Record<string, string>> => ({
  running: t("island-tasks.in.background"), waiting: t("task.status.waiting"), done: t("island-view.done"), stopped: t("island-view.stopped.2"), error: t("island-view.something.went.wrong"), interrupted: t("task-card.interrupted"),
})
const MINUTE_MS = 60_000

const minutesSince = (at: number | undefined, now: number) => {
  const minutes = Math.floor((now - (at ?? now)) / MINUTE_MS)
  return minutes < 1 ? t("island-tasks.just.started") : t("island-tasks.minutes", { minutes: minutes })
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

export function waitingLine(task: BackgroundTask): string {
  if (task.permission) return t("task.confirm.action", { p0: permissionCard(task.permission).title })
  return task.question?.questions[0]?.question ?? ''
}

/** The launch record is stable while the worker streams. */
export function taskCardInputs(task: BackgroundTask, _now: number): readonly unknown[] {
  return [task.id, task.title, task.status]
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

/** One launch record, with recovery actions only when interrupted. */
export function taskCard(task: BackgroundTask, handlers: Handlers, _now: number): View {
  const { id, title, status } = task
  const line = h('button', {
    class: 'task-line task-card', type: 'button', 'data-status': status, 'data-task': id,
    title: t('task.open.background'), onClick: () => handlers.openTasks(id),
  }, h('span', { 'aria-hidden': 'true', text: '↗' }),
  h('span', { text: status === 'interrupted' ? taskStatusNames().interrupted : t('task.progress.started') }),
  h('span', { 'aria-hidden': 'true', text: '·' }),
  h('span', { class: 'task-name', text: '#' + title }),
  h('span', { 'aria-hidden': 'true', text: '›' }))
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
