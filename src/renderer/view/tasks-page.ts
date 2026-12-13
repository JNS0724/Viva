import { getLocale } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { initialRewind } from '../rewind-state.ts'
import { traceItemByKey, traceItems } from '../selectors.ts'
import { isRecentUnread, pageGroups, pageTask, shownOnPage } from '../tasks-state.ts'
import { h, keepingInput } from './dom.ts'
import { icon } from './icons.ts'
import { displayModelName, sessionModelBadge, sessionModelTag } from './session-model.ts'
import { detailStanding, standing, statusMark } from './task-card.ts'
import { renderThread, type ThreadView } from './thread.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'
import { traceNode } from './execution.ts'
import { releaseTraceDetail, retainTraceDetail, type TraceItem, type DetailHandlers } from './trace-detail.ts'

/**
 * The 后台 page: every background task on the left, grouped by where it stands; on the right the one picked, its whole
 * conversation as the thread shows one, its steps folded under it. One of the hub's pages, beside 回顾 · 定时任务 · 关于你 · 设置.
 */
const groupNames = (): Readonly<Record<string, string>> => ({
  waiting: t("task.status.waiting"),
  interrupted: t("task-card.interrupted"),
  running: t("island-tasks.in.background"),
  active: t("tasks-page.group.active"),
  cooling: t("tasks-page.group.cooling"),
  archived: t("tasks-page.group.archived"),
  ended: t("island-view.done"),
})
const LIVE = new Set(['running', 'waiting'])
const pendingScroll = new WeakMap<HTMLElement, { follow: boolean, top: number, observedTop: number }>()

/**
 * The page as it is drawn: what was picked, while it is still on the list; once it is gone from there (deleted,
 * answered, taken up), the first one on the list, so the right never shows what the left no longer has.
 */
export function onPage(state: State): State {
  const picked = shownOnPage(state)
  return picked === state.tasks.page.selected ? state : { ...state, tasks: { ...state.tasks, page: { ...state.tasks.page, selected: picked } } }
}

/**
 * The list owns its navigation targets. Task streams update their labels in place, and only task ids entering,
 * leaving or changing group affect the list order. Its scroll container and fold button live with the page.
 */
function createTaskSidebar(handlers: Handlers) {
  let folded = false
  let archivedExpanded = false
  let latestState: State | null = null
  const title = h('span', { class: 'tp-side-title' })
  const glyph = h('span', { 'aria-hidden': 'true' }, icon('chevronsLeft', 14))
  const fold = h('button', { class: 'icon-btn tp-fold', type: 'button', onClick: () => handlers.foldTaskList(!folded) }, glyph)
  const head = h('div', { class: 'tp-side-head' }, title)
  const count = h('span', { class: 'tp-count' })
  const el = h('nav', { class: 'tp-side' })
  const groups = new Map<string, { el: HTMLElement, name: Text, count: HTMLSpanElement, chevron?: HTMLElement }>()
  const rows = new Map<string, {
    el: HTMLButtonElement, name: HTMLSpanElement, meta: HTMLSpanElement, mark: HTMLSpanElement, standing: HTMLSpanElement,
    modelKey: string, modelTag: HTMLSpanElement | null,
  }>()
  function update(state: State, now: number) {
    latestState = state
    if (folded !== state.tasks.listFolded) {
      folded = state.tasks.listFolded
      glyph.replaceChildren(icon(folded ? 'chevronsRight' : 'chevronsLeft', 14))
    }
    el.dataset.folded = String(folded)
    el.setAttribute('aria-label', t('tasks-page.background.tasks'))
    title.textContent = t('tasks-page.background.tasks')
    const label = t(folded ? 'dock.expand' : 'task.list.collapse')
    fold.title = label
    fold.setAttribute('aria-label', label)
    fold.setAttribute('aria-expanded', String(!folded))
    if (folded) {
      const waiting = state.tasks.list.filter(task => task.status === 'waiting').length
      count.textContent = String(waiting)
      count.title = t('dock.waiting.count', { p0: waiting })
      reconcileChildren(el, waiting ? [fold, count] : [fold])
      return
    }
    reconcileChildren(head, [title, fold])
    const names = groupNames()
    const modelLabel = t('tasks-page.model.label')
    const present = new Set<string>()
    const children: HTMLElement[] = [head]
    for (const { key, tasks } of pageGroups(state, now)) {
      const isArchivedGroup = key === 'archived'
      if (isArchivedGroup && tasks.some(task => task.id === state.tasks.page.selected)) {
        archivedExpanded = true
      }
      let group = groups.get(key)
      if (!group) {
        const name = document.createTextNode('')
        const groupCount = h('span', { class: 'tp-group-count' })
        if (isArchivedGroup) {
          const chevron = h('span', { class: 'tp-group-chevron', 'aria-hidden': 'true' }, icon('forward', 12))
          const toggle = h('button', {
            class: 'tp-group',
            type: 'button',
            onClick: () => {
              archivedExpanded = !archivedExpanded
              if (latestState) update(latestState, Date.now())
            },
          }, name, groupCount, chevron)
          group = { el: toggle, name, count: groupCount, chevron }
        } else {
          group = { el: h('div', { class: 'tp-group' }, name, groupCount), name, count: groupCount }
        }
        groups.set(key, group)
      }
      group.name.data = names[key]
      group.count.textContent = String(tasks.length)
      if (isArchivedGroup) {
        group.el.setAttribute('aria-expanded', String(archivedExpanded))
      }
      children.push(group.el)
      if (isArchivedGroup && !archivedExpanded) continue
      for (const task of tasks) {
        present.add(task.id)
        let row = rows.get(task.id)
        if (!row) {
          const name = h('span', { class: 'tp-name' }), mark = statusMark(task.status), standing = h('span', { class: 'tp-standing' })
          const meta = h('span', { class: 'tp-meta' }, mark, standing)
          row = { name, meta, mark, standing, modelKey: '', modelTag: null,
            el: h('button', { class: 'tp-row', type: 'button', onClick: () => handlers.selectTask(task.id) }, name, meta) }
          rows.set(task.id, row)
        }
        if (task.id === state.tasks.page.selected) row.el.setAttribute('aria-current', 'page')
        else row.el.removeAttribute('aria-current')
        if (row.name.textContent !== task.title) row.name.textContent = task.title
        row.mark.dataset.status = task.status
        const model = displayModelName(task.model, state.info) ?? ''
        const nextModelKey = model ? `${modelLabel}:${model}` : ''
        if (row.modelKey !== nextModelKey) {
          row.modelKey = nextModelKey
          row.modelTag = model ? sessionModelTag(model, modelLabel) : null
          reconcileChildren(row.el, row.modelTag ? [row.name, row.meta, row.modelTag] : [row.name, row.meta])
        }
        // Ended a short while ago and not told of yet: marked, until opened here or its result comes into the conversation.
        const unread = isRecentUnread(state, task, now)
        row.el.dataset.unread = String(unread)
        const text = unread ? `${standing(task, now)} · ${t('tasks-page.unread')}` : standing(task, now)
        if (row.standing.textContent !== text) row.standing.textContent = text
        children.push(row.el)
      }
    }
    reconcileChildren(el, children)
    for (const id of rows.keys()) if (!present.has(id)) rows.delete(id)
  }
  return { el, update }
}

/**
 * The task's conversation as the thread draws one (view/thread.ts ThreadView): all of what it said shown; nothing to
 * go back to, no tasks, records or follow-ups of its own; the window's only for how its maid looks.
 */
export function threadState(state: State, task: BackgroundTask): ThreadView {
  return {
    ...task.view,
    messages: task.view.messages.map((message: ThreadMessage) => ({ ...message, shown: message.text.length })),
    records: [],
    conversationId: null,
    restored: null,
    restoredTrace: state.restoredTrace,
    rewind: initialRewind,
    folds: [],
    proposals: [],
    tasks: { ...state.tasks, list: [] },
    taskCards: [],
    info: state.info,
  }
}

/** Its question is answered from here for the task, not for the conversation on screen. */
const scopedHandlers = (handlers: Handlers, task: BackgroundTask): Handlers => ({
  ...handlers,
  openExecution: () => handlers.openTaskSteps(),
  openTraceDetail: (item: TraceItem) => handlers.openTraceDetail(item, task.segmentId ?? task.id),
  closeDrawer: () => { handlers.closeTraceDetail(); handlers.closeHub() },
})

type StepItem = ReturnType<typeof traceItems>[number]
/** Unfolded, a task's 过程 draws its latest steps only; the earlier ones wait behind a button, drawn when asked for. */
export const STEPS_SHOWN = 100
const stepRows = new WeakMap<HTMLElement, Map<string, { item: StepItem, node: HTMLElement }>>()

// A panel toggle reuses the immutable task view. Keep its formatted trace across collapse and expansion.
const taskTraces = new WeakMap<BackgroundTask['view'], { locale: ReturnType<typeof getLocale>, items: StepItem[] }>()
function taskTrace(view: BackgroundTask['view']): StepItem[] {
  const locale = getLocale()
  const cached = taskTraces.get(view)
  if (cached?.locale === locale) return cached.items
  const items = traceItems(view)
  taskTraces.set(view, { locale, items })
  return items
}

function stepRow(item: StepItem, handlers: Handlers) {
  return traceNode(item as TraceItem, handlers)
}

function updateSteps(section: HTMLElement, state: State, task: BackgroundTask, handlers: Handlers) {
  const items = taskTrace(task.view)
  const open = state.tasks.page.steps
  const toggle = section.querySelector<HTMLButtonElement>('.tp-toggle')!
  const label = t("tasks-page.activity.steps", { length: items.length, value2: open ? t("tasks-page.collapse") : t("tasks-page.expand") })
  if (toggle.textContent !== label) toggle.textContent = label
  if (toggle.getAttribute('aria-expanded') !== String(open)) toggle.setAttribute('aria-expanded', String(open))
  if (!items.length) { section.remove(); stepRows.delete(section); return }
  if (!open) { section.querySelector('.trace')?.remove(); section.querySelector('.tp-earlier')?.remove(); stepRows.delete(section); return }
  const earlier = state.tasks.page.allSteps ? 0 : Math.max(0, items.length - STEPS_SHOWN)
  let more = section.querySelector<HTMLButtonElement>('.tp-earlier')
  if (earlier && !more) {
    more = h('button', { class: 'link-btn tp-earlier', type: 'button', onClick: () => handlers.showAllTaskSteps() })
    section.querySelector('.tp-toggle')?.after(more)
  }
  if (!earlier) more?.remove()
  else if (more) {
    const label = t('tasks-page.earlier.steps', { count: earlier })
    if (more.textContent !== label) more.textContent = label
  }
  const scoped = scopedHandlers(handlers, task)
  const previous = stepRows.get(section)
  const next = new Map<string, { item: StepItem, node: HTMLElement }>()
  const nodes = items.slice(earlier).map(item => {
    const cached = previous?.get(item.key)
    const node = cached && cached.item.title === item.title && cached.item.detail === item.detail
      && cached.item.time === item.time && cached.item.tone === item.tone ? cached.node : stepRow(item, scoped)
    next.set(item.key, { item, node })
    return node
  })
  const list = section.querySelector<HTMLOListElement>('.trace')
  if (!list) section.append(h('ol', { class: 'trace' }, nodes))
  else reconcileChildren(list, nodes)
  stepRows.set(section, next)
}

function stepsView(state: State, task: BackgroundTask, handlers: Handlers) {
  if (!taskTrace(task.view).length) return null
  const section = h('section', { class: 'tp-steps', 'aria-label': t("drawer.activity") },
    h('button', { class: 'tp-toggle', type: 'button', onClick: () => handlers.toggleTaskSteps() },
      ''))
  updateSteps(section, state, task, handlers)
  return section
}

function headerActions(task: BackgroundTask, handlers: Handlers): HTMLElement[] {
  const files = h('button', { type: 'button', class: 'btn btn-secondary tp-files', text: t('browse.artifacts'),
    onClick: () => handlers.openTaskFiles(task) })
  if (LIVE.has(task.status)) {
    return [files, h('button', { class: 'btn btn-secondary tp-act', type: 'button', text: t("island-tasks.stop"), onClick: () => handlers.stopTask(task.id) })]
  }
  if (task.status === 'interrupted') {
    return [files,
      h('button', { class: 'btn btn-primary tp-act', type: 'button', text: t("tasks-page.resume"), onClick: () => handlers.resumeTask(task.id) }),
      h('button', { class: 'btn btn-secondary tp-act', type: 'button', text: t("tasks-page.close.this.task"), onClick: () => handlers.closeTask(task.id) }),
    ]
  }
  return [files, h('button', { class: 'btn btn-secondary tp-act', type: 'button', text: t("tasks-page.close.this.task"), onClick: () => handlers.closeTask(task.id) })]
}


function selectedTaskDetail(state: State, task: BackgroundTask | null | undefined): StepItem | null {
  if (!task || !state.traceDetail) return null
  const ownerId = state.traceDetail.conversationId
  if (ownerId && ownerId !== task.segmentId && ownerId !== task.id) return null
  return traceItemByKey(task.view, state.traceDetail.key)
}

function syncTaskDetailFocus(container: HTMLElement, previousKey: string | null, nextKey: string | null) {
  if (previousKey === nextKey) return
  if (nextKey) {
    queueLayout(container, () => () => container.querySelector<HTMLButtonElement>('.trace-back')?.focus())
    return
  }
  if (previousKey) {
    const prefix = previousKey.slice(0, previousKey.lastIndexOf('-') + 1)
    queueLayout(container, () => () => {
      const target = container.querySelector<HTMLButtonElement>(`[data-trace-key="${CSS.escape(previousKey)}"]`)
        ?? (prefix ? container.querySelector<HTMLButtonElement>(`[data-trace-key^="${CSS.escape(prefix)}"]`) : null)
      target?.focus({ preventScroll: true })
    })
  }
}

function taskModelBadge(task: BackgroundTask, state: State): HTMLSpanElement | null {
  const model = displayModelName(task.model, state.info)
  return model ? sessionModelBadge(t('tasks-page.model.label'), model, { live: LIVE.has(task.status) }) : null
}

function syncTaskHeaderModel(main: HTMLElement, task: BackgroundTask, state: State) {
  const meta = main.querySelector<HTMLElement>('.tp-head-meta')
  if (!meta) return
  const existing = meta.querySelector<HTMLElement>('.session-model')
  const next = taskModelBadge(task, state)
  if (!next) { existing?.remove(); return }
  if (existing) existing.replaceWith(next)
  else meta.querySelector('.tp-status')?.before(next)
}

function mainView(container: HTMLElement, state: State, handlers: Handlers, now: number) {
  const task = pageTask(state)
  if (!task) {
    return h('div', { class: 'tp-main tp-empty' },
      h('p', { class: 'help', text: t("tasks-page.no.background.work.yet.type.a.request") }))
  }
  const selectedDetail = selectedTaskDetail(state, task)
  if (selectedDetail) {
    const detailState: State = { ...state, ...task.view, conversationId: task.segmentId ?? task.id, traceDetail: state.traceDetail }
    return h('div', { class: 'tp-main tp-detail', 'data-task': task.id },
      retainTraceDetail(container, detailState, selectedDetail, scopedHandlers(handlers, task) as DetailHandlers))
  }
  const thread = h('div', { class: 'thread tp-thread' })
  renderThread(thread, threadState(state, task), scopedHandlers(handlers, task), now, undefined, task.id)
  const scroll = h('div', { class: 'tp-scroll', onWheel: () => pendingScroll.delete(scroll) }, thread, stepsView(state, task, handlers))
  return h('div', { class: 'tp-main', 'data-task': task.id },
    h('header', { class: 'tp-head tp-head-stacked' },
      h('div', { class: 'tp-head-top' },
        h('h2', { class: 'tp-title', text: `#${task.title}` }),
        h('div', { class: 'tp-acts' }, headerActions(task, handlers))),
      h('div', { class: 'tp-head-meta' },
        taskModelBadge(task, state),
        h('span', { class: 'tp-status' }, statusMark(task.status), h('span', { class: 'tp-status-text', text: detailStanding(task, now) })))),
    scroll)
}

const renderedPages = new WeakMap<HTMLElement, { state: State, handlers: Handlers, now: number, locale: string, side: ReturnType<typeof createTaskSidebar>, detailKey: string | null }>()

function restoreScroll(scroller: HTMLElement, follow: boolean, top: number, observedTop = top) {
  const pending = pendingScroll.get(scroller)
  // Several renders may precede layout. Keep the first intended position until a real scroll changes it.
  if (!pending || Math.abs(observedTop - pending.observedTop) > 2) pendingScroll.set(scroller, { follow, top, observedTop })
  queueLayout(scroller, () => {
    const target = pendingScroll.get(scroller)
    pendingScroll.delete(scroller)
    if (!target || !scroller.isConnected || Math.abs(scroller.scrollTop - target.observedTop) > 2) return
    const next = target.follow ? scroller.scrollHeight : target.top
    return () => { scroller.scrollTop = next }
  })
}

function sameOwnExcept(a: object, b: object, except: readonly string[]): boolean {
  for (const key in a) {
    if (!Object.hasOwn(a, key) || except.includes(key)) continue
    if (!Object.hasOwn(b, key) || Reflect.get(a, key) !== Reflect.get(b, key)) return false
  }
  for (const key in b) {
    if (!Object.hasOwn(b, key) || except.includes(key)) continue
    if (!Object.hasOwn(a, key)) return false
  }
  return true
}

/** Only a local disclosure changed; all other render inputs must still match. */
export function onlyTaskStepsChanged(before: State, after: State): boolean {
  return before.tasks.page.open && after.tasks.page.open
    && (before.tasks.page.steps !== after.tasks.page.steps || before.tasks.page.allSteps !== after.tasks.page.allSteps)
    && sameOwnExcept(before, after, ['tasks'])
    && sameOwnExcept(before.tasks, after.tasks, ['page'])
    && sameOwnExcept(before.tasks.page, after.tasks.page, ['steps', 'allSteps'])
}

/** Rebuilt as task content changes; a disclosure keeps the conversation and input alive. */
export function renderTasksPage(container: HTMLElement, shown: State, handlers: Handlers, now = Date.now()) {
  const cached = renderedPages.get(container)
  const prior = cached
  const localeChanged = Boolean(prior && prior.locale !== getLocale())
  container.dataset.open = String(shown.tasks.page.open)
  if (!shown.tasks.page.open) {
    releaseTraceDetail(container)
    renderedPages.delete(container)
    container.replaceChildren()
    return
  }
  const state = onPage(shown)
  const side = prior?.handlers === handlers ? prior.side : createTaskSidebar(handlers)
  const scroller = container.querySelector<HTMLElement>('.tp-scroll')
  const sameTask = container.querySelector<HTMLElement>('.tp-main')?.dataset.task === state.tasks.page.selected
  const atBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40
  const top = scroller?.scrollTop ?? 0
  const task = pageTask(state)
  const activeDetail = selectedTaskDetail(state, task)
  const activeDetailKey = activeDetail?.key ?? null
  const steps = container.querySelector<HTMLElement>('.tp-steps')
  const toggle = steps?.querySelector<HTMLButtonElement>('.tp-toggle')
  if (prior && !localeChanged && prior.handlers === handlers && sameTask && task && steps && toggle && !activeDetail
    && onlyTaskStepsChanged(prior.state, shown)) {
    releaseTraceDetail(container)
    updateSteps(steps, state, task, handlers)
    if (scroller) restoreScroll(scroller, atBottom, top)
    renderedPages.set(container, { state: shown, handlers, now: prior.now, locale: getLocale(), side, detailKey: null })
    return
  }
  side.update(state, now)
  if (!activeDetail) releaseTraceDetail(container)
  // A stream changes the task view, not its identity. Keep the thread's keyed
  // rendering cache, any open step detail, and the live textarea attached.
  const previousTask = prior && pageTask(onPage(prior.state))
  const main = container.querySelector<HTMLElement>('.tp-main')
  const detailMain = main?.classList.contains('tp-detail') ? main : null
  if (prior?.handlers === handlers && sameTask && task && previousTask?.id === task.id && detailMain && activeDetail) {
    const detailState: State = { ...state, ...task.view, conversationId: task.segmentId ?? task.id, traceDetail: state.traceDetail }
    reconcileChildren(detailMain, [retainTraceDetail(container, detailState, activeDetail, scopedHandlers(handlers, task) as DetailHandlers)])
    syncTaskDetailFocus(container, prior.detailKey, activeDetailKey)
    renderedPages.set(container, { state: shown, handlers, now, locale: getLocale(), side, detailKey: activeDetailKey })
    return
  }
  const thread = main?.querySelector<HTMLElement>('.tp-thread')
  if (prior?.handlers === handlers && sameTask && task && previousTask?.id === task.id
    && main && thread && scroller && !activeDetail) {
    const title = main.querySelector('.tp-title')
    if (title && title.textContent !== `#${task.title}`) title.textContent = `#${task.title}`
    if (localeChanged
      || displayModelName(previousTask.model, prior.state.info) !== displayModelName(task.model, state.info)
      || LIVE.has(previousTask.status) !== LIVE.has(task.status)) {
      syncTaskHeaderModel(main, task, state)
    }
    if (localeChanged || previousTask.status !== task.status || detailStanding(previousTask, prior.now) !== detailStanding(task, now)) {
      main.querySelector('.tp-status')?.replaceChildren(statusMark(task.status), h('span', { class: 'tp-status-text', text: detailStanding(task, now) }))
    }
    if (localeChanged || previousTask.runId !== task.runId || LIVE.has(previousTask.status) !== LIVE.has(task.status)
      || (previousTask.status === 'interrupted') !== (task.status === 'interrupted')) {
      main.querySelector('.tp-acts')?.replaceChildren(...headerActions(task, handlers))
    }
    renderThread(thread, threadState(state, task), scopedHandlers(handlers, task), now, undefined, task.id)
    if (localeChanged || prior.state.tasks.page.steps !== state.tasks.page.steps || prior.state.tasks.page.allSteps !== state.tasks.page.allSteps
      || previousTask.view.timeline !== task.view.timeline
      || previousTask.view.thoughts !== task.view.thoughts
      || previousTask.view.tools !== task.view.tools || previousTask.view.modelCalls !== task.view.modelCalls) {
      if (steps) updateSteps(steps, state, task, handlers)
      else {
        const nextSteps = stepsView(state, task, handlers)
        if (nextSteps) scroller.append(nextSteps)
      }
    }
    restoreScroll(scroller, atBottom, top)
    renderedPages.set(container, { state: shown, handlers, now, locale: getLocale(), side, detailKey: null })
    return
  }
  keepingInput(container, () => reconcileChildren(container, [side.el, mainView(container, state, handlers, now)]))
  syncTaskDetailFocus(container, prior?.detailKey ?? null, activeDetailKey)
  const next = container.querySelector<HTMLElement>('.tp-scroll')
  if (next) restoreScroll(next, !sameTask || atBottom, top, 0)
  renderedPages.set(container, { state: shown, handlers, now, locale: getLocale(), side, detailKey: activeDetailKey })
}
