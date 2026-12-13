import { t } from '../../shared/i18n/translate.ts'
import { progressTasks } from '../tasks-state.ts'
import { formatListTime } from '../selectors.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'
import { statusMark, taskStatusNames, waitingLine } from './task-card.ts'

/** One disclosure per uninterrupted batch of live tasks. Keep the user's choice across updates. */
function createPanel(area: HTMLElement) {
  const page = area.ownerDocument
  const count = h('span')
  const trigger = h('button', {
    class: 'progress-toggle', type: 'button', 'aria-controls': area.id + '-panel', 'aria-expanded': 'false',
    onClick: () => { manual = Boolean(panel.hidden); sync() },
  }, icon('layers', 17), count)
  const title = h('strong')
  const summary = h('span')
  const list = h('div', { class: 'progress-list' })
  const panel = h('section', { class: 'progress-panel', id: area.id + '-panel', hidden: true },
    h('div', { class: 'progress-head' }, title, summary), list)
  area.replaceChildren(trigger, panel)
  let manual: boolean | undefined
  let room = false
  let blocked = false
  const events = new AbortController()

  function sync() {
    const open = !blocked && (manual ?? room)
    if (!open && panel.contains(page.activeElement)) trigger.focus({ preventScroll: true })
    panel.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
  }
  function dismiss() {
    manual = false
    sync()
  }
  page.addEventListener('click', event => {
    if (!area.hidden && !room && !panel.hidden && !event.composedPath().includes(area)) dismiss()
  }, { signal: events.signal })
  page.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape' || area.hidden || panel.hidden) return
    if (room && !area.contains(page.activeElement)) return
    event.preventDefault()
    event.stopPropagation()
    dismiss()
  }, { capture: true, signal: events.signal })

  // Measure the actual free margin, including user-adjusted column widths and zoom.
  const composer = page.getElementById('composer')
  function measure() {
    queueLayout(area, () => {
      if (!area.isConnected || events.signal.aborted) return
      const style = getComputedStyle(area)
      const gap = parseFloat(style.getPropertyValue('--progress-gap'))
      const available = composer ? page.documentElement.clientWidth - composer.getBoundingClientRect().right - 2 * gap : 0
      const wide = !blocked && available >= parseFloat(style.getPropertyValue('--progress-min-width'))
      return () => {
        if (events.signal.aborted) return
        if (wide) panel.style.setProperty('--progress-available', available + 'px')
        else panel.style.removeProperty('--progress-available')
        if (room !== wide) {
          room = wide
          if (!blocked && manual === true) manual = undefined
        }
        sync()
      }
    })
  }
  const observer = new ResizeObserver(measure)
  if (composer) observer.observe(composer)
  observer.observe(page.documentElement)
  measure()
  return {
    render(tasks: BackgroundTask[], handlers: Handlers, now: number, drawer: boolean) {
      if (blocked !== drawer) { blocked = drawer; sync(); measure() }
      const waits = tasks.filter(task => task.status === 'waiting').length
      const totals = { waiting: waits, running: tasks.length - waits }
      const label = t('task.progress.title')
      title.textContent = label
      count.textContent = String(tasks.length)
      summary.textContent = waits ? t('task.progress.waiting', totals) : t('task.progress.running', totals)
      area.dataset.waiting = String(waits > 0)
      trigger.title = label
      trigger.setAttribute('aria-label', label + ' · ' + summary.textContent)
      panel.setAttribute('aria-label', label)
      const previous = new Map(Array.from(list.querySelectorAll<HTMLButtonElement>('[data-task-id]'), row => [row.dataset.taskId, row]))
      const focus = list.contains(page.activeElement) ? page.activeElement as HTMLElement : null
      const status = taskStatusNames()
      const rows = tasks.map(task => {
        const id = task.id
        const current = previous.get(id)
        const detail = task.status === 'waiting' ? waitingLine(task) || status.waiting : task.progress || task.now || status.running
        const updated = formatListTime(task.updatedAt ?? task.startedAt ?? now, now)
        const description = [task.title, status[task.status], detail !== status[task.status] ? detail : null, updated].filter(Boolean).join(' · ')
        const count = task.artifactCount ?? 0
        if (current?.title === description && current.dataset.status === task.status &&
          current.dataset.files === String(count) && current.dataset.run === task.runId) return current.parentElement!
        const row = current ?? h('button', { type: 'button', 'data-task-id': id, onClick: () => {
          if (!room) dismiss()
          handlers.openTasks(id)
        } })
        const group = current?.parentElement ?? h('div', { class: 'progress-entry' }, row)
        row.dataset.files = String(count)
        row.dataset.run = task.runId
        let files = group.querySelector<HTMLButtonElement>('.progress-files')
        if (!count) files?.remove()
        else {
          if (!files) {
            files = h('button', { type: 'button', class: 'progress-files' })
            group.append(files)
          }
          files.onclick = () => handlers.openTaskFiles(task, true)
          files.textContent = t('browse.artifacts') + ' ' + count
          files.setAttribute('aria-label', task.title + ' · ' + files.textContent)
        }
        row.title = description
        row.setAttribute('aria-label', description)
        row.dataset.status = task.status
        row.replaceChildren(statusMark(task.status), h('strong', { text: task.title }), h('time', { text: updated }), h('span', { text: detail }))
        return group
      })
      reconcileChildren(list, rows)
      if (focus && page.activeElement !== focus) (list.contains(focus) ? focus : rows[0]?.querySelector('button') ?? trigger).focus({ preventScroll: true })
    },
    destroy() {
      events.abort()
      observer.disconnect()
      if (area.contains(page.activeElement)) page.getElementById('composer-input')?.focus({ preventScroll: true })
      area.replaceChildren()
    },
  }
}

const panels = new WeakMap<HTMLElement, ReturnType<typeof createPanel>>()

export function renderTaskProgress(area: HTMLElement, state: State, handlers: Handlers, now: number, covered = false) {
  const tasks = progressTasks(state)
  let panel = panels.get(area)
  if (!tasks.length) {
    panel?.destroy()
    area.hidden = true
    panels.delete(area)
    return
  }
  area.hidden = covered || Boolean(state.drawer)
  if (!panel) {
    panel = createPanel(area)
    panels.set(area, panel)
  }
  panel.render(tasks, handlers, now, Boolean(state.drawer) || covered)
}
