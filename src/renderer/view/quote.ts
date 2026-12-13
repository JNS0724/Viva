import { isResourceQuote, type ConversationQuote } from '../../shared/file-quote.ts'
import { t } from '../../shared/i18n/translate.ts'
import {
  MAX_QUOTE_TASK_TITLE_CHARS,
  MAX_QUOTE_TASKS,
  quoteExcerptInfo,
  quotePreviewLine,
  type MessageQuote,
  type QuotedTask,
} from '../../shared/message-quote.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { isScheduleTaskId, reportRecordOf } from '../../shared/task-report.ts'
import { restoredTaskAnchors } from './task-card.ts'

const singleLine = (value: string) => value.replace(/\s+/g, ' ').trim()

function clipTitle(raw: string): string {
  const line = singleLine(raw)
  return line.length > MAX_QUOTE_TASK_TITLE_CHARS ? line.slice(0, MAX_QUOTE_TASK_TITLE_CHARS) : line
}

/**
 * Resolves a `MessageQuote` for a completed assistant reply in the foreground thread, attaching any background
 * tasks whose handover card or delivered report record is directly anchored to that reply.
 */
export function replyQuoteFor(
  state: Pick<State, 'messages' | 'records' | 'tasks' | 'taskCards' | 'conversationId'> & { historyOffset?: number },
  messageId: string,
): MessageQuote | null {
  const index = state.messages.findIndex(message => message.id === messageId)
  if (index < 0) return null
  const message = state.messages[index]!
  if (message.role !== 'assistant') return null
  const { text: excerpt, truncated } = quoteExcerptInfo(message.text)
  if (!excerpt) return null

  const offset = state.historyOffset ?? 0
  const absIdx = offset + index
  const anchors = restoredTaskAnchors(state)
  const taskById = new Map(state.tasks.list.map(task => [task.id, task]))
  const tasks: QuotedTask[] = []
  const seen = new Set<string>()
  const addTask = (rawId: string | undefined, fallbackTitle?: string) => {
    if (!rawId || isScheduleTaskId(rawId) || tasks.length >= MAX_QUOTE_TASKS) return
    const id = singleLine(rawId)
    if (!id || seen.has(id)) return
    const title = clipTitle(taskById.get(id)?.title ?? fallbackTitle ?? '')
    if (!title) return
    seen.add(id)
    tasks.push({ id, title })
  }

  let hasPrecedingReport = false
  for (const record of state.records) {
    if (record.after !== absIdx) continue
    const parsed = reportRecordOf(record.text)
    if (!parsed) continue
    hasPrecedingReport = true
    for (const item of parsed.tasks) addTask(item.taskId, item.title)
  }

  const ownTaskIds = [
    message.taskId,
    ...(message.cardsAfter ?? []),
    ...anchors.filter(anchor => anchor.at === absIdx + 1).map(anchor => anchor.taskId),
  ]
  for (const id of ownTaskIds) addTask(id)

  if (!hasPrecedingReport && index > 0 && state.messages[index - 1]?.role === 'user') {
    const previous = state.messages[index - 1]!
    const turnTaskIds = [
      previous.taskId,
      ...(previous.cardsAfter ?? []),
      ...anchors.filter(anchor => anchor.at === absIdx).map(anchor => anchor.taskId),
    ]
    for (const id of turnTaskIds) addTask(id)
  }

  return {
    messageId: message.id,
    text: excerpt,
    ...(truncated ? { truncated: true } : {}),
    ...(tasks.length ? { tasks } : {}),
  }
}

/** Staged quote preview bar above the composer textarea. */
export function renderDraftQuote(container: HTMLElement, quote: ConversationQuote | null, handlers: Handlers, changed = false) {
  if (!quote) {
    container.hidden = true
    container.replaceChildren()
    return
  }
  container.hidden = false
  container.replaceChildren(
    h('div', { class: 'draft-quote', role: 'group', 'aria-label': t('composer.quote.label') },
      h('div', { class: 'draft-quote-body' },
        h('div', { class: 'draft-quote-head' },
          h('span', { class: 'draft-quote-label', text: isResourceQuote(quote) ? [quote.name, quote.kind === 'web' ? new URL(quote.href).host : quote.heading, changed ? t('browse.old') : ''].filter(Boolean).join(' · ') : t('composer.quote.label') }),
          ...(isResourceQuote(quote) ? [] : quote.tasks ?? []).map(task => h('span', { class: 'draft-quote-task', title: `#${task.title}`, text: `#${task.title}` })),
        ),
        h('div', { class: 'draft-quote-text', text: quotePreviewLine(quote.text || (isResourceQuote(quote) && quote.kind === 'web' ? quote.href : ''), 160),
          title: isResourceQuote(quote) && quote.kind === 'web' ? quote.href : undefined }),
      ),
      h('button', {
        class: 'draft-quote-x',
        type: 'button',
        'aria-label': t('composer.quote.remove'),
        title: t('composer.quote.remove'),
        onClick: () => handlers.clearQuote?.(),
      }, icon('close', 14)),
    ),
  )
}

/** Compact quote block shown at the top of a sent user bubble. */
export function messageQuoteView(quote: ConversationQuote, handlers?: Handlers, jumpable = false): HTMLElement {
  if (isResourceQuote(quote) && quote.kind === 'web') return h('button', {
    class: 'msg-quote msg-quote-link', type: 'button', title: quote.href, onClick: () => handlers?.openLink?.(quote.href),
  }, h('strong', { text: new URL(quote.href).host + ' · ' + quote.name }),
  h('div', { class: 'msg-quote-text', text: quotePreviewLine(quote.text || quote.href, 140), title: quote.text || quote.href }))
  if (isResourceQuote(quote) && quote.kind === 'file') return h('div', { class: 'msg-quote' },
    h('strong', { text: [quote.name, quote.heading].filter(Boolean).join(' · ') }),
    h('div', { class: 'msg-quote-text', text: quotePreviewLine(quote.text, 140), title: quote.text }))
  const tasks = quote.tasks?.length
    ? h('div', { class: 'msg-quote-tasks' },
        quote.tasks.map(task => h('span', { class: 'msg-quote-task', title: `#${task.title}`, text: `#${task.title}` })))
    : null
  const excerpt = h('div', { class: 'msg-quote-text', text: quotePreviewLine(quote.text, 140) })
  const messageId = quote.messageId
  if (jumpable && messageId && handlers?.jumpToQuoted) {
    return h('button', {
      class: 'msg-quote msg-quote-link',
      type: 'button',
      'aria-label': t('thread.quote.label'),
      onClick: () => handlers.jumpToQuoted(messageId),
    }, tasks, excerpt)
  }
  return h('div', { class: 'msg-quote' }, tasks, excerpt)
}
