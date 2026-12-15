import { objectOf } from '../../shared/unknown-value.ts'
import { CONVERSATION_WINDOW_MESSAGES } from '../../shared/renderer-sync.ts'
import { localeRevision } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { fileName, splitFiles } from '../../shared/attachments.ts'
import { optionName } from '../approval.ts'
import { PROMPT_HEADS, permissionCard as cardOf, promptButtons } from '../prompt-card.ts'
import { currentAction, receiptLine, restoredNote } from '../selectors.ts'
import { maidFor } from './maid.ts'
import type { MaidMood, MaidSlots } from './maid.ts'
import { h, keepingInput, label } from './dom.ts'
import { caretHost, revealMarkdown, refreshExpansionLabel, refreshMarkdownLanguage, renderMarkdown, streamMarkdown, type MarkdownStream } from './markdown.ts'
import { LONG_ANSWER_CHARS, answerStart } from '../long-answer.ts'
import { foldKey, foldTall } from './message-fold.ts'
import { canRewindMessage, foldAfter } from '../rewind-state.ts'
import { reconcileChildren } from './reconcile.ts'
import { reportRecord } from './report-record.ts'
import { messageQuoteView } from './quote.ts'
import { cardedTasks, restoredTaskAnchors, taskCard, taskCardInputs } from './task-card.ts'
import { sentPictures } from './pictures.ts'
import { editorFocus, foldStrip, restoreEditorFocus, rewindBar, rewindEditor } from './rewind.ts'
import { keepTyped, proposalCard } from './proposal-card.ts'
import { proposalHost } from '../proposal-state.ts'
import { waitingTaskPrompts } from '../tasks-state.ts'
import { questionNeedsText } from '../question-state.ts'
import { MAX_QUESTION_ANSWER_CHARS } from '../../shared/question-answer.ts'
import type { AskedQuestion } from '../conversation-types.ts'
import type { ProposalCard } from '../proposal-types.ts'
import { userError } from '../user-error.ts'
import { initializationNotice } from './initialization.ts'

/** The card that waits on the user carries her, whole and moving (withMaid). */
const CARD_MAID_PX = 96

/**
 * Whether a message is the answer of the turn in progress or just finished, and, in a view that redraws as an answer is
 * typed out, where each answer being typed was drawn last frame.
 */
type Look = { latest: boolean, streams?: Map<string, MarkdownStream>, canQuote?: boolean, replyRoot?: string | null }
/** Per view, the answers being typed out (markdown.ts streamMarkdown): each frame draws only what changed. */
const containerStreams = new WeakMap<HTMLElement, Map<string, MarkdownStream>>()
const streamCarets = new WeakMap<HTMLElement, HTMLElement>()

const cardMaids: MaidSlots = new Map()

/** A card that waits on the user, with her beside what it asks: handing over the clipboard, or listening. */
function withMaid(className: string, label: string, mood: MaidMood, task: string | undefined, ...body: unknown[]) {
  const maids: MaidSlots = task === undefined ? cardMaids : new Map()
  return h('section', { class: `${className} confirm-maid`, 'aria-label': label, 'data-task': task },
    maidFor(maids, className, mood, { size: CARD_MAID_PX, moving: true }),
    h('div', { class: 'confirm-body' }, ...body))
}

/** A restored message links to the trace only once it has been read back from dsh's logs. */
function receiptButton(message: ThreadMessage & { receipt: Receipt }, handlers: Handlers, traceReady: boolean) {
  if (message.restored && !traceReady) return h('span', { class: 'receipt receipt-static', text: receiptLine(message.receipt) })
  return h('button', { class: 'receipt', type: 'button', onClick: () => handlers.openExecution(message.traceTurn) }, ...receiptParts(message.receipt))
}

function quoteButton(message: ThreadMessage, handlers: Handlers) {
  return h('button', {
    class: 'msg-quote-btn',
    type: 'button',
    'aria-label': t('thread.quote.reply.aria'),
    text: t('thread.quote.reply'),
    onClick: () => handlers.quoteMessage?.(message.id),
  })
}

function assistantFooter(message: ThreadMessage, handlers: Handlers, traceReady: boolean, canQuote: boolean): View {
  const receipt = hasReceipt(message) ? receiptButton(message, handlers, traceReady) : null
  const quote = canQuote && message.text.trim() ? quoteButton(message, handlers) : null
  if (!receipt && !quote) return null
  if (!canQuote) return receipt
  const links = /https?:\/\//i.test(message.text) ? h('button', { class: 'msg-quote-btn browse-links', type: 'button', text: t('browse.links'),
    onClick: (event: MouseEvent) => handlers.showSources((event.currentTarget as HTMLElement).closest('.msg-agent')) }) : null
  return h('div', { class: 'msg-actions' }, receipt, quote, links)
}

/** What the turn took, then 查看过程: two parts with a gap between them, not one line joined by a dot. */
const receiptParts = (receipt: Receipt) => [
  h('span', { class: 'receipt-line', text: receiptLine(receipt) }),
  h('span', { class: 'receipt-act', text: t("thread.view.activity") }),
]

function historyDivider(note: { when: string, memory: string }) {
  return h('div', { class: 'history-divider', role: 'separator' },
    h('span', { class: 'history-when', text: t("thread.earlier.messages", { when: note.when }) }),
    note.memory ? h('span', { text: note.memory }) : null)
}

/** Cut at `shown` without splitting a surrogate pair (emoji, rare CJK). */
function visibleText(text: string, shown: number | undefined) {
  const end = Math.min(shown ?? text.length, text.length)
  const code = text.charCodeAt(end - 1)
  return text.slice(0, code >= 0xD800 && code <= 0xDBFF ? end + 1 : end)
}

/**
 * Row caching below owns nodes per container. The same message may be visible in several views. While it is typed
 * out, a view that keeps streams draws each frame from the last (its finished blocks stay); once done, it is drawn whole.
 */
function answerText(message: ThreadMessage, handlers: Handlers, look: Look): HTMLElement {
  const text = visibleText(message.text, message.shown)
  const finished = !message.open && text.length === message.text.length
  const { replyRoot } = look
  const checkFile = replyRoot === undefined ? undefined : finished && handlers.checkReplyFile
    ? (file: string) => handlers.checkReplyFile(file, replyRoot) : null
  const context = { openLink: handlers.openLink, image: null, checkFile }
  if (!finished && look.streams) {
    const drawn = streamMarkdown(look.streams.get(message.id) ?? null, text, context)
    look.streams.set(message.id, drawn)
    return drawn.el
  }
  look.streams?.delete(message.id)
  if (!finished || text.length <= LONG_ANSWER_CHARS) return renderMarkdown(text, context)
  const start = answerStart(text)
  const remaining = Math.round((text.length - start.length) / 1000)
  const el = renderMarkdown(start, context)
  const button = h('button', {
    class: 'btn btn-outline btn-small answer-more', type: 'button',
    onClick: () => { void revealMarkdown(el, button, text, handlers.openLink, remaining, checkFile) },
  })
  refreshExpansionLabel(button, remaining)
  el.append(button)
  return el
}

const hasReceipt = (message: ThreadMessage): message is ThreadMessage & { receipt: Receipt } => Boolean(message.receipt)

/** Where an answer's text, shown so far and still being typed are among its inputs (messageInputs). */
const TYPED_INPUTS: ReadonlySet<number> = new Set([1, 2, 3])
const TRACE_READY_INPUT = 12

/**
 * Updates a message view in place when only its streamed text or its restored-trace readiness changed,
 * keeping laid-out Markdown blocks, fold observers, and message elements attached.
 * @returns whether it was updated in place; if not, the view is built again
 */
function typeOn(message: ThreadMessage, handlers: Handlers, look: Look, before: readonly unknown[], after: readonly unknown[], view: View): boolean {
  if (hasReceipt(message) && before.length === after.length && before.every((value, i) => i === TRACE_READY_INPUT || value === after[i])) {
    const current = firstElement(view)?.querySelector<HTMLElement>('.receipt')
    if (!current) return false
    current.replaceWith(receiptButton(message, handlers, Boolean(after[TRACE_READY_INPUT])))
    return true
  }
  const typing = message.open || (message.shown ?? message.text.length) < message.text.length
  if (message.role !== 'assistant' || !typing || !look.streams) return false
  if (before.length !== after.length || before.some((value, i) => !TYPED_INPUTS.has(i) && value !== after[i])) return false
  const el = firstElement(view)?.querySelector<HTMLElement>('.msg-text.markdown')
  const stream = look.streams.get(message.id)
  if (!el || !stream || stream.el !== el) return false
  const drawn = streamMarkdown(stream, visibleText(message.text, message.shown), { openLink: handlers.openLink, image: null, checkFile: look.replyRoot === undefined ? undefined : null })
  look.streams.set(message.id, drawn)
  if (drawn.el !== el) return false
  let caret = streamCarets.get(el)
  if (!caret) caret = el.querySelector<HTMLElement>('.caret') ?? undefined
  const host = caretHost(el)
  if (caret?.parentElement !== host) {
    caret ??= h('span', { class: 'caret', 'aria-hidden': 'true' })
    host.append(caret)
  }
  streamCarets.set(el, caret)
  return true
}

function assistantView(message: ThreadMessage, handlers: Handlers, traceReady: boolean, look: Look) {
  const typing = message.open || (message.shown ?? message.text.length) < message.text.length
  const text = answerText(message, handlers, look)
  const priorCaret = streamCarets.get(text) ?? text.querySelector<HTMLElement>('.caret')
  priorCaret?.remove()
  if (typing) {
    const caret = priorCaret ?? h('span', { class: 'caret', 'aria-hidden': 'true' })
    caretHost(text).append(caret)
    streamCarets.set(text, caret)
  } else {
    streamCarets.delete(text)
    // A long answer folds once it is no longer the latest: the one being read stays whole.
    if (!look.latest) foldTall(text, foldKey(message))
  }
  return h('div', { class: 'msg-agent' },
    h('div', { class: 'msg-body' },
      text,
      !typing ? assistantFooter(message, handlers, traceReady, Boolean(look.canQuote)) : null))
}

const fileChip = (filePath: string) => h('span', { class: 'msg-file', title: filePath }, h('span', { class: 'doc-ico', 'aria-hidden': 'true' }), fileName(filePath))

/**
 * A question with the files handed over with it (attachments.js): the files as chips above the text, and
 * below it where it came from (the desktop island), whether it was said while the agent worked, and
 * whether it failed to get through.
 */
function askedView(message: ThreadMessage, handlers: Handlers, look: Look): View {
  const { text, files } = splitFiles(message.text)
  const bubble = h('div', { class: 'msg-user' },
    sentPictures(message.images),
    files.length ? h('div', { class: 'msg-files' }, files.map(fileChip)) : null,
    message.quote ? messageQuoteView(message.quote, handlers, Boolean(look.canQuote)) : null,
    foldTall(h('div', { class: 'msg-user-text' }, text), foldKey(message)))
  const failed = message.failed || message.delivery === 'not-sent'
  const notes = [message.steered && t("thread.sent.during.work"), message.via === 'island' && t("thread.sent.from.viva.island"),
    failed && t("thread.not.delivered"), message.delivery === 'pending' && t('thread.delivery.pending')].filter(Boolean)
  if (!notes.length) return bubble
  return [bubble, h('div', { class: `msg-via${failed ? ' msg-via-failed' : ''}`, text: notes.join(' · ') })]
}

/** A reply to the agent's question shows what it answers. */
const userView = (message: ThreadMessage, handlers: Handlers, _traceReady: boolean, look: Look): View => (message.asked
  ? h('div', { class: 'msg-user msg-answer' }, h('div', { class: 'msg-asked', text: message.asked }), h('div', { text: message.text }))
  : askedView(message, handlers, look))

const MESSAGE_VIEWS: Readonly<Record<string, (message: ThreadMessage, handlers: Handlers, traceReady: boolean, look: Look) => View>> = {
  user: userView,
  assistant: assistantView,
  note: (message, handlers, traceReady) => h('div', { class: 'msg-note' },
    h('span', { text: message.text }),
    hasReceipt(message) ? receiptButton(message, handlers, traceReady) : null),
}

const STILL: Look = Object.freeze({ latest: false, canQuote: false })

/** A search hit is found by its message's row (timeline-search.js); a view may be several elements, or none. */
export function markMessage<T extends View>(view: T, id: string): T {
  const first = Array.isArray(view) ? view[0] : view
  if (first instanceof Element) first.setAttribute('data-msg', id)
  return view
}

/**
 * A message from an earlier part of the timeline (view/earlier.js): as it was shown, fully typed out, its
 * receipt as plain text (its trace belongs to a session no longer on screen).
 */
export function pastMessageView(message: ThreadMessage, handlers: Handlers, replyRoot: string | null = null): View {
  if (message.role === 'user') return userView(message, handlers, false, STILL)
  if (message.role === 'note') return h('div', { class: 'msg-note' }, h('span', { text: message.text }))
  return h('div', { class: 'msg-agent' },
    h('div', { class: 'msg-body' },
      answerText(message, handlers, { ...STILL, replyRoot }),
      message.receipt ? h('span', { class: 'receipt receipt-static', text: receiptLine(message.receipt) }) : null))
}

/** A card's buttons by role (prompt-card.js); the island draws the same roles at its own size. */
const BUTTON: Readonly<Record<string, string>> = Object.freeze({ primary: 'btn btn-primary', secondary: 'btn btn-secondary', text: 'btn btn-text' })

const cardHead = (text: string) => h('div', { class: 'confirm-head' }, h('span', { text }), h('span', { class: 'pulse-dot' }))

type TaskPrompt = Pick<BackgroundTask, 'id' | 'title'>
const buttonRole = (role: string, primary: boolean) => BUTTON[role === 'primary' && !primary ? 'secondary' : role]

function taskPromptHead(task: TaskPrompt | undefined, handlers: Handlers) {
  return task ? h('div', { class: 'confirm-head' },
    h('span', { class: 'ask-header', text: t('task.prompt.source', { title: task.title }) }),
    h('button', { type: 'button', class: BUTTON.text, text: t('task.prompt.open'), onClick: () => handlers.openTasks(task.id) })) : null
}

function permissionCard(permission: NonNullable<State['permission']>, handlers: Handlers, primary = true, task?: TaskPrompt) {
  const rawInput = objectOf(permission.rawInput)
  const head = PROMPT_HEADS.permission
  const { title, detail, command } = cardOf(permission)
  return withMaid('confirm', head, 'confirm', task?.id,
    taskPromptHead(task, handlers), cardHead(head),
    h('div', { class: 'confirm-title', text: title }),
    rawInput?.description && typeof rawInput.description === 'string'
      ? h('p', { class: 'confirm-reason', text: t("handoff.approval.reason", { reason: rawInput.description }) }) : null,
    command ? h('p', { class: 'confirm-hint', text: t("handoff.approval.command.scope") }) : null,
    detail ? h('details', { class: 'confirm-parameters', open: true },
      h('summary', { text: t("handoff.approval.parameters") }), h('pre', { class: 'confirm-detail', text: detail })) : null,
    h('div', { class: 'confirm-actions' },
      promptButtons(permission.options).map((option) => h('button', {
        class: buttonRole(option.role, primary),
        text: optionName(option),
        onClick: () => handlers.respond(permission.requestId, option.optionId),
      })),
      h('span', { class: 'confirm-hint', text: t("thread.risky.actions.require.your.approval") })))
}

function questionCard(question: AskedQuestion, handlers: Handlers, { primary = true, task, taskId = task?.id, inTasksPage = false }: {
  primary?: boolean, task?: TaskPrompt, taskId?: string, inTasksPage?: boolean,
} = {}) {
  const head = PROMPT_HEADS.question
  const single = question.questions.length === 1 && !question.questions[0].multiSelect && question.questions[0].options.length > 0
  const { questionId } = question
  if (task && questionNeedsText(question)) {
    return withMaid('confirm ask', head, 'ask', task.id,
      taskPromptHead(task, handlers), cardHead(head),
      h('div', { class: 'ask-question', text: question.questions[0].question }),
      h('div', { class: 'confirm-actions' },
        h('button', { class: buttonRole('primary', primary), type: 'button', text: t('task.prompt.answer'),
          onClick: () => handlers.openTasks(task.id, questionId) })))
  }
  const hasComposer = !taskId
  const hint = single ? (hasComposer ? `${t('desk.interaction.immediate.answer')} ${t('thread.you.can.also.type.your.answer.below')}` : t('desk.interaction.immediate.answer'))
    : (hasComposer ? t('thread.you.can.also.type.your.answer.below') : '')
  const pick = (id: string, label: string) => taskId ? handlers.pickTaskOption(taskId, questionId, id, label) : handlers.pickOption(id, label)
  const submit = () => taskId ? handlers.submitTaskAnswer(taskId, questionId) : handlers.submitAnswer()
  const skip = () => taskId ? handlers.skipTaskQuestion(taskId, questionId) : handlers.skipQuestion()
  const el = withMaid('confirm ask', head, 'ask', taskId,
    taskPromptHead(task, handlers), cardHead(head),
    question.questions.map(item => {
      const picked = question.picks[item.id] ?? []
      return h('div', { class: 'ask-item' },
        item.header ? h('span', { class: 'ask-header', text: item.header }) : null,
        h('div', { class: 'ask-question', text: item.question }),
        item.options.length ? h('div', { class: 'ask-options', role: 'group', 'aria-label': item.question },
          item.options.map((option, index) => h('button', {
            class: `${buttonRole(single && index === 0 ? 'primary' : 'secondary', primary)} ask-option`,
            'aria-pressed': String(picked.includes(option.label)),
            title: option.description ?? null,
            text: option.label,
            onClick: () => pick(item.id, option.label),
          }))) : inTasksPage && taskId ? h('input', {
            class: 'field',
            type: 'text',
            name: JSON.stringify([taskId, questionId, item.id]),
            maxlength: MAX_QUESTION_ANSWER_CHARS,
            'aria-label': item.question,
            value: question.custom?.[item.id] ?? '',
            onInput: (event: Event) => {
              if (!(event as InputEvent).isComposing) handlers.inputTaskAnswer(taskId, questionId, item.id, (event.target as HTMLInputElement).value)
            },
            onCompositionend: (event: CompositionEvent) => handlers.inputTaskAnswer(taskId, questionId, item.id, (event.target as HTMLInputElement).value),
          }) : null)
    }),
    h('div', { class: 'confirm-actions' },
      single ? null : h('button', { class: `${buttonRole('primary', primary)} ask-submit`, text: t("thread.submit"), onClick: submit }),
      h('button', { class: `${BUTTON.text} ask-skip`, text: t("island-dom.skip"), onClick: skip }),
      hint ? h('span', { class: 'confirm-hint', text: hint }) : null))
  el.dataset.question = questionId
  return el
}

/** Where the next answer will appear: what the agent is doing now (the title-bar island carries her portrait and the time). */
function workingRow(state: ThreadView) {
  return h('div', { class: 'msg-working', role: 'status' },
    h('span', { class: 'working-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'msg-working-text', text: `${currentAction(state)}…` }))
}

function errorRow(message: string) {
  return h('div', { class: 'msg-error', role: 'alert' },
    label(t("island-view.something.went.wrong")),
    h('div', { text: userError(message) }),
    h('div', { class: 'muted', text: t("thread.check.the.model.key.api.address.network") }))
}

let secretForm: { requestId: string, locale: number, inputs: HTMLInputElement[], el: HTMLFormElement } | null = null

/**
 * Keys a server the model set up needs. The form is kept while the same request waits, since the thread is
 * rebuilt on every frame and would otherwise lose what was typed.
 */
function secretCard(secret: { requestId: string, server: string, names: readonly string[] }, handlers: Handlers) {
  if (secretForm && secretForm.requestId === secret.requestId && secretForm.locale === localeRevision()) return secretForm.el
  const previous = secretForm?.requestId === secret.requestId ? secretForm.inputs.map((input) => input.value) : null
  const inputs = secret.names.map((name, i) => {
    const input = h('input', {
      class: 'field', type: 'password', name: `secret-${name}`, autocomplete: 'off', spellcheck: 'false', 'aria-label': name, placeholder: name,
    })
    if (previous?.[i]) input.value = previous[i]
    return input
  })
  const el = h('form', {
    class: 'confirm ask secret', 'aria-label': t("thread.credentials.needed"),
    onSubmit: (event: SubmitEvent) => {
      event.preventDefault()
      handlers.submitSecrets(Object.fromEntries(secret.names.map((name, i) => [name, inputs[i].value])))
    },
  },
  cardHead(PROMPT_HEADS.secret),
  h('div', { class: 'confirm-title', text: t("thread.connecting.requires.these.credentials", { server: secret.server }) }),
  secret.names.map((name, i) => h('label', { class: 'secret-field' }, h('span', { class: 'secret-name', text: name }), inputs[i])),
  h('div', { class: 'confirm-actions' },
    h('button', { class: BUTTON.primary, type: 'submit', text: t("extensions.save") }),
    h('button', { class: BUTTON.secondary, type: 'button', text: t("thread.do.not.connect"), onClick: () => handlers.declineSecrets() }),
    h('span', { class: 'confirm-hint', text: t("thread.encrypted.on.this.computer.never.sent.to") })))
  secretForm = { requestId: secret.requestId, locale: localeRevision(), inputs, el }
  return el
}

/** The elements of a view, one level down, without the empty parts. */
const elementsOf = (view: View): Element[] => [view].flat().filter((el): el is Element => el instanceof Element)
const firstElement = (view: View): Element | undefined => view instanceof Element ? view : elementsOf(view)[0]

/**
 * A message with what going back adds to it: over the user's words the bar to go back there (or the editor, in
 * place, with what would fold after it dimmed), and after it the paths folded where it went another way.
 */
function messageEntries(state: ThreadView, views: readonly View[], handlers: Handlers, start: number): View[][] {
  const editing = state.messages.findIndex((message) => message.id === state.rewind.editing)
  const later = editing < 0 ? 0 : state.messages.length - editing - 1
  const folds = foldAfter(state)
  const earlierFolds = [...(folds[''] ?? []), ...state.messages.slice(0, start).flatMap((message) => folds[message.id] ?? [])]
  return state.messages.map((message, i) => {
    if (i < start) return []
    let view = views[i]
    if (i === editing) view = markMessage(rewindEditor(message, handlers, later), message.id)
    else {
      for (const el of elementsOf(view)) el.classList.toggle('rewind-dim', editing >= 0 && i > editing)
      const bar = elementsOf(view)[0]?.querySelector<HTMLElement>('.rewind-bar')
      if (bar) bar.hidden = !canRewindMessage(state, message)
    }
    const strip = (fold: Untyped) => foldStrip(fold, { opened: state.rewind.open[fold.id], handlers, messageView: (past: ThreadMessage) => pastMessageView(past, handlers), tasks: state.tasks,
      records: state.rewind.openRecords[fold.id], recordView: (record: ReportRecord) => reportRecord(record, handlers) })
    const strips = (folds[message.id] ?? []).flatMap(strip)
    const before = i === start ? earlierFolds.flatMap(strip) : []
    return [...before, ...[view].flat(), ...strips]
  })
}

/** What can go into an element: nodes and text; the empty parts of a view are left out. */
const isContent = (part: unknown): part is Node | string => part instanceof Node || (typeof part === 'string' && part !== '')

type CachedView = { inputs: readonly unknown[], view: View }
const threadViews = new WeakMap<HTMLElement, Map<string, CachedView>>()
const sameInputs = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, i) => value === b[i])

/** Cache each row independently, so a new prompt or a streamed chunk never detaches old messages. */
/** Draws a view on in place from what it was built with (`before`) to what it shows now (`after`); false to build it again. */
type Refresh = (before: readonly unknown[], after: readonly unknown[], view: View) => boolean

function cachedView(cache: Map<string, CachedView>, key: string, inputs: readonly unknown[], build: () => View, localize?: (view: View) => boolean, refresh?: Refresh): View {
  inputs = [localeRevision(), ...inputs]
  const previous = cache.get(key)
  if (previous && sameInputs(previous.inputs, inputs)) return previous.view
  if (previous && sameInputs(previous.inputs.slice(1), inputs.slice(1)) && localize?.(previous.view)) {
    cache.set(key, { inputs, view: previous.view })
    return previous.view
  }
  if (previous && previous.inputs[0] === inputs[0] && refresh?.(previous.inputs.slice(1), inputs.slice(1), previous.view)) {
    cache.set(key, { inputs, view: previous.view })
    return previous.view
  }
  const view = build()
  cache.set(key, { inputs, view })
  return view
}

function messageInputs(message: ThreadMessage, traceReady: boolean) {
  return [message.role, message.text, message.shown, message.open, message.receipt, message.images,
    message.asked, message.steered, message.via, message.failed, message.delivery, message.restored,
    message.role !== 'user' && message.restored && hasReceipt(message) ? traceReady : null, message.quote, message.traceTurn]
}

function messageView(message: ThreadMessage, handlers: Handlers, traceReady: boolean, look: Look): View {
  const view = MESSAGE_VIEWS[message.role]?.(message, handlers, traceReady, look) ?? null
  if (message.role !== 'user' || message.asked) return markMessage(view, message.id)
  const [bubble, ...notes] = elementsOf(view)
  // The tools never participate in bubble sizing; busy/idle changes only their visibility.
  return markMessage([h('div', { class: 'msg-user-row' }, rewindBar(message, handlers), bubble), ...notes], message.id)
}

/** Only translated chrome changes; a finished answer stays exactly where the reader expanded it. */
function localizeAssistant(view: View, message: ThreadMessage): boolean {
  if (message.role !== 'assistant') return false
  const root = elementsOf(view)[0]
  const markdown = root?.querySelector<HTMLElement>('.markdown')
  if (!markdown) return false
  refreshMarkdownLanguage(markdown)
  const more = markdown.querySelector<HTMLElement>('.answer-more')
  if (more) refreshExpansionLabel(more, Math.round((message.text.length - answerStart(message.text).length) / 1000))
  const receipt = root.querySelector<HTMLElement>('.receipt')
  if (receipt && message.receipt) {
    if (receipt.tagName === 'BUTTON') receipt.replaceChildren(...receiptParts(message.receipt))
    else receipt.textContent = receiptLine(message.receipt)
  }
  const links = root.querySelector<HTMLElement>('.browse-links')
  if (links) links.textContent = t('browse.links')
  const quoteBtn = root.querySelector<HTMLElement>('.msg-quote-btn:not(.browse-links)')
  if (quoteBtn) {
    quoteBtn.textContent = t('thread.quote.reply')
    quoteBtn.setAttribute('aria-label', t('thread.quote.reply.aria'))
  }
  return true
}

/**
 * How many of the conversation's messages are drawn at most: its latest. A topic a thousand turns long draws no
 * more than a short one; what is before is read in 回顾 (the line at the top), a part at a time.
 */
export const THREAD_MAX = CONVERSATION_WINDOW_MESSAGES
/** The first message of the conversation drawn (by its place in `state.messages`). */
export const threadStart = (state: Pick<State, 'messages'>) => Math.max(0, state.messages.length - THREAD_MAX)

/** The line above what is drawn of a long conversation: how many are before it, read in 回顾 from the last of them. */
function restLine(state: ThreadView, start: number, handlers: Handlers) {
  const offset = state.historyOffset ?? 0
  const hidden = offset + start
  const seq = offset + state.messages.slice(0, start).filter((message) => !message.open).length - 1
  const segmentId = state.conversationId
  return h('button', {
    class: 'timeline-more thread-rest', type: 'button', text: t("topic.current.earlier.messages", { p0: hidden }), disabled: !segmentId || seq < 0,
    onClick: () => segmentId && handlers.jumpToHit({ segmentId: String(segmentId), seq }),
  })
}

/**
 * What the conversation column draws (system-design §11.3): one conversation (the one on screen, or a background
 * task's), and around it what goes with it there. The window's state is one; the 后台 page makes one for a task
 * (view/tasks-page.ts), with no more than this.
 */
export type ThreadView = ConversationView & Pick<State, 'records' | 'conversationId' | 'restored' | 'restoredTrace' | 'rewind' | 'folds'
  | 'proposals' | 'tasks' | 'taskCards' | 'info'>

/** Conversation column: only user text, assistant text, receipts, the confirmation card and the agent's question. */
export function renderThread(container: HTMLElement, state: ThreadView, handlers: Handlers, now: number, initialization?: State['initialization'], taskId?: string) {
  const streams = containerStreams.get(container) ?? new Map<string, MarkdownStream>()
  containerStreams.set(container, streams)
  const messageIds = new Set(state.messages.map(message => message.id))
  for (const id of streams.keys()) if (!messageIds.has(id)) streams.delete(id)
  const previous = threadViews.get(container) ?? new Map<string, CachedView>()
  const cache = new Map<string, CachedView>()
  const part = (key: string, inputs: readonly unknown[], build: () => View, localize?: (view: View) => boolean, refresh?: Refresh) => {
    const view = cachedView(previous, key, inputs, build, localize, refresh)
    cache.set(key, previous.get(key)!)
    return view
  }
  const last = state.messages[state.messages.length - 1]
  const note = restoredNote(state, now)
  const traceReady = state.restoredTrace === 'loaded'
  // The answer after the latest question; none while the agent has not started on it.
  const latestAnswer = last?.role === 'assistant' ? last.id : null
  const offset = state.historyOffset ?? 0
  const start = threadStart(state)
  const hidden = offset + start
  // Only what is drawn is built: the messages before `start` are neither drawn nor kept.
  const plain = state.messages.map((message, i) => {
    if (i < start) return null
    // History can be drawn before the live workspace is known. Recheck when that directory arrives.
    const replyRoot = taskId ? undefined : message.restored ? state.restored?.cwd ?? null : state.info.cwd
    const look = { latest: message.id === latestAnswer, streams, canQuote: !taskId, replyRoot }
    // Whether it is the latest answer is an input: once it is not, it is built again, and folds if tall (message-fold.ts).
    return part(`message:${message.id}`, [...messageInputs(message, traceReady), look.latest, look.canQuote, replyRoot, state.info.cwd], () => messageView(message, handlers, traceReady, look),
      view => localizeAssistant(view, message), (before, after, view) => typeOn(message, handlers, look, before, after, view))
  })
  // A background task's card goes under the words that started it, or under the message that was last when
  // it started (moved there mid-turn); it moves with the conversation. One with neither here is not this one's.
  const cards = new Map(cardedTasks(state).map((task) => [task.id,
    part(`task:${task.id}`, taskCardInputs(task, now), () => taskCard(task, handlers, now))]))
  const anchors = restoredTaskAnchors(state)
  const takeCards = (ids: readonly (string | undefined)[]) => {
    const items = ids.flatMap((id) => {
      const card = id ? cards.get(id) : undefined
      if (!card || !id) return []
      cards.delete(id)
      return Array.isArray(card) ? card : [card]
    })
    // Group only records sharing this anchor. Keep interrupted recovery buttons visible.
    if (items.length < 2 || !items.every(item => item instanceof HTMLElement && item.classList.contains('task-card'))) return items
    const key = 'task-group:' + JSON.stringify(ids)
    const group = part(key, [items.length], () => h('details', { class: 'task-group' },
      h('summary', { class: 'task-line' }, h('span', { 'aria-hidden': 'true', text: '↗' }),
        t('task.progress.group', { count: items.length }), h('span', { 'aria-hidden': 'true', text: '›' })),
      h('div'))) as HTMLElement
    reconcileChildren(group.lastElementChild as HTMLElement, items as HTMLElement[])
    return [group]
  }
  const hostedBy = (i: number) => takeCards([state.messages[i].taskId, ...(state.messages[i].cardsAfter ?? []),
    ...anchors.filter(anchor => anchor.at === offset + i + 1).map(anchor => anchor.taskId)])
  // The cards of messages not drawn stay in sight, at the top of what is.
  const earlierCards = state.messages.slice(0, start).flatMap((_, i) => hostedBy(i))
  // A task's record goes after the message it came after (one after them all, or after a message gone: at the end);
  // those of messages not drawn are not drawn either.
  const totalMessages = offset + state.messages.length
  const recordsByAfter = new Map<number, ReportRecord[]>()
  for (const record of state.records) {
    if (record.after < hidden) continue
    const key = Math.min(record.after, totalMessages)
    const group = recordsByAfter.get(key)
    if (group) group.push(record)
    else recordsByAfter.set(key, [record])
  }
  const recordsAfter = (after: number) => {
    const group = recordsByAfter.get(after)
    return group ? group.map((record) => part(`record:${record.reportId}`, [record], () => reportRecord(record, handlers))) : []
  }
  // A schedule's card goes at the end of the turn it came in (proposal-state.ts proposalHost); one of a message not
  // drawn, at the top of what is.
  const hosts = (state.proposals as ProposalCard[]).map((card) => ({ card, at: proposalHost(state.messages, card.after ?? state.messages.length) }))
  const proposalsAfter = (test: (at: number) => boolean) => hosts.filter(({ at }) => test(at))
    .map(({ card }) => part(`proposal:${card.id}`, [card], () => keepTyped(previous.get(`proposal:${card.id}`)?.view, proposalCard(card, handlers, now))))
  const views = messageEntries(state, plain, handlers, start).slice(start).map((entries, i) => {
    const hosted = [...hostedBy(start + i), ...recordsAfter(hidden + i + 1), ...proposalsAfter((at) => at === start + i)]
    return hosted.length ? [...entries, ...hosted] : entries
  })
  const divided = note && state.restored.count >= hidden
    ? views.toSpliced(state.restored.count - hidden, 0, [part('divider', [note.when, note.memory], () => historyDivider(note))])
    : views
  const waiting = taskId ? [] : waitingTaskPrompts(state)
  const taskPrompts = waiting.map((task, index) => {
    const primary = index === 0 && !state.permission && !state.question && !state.secret
    return part(`task-prompt:${task.id}`, [task.title, task.permission, task.question, primary], () =>
      task.permission ? permissionCard(task.permission, handlers, primary, task)
        : questionCard(task.question!, handlers, { primary, task }))
  })
  const focus = editorFocus()
  const nodes = [
    initialization && initialization.status !== 'ready' ? part('initialization', [initialization], () => initializationNotice({ initialization }, handlers)) : '',
    hidden > 0 ? part('thread-rest', [hidden, state.conversationId, offset], () => restLine(state, start, handlers)) : '',
    ...earlierCards,
    ...takeCards([...state.taskCards, ...anchors.filter(anchor => anchor.at <= offset).map(anchor => anchor.taskId)]),
    ...recordsAfter(hidden),
    ...proposalsAfter((at) => at < start),
    ...divided.flat().filter(isContent),
    state.permission ? part('permission', [state.permission], () => permissionCard(state.permission!, handlers)) : '',
    state.question ? part('question', [state.question, taskId], () => questionCard(state.question!, handlers, { taskId, inTasksPage: Boolean(taskId) })) : '',
    state.secret ? secretCard(state.secret, handlers) : '',
    ...taskPrompts,
    state.phase === 'working' && !last?.open ? part('working', [currentAction(state)], () => workingRow(state)) : '',
    state.phase === 'stopping' ? part('stopping', [], () =>
      h('div', { class: 'msg-working', role: 'status', text: t('conversation.stop.pending') })) : '',
    state.stopUnconfirmed ? part('recovery', [state.stoppedReplayLost], () =>
      h('div', { class: 'msg-error', role: 'status' },
        state.stoppedReplayLost ? h('div', { class: 'muted', text: t('conversation.stop.saved.only') }) : null,
        h('div', { class: 'muted', text: t('conversation.stop.restart.tasks') }),
        h('button', { class: 'btn btn-outline btn-small', type: 'button', text: t('conversation.stop.recover'), onClick: handlers.recoverConversation }))) : '',
    state.phase === 'error' ? part('error', [state.error], () => errorRow(state.error ?? '')) : '',
  ].flat().filter(isContent)
  let changed = false
  const reconcile = () => { changed = reconcileChildren(container, nodes) }
  if (taskId) keepingInput(container, reconcile)
  else reconcile()
  threadViews.set(container, cache)
  restoreEditorFocus(focus, state.rewind.editing)
  return changed
}
