import { onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { traceItemByKey, traceItems, usageLabel } from '../selectors.ts'
import { h, label } from './dom.ts'
import { drawerScrollPlan, scrollSnapshot } from './scroll-follow.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'
import { releaseTraceDetail, retainTraceDetail, type TraceItem, type DetailHandlers } from './trace-detail.ts'

const empty = (text: string) => h('div', { class: 'empty', text })

let RESTORED_TRACE_NOTES: Readonly<Record<string, string>> = {
  loading: t("drawer.reading.earlier.activity.from.dsh.logs"),
  unavailable: t("drawer.earlier.activity.is.unavailable.dsh.logs.may"),
}

const traceRows = new WeakMap<HTMLElement, Map<string, { item: TraceItem, node: HTMLElement }>>()

export function traceNode(item: TraceItem, handlers: Handlers): HTMLElement {
  return h('li', { class: 'trace-row' },
    h('span', { class: 'trace-rail' }, h('span', { class: 'dot', 'data-tone': item.tone }), h('span', { class: 'line' })),
    h('button', { class: 'trace-main trace-node', type: 'button', 'data-trace-key': item.key,
      'aria-label': t('trace.open.node', { title: item.title }), onClick: () => handlers.openTraceDetail(item) },
      h('span', { class: 'row-between' },
        h('span', { class: 'trace-title', text: item.title }),
        h('span', { class: 'trace-time', text: item.time })),
      item.detail ? h('span', { class: 'trace-detail', text: item.detail }) : null))
}

function traceView(state: State, body: HTMLElement, handlers: Handlers): View[] {
  const ownsDetail = Boolean(state.traceDetail && (!state.traceDetail.conversationId
    || state.traceDetail.conversationId === state.conversationId
    || (!state.conversationId && !state.tasks.page.open)))
  if (ownsDetail && state.traceDetail) {
    const selected = traceItemByKey(state, state.traceDetail.key)
    if (selected && (!state.history.execution?.turn || selected.entry.traceTurn === state.history.execution.turn)) return [retainTraceDetail(body, state, selected, handlers as DetailHandlers)]
  }
  releaseTraceDetail(body)
  const turn = state.history.execution?.turn
  const items = traceItems(state).filter(item => !turn || item.entry.traceTurn === turn)
  const usage = usageLabel(state.usage)
  const note = turn ? undefined : RESTORED_TRACE_NOTES[state.restoredTrace]
  const previous = traceRows.get(body)
  const next = new Map<string, { item: TraceItem, node: HTMLElement }>()
  const rows = items.map(item => {
    const cached = previous?.get(item.key)
    const node = cached && cached.item.title === item.title && cached.item.detail === item.detail
      && cached.item.time === item.time && cached.item.tone === item.tone ? cached.node
      : traceNode(item, handlers)
    next.set(item.key, { item, node })
    return node
  })
  traceRows.set(body, next)
  const list = body.querySelector<HTMLOListElement>(':scope > .trace') ?? h('ol', { class: 'trace' })
  reconcileChildren(list, rows)
  const noteNode = body.querySelector<HTMLElement>(':scope > .trace-note') ?? h('div', { class: 'trace-note' })
  if (noteNode.textContent !== (note ?? '')) noteNode.textContent = note ?? ''
  const usageNode = body.querySelector<HTMLElement>(':scope > .label') ?? label('')
  if (usageNode.textContent !== usage) usageNode.textContent = usage
  return [
    note ? noteNode : null,
    !turn && usage ? usageNode : null,
    items.length ? list : empty(turn ? t("review.turnMissing") : t("drawer.the.assistant.s.thoughts.and.tool.calls")),
  ]
}


type ExecutionView = { body: HTMLElement, scope: HTMLElement, scroll: ReturnType<typeof scrollSnapshot>,
  detailKey: string | null, turn?: string }
const panels = new WeakMap<HTMLElement, ExecutionView>()

function createExecution(container: HTMLElement) {
  const view: ExecutionView = {
    scope: h('div', { class: 'row-between' }),
    body: h('div', { class: 'drawer-body' }), scroll: null, detailKey: null,
  }
  container.append(view.scope, view.body)
  panels.set(container, view)
  const yieldToReader = () => {
    if (view.detailKey) return
    view.scroll = { tab: 'trace', top: view.body.scrollTop, atBottom: false }
  }
  view.body.addEventListener('wheel', event => { if (event.deltaY < 0) yieldToReader() }, { passive: true })
  view.body.addEventListener('keydown', event => {
    if (!event.isComposing && event.keyCode !== 229 && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) yieldToReader()
  })
  view.body.addEventListener('scroll', () => {
    if (!view.scroll || view.detailKey) return
    const next = scrollSnapshot(view.body, 'trace')!
    // Keep following through the subpixel clamping of our own bottom write at fractional DPI.
    if (next.tab === view.scroll?.tab && (next.top === view.scroll.top
      || view.scroll.atBottom && Math.abs(next.top - view.scroll.top) <= 2)) return
    if (view.scroll?.tab === next.tab && next.top < view.scroll.top) next.atBottom = false
    view.scroll = next
  }, { passive: true })

  return view
}

export function releaseExecution(container: HTMLElement) {
  const old = panels.get(container)
  if (!old) return
  releaseTraceDetail(old.body)
  panels.delete(container)
  container.replaceChildren()
}

export function renderExecution(container: HTMLElement, state: State, handlers: Handlers) {
  const view = panels.get(container) ?? createExecution(container)
  const turn = state.history.execution?.turn
  if (view.turn !== turn || !state.timeline.length) view.scroll = null
  view.turn = turn
  const title = t(turn ? 'review.turnScope' : 'review.sessionScope')
  if (view.scope.firstChild?.textContent !== title) {
    view.scope.replaceChildren(label(title))
    if (turn) view.scope.append(h('button', { type: 'button', class: 'btn-text', text: t('review.fullTrace'),
      onClick: () => handlers.openExecution() }))
  }
  const wasInDetail = Boolean(view.detailKey)
  const content = traceView(state, view.body, handlers)
  reconcileChildren(view.body, content.filter((node): node is Node | string => node !== null && node !== undefined && node !== false))
  const nextDetailKey = view.body.querySelector(':scope > .trace-detail-view') ? state.traceDetail?.key ?? null : null
  if (view.detailKey !== nextDetailKey) {
    const returnKey = view.detailKey
    view.detailKey = nextDetailKey
    queueLayout(view, () => () => {
      if (!view.body.isConnected || view.detailKey !== nextDetailKey) return
      if (nextDetailKey) {
        view.body.querySelector<HTMLButtonElement>('.trace-back')?.focus()
        return
      }
      if (returnKey) {
        const prefix = returnKey.slice(0, returnKey.lastIndexOf('-') + 1)
        const target = view.body.querySelector<HTMLButtonElement>(`[data-trace-key="${CSS.escape(returnKey)}"]`)
          ?? (prefix ? view.body.querySelector<HTMLButtonElement>(`[data-trace-key^="${CSS.escape(prefix)}"]`) : null)
          ?? container.parentElement?.querySelector<HTMLElement>('#execution-button')
        target?.focus({ preventScroll: true })
      }
    })
  }
  const tab = 'trace'
  if (nextDetailKey) return
  queueLayout(view.body, () => {
    if (!view.body.isConnected || panels.get(container) !== view || view.detailKey) return
    const plan = drawerScrollPlan(view.scroll, tab)
    const bottom = plan.stickToBottom ? Math.max(0, view.body.scrollHeight - view.body.clientHeight) : null
    const savedScroll = view.scroll
    const returnTop = !plan.stickToBottom && wasInDetail && savedScroll && savedScroll.tab === tab ? savedScroll.top : null
    return () => {
      if (bottom !== null && drawerScrollPlan(view.scroll, tab).stickToBottom) {
        view.scroll = { tab, top: bottom, atBottom: true }
        view.body.scrollTop = bottom
      } else if (returnTop !== null) {
        view.body.scrollTop = returnTop
      }
    }
  })
}

onLocaleChange(() => {
  RESTORED_TRACE_NOTES = {
  loading: t("drawer.reading.earlier.activity.from.dsh.logs"),
  unavailable: t("drawer.earlier.activity.is.unavailable.dsh.logs.may"),
}
})
