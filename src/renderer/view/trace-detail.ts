import { localeRevision } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { formatElapsed, traceItemAt, traceItems } from '../selectors.ts'
import { objectOf } from '../../shared/unknown-value.ts'
import type { ModelCallSummary } from '../../shared/trace.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { queueLayout } from './reconcile.ts'

export type TraceItem = ReturnType<typeof traceItems>[number]
type DetailState = NonNullable<State['traceDetail']>
export type DetailHandlers = {
  closeTraceDetail: () => void
  openTraceDetail: (item: TraceItem) => void
  copyTraceText: (text: string) => Promise<void> | void
  closeDrawer: () => void
}

export const TRACE_TEXT_PREVIEW_CHARS = 24_000
export const TRACE_RAW_PREVIEW_CHARS = 120_000
export const TRACE_MESSAGE_WINDOW = 40
const TRACE_HEAD_MESSAGES = 2
const TRACE_TAIL_MESSAGES = 30
const INLINE_BINARY_CHARS = 256

const DIMENSION = {
  model: 'trace.dimension.model', thought: 'trace.dimension.model', tool: 'trace.dimension.tool', memory: 'trace.dimension.context',
  permission: 'trace.dimension.request', question: 'trace.dimension.request', secret: 'trace.dimension.request',
  decision: 'trace.dimension.result', answer: 'trace.dimension.result', secret_answer: 'trace.dimension.result',
} as const
const STATUS = { running: 'trace.status.running', completed: 'trace.status.completed', failed: 'trace.status.failed' } as const
type StatusKey = (typeof STATUS)[keyof typeof STATUS] | 'trace.status.waiting'

function json(value: unknown): string {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? null, null, 2) } catch { return t('trace.no.details') }
}

function summarizeBinaryPart(item: Record<string, unknown>): string | null {
  const type = typeof item.type === 'string' ? item.type : ''
  if (type === 'omitted-messages' && typeof item.count === 'number') {
    return t('trace.omitted.messages', { count: item.count })
  }
  if (type === 'image' || type === 'audio' || type === 'video' || type === 'file') {
    const attachment = objectOf(item.attachment)
    const source = objectOf(item.source)
    const media = [item.mimeType, item.mediaType, attachment?.mediaType, attachment?.mimeType, source?.media_type]
      .find((value): value is string => typeof value === 'string' && value.length > 0)
    const omitted = typeof item.omittedChars === 'number' ? item.omittedChars
      : typeof source?.omittedChars === 'number' ? source.omittedChars : null
    const data = typeof item.data === 'string' ? item.data : typeof source?.data === 'string' ? source.data : null
    const count = omitted ?? (data && data.length > INLINE_BINARY_CHARS ? data.length : null)
    if (count !== null) return t('trace.binary.summary', { kind: media ? `${type} · ${media}` : type, count })
  }
  if (type === 'image_url') {
    const imageUrl = objectOf(item.image_url)
    if (typeof imageUrl?.omittedChars === 'number') {
      const media = typeof imageUrl.mimeType === 'string' && imageUrl.mimeType ? imageUrl.mimeType : 'image'
      return t('trace.binary.summary', { kind: `image_url · ${media}`, count: imageUrl.omittedChars })
    }
    const url = imageUrl?.url
    if (typeof url === 'string' && url.startsWith('data:') && url.length > INLINE_BINARY_CHARS) {
      const semi = url.indexOf(';')
      const header = (semi > 5 ? url.slice(5, semi) : '') || 'image'
      return t('trace.binary.summary', { kind: `image_url · ${header}`, count: url.length })
    }
  }
  return null
}

export function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => {
    const item = objectOf(part)
    if (item) {
      const binary = summarizeBinaryPart(item)
      if (binary) return binary
      if (typeof item.text === 'string') return item.text
      const content = objectOf(item.content)
      if (content && typeof content.text === 'string') return content.text
    }
    return json(part)
  }).filter(Boolean).join('\n\n')
  const item = objectOf(value)
  if (item) {
    const binary = summarizeBinaryPart(item)
    if (binary) return binary
    if (Array.isArray(item.content)) return contentText(item.content)
  }
  return json(value)
}

function statusOf(item: TraceItem, model: ModelCallSummary | null): { key: StatusKey, tone: string } {
  if (model) return { key: STATUS[model.status], tone: model.status === 'failed' ? 'error' : model.status === 'running' ? 'working' : 'done' }
  if (item.entry.kind === 'permission' || item.entry.kind === 'question' || item.entry.kind === 'secret') return { key: item.tone === 'waiting' ? 'trace.status.waiting' : 'trace.status.completed', tone: item.tone }
  if (item.entry.kind === 'tool' && (item.tone === 'working' || item.tone === 'pending')) return { key: 'trace.status.running', tone: item.tone }
  if (item.entry.kind === 'tool' && item.tone === 'error') return { key: 'trace.status.failed', tone: 'error' }
  return { key: 'trace.status.completed', tone: item.tone }
}

function recoverExpandFocus(button: HTMLElement, fallback: HTMLElement | null) {
  const wasFocused = typeof document !== 'undefined' && document.activeElement === button
  if (!wasFocused || !fallback) return
  queueLayout(fallback, () => () => fallback.focus({ preventScroll: true }))
}

function longTextNodes(text: string): HTMLElement[] {
  if (text.length <= TRACE_TEXT_PREVIEW_CHARS) return [h('pre', { class: 'trace-longtext', text })]
  const pre = h('pre', { class: 'trace-longtext', text: `${text.slice(0, TRACE_TEXT_PREVIEW_CHARS)}…` })
  const more = h('button', {
    class: 'btn-text trace-expand', type: 'button',
    text: t('trace.expand.content', { count: text.length }),
    onClick: () => {
      const scroller = more.parentElement?.parentElement?.parentElement ?? null
      pre.textContent = text
      recoverExpandFocus(more, scroller)
      more.remove()
    },
  })
  return [pre, more]
}

function section(title: string, body: unknown, meta = '') {
  return h('section', { class: 'trace-detail-section' },
    h('div', { class: 'trace-section-head' }, h('b', { text: title }), meta ? h('span', { text: meta }) : null),
    typeof body === 'string' ? longTextNodes(body) : body)
}

function timelineIndexOf(state: State, item: TraceItem): number {
  const dash = item.key.lastIndexOf('-')
  if (dash > 0) {
    const parsed = Number(item.key.slice(dash + 1))
    if (Number.isInteger(parsed) && state.timeline[parsed] === item.entry) return parsed
  }
  return state.timeline.findIndex(entry => entry === item.entry || (entry.kind === item.entry.kind && entry.ref === item.entry.ref))
}

function relatedItem(state: State, item: TraceItem, kinds: readonly string[]): TraceItem | null {
  const end = timelineIndexOf(state, item)
  if (end <= 0) return null
  for (let i = end - 1; i >= 0; i -= 1) {
    const candidate = state.timeline[i]!
    if (kinds.includes(candidate.kind) && candidate.ref === item.entry.ref) {
      const built = traceItemAt(state, i)
      if (built) return built
    }
  }
  for (let i = end - 1; i >= 0; i -= 1) {
    const candidate = state.timeline[i]!
    if (kinds.includes(candidate.kind)) {
      const built = traceItemAt(state, i)
      if (built) return built
    }
  }
  return null
}

type RelatedLabelKey = 'trace.related.model' | 'trace.result.view.result' | 'trace.result.view.request'

const RELATED_KINDS: Partial<Record<TraceItem['entry']['kind'], { kinds: readonly string[], labelKey: RelatedLabelKey }>> = {
  thought: { kinds: ['model'], labelKey: 'trace.related.model' },
  permission: { kinds: ['decision'], labelKey: 'trace.result.view.result' },
  question: { kinds: ['answer'], labelKey: 'trace.result.view.result' },
  secret: { kinds: ['secret_answer'], labelKey: 'trace.result.view.result' },
  decision: { kinds: ['permission'], labelKey: 'trace.result.view.request' },
  answer: { kinds: ['question'], labelKey: 'trace.result.view.request' },
  secret_answer: { kinds: ['secret'], labelKey: 'trace.result.view.request' },
}

function relatedButton(related: TraceItem | null, labelKey: RelatedLabelKey, openRelated: (target: TraceItem) => void) {
  return related ? h('button', { class: 'btn-text trace-related', type: 'button', text: t(labelKey), onClick: () => openRelated(related) }) : null
}

function roleLabel(role: string): string {
  if (role === 'system') return t('trace.role.system')
  if (role === 'developer') return t('trace.role.developer')
  if (role === 'assistant') return t('trace.role.assistant')
  if (role === 'tool') return t('trace.role.tool')
  return t('trace.role.user')
}

function messageSection(raw: unknown, index: number): HTMLElement {
  const message = objectOf(raw)
  const role = String(message?.role ?? 'user')
  return h('section', { class: 'trace-message' },
    h('div', { class: 'trace-message-head' },
      h('span', { class: 'trace-role', 'data-role': role, text: roleLabel(role) }),
      h('span', { class: 'trace-message-index', text: `${String(index + 1).padStart(2, '0')} · ${role}` })),
    ...longTextNodes(contentText(message?.content)))
}

function modelBody(detail: DetailState): HTMLElement[] {
  if (detail.loading) return [h('div', { class: 'empty', role: 'status', text: t('trace.loading') })]
  if (detail.error || !detail.request?.request) return [h('div', { class: 'empty', text: detail.error && detail.error !== 'unavailable' ? detail.error : t('trace.unavailable') })]
  const request = detail.request.request
  const total = request.messages.length
  const overview = h('div', { class: 'trace-model-overview' },
    h('span', { text: t('trace.model.request') }),
    h('b', { text: `${t('trace.message.count', { count: total })} · ${t('trace.tool.count', { count: request.tools.length })}` }))
  if (total <= TRACE_MESSAGE_WINDOW) {
    return [overview, ...request.messages.map((raw: unknown, index: number) => messageSection(raw, index))]
  }
  const tailStart = total - TRACE_TAIL_MESSAGES
  const hiddenCount = tailStart - TRACE_HEAD_MESSAGES
  const more = h('button', {
    class: 'btn-text trace-expand trace-expand-messages', type: 'button',
    text: t('trace.expand.messages', { count: hiddenCount }),
    onClick: () => {
      const middle = request.messages.slice(TRACE_HEAD_MESSAGES, tailStart).map((raw: unknown, offset: number) => messageSection(raw, TRACE_HEAD_MESSAGES + offset))
      more.replaceWith(...middle)
    },
  })
  return [
    overview,
    ...request.messages.slice(0, TRACE_HEAD_MESSAGES).map((raw: unknown, index: number) => messageSection(raw, index)),
    more,
    ...request.messages.slice(tailStart).map((raw: unknown, offset: number) => messageSection(raw, tailStart + offset)),
  ]
}

function genericBody(state: State, item: TraceItem, related: TraceItem | null, openRelated: (target: TraceItem) => void): Array<HTMLElement | null> {
  const entry = item.entry
  if (entry.kind === 'model') return []
  const linkSpec = RELATED_KINDS[entry.kind]
  const link = linkSpec ? relatedButton(related, linkSpec.labelKey, openRelated) : null
  if (entry.kind === 'thought') {
    const thought = state.thoughts.find(row => row.id === entry.ref)
    return [section(t('trace.full.thought'), thought?.text ?? ''), link]
  }
  if (entry.kind === 'tool') {
    const tool = state.tools[entry.ref]
    if (!tool) return []
    const output = contentText(tool.rawOutput)
    return [section(t('trace.tool.input'), json(tool.rawInput), String(tool.kind ?? '')),
      section(t('trace.tool.output'), output || t('trace.tool.no.output'), tool.status ?? ''),
      tool.locations?.length ? section(t('trace.tool.files'), tool.locations.map(location => h('div', { class: 'trace-file-row', text: location.path }))) : null]
  }
  if (entry.kind === 'memory') {
    const injection = entry.injection
    return [section(t('trace.memory.reason'), injection.fixed ? t('selectors.profile.preferences.and.memory.rules.session.start') : t('selectors.updated.profile.and.preferences')),
      injection.fixed ? section(t('trace.memory.profile'), injection.fixed) : null,
      section(t('trace.memory.recalled'), injection.pushed?.length
        ? injection.pushed.map(memory => h('article', { class: 'trace-memory-card' }, h('b', { text: memory.names.join('、') }), h('p', { text: memory.text })))
        : h('div', { class: 'empty', text: t('trace.memory.none') }))]
  }
  if (entry.kind === 'permission') {
    return [section(t('trace.request'), entry.title), section(t('trace.request.scope'), json(entry.request?.rawInput)), link]
  }
  if (entry.kind === 'question') {
    return [section(t('trace.request'), entry.questions?.map(question => h('article', { class: 'trace-question' },
      h('b', { text: question.header ?? question.question }),
      question.header ? h('p', { text: question.question }) : null,
      question.options.length ? h('ul', {}, question.options.map(option => h('li', { text: option.description ? `${option.label} · ${option.description}` : option.label }))) : null)) ?? entry.title),
      link]
  }
  if (entry.kind === 'secret') {
    return [section(t('trace.request'), `${entry.server ?? ''}\n${(entry.names ?? []).join('\n')}`),
      h('div', { class: 'trace-privacy-note', text: t('trace.credentials.protected') }), link]
  }
  if (entry.kind === 'decision') {
    return [section(t('trace.result.choice'), entry.choice), section(t('trace.request.original'), entry.title), link]
  }
  if (entry.kind === 'answer') {
    return [section(t('trace.result.answer'), entry.answered ? entry.title : t('trace.result.unanswered')), link]
  }
  return [section(t('trace.result.credentials'), entry.provided ? t('selectors.credentials.provided') : t('selectors.no.credentials.provided')),
    h('div', { class: 'trace-privacy-note', text: t('trace.credentials.protected') }), link]
}

function structuredCopyText(state: State, item: TraceItem, detail: DetailState): string {
  const entry = item.entry
  if (entry.kind === 'model') {
    if (detail.loading) return t('trace.loading')
    if (detail.error || !detail.request?.request) return detail.error && detail.error !== 'unavailable' ? detail.error : t('trace.unavailable')
    const request = detail.request.request
    const head = `${t('trace.model.request')}\n${t('trace.message.count', { count: request.messages.length })} · ${t('trace.tool.count', { count: request.tools.length })}`
    const blocks = request.messages.map((raw: unknown, index: number) => {
      const message = objectOf(raw)
      const role = String(message?.role ?? 'user')
      return `${roleLabel(role)}\n${String(index + 1).padStart(2, '0')} · ${role}\n${contentText(message?.content)}`
    })
    return [head, ...blocks].join('\n\n')
  }
  if (entry.kind === 'thought') {
    const thought = state.thoughts.find(row => row.id === entry.ref)
    return `${t('trace.full.thought')}\n${thought?.text ?? ''}`
  }
  if (entry.kind === 'tool') {
    const tool = state.tools[entry.ref]
    if (!tool) return ''
    const output = contentText(tool.rawOutput)
    const parts = [
      `${t('trace.tool.input')}${tool.kind ? ` · ${tool.kind}` : ''}\n${json(tool.rawInput)}`,
      `${t('trace.tool.output')}${tool.status ? ` · ${tool.status}` : ''}\n${output || t('trace.tool.no.output')}`,
    ]
    if (tool.locations?.length) parts.push(`${t('trace.tool.files')}\n${tool.locations.map(location => location.path).join('\n')}`)
    return parts.join('\n\n')
  }
  if (entry.kind === 'memory') {
    const injection = entry.injection
    const reason = injection.fixed ? t('selectors.profile.preferences.and.memory.rules.session.start') : t('selectors.updated.profile.and.preferences')
    const recalled = injection.pushed?.length
      ? injection.pushed.map(memory => `${memory.names.join('、')}\n${memory.text}`).join('\n\n')
      : t('trace.memory.none')
    return [
      `${t('trace.memory.reason')}\n${reason}`,
      injection.fixed ? `${t('trace.memory.profile')}\n${injection.fixed}` : '',
      `${t('trace.memory.recalled')}\n${recalled}`,
    ].filter(Boolean).join('\n\n')
  }
  if (entry.kind === 'permission') return `${t('trace.request')}\n${entry.title}\n\n${t('trace.request.scope')}\n${json(entry.request?.rawInput)}`
  if (entry.kind === 'question') {
    const body = entry.questions?.map(question => [
      question.header ?? question.question,
      question.header ? question.question : '',
      ...question.options.map(option => option.description ? `${option.label} · ${option.description}` : option.label),
    ].filter(Boolean).join('\n')).join('\n\n') ?? entry.title
    return `${t('trace.request')}\n${body}`
  }
  if (entry.kind === 'secret') return `${t('trace.request')}\n${entry.server ?? ''}\n${(entry.names ?? []).join('\n')}\n\n${t('trace.credentials.protected')}`
  if (entry.kind === 'decision') return `${t('trace.result.choice')}\n${entry.choice}\n\n${t('trace.request.original')}\n${entry.title}`
  if (entry.kind === 'answer') return `${t('trace.result.answer')}\n${entry.answered ? entry.title : t('trace.result.unanswered')}`
  return `${t('trace.result.credentials')}\n${entry.provided ? t('selectors.credentials.provided') : t('selectors.no.credentials.provided')}\n\n${t('trace.credentials.protected')}`
}

function rawDetail(item: TraceItem, state: State, detail: DetailState): unknown {
  const entry = item.entry
  if (entry.kind === 'model') return detail.request?.request ?? { error: detail.error ?? 'unavailable' }
  if (entry.kind === 'tool') {
    const tool = state.tools[entry.ref]
    return { kind: entry.kind, id: entry.ref, title: tool?.title, status: tool?.status, input: tool?.rawInput, output: tool?.rawOutput }
  }
  if (entry.kind === 'thought') return { kind: entry.kind, at: entry.at, text: state.thoughts.find(row => row.id === entry.ref)?.text ?? '' }
  if (entry.kind === 'secret_answer') return { kind: entry.kind, at: entry.at, provided: entry.provided }
  if (entry.kind === 'secret') return { kind: entry.kind, at: entry.at, server: entry.server, names: entry.names }
  return entry
}

function sourceOf(state: State, item: TraceItem): unknown {
  const entry = item.entry
  if (entry.kind === 'model') return state.modelCalls[entry.ref] ?? null
  if (entry.kind === 'tool') return state.tools[entry.ref] ?? null
  if (entry.kind === 'thought') return state.thoughts.find(row => row.id === entry.ref) ?? null
  return entry
}

function metaChildren(item: TraceItem, model: ModelCallSummary | null): HTMLElement[] {
  const status = statusOf(item, model)
  const chipText = model?.model || item.entry.kind
  return [
    h('span', { class: 'chip', title: chipText, text: chipText }),
    model?.attempts && model.attempts > 1 ? h('span', { text: t('trace.attempts', { count: model.attempts }) }) : null,
    model?.durationMs !== null && model ? h('span', { text: t('trace.duration', { value: formatElapsed(model.durationMs) }) }) : null,
    h('span', { class: 'trace-detail-status', 'data-tone': status.tone, text: t(status.key) }),
  ].filter((node): node is HTMLElement => Boolean(node))
}

type RetainedDetail = {
  key: string
  conversationId: string
  locale: number
  root: HTMLElement
  update: (state: State, item: TraceItem, handlers: DetailHandlers) => void
}

const retainedDetails = new WeakMap<object, RetainedDetail>()

function createDetailView(initialState: State, initialItem: TraceItem, initialHandlers: DetailHandlers): RetainedDetail {
  let currentState = initialState
  let currentItem = initialItem
  let currentHandlers = initialHandlers
  let currentDetail = initialState.traceDetail!
  let currentSource = sourceOf(initialState, initialItem)
  const entry = initialItem.entry
  const isModel = entry.kind === 'model'
  const linkSpec = RELATED_KINDS[entry.kind]
  let currentRelated = linkSpec ? relatedItem(initialState, initialItem, linkSpec.kinds) : null
  let thoughtExpanded = false
  let rawCached: string | null = null
  let rawExpanded = false

  const openRelated = (target: TraceItem) => currentHandlers.openTraceDetail(target)
  const modelNow = () => isModel ? currentState.modelCalls[entry.ref] ?? null : null
  const titleText = (model: ModelCallSummary | null) => model ? `${t('selectors.model.call')} ${model.step}` : currentItem.title
  const subText = (model: ModelCallSummary | null) => `${currentItem.time}${model ? ` · ${t('trace.call.position', { value: model.step })}` : ''}`

  const structured = h('div', { class: 'trace-structured' })
  // Lazily populated only when the Raw JSON tab is opened, avoiding multi-MB stringify and hidden DOM bloat.
  const rawPre = h('pre', { class: 'trace-raw trace-longtext', hidden: true })
  let rawMore: HTMLButtonElement | null = null

  function getRawText(): string {
    if (rawCached === null) rawCached = json(rawDetail(currentItem, currentState, currentDetail))
    return rawCached
  }

  function syncRawDom() {
    if (root.dataset.view !== 'json') {
      rawPre.hidden = true
      if (rawMore) rawMore.hidden = true
      return
    }
    const text = getRawText()
    rawPre.hidden = false
    if (!rawExpanded && text.length > TRACE_RAW_PREVIEW_CHARS) {
      rawPre.textContent = `${text.slice(0, TRACE_RAW_PREVIEW_CHARS)}\n…`
      if (!rawMore) {
        rawMore = h('button', {
          class: 'btn-text trace-expand', type: 'button',
          onClick: () => {
            rawExpanded = true
            rawPre.textContent = getRawText()
            rawMore?.remove()
            rawMore = null
          },
        })
        rawPre.after(rawMore)
      }
      rawMore.hidden = false
      rawMore.textContent = t('trace.expand.content', { count: text.length })
    } else {
      rawPre.textContent = text
      rawMore?.remove()
      rawMore = null
    }
  }

  function fillStructured() {
    const content = isModel ? modelBody(currentDetail) : genericBody(currentState, currentItem, currentRelated, openRelated)
    structured.replaceChildren(...content.filter((node): node is HTMLElement => Boolean(node)))
    if (entry.kind === 'thought') bindThoughtExpand()
  }

  function bindThoughtExpand() {
    const button = structured.querySelector<HTMLButtonElement>('.trace-detail-section > .trace-expand')
    if (!button) return
    button.onclick = () => {
      thoughtExpanded = true
      const pre = structured.querySelector<HTMLElement>('.trace-detail-section > .trace-longtext')
      const text = currentState.thoughts.find(row => row.id === entry.ref)?.text ?? ''
      if (pre) pre.textContent = text
      button.remove()
    }
  }

  function updateThoughtInPlace() {
    const sectionEl = structured.querySelector<HTMLElement>('.trace-detail-section')
    const pre = sectionEl?.querySelector<HTMLElement>('.trace-longtext')
    if (!sectionEl || !pre) { fillStructured(); return }
    const text = currentState.thoughts.find(row => row.id === entry.ref)?.text ?? ''
    let more = sectionEl.querySelector<HTMLButtonElement>('.trace-expand')
    if (!thoughtExpanded && text.length > TRACE_TEXT_PREVIEW_CHARS) {
      const preview = `${text.slice(0, TRACE_TEXT_PREVIEW_CHARS)}…`
      if (pre.textContent !== preview) pre.textContent = preview
      const label = t('trace.expand.content', { count: text.length })
      if (!more) {
        more = h('button', { class: 'btn-text trace-expand', type: 'button', text: label })
        sectionEl.append(more)
        bindThoughtExpand()
      } else if (more.textContent !== label) {
        more.textContent = label
      }
    } else {
      if (pre.textContent !== text) pre.textContent = text
      more?.remove()
    }
  }

  function syncRelatedLink(nextRelated: TraceItem | null) {
    if ((currentRelated?.key ?? null) === (nextRelated?.key ?? null)) {
      currentRelated = nextRelated
      return
    }
    currentRelated = nextRelated
    const existing = structured.querySelector<HTMLButtonElement>('.trace-related')
    const replacement = linkSpec ? relatedButton(nextRelated, linkSpec.labelKey, openRelated) : null
    if (existing && replacement) existing.replaceWith(replacement)
    else if (existing) existing.remove()
    else if (replacement) structured.append(replacement)
  }

  fillStructured()
  const initialModel = modelNow()
  const initialTitle = titleText(initialModel)
  const headingTitle = h('b', { text: initialTitle })
  const headingSub = h('span', { text: subText(initialModel) })
  const meta = h('div', { class: 'trace-detail-meta' }, ...metaChildren(initialItem, initialModel))
  const body = h('div', { class: 'trace-detail-body', tabindex: 0, 'aria-label': t('trace.details') }, structured, rawPre)
  const copy = h('button', { class: 'btn-text trace-copy', type: 'button', text: isModel ? t('trace.copy.prompt') : t('trace.copy.details') })
  const root = h('section', { class: 'trace-detail-view', 'data-view': 'structured', 'aria-label': initialTitle },
    h('div', { class: 'trace-detail-head' },
      h('button', { class: 'icon-btn trace-back', type: 'button', 'aria-label': t('trace.back'), onClick: () => currentHandlers.closeTraceDetail() }, icon('back', 16)),
      h('div', { class: 'trace-detail-heading' },
        h('span', { class: 'trace-dimension', text: t(DIMENSION[entry.kind]) }),
        headingTitle,
        headingSub),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('drawer.close.panel'), onClick: () => currentHandlers.closeDrawer() }, icon('close', 16))),
    meta,
    h('div', { class: 'trace-detail-tools' },
      h('div', { class: 'seg' },
        h('button', { type: 'button', 'aria-pressed': 'true', 'data-detail-tab': 'structured', text: isModel ? t('trace.prompt') : t('trace.details') }),
        h('button', { type: 'button', 'aria-pressed': 'false', 'data-detail-tab': 'json', text: t('trace.raw.json') })),
      h('span', { class: 'trace-local', role: 'img', 'aria-label': t('trace.copy.local.only'), title: t('trace.copy.local.only') }, icon('lock', 16)),
      copy),
    body,
    isModel ? h('div', { class: 'trace-detail-privacy', text: t('trace.privacy') }) : null)

  copy.addEventListener('click', () => {
    const text = root.dataset.view === 'json' ? getRawText() : structuredCopyText(currentState, currentItem, currentDetail)
    void currentHandlers.copyTraceText(text)
    copy.classList.add('copied')
    setTimeout(() => copy.classList.remove('copied'), 1600)
  })
  root.querySelectorAll<HTMLButtonElement>('[data-detail-tab]').forEach(button => button.addEventListener('click', () => {
    const view = button.dataset.detailTab!
    root.dataset.view = view
    structured.hidden = view === 'json'
    syncRawDom()
    root.querySelectorAll<HTMLButtonElement>('[data-detail-tab]').forEach(peer => peer.setAttribute('aria-pressed', String(peer === button)))
    copy.textContent = view === 'json' ? t('trace.copy.json') : isModel ? t('trace.copy.prompt') : t('trace.copy.details')
    body.scrollTop = 0
  }))

  let currentTime = initialItem.time
  let currentTone = initialItem.tone
  let currentTitle = initialItem.title
  let currentTimeline = initialState.timeline

  function update(nextState: State, nextItem: TraceItem, nextHandlers: DetailHandlers) {
    currentHandlers = nextHandlers
    const nextDetail = nextState.traceDetail!
    const nextSource = sourceOf(nextState, nextItem)
    const detailChanged = nextDetail !== currentDetail
    const sourceChanged = nextSource !== currentSource
    const summaryChanged = nextItem.time !== currentTime || nextItem.tone !== currentTone || nextItem.title !== currentTitle
    const timelineChanged = nextState.timeline !== currentTimeline
    currentState = nextState
    currentItem = nextItem
    currentDetail = nextDetail
    currentSource = nextSource
    currentTime = nextItem.time
    currentTone = nextItem.tone
    currentTitle = nextItem.title
    currentTimeline = nextState.timeline

    if (sourceChanged || summaryChanged) {
      const model = modelNow()
      const nextHeading = titleText(model)
      if (headingTitle.textContent !== nextHeading) {
        headingTitle.textContent = nextHeading
        root.setAttribute('aria-label', nextHeading)
      }
      const nextSub = subText(model)
      if (headingSub.textContent !== nextSub) headingSub.textContent = nextSub
      meta.replaceChildren(...metaChildren(nextItem, model))
    }

    if (isModel) {
      if (detailChanged) {
        fillStructured()
        rawCached = null
        rawExpanded = false
        syncRawDom()
      }
      return
    }

    const nextRelated = timelineChanged ? (linkSpec ? relatedItem(nextState, nextItem, linkSpec.kinds) : null) : currentRelated
    if (entry.kind === 'thought') {
      if (sourceChanged) {
        updateThoughtInPlace()
        rawCached = null
        syncRawDom()
      }
      syncRelatedLink(nextRelated)
      return
    }

    if (sourceChanged || (nextRelated?.key ?? null) !== (currentRelated?.key ?? null)) {
      currentRelated = nextRelated
      fillStructured()
      rawCached = null
      rawExpanded = false
      syncRawDom()
    }
  }

  return {
    key: initialItem.key,
    conversationId: currentDetail.conversationId,
    locale: localeRevision(),
    root,
    update,
  }
}

export function retainTraceDetail(host: object, state: State, item: TraceItem, handlers: DetailHandlers): HTMLElement {
  const detail = state.traceDetail!
  const previous = retainedDetails.get(host)
  if (previous && previous.root.parentElement && previous.key === item.key && previous.conversationId === detail.conversationId && previous.locale === localeRevision()) {
    previous.update(state, item, handlers)
    return previous.root
  }
  const created = createDetailView(state, item, handlers)
  retainedDetails.set(host, created)
  return created.root
}

export function releaseTraceDetail(host: object): void {
  retainedDetails.delete(host)
}

export function renderTraceDetail(state: State, item: TraceItem, handlers: DetailHandlers): HTMLElement {
  return createDetailView(state, item, handlers).root
}
