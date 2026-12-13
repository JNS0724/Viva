import { webReference } from '../shared/file-preview.ts'
import { createBrowserActions } from './browser-actions.ts'
import { browserLayout, choosePage, findWeb } from './view/browser.ts'
import { checkResourceQuote, isResourceQuote, type ResourceQuote } from '../shared/file-quote.ts'
import { sources, wireBrowse } from './view/browse.ts'
import { createConversationActions } from './conversation-actions.ts'
import { t } from '../shared/i18n/translate.ts'
import { initializeLanguage, registerLanguageDocument } from './language.ts'
import { applyThemeDocument, registerThemeDocument } from './theme.ts'
import { createThemeActions } from './theme-actions.ts'
import type { ThemePreference } from '../shared/theme.ts'
import { icon } from './view/icons.ts'
import { withFiles } from '../shared/attachments.ts'
import type { MessageQuote } from '../shared/message-quote.ts'
import { IMAGE_TYPES } from '../shared/images.ts'
import { MAX_MESSAGE_CHARS, MESSAGE_TOO_LONG } from '../shared/text-limits.ts'
import { createDraftImages } from './draft-images.ts'
import { createComposerDraftActions } from './composer-draft-actions.ts'
import { draftTarget } from './draft-target.ts'
import type { DraftFile } from '../shared/composer-draft.ts'
import { h } from './view/dom.ts'
import { queueLayout } from './view/reconcile.ts'
import { insertText, pastedParts } from './paste.ts'
import { markAllGone, pictureKept } from './view/pictures.ts'
import { PERMISSION_LEVELS } from './view/permission-picker.ts'
import { createExtensionActions } from './extension-actions.ts'
import { createProposalActions } from './proposal-actions.ts'
import { createDoneNotice } from './done-notice-actions.ts'
import { createTabsActions } from './tabs-actions.ts'
import { createFilesActions } from './files-actions.ts'
import { createHistoryActions } from './history-actions.ts'
import { mountHistorySearchFrame } from './history-search-frame.ts'
import { createMemoryActions } from './memory-actions.ts'
import { createModelActions } from './model-actions.ts'
import { createDiagnosticsActions } from './diagnostics-actions.ts'
import { createPluginActions } from './plugin-actions.ts'
import { createCapabilityActions } from './capability-actions.ts'
import { createImportFlowActions } from './import-flow-actions.ts'
import { createContextActions } from './context-actions.ts'
import { createAgentEvents } from './agent-events.ts'
import { createInitializationActions } from './initialization-actions.ts'
import type { AgentEvent } from './agent-event-types.ts'
import { islandView } from './island-view.ts'
import { answersFrom } from './question-state.ts'
import { hubPage } from './hub-state.ts'
import { setupView } from './selectors.ts'
import { initialState, isBusy, isRevealing, reduce } from './state.ts'
import { createRewindActions } from './rewind-actions.ts'
import { createScheduleActions } from './schedules-actions.ts'
import { createTaskActions } from './task-actions.ts'
import { liveTasks } from './tasks-state.ts'
import { createTimelineActions } from './timeline-actions.ts'
import { createTraceActions } from './trace-actions.ts'
import { hitTarget, timelinePlace } from './timeline-search.ts'
import { createWorkDirActions } from './workdir-actions.ts'
import { render, renderSendButton, renderStream, renderTick } from './view/render.ts'
import { createPageElements } from './page-elements.ts'
import { takeReaderControl } from './view/scroll-follow.ts'
import { attachTurnRail } from './view/turn-rail.ts'
import { openEarlierRow } from './view/earlier.ts'
import { replyQuoteFor } from './view/quote.ts'
import { createReviewActions } from './review-actions.ts'
import { scheduleFrame } from './view/frame.ts'
import { attachColumnResize } from './view/column-resize.ts'

const TICK_MS = 1000
const MAX_FRAME_MS = 100
/** Moments when backend-persisted conversation history changed and an open search should refresh. */
const REFRESH_SEARCH_AFTER = new Set(['user_prompt', 'prompt_retracted', 'user_steer', 'question_answered', 'turn_end', 'error'])
const api = window.agent
const platform = api?.platform ?? 'darwin'
const dom = createPageElements(document, platform)
new ResizeObserver(() => dom.follower.onContentResize()).observe(dom.thread)
attachTurnRail(dom.scroll, dom.turnRail)

const TASK_LIST_KEY = 'viva:tasks-list-folded'
/** A choice kept for the next launch (the 后台 page's list folded); storage refused, false. */
function storedFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}
function storeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // Storage refused: kept for this launch only.
  }
}

/** The ended tasks seen (tasks-state.ts seen), a JSON list of ids: the latest so many, enough for any launch. */
const SEEN_KEY = 'viva:tasks-seen'
const SEEN_KEPT = 200
function storedSeen(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
function storeSeen(ids: readonly string[]) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(ids.slice(-SEEN_KEPT)))
  } catch {
    // Storage refused: seen for this launch only.
  }
}

let state: State = [
  { type: 'tasks_list_folded' as const, folded: storedFlag(TASK_LIST_KEY) },
  { type: 'tasks_seen_restored' as const, ids: storedSeen() },
].reduce((before: State, action) => reduce(before, action), initialState)
let agentEvents: ReturnType<typeof createAgentEvents> | undefined
let beforeSelection = () => {}
const SELECTION_STARTS = new Set(['session_switching', 'rewind_busy', 'workdir_switching'])

// The column's width as the user dragged it, kept within the main area as the window and the drawer change it.
const column = attachColumnResize(dom.main, [dom.leftGrip, dom.rightGrip])
new ResizeObserver(column.fit).observe(dom.main)
let pendingReveal: (() => void) | null = null
let lastFrameAt = 0
let pendingRender: (() => void) | null = null
/** What follows each render once the page is wired. */
let afterRender: (() => void) | null = null
const LIVE_TEXT_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'viva_stream'])

// The desk retains the exact draft until the host commits or retracts the optimistic prompt.
const deskExcerpts = new Map<string, (ok: boolean) => void>()
let quoteRoot: string | null = null
function rememberQuoteScope() {
  const cwd = state.info.cwd
  if (quoteRoot || !cwd) return
  void crypto.subtle.digest('SHA-256', new TextEncoder().encode(cwd)).then(bytes => {
    if (state.info.cwd === cwd) quoteRoot = Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('')
  })
}
let executionOrigin: HTMLElement | null = null
let drawerOrigin: HTMLElement | null = null
function dispatch(action: Action) {
  if (action.type === 'prompt_persisted' || action.type === 'prompt_retracted') {
    deskExcerpts.get(action.sourceId)?.(action.type === 'prompt_persisted')
    deskExcerpts.delete(action.sourceId)
  }
  if (action.type === 'browser_open') filesActions.cancelResolution()
  const leaving = state.drawer === 'browse' && (action.type === 'tab_activate' || action.type === 'browser_open' || action.type === 'files_resolving' || action.type === 'files_sources' ||
    action.type === 'files_leave' || action.type === 'close_drawer' || action.type === 'toggle_drawer' ||
    (action.type === 'open_drawer' && action.tab !== 'browse'))
  if (leaving && state.files.preview) {
    const pane = dom.drawer.querySelector<HTMLElement>('.file-preview')
    if (pane) state = reduce(state, { type: 'files_position', top: pane.scrollTop })
  }
  if (SELECTION_STARTS.has(action.type ?? '')) beforeSelection()
  let next = reduce(state, action)
  if (next === state) return
  if (action.type === 'execution_open' && !hubPage(state)) {
    executionOrigin = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  if (hubPage(state) && !hubPage(next) && executionOrigin) {
    const origin = executionOrigin
    executionOrigin = null
    queueMicrotask(() => { if (!hubPage(state)) (origin.isConnected ? origin : dom.openProfile).focus({ preventScroll: true }) })
  }
  if (next.info.cwd !== state.info.cwd) {
    quoteRoot = null
    filesActions.resetWorkspace()
    next = reduce(next, { type: 'files_reset' })
  } else if (state.drawer === 'browse' && next.drawer !== 'browse') {
    filesActions.leaveReader()
    next = reduce(next, { type: 'files_leave' })
  }
  if (hubPage(next) !== hubPage(state)) {
    dom.drawer.dataset.overHub = 'false'
    if (next.files.enlarged) next = reduce(next, { type: 'files_expand' })
  }
  if (action.type === 'files_previewed' && next.files.preview?.scope) quoteRoot = next.files.preview.scope
  if (action.type === 'open_drawer') {
    if ((!state.drawer || hubPage(state)) && document.activeElement instanceof HTMLElement && !dom.drawer.contains(document.activeElement))
      drawerOrigin = document.activeElement
    dom.drawer.dataset.overHub = String(!!hubPage(state))
  }
  if (state.drawer && !next.drawer) {
    const origin = drawerOrigin
    drawerOrigin = null
    queueMicrotask(() => { if (!state.drawer && document.activeElement === document.body) (origin?.isConnected ? origin : dom.toggleDrawer).focus({ preventScroll: true }) })
  }
  if (next.tasks.seen !== state.tasks.seen) storeSeen(next.tasks.seen)
  const refreshList = next.drawer === 'browse' && (next.files.taskList || next.files.loading === 'task-files') &&
    (action.type === 'task_closed' || action.type === 'tasks_restored' ||
      (action.type === 'task_snapshot' && (action.snapshot.opening || action.snapshot.artifactVersion !== state.tasks.list.find(task => task.id === action.snapshot.taskId)?.artifactVersion || action.snapshot.endedAt != null)))
  const oldBrowser = state.files.browser
  if (oldBrowser || state.tabs !== next.tabs || next.files.browser) browser.sync(state, next)
  state = next
  if (isResourceQuote(state.quote) && !quoteRoot) rememberQuoteScope()
  if (refreshList) filesActions.refreshTaskFiles()
  if ((action.type === 'acp_update' || action.type === 'task_update') && LIVE_TEXT_UPDATES.has(action.update.sessionUpdate)) {
    // State stays current for user actions, while a burst of model chunks paints once per frame.
    pendingRender ??= scheduleFrame(() => { pendingRender = null; render(dom, state, handlers) })
  } else {
    if (pendingRender) { pendingRender(); pendingRender = null }
    render(dom, state, handlers)
  }
  if (state.files.browser || oldBrowser) updateWebLayout()
  startReveal()
  publishIsland()
  doneNotice?.check()
  afterRender?.()
  if ((action.type === 'acp_update' || action.type === 'task_update') && action.update.sessionUpdate === 'viva_model_call') {
    queueMicrotask(() => traceActions?.syncActiveRetry())
  }
  if (REFRESH_SEARCH_AFTER.has(action.type ?? '')) queueMicrotask(() => { void historyActions.refreshIfOpen() })
  agentEvents?.stateChanged()
}

let publishedIsland = ''
/** Made with the other actions below; dispatch may run before them. */
let doneNotice: ReturnType<typeof createDoneNotice> | undefined
let traceActions: ReturnType<typeof createTraceActions> | undefined
let composerDraft: ReturnType<typeof createComposerDraftActions> | undefined
let composerFiles: DraftFile[] = []
let composerError: string | null = null

/** The desktop island (desk.js) shows the same view while the window is in the background; send it when it changes. */
function publishIsland() {
  const pending = state.initialization.status !== 'ready'
  const draft = composerDraft?.snapshot()
  const target = pending && draft ? { ...draftTarget(state), key: draft.key } : draftTarget(state)
  composerDraft?.expect(pending ? null : target.key)
  dom.input.readOnly = !composerDraft?.ready()
  const view = JSON.stringify({ ...islandView(state), target: { ...target, working: isBusy(state), blocked: pending || state.switching || state.stopUnconfirmed || state.phase === 'stopping' } })
  if (view === publishedIsland || !api?.islandView) return
  publishedIsland = view
  api.islandView(JSON.parse(view))
}

const requestFocus = {}
const taskAnswerFocus = {}

/** The card the agent waits on, brought into view with its first button focused. */
function jumpToCard(taskId?: string) {
  if (state.drawer) dispatch({ type: 'close_drawer' })
  if (hubPage(state)) dispatch({ type: 'hub_close' })
  queueLayout(requestFocus, () => {
    const card = taskId
      ? [...dom.thread.querySelectorAll<HTMLElement>(':scope > .confirm[data-task]')].find(card => card.dataset.task === taskId)
      : dom.thread.querySelector<HTMLElement>(':scope > .confirm:not([data-task]):not(.fu-card)')
    if (!card) return
    const field = card.querySelector<HTMLElement>('.ask-option:not(:disabled), input:not(:disabled), .confirm-actions button:not(:disabled)') ?? dom.input
    return () => { field.focus({ preventScroll: true }); card.scrollIntoView({ block: 'center' }) }
  })
}

/** The task in the background that asks `questionId`, if one does. */
const askingTask = (questionId: string) => liveTasks(state).find((task) => task.question?.questionId === questionId)

/** What the island asks for: its kind, and what goes with it (each entry below reads its own). */
type IslandAction = { kind?: string, [field: string]: any }

/**
 * What the island asks for, from the title bar or the desktop. Answers name the request or question they
 * were shown for, and one that has since closed is dropped.
 */
const ISLAND_ACTIONS: Readonly<Record<string, (action: IslandAction) => unknown>> = {
  toggle: () => dispatch({ type: 'toggle_island' }),
  jump: ({ taskId }) => jumpToCard(taskId),
  cancel: () => isBusy(state) && handlers.cancel(),
  trace: () => handlers.openExecution(),
  /** A task's line in the island's 后台 list: that task on the 后台 page. */
  task: ({ taskId, focusQuestion }) => handlers.openTasks(taskId, focusQuestion),
  /** The count at the island's tail: the 后台 page. */
  tasks: () => handlers.openTasks(),
  settings: () => handlers.openSettings(),
  /** The desktop island's card on 已完成, read and closed (desk-island.ts): looked at. */
  seen: () => doneNotice?.seen(),
  /** 停下 on a task's line in the island's 后台 list. */
  'stop-task': ({ taskId }) => handlers.stopTask(taskId),
  /** The conversation's, or one a task in the background waits on (island-view.js background). */
  permission: ({ requestId, optionId }) => {
    const asked = [state.permission, ...liveTasks(state).map((task) => task.permission)].some((item) => item?.requestId === requestId)
    if (asked) handlers.respond(requestId, optionId)
  },
  answer: ({ questionId, id, label }) => {
    if (state.question?.questionId === questionId) return handlers.pickOption(id, label)
    const task = askingTask(questionId)
    return task ? handlers.pickTaskOption(task.id, questionId, id, label) : undefined
  },
  skip: ({ questionId }) => {
    if (state.question?.questionId === questionId) return handlers.skipQuestion()
    const task = askingTask(questionId)
    return task ? handlers.skipTaskQuestion(task.id, questionId) : undefined
  },
  /** Asked on the desktop island, with the files dropped and pictures pasted there: into this conversation, as if typed here. */
  ask: ({ text, files, images = [], fileQuote, targetKey, receiptId, expiresAt }) => {
    const receipt = (ok: boolean, error = t('desk.interaction.draft.not.sent')) => api.islandAskResult(receiptId, { ok, ...(ok ? {} : { error }) })
    const restoreRejected = () => {
      if (draftTarget(state).key !== targetKey) return
      if (dom.input.value.trim() || draftImages.list().length || composerFiles.length) return
      applyDraftFields({ text: withFiles(text, files), files: [], images, error: null })
      composerDraft?.changed()
    }
    const quote = fileQuote ? checkResourceQuote(fileQuote) : undefined
    if (quote?.kind === 'file' && quote.scope !== quoteRoot) return receipt(false, t('browse.quoteExpired'))
    const confirmPersistence = !!quote && !isBusy(state)
    const ok = (!fileQuote || !!quote) && targetKey === draftTarget(state).key && Date.now() <= expiresAt
      && ask(withFiles(text, files), { via: 'island', images, ...(quote ? { quote } : {}), onRejected: confirmPersistence ? undefined : restoreRejected })
    if (ok) dom.follower.resetForPrompt({ anchor: false })
    const source = ok && confirmPersistence && state.messages.at(-1)?.sourceId
    if (source) {
      deskExcerpts.set(source, receipt)
      setTimeout(() => deskExcerpts.delete(source), Math.max(0, expiresAt - Date.now()))
    } else receipt(Boolean(ok))
  },
}

/** At launch: the permission level picked, shown by the input (the rest of settings is read when they open). */
async function loadSettings() {
  void diagnosticActions.refresh()
  try {
    dispatch({ type: 'settings_loaded', view: await api.getSettings() })
  } catch (err) {
    console.error('[settings] could not read them:', errorMessage(err))
  }
}

/** Types out assistant text frame by frame; stops by itself once everything received is on screen. */
function revealFrame(now: number) {
  pendingReveal = null
  const dt = Math.min(now - lastFrameAt, MAX_FRAME_MS)
  lastFrameAt = now
  state = reduce(state, { type: 'reveal_tick', dt })
  renderStream(dom, state, handlers)
  if (isRevealing(state)) pendingReveal = scheduleFrame(revealFrame)
}

function startReveal() {
  if (pendingReveal || !isRevealing(state)) return
  lastFrameAt = performance.now()
  pendingReveal = scheduleFrame(revealFrame)
}

/** IPC errors arrive as "Error invoking remote method 'x': Error: msg"; keep only the message. */
const errorMessage = (err: unknown) => String((err as { message?: unknown } | null)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

const historyActions = createHistoryActions({
  api,
  getState: () => state,
  dispatch,
  searchField: dom.historySearch,
  errorMessage,
  locate: (hit: SearchHit) => api.locateMessage(hit.messageId === undefined
    ? { segmentId: hit.segmentId, seq: hit.seq } : { segmentId: hit.segmentId, seq: hit.seq, messageId: hit.messageId }),
  // On screen means drawn: a message of a long conversation or topic past what is drawn is read in 回顾.
  revealOnScreen: (found) => {
    const target = hitTarget(state, found)
    const row = target && timelineRow(target.msgId)
    return row ? () => revealRow(row) : null
  },
  openInReview: (hit: SearchHit) => reviewActions.openRef(hit),
})
/** 回顾 on the 搜索 page (review-actions.ts). */
const reviewActions = createReviewActions({
  api, getState: () => state, dispatch, showToast: historyActions.showToast, errorMessage,
  keepPlace: (change: () => void) => keepReaderPlace(change),
  // The message found stays marked while it is read (view/review.ts); here it is only scrolled to.
  reveal: (msgId: string) => {
    const row = dom.historyList.querySelector(`.review-focus [data-msg="${CSS.escape(msgId)}"]`)
    if (!row) return false
    row.scrollIntoView({ block: 'center' })
    return true
  },
})

/**
 * A part read on in 回顾 (review-actions.ts readMore): the message at the top of what is seen stays where it is
 * on screen, though messages came in above it or went from above it.
 */
function keepReaderPlace(change: () => void) {
  const pane = dom.historyList.closest<HTMLElement>('.hub-main')
  const top = pane?.getBoundingClientRect().top ?? 0
  const anchor = [...dom.historyList.querySelectorAll<HTMLElement>('.review-reader [data-msg]')].find((el) => el.getBoundingClientRect().bottom > top)
  const msgId = anchor?.dataset.msg
  const before = anchor?.getBoundingClientRect().top
  change()
  if (!pane || !msgId || before === undefined) return
  const after = dom.historyList.querySelector(`.review-reader [data-msg="${CSS.escape(msgId)}"]`)?.getBoundingClientRect().top
  if (after !== undefined) pane.scrollTop += after - before
}

/** Reads on by itself when the end of the part read in 回顾 comes near (view/review.ts readerEdge). */
const READ_ON_MARGIN = '600px'
const readerEdges = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const edge = (entry.target as HTMLElement).dataset.edge
    if (entry.isIntersecting && (edge === 'before' || edge === 'after')) void reviewActions.readerMore(edge)
  }
}, { rootMargin: READ_ON_MARGIN })
let watchedEdges: Element[] = []
function watchReaderEdges() {
  const edges = [...dom.historyList.querySelectorAll('.reader-edge:not([disabled])')]
  if (edges.length === watchedEdges.length && edges.every((edge, i) => edge === watchedEdges[i])) return
  readerEdges.disconnect()
  for (const edge of edges) readerEdges.observe(edge)
  watchedEdges = edges
}

afterRender = () => {
  syncDreamVisibility()
  watchReaderEdges()
}

const draftImages = createDraftImages({
  keep: (key, images) => api.keepDraftImages(key, images),
  container: dom.draftPics,
  showError: (message: string) => historyActions.showToast(message),
  onChange: () => {
    dom.composer.dataset.attachments = String(composerFiles.length + draftImages.list().length)
    composerDraft?.changed(); renderSendButton(dom, state)
  },
  capture: () => composerDraft?.snapshot()?.key ?? null,
})
const sharedFiles = h('div', { class: 'isl-files composer-shared-files', hidden: true })
dom.draftPics.after(sharedFiles)
function applyDraftFields(draft: { text: string, files: DraftFile[], images: Array<{ id: string }>, error: string | null }) {
  if (dom.input.value !== draft.text) dom.input.value = draft.text
  composerFiles = draft.files; composerError = draft.error
  draftImages.replace(draft.images)
  sharedFiles.hidden = !draft.files.length && !draft.error
  dom.composer.dataset.attachments = String(composerFiles.length + draftImages.list().length)
  sharedFiles.replaceChildren(...draft.files.map(file => h('div', { class: 'isl-file', title: file.path },
    h('span', { class: 'isl-file-name', text: file.name }), h('button', { type: 'button', class: 'isl-file-x', text: '×',
      'aria-label': t('island-input.remove', { name: file.name }), onClick: () => {
        composerFiles = composerFiles.filter(item => item.path !== file.path)
        dom.composer.dataset.attachments = String(composerFiles.length + draftImages.list().length)
        sharedFiles.querySelector(`[title="${CSS.escape(file.path)}"]`)?.remove()
        sharedFiles.hidden = !composerFiles.length && !composerError
        composerDraft?.changed()
        renderSendButton(dom, state)
      } }))), ...(draft.error ? [h('div', { class: 'isl-error', role: 'alert', text: draft.error })] : []))
  renderSendButton(dom, state)
}
composerDraft = createComposerDraftActions({ api, host: 'main',
  read: () => ({ fileQuote: isResourceQuote(state.quote) ? state.quote : null, text: dom.input.value, files: composerFiles, images: draftImages.list(), error: composerError }),
  write: draft => {
    if (draft.fileQuote) {
      const fileQuote = checkResourceQuote(draft.fileQuote)
      if (fileQuote && JSON.stringify(fileQuote) !== JSON.stringify(state.quote)) dispatch({ type: 'quote_set', quote: fileQuote })
    } else if (isResourceQuote(state.quote)) dispatch({ type: 'quote_clear' })
    dom.input.readOnly = draft.owner !== 'main'
    applyDraftFields(draft)
  },
})

/** How long a message found by search stays marked after the timeline scrolls to it. */
const FOUND_MS = 2400

/**
 * The row of a message of the timeline (its `data-msg`, view/thread.js markMessage) as drawn: in the conversation, or
 * in the earlier part, a folded topic opened and drawn for it (view/earlier.ts). Null when it is not drawn there.
 */
const timelineRow = (msgId: string) => dom.thread.querySelector<HTMLElement>(`[data-msg="${CSS.escape(msgId)}"]`) ?? openEarlierRow(dom.earlier, msgId)

/** Scrolls a row of the timeline to the middle and marks it a moment. */
function revealRow(row: HTMLElement) {
  takeReaderControl(dom.scroll)
  row.scrollIntoView({ block: 'center' })
  row.classList.add('msg-found')
  setTimeout(() => row.classList.remove('msg-found'), FOUND_MS)
}

const conversationActions = createConversationActions({
  api, getState: () => state, dispatch, errorMessage, showToast: historyActions.showToast,
  beforePrompt: () => dom.follower.resetForPrompt(), keepPicture: pictureKept,
})
const { ask, answer, provideSecrets, sendAfterTurn } = conversationActions
beforeSelection = conversationActions.clearAfterTurn

function syncDreamVisibility() {
  memoryActions.watchDream(document.visibilityState !== 'hidden' && state.memory.open && state.memory.view === 'profile'
    && !state.memory.files.editor && !state.memory.files.selection)
}
document.addEventListener('visibilitychange', syncDreamVisibility)
const memoryActions = createMemoryActions({ api, getState: () => state, dispatch, errorMessage, showToast: historyActions.showToast, ask })
const rewindActions = createRewindActions({ api, getState: () => state, dispatch, showToast: historyActions.showToast, errorMessage, ask })
const taskActions = createTaskActions({
  api, getState: () => state, dispatch, showToast: historyActions.showToast, errorMessage, deliver: handleEvent,
})
const scheduleActions = createScheduleActions({ api, dispatch, errorMessage })
const timelineActions = createTimelineActions({ api, getState: () => state, dispatch, scroll: dom.scroll })
const workDirActions = createWorkDirActions({ api, getState: () => state, dispatch, errorMessage, showToast: historyActions.showToast })
const extensionActions = createExtensionActions({ api, getState: () => state, dispatch, errorMessage })
const proposalActions = createProposalActions({ api, getState: () => state, dispatch, errorMessage })
/** 已完成 until looked at (done-notice-actions.ts): the window in front and on screen is the user on it. */
doneNotice = createDoneNotice({
  getState: () => state, dispatch,
  looking: () => document.visibilityState === 'visible' && document.hasFocus(),
})
const modelActions = createModelActions({ api, getState: () => state, dispatch, errorMessage })
const diagnosticActions = createDiagnosticsActions({ api, getState: () => state, dispatch })
const themeActions = createThemeActions({
  api,
  getState: () => state,
  dispatch,
  seed: (action) => { state = reduce(state, action) },
  applyDocument: applyThemeDocument,
  isFocused: () => document.activeElement instanceof HTMLSelectElement && document.activeElement.name === 'theme',
  canRestoreFocus: () => document.activeElement == null || document.activeElement === document.body || document.activeElement === document.documentElement,
  focusControl: () => { dom.settings.querySelector<HTMLSelectElement>('select[name="theme"]')?.focus({ preventScroll: true }) },
})
const pluginActions = createPluginActions({ api, getState: () => state, dispatch, errorMessage })
const importFlowActions = createImportFlowActions({ api, getState: () => state, dispatch, errorMessage })
const capabilityActions = createCapabilityActions({
  dispatch,
  load: () => {
    extensionActions.loadExtensions()
    pluginActions.loadPlugins()
  },
})
const filesActions = createFilesActions({ api, getState: () => state, dispatch, errorMessage, warn: historyActions.showToast })
const tabs = createTabsActions({ getState: () => state, dispatch, files: filesActions, warn: historyActions.showToast })
const browser = createBrowserActions({ api, getState: () => state, dispatch, escape: closeTopmost,
  ...tabs, leaveReader: filesActions.leaveReader, warn: historyActions.showToast, choose: choosePage,
  find: () => findWeb(dom.drawer), refresh: updateWebLayout })
const positionWeb = browserLayout(dom.drawer, browser.layout)
function updateWebLayout() {
  positionWeb(!!(!state.files.browser || state.drawer !== 'browse' || state.files.browser.error ||
    state.permission || state.question || state.secret || state.picker || state.settings.permissionMenu || state.topic.menu ||
    state.rewind.confirm || state.workDir.menu || state.workDir.confirm || state.island ||
    (hubPage(state) && dom.drawer.dataset.overHub !== 'true')))
}
traceActions = createTraceActions({ api, getState: () => state, dispatch, errorMessage, showToast: historyActions.showToast })

/** Emptying or moving the pictures folder; null back means the user picked no folder. */
async function imagesChange(run: () => Promise<unknown>, done: string) {
  dispatch({ type: 'images_busy' })
  try {
    const usage = await run()
    dispatch({ type: 'images_done', usage })
    if (usage) historyActions.showToast(done)
  } catch (err) {
    dispatch({ type: 'images_done', usage: null })
    historyActions.showToast(errorMessage(err))
  }
}

/** What a toast's button does. */
const respondingPermissions = new Set<string>()
const TOAST_ACTIONS: Readonly<Record<string, (toast: NonNullable<State['toast']>) => unknown>> = {
  'open-profile': () => memoryActions.openProfile(),
  'open-settings': () => handlers.openSettings(),
  'open-mcp': () => capabilityActions.openCapabilities('mcp'),
  'open-tasks': () => handlers.openTasks(),
  'open-ref': (toast) => reviewActions.openRef(toast.action.payload),
}

const handlers = {
  retryInitialization: () => { void initializeConversation() },
  ...historyActions,
  ...reviewActions,
  /** ⌘F and 回顾 in the sidebar: the field focused, and the timeline by day read again. */
  openSearch() {
    historyActions.openSearch()
    reviewActions.refreshReview()
  },
  toggleHistory() {
    historyActions.toggleHistory()
    if (state.history.open) reviewActions.refreshReview()
  },
  /** 更早的记录在回顾里 at the top of the timeline: 回顾 with nothing typed, so it shows the days. */
  openReview() {
    dom.historySearch.value = ''
    historyActions.searchHistory('')
    handlers.openSearch()
  },
  ...memoryActions,
  ...extensionActions,
  ...proposalActions,
  ...modelActions,
  ...pluginActions,
  ...capabilityActions,
  ...importFlowActions,
  ...filesActions,
  ...tabs,
  browserCommand: browser.command,
  askClearBrowser: browser.askClearBrowser,
  cancelClearBrowser: browser.cancelClearBrowser,
  clearBrowser: browser.clearBrowser,
  browseTravel(delta: number) {
    const page = state.files.browser
    if (delta < 0 ? page?.back : page?.forward) return browser.command({ action: delta < 0 ? 'back' : 'forward' })
    const id = (delta < 0 ? state.tabs.back : state.tabs.forward).at(-1)
    if (id !== undefined) return tabs.selectTab(id, delta)
    return filesActions.browseTravel(delta)
  },
  showSources: (root: HTMLElement) => filesActions.browseSources(sources(root)),
  copyAddress: (url: string) => navigator.clipboard.writeText(url).catch(err => historyActions.showToast(errorMessage(err))),
  /** Going back to something the user said: its bar and the editor in place (view/rewind.js). */
  ...rewindActions,
  /** Background tasks: stopping, closing or resuming one. */
  stopTask: (taskId: string) => taskActions.stopTask(taskId),
  closeTask: (taskId: string) => taskActions.closeTask(taskId),
  resumeTask: (taskId: string) => taskActions.resumeTask(taskId),
  pickTaskOption: taskActions.pickTaskOption,
  inputTaskAnswer: taskActions.inputTaskAnswer,
  /** The 后台 page's list folded to its strip, or unfolded; kept for the next launch. */
  foldTaskList: (folded: boolean) => {
    dispatch({ type: 'tasks_list_folded', folded })
    storeFlag(TASK_LIST_KEY, folded)
  },
  /** 恢复默认宽度 in the topic label's menu: the conversation column back to its default width. */
  submitTaskAnswer: taskActions.submitTaskAnswer,
  skipTaskQuestion: taskActions.skipTaskQuestion,
  async quoteWeb() {
    const page = state.files.browser
    if (!page || page.loading || page.error) return
    const key = draftTarget(state).key
    const previous = state.quote
    const generation = browser.generation()
    const quote = await api.browserExcerpt(page.id, page.href).catch(() => null)
    if (browser.generation() !== generation || state.files.browser?.id !== page.id || key !== draftTarget(state).key || previous !== state.quote) return
    if (!quote || state.files.browser.href !== page.href || state.question || !composerDraft?.ready())
      return historyActions.showToast(t('web.changed'))
    handlers.quoteFile(quote)
  },
  quoteFile(value: ResourceQuote) {
    const quote = checkResourceQuote(value)
    if (!quote || !composerDraft?.ready() || state.question) return historyActions.showToast(t('browse.invalid'))
    dispatch({ type: 'quote_set', quote })
    if (hubPage(state)) handlers.closeHub()
    if (state.files.enlarged || window.innerWidth <= 1132) handlers.closeDrawer()
    composerDraft.changed()
    dom.input.focus()
  },
  quoteMessage(messageId: string) {
    const quote = replyQuoteFor(state, messageId)
    if (!quote) return
    dispatch({ type: 'quote_set', quote })
    composerDraft?.changed()
    dom.input.focus()
  },
  quoteReply(quote: MessageQuote) {
    dispatch({ type: 'quote_set', quote })
    composerDraft?.changed()
    dom.input.focus()
  },
  clearQuote() {
    dispatch({ type: 'quote_clear' })
    composerDraft?.changed()
    dom.input.focus()
  },
  jumpToQuoted(messageId: string) {
    const row = dom.thread.querySelector<HTMLElement>(`[data-msg="${CSS.escape(messageId)}"]`)
    if (row) revealRow(row)
  },
  send() {
    if (state.initialization.status !== 'ready' || state.phase === 'stopping'
      || state.stopUnconfirmed || api && !composerDraft?.ready()) return
    if (setupView(state.info)) return handlers.openSettings()
    if (dom.input.value.trim().length > MAX_MESSAGE_CHARS) return historyActions.showToast(MESSAGE_TOO_LONG)
    const text = dom.input.value.trim()
    const sentDraft = composerDraft?.snapshot()
    const sentQuote = state.quote
    if (!state.question && isResourceQuote(sentQuote) && sentQuote.kind === 'file' && sentQuote.scope !== quoteRoot) return historyActions.showToast(t('browse.quoteExpired'))
    const clearDraft = () => {
      dom.input.value = ''
      draftImages.clear()
      composerFiles = []; composerError = null; sharedFiles.hidden = true
      if (state.quote) dispatch({ type: 'quote_clear' })
    }
    if (state.question) {
      if (!text) return
      answer(answersFrom(state.question, text))
      dom.input.value = ''
    } else {
      const sentText = text
      const sentImages = draftImages.list()
      const sentFiles = [...composerFiles]
      const restoreDraft = () => {
        if (sentDraft && (!composerDraft?.ready() || composerDraft.snapshot()?.key !== sentDraft.key)) return
        if (dom.input.value.trim() || draftImages.list().length || composerFiles.length) return
        applyDraftFields({ text: sentText, files: sentFiles, images: sentImages, error: null })
        if (sentQuote && !state.quote) dispatch({ type: 'quote_set', quote: sentQuote })
        composerDraft?.changed()
      }
      if (ask(withFiles(text, composerFiles.map(file => file.path)), { images: sentImages, ...(sentQuote ? { quote: sentQuote } : {}), onRejected: restoreDraft })) clearDraft()
    }
    dom.composer.dataset.attachments = String(composerFiles.length + draftImages.list().length)
    composerDraft?.changed()
    // Emptied while the agent works, the button goes back to stopping it.
    renderSendButton(dom, state)
  },
  /** 设置 › 贴过的图片 (main/image-ipc.js): open the folder; empty it after a yes; move it, dsh starting again there. */
  openImagesFolder: () => api.openImagesFolder().catch((err) => historyActions.showToast(errorMessage(err))),
  askClearImages: () => dispatch({ type: 'images_confirm', open: true }),
  cancelClearImages: () => dispatch({ type: 'images_confirm', open: false }),
  clearImages: () => imagesChange(async () => {
    const usage = await api.clearImages()
    // Gone from the folder: so from the input waiting to send them, and from what is on screen.
    draftImages.clear()
    markAllGone(document)
    return usage
  }, t("app.images.cleared")),
  moveImages: () => imagesChange(() => api.moveImages(), t("app.images.moved")),
  /** One question, one choice: picking is answering. Otherwise picks wait for 提交. */
  pickOption(id: string, label: string) {
    const question = state.question
    if (!question) return
    const only = question.questions.length === 1 && !question.questions[0].multiSelect
    if (only) answer([{ id, selected: [label] }])
    else dispatch({ type: 'question_pick', id, label })
  },
  submitAnswer() {
    if (state.initialization.status !== 'ready') return
    if (!state.question) return
    answer(answersFrom(state.question, dom.input.value))
    dom.input.value = ''
  },
  /** The card closes once the main process has the keys; a check that fails keeps it open and says why. */
  submitSecrets: (values: Record<string, string>) => provideSecrets(values),
  declineSecrets: () => provideSecrets(null),
  skipQuestion() {
    if (state.question) answer(state.question.questions.map((item: QuestionItem) => ({ id: item.id, selected: [] })))
  },
  toastAction(toast: NonNullable<State['toast']>) {
    dispatch({ type: 'toast_hide', key: toast.key })
    TOAST_ACTIONS[toast.action?.kind ?? '']?.(toast)
  },
  recoverConversation: conversationActions.recover,
  cancel: conversationActions.cancel,
  respond(requestId: string, optionId: string | null) {
    if (state.initialization.status !== 'ready') return
    const owner = liveTasks(state).find((task) => task.permission?.requestId === requestId)
    if (!owner) {
      dispatch({ type: 'permission_resolved', requestId, optionId, at: Date.now() })
      api.respondPermission(requestId, optionId).catch((err) => dispatch({ type: 'error', message: errorMessage(err) }))
      return
    }
    if (respondingPermissions.has(requestId)) return
    const permission = owner.permission
    const taskId = owner.id
    respondingPermissions.add(requestId)
    api.respondPermission(requestId, optionId)
      .then((accepted) => {
        if (accepted) dispatch({ type: 'permission_resolved', requestId, optionId, taskId, permission, at: Date.now() })
      })
      .catch((err) => historyActions.showToast(errorMessage(err)))
      .finally(() => { respondingPermissions.delete(requestId) })
  },
  ...createContextActions({
    getState: () => state, dispatch, api,
    toast: message => historyActions.showToast(message),
    focus: () => dom.input.focus(), jump: () => dom.follower.jumpToLatest(),
  }),
  toggleTopicMenu: () => dispatch({ type: 'topic_menu', open: !state.topic.menu }),
  /** The permission picker by the input (view/permission-picker.js): another level restarts dsh on this conversation. */
  togglePermissionMenu: () => dispatch({ type: 'permission_menu', open: !state.settings.permissionMenu }),
  async setPermission(level: string) {
    if (state.switching) return
    if (level === state.settings.permission) return dispatch({ type: 'permission_menu', open: false })
    dispatch({ type: 'permission_busy' })
    try {
      const { settings } = await api.setPermission(level)
      dispatch({ type: 'permission_done', level: settings.permission })
      historyActions.showToast(t("app.permission.changed.to", { value1: PERMISSION_LEVELS.find((item) => item.value === settings.permission)?.name ?? settings.permission }))
    } catch (err) {
      dispatch({ type: 'permission_done', level: null })
      historyActions.showToast(errorMessage(err))
    }
    return undefined
  },
  setTheme: (theme: ThemePreference) => themeActions.setTheme(theme),
  /** 联网搜索 switched: dsh starts again with or without web_search, keeping the conversation on screen. */
  async setWebSearch(on: boolean) {
    if (state.switching || state.settings.webSearchBusy) return
    dispatch({ type: 'settings_loaded', view: { webSearchBusy: true } })
    try {
      const { settings } = await api.setWebSearch(on)
      dispatch({ type: 'settings_loaded', view: { ...settings, webSearchBusy: false } })
      historyActions.showToast(t(settings.webSearch ? 'settings.web.search.on' : 'settings.web.search.off'))
    } catch (err) {
      dispatch({ type: 'settings_loaded', view: { webSearchBusy: false } })
      historyActions.showToast(errorMessage(err))
    }
    return undefined
  },
  async openSettings() {
    dispatch({ type: 'settings_open' })
    void diagnosticActions.refresh()
    modelActions.loadModels()
    try {
      dispatch({ type: 'settings_loaded', view: await api.getSettings() })
    } catch (err) {
      dispatch({ type: 'settings_failed', message: errorMessage(err) })
    }
  },
  closeSettings: () => dispatch({ type: 'settings_close' }),
  refreshDiagnostics: () => diagnosticActions.refresh(),
  exportDiagnostics: () => diagnosticActions.export(),
  clearDiagnostics: () => diagnosticActions.clear(),
  debugDiagnostics: (enabled: boolean) => diagnosticActions.debug(enabled),
  openDiagnosticsFolder: () => diagnosticActions.openFolder(),
  /** The page under the title bar: on the page asked for, or on the one last shown (hub-state.js). */
  openHubPage: (page: string) => HUB_OPENERS[page]?.(),
  openHub: () => {
    handlers.openHubPage(state.hub.last)
    capabilityActions.refreshCapabilities()
  },
  /** ← 返回, Esc, or the 关于你 icon again: back to the conversation. */
  closeHub: () => dispatch({ type: 'hub_close' }),
  /** The 后台 page, on `taskId` or the one it was on (view/tasks-page.js). */
  openTasks: (taskId: string | null = null, focusQuestion?: string) => {
    dispatch({ type: 'tasks_page_open', taskId })
    if (taskId && focusQuestion) queueLayout(taskAnswerFocus, () => {
      if (state.tasks.page.selected !== taskId || !state.tasks.page.open) return
      const card = [...dom.tasksPage.querySelectorAll<HTMLElement>('.confirm[data-question]')]
        .find(card => card.dataset.task === taskId && card.dataset.question === focusQuestion)
      const field = card?.querySelector<HTMLInputElement>('input:not(:disabled)')
      return field ? () => field.focus() : undefined
    })
  },
  selectTask: (taskId: string) => dispatch({ type: 'tasks_page_select', taskId }),
  openSchedules: (id: string | null = null) => scheduleActions.openSchedules(id),
  selectSchedule: (id: string) => dispatch({ type: 'schedules_select', id }),
  pauseSchedule: (id: string, paused: boolean) => scheduleActions.pauseSchedule(id, paused),
  deleteSchedule: (id: string) => scheduleActions.deleteSchedule(id),
  toggleTaskSteps: () => dispatch({ type: 'tasks_page_steps' }),
  openTaskSteps: () => dispatch({ type: 'tasks_page_steps', open: true }),
  showAllTaskSteps: () => dispatch({ type: 'tasks_page_all_steps' }),
  inputProblem: (message: string) => historyActions.showToast(message),
  toggleHub: () => (hubPage(state) ? handlers.closeHub() : handlers.openHub()),
  async setDeskIsland(on: boolean) {
    try {
      dispatch({ type: 'settings_loaded', view: await api.setDeskIsland(on) })
    } catch (err) {
      dispatch({ type: 'settings_failed', message: errorMessage(err) })
    }
  },
  async setOpenAtLogin(on: boolean) {
    try {
      dispatch({ type: 'settings_loaded', view: await api.setOpenAtLogin(on) })
    } catch (err) {
      dispatch({ type: 'settings_failed', message: errorMessage(err) })
    }
  },
  saveKey: (value: string) => applySettingsChange(() => api.saveApiKey(value), saveNotice),
  clearKey: () => applySettingsChange(() => api.clearApiKey(), () => t("app.saved.key.cleared")),
  togglePicker: () => dispatch({ type: 'picker_toggle' }),
  async setConfig(configId: string, value: string) {
    if (state.switching) return
    try {
      dispatch({ type: 'config_applied', info: await api.setConfig(configId, value) })
    } catch (err) {
      dispatch({ type: 'error', message: t("app.could.not.switch", { value1: errorMessage(err) }) })
    }
  },
  openDrawer(tab: string) {
    if (state.drawer === tab) return
    if (tab === 'browse' && (state.files.selected || state.files.requested)) return filesActions.refreshPreview()
    dispatch({ type: 'open_drawer', tab })
    if (tab === 'browse') filesActions.refreshTaskFiles()
  },
  openExecution(turn?: string) {
    dispatch({ type: 'execution_open', turn })
    dom.executionButton.focus({ preventScroll: true })
  },
  openTraceDetail: traceActions.open,
  closeTraceDetail: traceActions.close,
  copyTraceText: traceActions.copy,
  closeDrawer: () => dispatch({ type: 'close_drawer' }),
  jumpToRequest: jumpToCard,
  islandAction: (action: IslandAction) => ISLAND_ACTIONS[action?.kind ?? '']?.(action),
  /** The earlier part of the timeline, a page more (the button at its top). */
  loadEarlier: () => timelineActions.loadEarlier(),
  /** The working directory: the chip under the input, its menu, and the question the first time (view/workdir.js). */
  pickWorkDir: (dir: string) => state.switching ? undefined : workDirActions.switchTo(dir),
  chooseWorkDir: () => state.switching ? undefined : workDirActions.choose(),
  confirmWorkDir: () => state.switching ? undefined : workDirActions.confirm(),
  cancelWorkDir: () => workDirActions.cancelConfirm(),
  closeWorkDirMenu: () => workDirActions.closeMenu(),
  revealWorkDir: () => workDirActions.reveal(),
  openLink: (url: string, outside = false) => {
    const place = timelinePlace(url)
    if (place) return historyActions.jumpToHit(place)
    const href = webReference(url)
    if (!outside && href) return browser.open(href)
    return handlers.externalLink(url)
  },
  externalLink(url: string) {
    return api.openLink(url).catch((err) => dispatch({ type: 'error', message: t("links.open.failed", { p0: errorMessage(err) }) }))
  },
}

/** Each page of the hub opens with what it needs loaded (the settings, the memories) or its field focused. */
const HUB_OPENERS: Readonly<Record<string, () => unknown>> = {
  search: () => handlers.openSearch(),
  // Background tasks: a page of its own in the same place (view/tasks-page.ts).
  tasks: () => handlers.openTasks(),
  schedules: () => handlers.openSchedules(),
  profile: () => handlers.openProfile(),
  capabilities: () => capabilityActions.openCapabilities(),
  settings: () => handlers.openSettings(),
}

function saveNotice(info: AgentInfo | null | undefined) {
  if (info?.mode === 'live') return t("app.saved.and.connected", { value1: info.model || 'DeepSeek' })
  if (info?.mode === 'setup') return t("app.saved.but.not.connected.yet", { value1: setupView(info)?.title ?? '' })
  return t("app.saved.but.could.not.connect.to.deepseek")
}

/** Saving or clearing the key restarts the agent in the main process, so the conversation starts over. */
async function applySettingsChange(
  request: () => Promise<{ settings: Partial<State['settings']>, info?: AgentInfo | null }>,
  noticeFor: (info: AgentInfo | null | undefined) => string,
) {
  if (state.settings.busy || state.switching) return
  conversationActions.clearAfterTurn()
  dispatch({ type: 'settings_busy' })
  try {
    const { settings, info } = await request()
    dispatch({ type: 'settings_saved', view: settings, notice: noticeFor(info) })
    if (info) dispatch({ type: 'new_session', info })
  } catch (err) {
    dispatch({ type: 'settings_failed', message: errorMessage(err) })
  }
}

function wireComposer() {
  dom.composer.addEventListener('submit', (event) => {
    event.preventDefault()
    // Words in the composer go in (an answer while the agent asks, else into the turn); with none, it stops.
    if (isBusy(state) && !dom.input.value.trim() && !composerFiles.length && !draftImages.list().length) handlers.cancel()
    else handlers.send()
  })
  dom.input.addEventListener('input', () => {
    composerDraft?.changed()
    renderSendButton(dom, state)
  })
  // Pictures go above the words; words that came only as formatted text are put in by hand (paste.js).
  dom.input.addEventListener('paste', (event) => {
    const { images, text } = pastedParts(event.clipboardData)
    if (text === null) return
    event.preventDefault()
    insertText(dom.input, text)
    composerDraft?.changed()
    if (images.length) draftImages.add(images)
  })
  dom.input.addEventListener('keydown', (event) => {
    // Some IMEs report the confirming key as 229 after isComposing has already cleared.
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && isBusy(state)) {
      event.preventDefault()
      event.stopPropagation()
      handlers.cancel()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    event.preventDefault()
    handlers.send()
  })
  dom.context.addEventListener('click', () => workDirActions.toggleMenu())
  dom.modelBtn.addEventListener('click', () => handlers.togglePicker())
  dom.jumpLatest.replaceChildren(icon('down', 18))
  dom.jumpLatest.addEventListener('click', () => dom.follower.jumpToLatest())
  dom.toggleDrawer.addEventListener('click', event => {
    if (state.drawer) return handlers.closeDrawer()
    handlers.openDrawer('browse')
    if (!event.detail) dom.drawer.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus({ preventScroll: true })
  })
  dom.historySearch.addEventListener('input', () => handlers.searchHistory(dom.historySearch.value))
}

function wireHub() {
  dom.openProfile.addEventListener('click', () => handlers.toggleHub())
  const reviewPane = dom.historyList.closest<HTMLElement>('.hub-main')!
  let reviewTop = 0
  dom.executionButton.addEventListener('click', () => {
    if (!state.history.execution) reviewTop = reviewPane.scrollTop
    handlers.openExecution()
  })
  dom.conversationsButton.addEventListener('click', () => {
    if (!state.history.execution) return
    dispatch({ type: 'history_open' })
    if (!state.review.loaded && !state.review.loading) reviewActions.refreshReview()
    queueLayout(reviewPane, () => () => {
      if (state.history.open && !state.history.execution) reviewPane.scrollTop = reviewTop
    })
  })
  dom.hubBack.addEventListener('click', () => handlers.closeHub())
  for (const nav of dom.hubNavs) {
    nav.addEventListener('click', () => {
      const page = nav.dataset.page ?? ''
      if (hubPage(state) !== page) handlers.openHubPage(page)
    })
  }
}

/** ⌘ on the Mac, Ctrl elsewhere (either works on both), with `key` and no Shift. */
const isShortcut = (event: KeyboardEvent, key: string) => (event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === key
const isHistoryShortcut = (event: KeyboardEvent) => (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k'

/** Escape closes the innermost thing that is open. */
function closeTopmost() {
  if (state.rewind.confirm) rewindActions.cancelRewindConfirm()
  else if (state.rewind.editing) rewindActions.cancelEdit()
  else if (state.workDir.confirm) workDirActions.cancelConfirm()
  else if (state.workDir.menu) workDirActions.closeMenu()
  else if (state.files.menu) dispatch({ type: 'files_menu', open: false })
  else if (state.topic.menu) dispatch({ type: 'topic_menu', open: false })
  else if (state.settings.permissionMenu) dispatch({ type: 'permission_menu', open: false })
  else if (state.island) dispatch({ type: 'close_island' })
  else if (state.extensions.importMenu) dispatch({ type: 'extensions_import_menu', open: false })
  else if (state.memory.files.forget?.phase === 'confirm') memoryActions.cancelManagedMemoryForget(state.memory.files.forget.id)
  else if (state.drawer && state.tabs.tree && (!hubPage(state) || dom.drawer.dataset.overHub === 'true')) tabs.toggleTree()
  else if (state.drawer === 'browse' && dom.drawer.contains(document.activeElement) &&
    dom.drawer.querySelector('[data-file-find][aria-expanded=true]')) {
    dom.drawer.querySelector<HTMLButtonElement>('[data-file-find]')?.click()
  }
  else if (state.drawer === 'browse' && state.files.enlarged && (!hubPage(state) || dom.drawer.dataset.overHub === 'true')) filesActions.browseExpand()
  else if (state.drawer && dom.drawer.dataset.overHub === 'true') handlers.closeDrawer()
  else if ((hubPage(state) === 'tasks' || state.history.execution) && state.traceDetail) traceActions?.close()
  else if (hubPage(state)) dispatch({ type: 'hub_close' })
  else if (state.picker) dispatch({ type: 'picker_close' })
  else if (state.drawer) dispatch({ type: 'close_drawer' })
  else if (state.quote) handlers.clearQuote()
}

function wireDismissal(target: Document = document) {
  target.addEventListener('click', (event) => {
    // The path as it was at the click: a click that opens a menu re-renders its button, so by now the element
    // clicked (the model's name, the folder's) is no longer in the page and contains() would call it outside.
    const path = event.composedPath()
    const within = (el: EventTarget | null) => el !== null && path.includes(el)
    if (state.island && !within(dom.island)) dispatch({ type: 'close_island' })
    if (state.picker && !within(dom.modelArea)) dispatch({ type: 'picker_close' })
    if (state.workDir.menu && !within(dom.workdirArea)) workDirActions.closeMenu()
    if (state.topic.menu && !within(dom.ctxArea)) dispatch({ type: 'topic_menu', open: false })
    if (state.settings.permissionMenu && !within(dom.permArea)) dispatch({ type: 'permission_menu', open: false })
    if (state.files.menu && !event.composedPath().some((el) => el instanceof Element && el.matches('[data-file-tools], .file-tools'))) dispatch({ type: 'files_menu', open: false })
  })
  target.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (document.querySelector('dialog[open]')) return
    if (isHistoryShortcut(event)) {
      event.preventDefault()
      handlers.toggleHistory()
    } else if (isShortcut(event, 'f')) {
      // ⌘F / Ctrl+F: find anything said in the timeline.
      event.preventDefault()
      const search = dom.drawer.querySelector<HTMLInputElement>('.reader-tree:focus-within .browse-search')
        ?? dom.drawer.querySelector<HTMLInputElement>('.file-find input, .reader-tree .browse-search')
      if (state.files.browser && dom.drawer.contains(document.activeElement)) findWeb(dom.drawer)
      else if (search && dom.drawer.contains(document.activeElement)) {
        if (state.files.menu) handlers.toggleOpenMenu()
        if (search.closest('.file-find[hidden]')) dom.drawer.querySelector<HTMLButtonElement>('[data-file-find]')?.click()
        search.focus()
        search.select()
      }
      else handlers.openSearch()
    } else if (isShortcut(event, 'o')) {
      // ⌘O / Ctrl+O: the system's folder dialog, as in any desktop app.
      event.preventDefault()
      if (!isBusy(state) && !state.switching && !state.workDir.switching) workDirActions.choose()
    } else if (event.altKey && dom.drawer.contains(document.activeElement) && state.drawer === 'browse' && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault()
      handlers.browseTravel(event.key === 'ArrowLeft' ? -1 : 1)
    } else if (event.key === 'Escape') {
      closeTopmost()
    }
  })
}

const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files')
/** Only pictures the model reads are dragged: they go into the input, not to the working directory. */
const carriesImages = (event: DragEvent) => {
  const items = Array.from(event.dataTransfer?.items ?? [])
  return items.length > 0 && items.every((item) => item.kind === 'file' && Object.hasOwn(IMAGE_TYPES, item.type))
}

/**
 * A folder dragged onto the window: work there, as if picked in the chip's menu (the main process says
 * what is wrong with anything else). Pictures dragged onto it go into the input instead. The window says
 * what letting go will do while it is over it.
 */
function wireFolderDrop(target: Document = document) {
  const showing = (kind: 'folder' | 'images' | null) => {
    if (kind) document.body.dataset.drop = kind
    else delete document.body.dataset.drop
    // styles.css shows it as the body's ::after; read when held, so it is in the language of the moment.
    if (kind) document.body.dataset.dropHint = t(kind === 'images' ? 'app.drop.images.hint' : 'app.drop.folder.hint')
    else delete document.body.dataset.dropHint
  }
  target.addEventListener('dragover', (event) => {
    if (!event.dataTransfer || !carriesFiles(event)) return
    event.preventDefault()
    const images = carriesImages(event)
    event.dataTransfer.dropEffect = images ? 'copy' : 'link'
    showing(images ? 'images' : 'folder')
  })
  target.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) showing(null)
  })
  target.addEventListener('drop', (event) => {
    if (!event.dataTransfer || !carriesFiles(event)) return
    event.preventDefault()
    showing(null)
    if (event.composedPath().includes(dom.drawer)) {
      if (event.dataTransfer.files.length === 1) void filesActions.selectFile(api.pathForFile(event.dataTransfer.files[0]))
      else historyActions.showToast(t('browse.invalid'))
      return
    }
    if (carriesImages(event)) {
      draftImages.add(Array.from(event.dataTransfer.files))
      return dom.input.focus()
    }
    const files = Array.from(event.dataTransfer.files)
    if (files.length !== 1) return historyActions.showToast(t("app.drop.one.folder.at.a.time"))
    if (isBusy(state) || state.switching || state.workDir.switching) return historyActions.showToast(t("app.the.assistant.is.working.or.preparing.a"))
    const dir = api.pathForFile(files[0])
    return dir ? workDirActions.switchTo(dir) : historyActions.showToast(t("app.this.is.not.a.folder.on.this"))
  })
}

function labelShortcuts() {
  dom.hubSearchKey.textContent = platform === 'darwin' ? '⌘F' : 'Ctrl+F'
}

/** Servers already said to have stopped trying, this launch of dsh: each is said once, when it stops. */
const mcpProblemsSaid = new Set<string>()
/**
 * An MCP server that stopped trying to connect (dsh's MCP manager gave up on it, in the background): say so once,
 * with a way to 能力 · MCP and its 重试. A new dsh tries every server again, so it may be said again then.
 */
function reportMcpProblems(info: AgentInfo | undefined, { fresh = false } = {}) {
  if (fresh) mcpProblemsSaid.clear()
  const dropped: ReadonlyArray<{ name: string }> = (info?.mcp?.dropped ?? []).filter((item) => !mcpProblemsSaid.has(item.name))
  for (const item of dropped) mcpProblemsSaid.add(item.name)
  if (dropped.length === 0) return
  const names = dropped.map((item) => (item.name === 'memory' ? t("app.memory.tools") : `「${item.name}」`)).join('、')
  historyActions.showToast(t("app.could.not.connect.and.were.skipped.for", { names: names }), { action: { label: t("app.view"), kind: 'open-mcp' }, ms: 8000 })
}

/** An event from the agent (main.js agent:event), into the state and on to what follows from it. */
agentEvents = createAgentEvents({
  getState: () => state, dispatch, holdTask: taskActions.hold,
  afterTurn: sendAfterTurn, clearAfterTurn: conversationActions.clearAfterTurn,
  ready: (info) => { reportMcpProblems(info, { fresh: true }); void historyActions.retryTrace() },
  mcpChanged: (mcp) => reportMcpProblems({ mcp } as AgentInfo),
  refreshWorkDir: () => {
    void workDirActions.refresh()
    if (state.memory.open) memoryActions.onMemoryChanged({})
  },
  refreshFiles: filesActions.filesAfterTurn,
  memoryChanged: memoryActions.onMemoryChanged,
  filesChanged: event => filesActions.onFilesChanged(event, () => {
    const pane = dom.drawer.querySelector<HTMLElement>('.file-preview')
    return !!pane && !document.hidden && !pane.scrollTop && !dom.drawer.contains(document.activeElement)
      && !dom.drawer.matches(':hover') && !window.getSelection()?.toString()
  }),
  refreshSchedules: scheduleActions.loadSchedules,
  rejected: issue => console.warn('[agent:event]', issue.reason, issue.tag),
  overflow: reason => initialization.invalidate(reason),
})
function handleEvent(event: AgentEvent) { agentEvents!.replay(event) }

const initialization = createInitializationActions({
  snapshot: options => api.getSnapshot(options),
  pause: () => { agentEvents!.pause() },
  loading: () => dispatch({ type: 'initialization_status', status: 'loading' }),
  failed: reason => dispatch({ type: 'initialization_status', status: 'failed', reason }),
  install: snapshot => { dispatch({ type: 'initialization_snapshot', snapshot }); dom.follower.jumpToLatest() },
  initialized: () => agentEvents!.initialize(),
  restoreTurn: turn => dispatch({ type: 'initialization_turn', turn }),
  deliver: value => agentEvents!.receive(value),
  observe: event => api.reportDiagnostic(event),
})
async function initializeConversation() {
  if (!await initialization.initialize() || !initialization.watermark()) return
  dispatch({ type: 'initialization_status', status: 'ready' })
  if (!state.earlier.segments.length) void timelineActions.loadEarlier()
  if (state.conversationId) void historyActions.loadTrace(state.conversationId)
  capabilityActions.refreshCapabilities()
  void api.waits().catch((error: unknown) => console.error('[app] waits unavailable:', errorMessage(error)))
}

async function boot() {
  if (api) {
    try { await themeActions.initialize() } catch (err) { console.error('[theme] initialization failed:', errorMessage(err)) }
    await initializeLanguage(api, () => { render(dom, state, handlers); publishIsland() })
  }
  labelShortcuts()
  render(dom, state, handlers)
  if (!api) {
    dispatch({ type: 'error', message: t("app.the.preload.bridge.window.agent.is.missing") })
    return
  }
  wireComposer()
  wireHub()
  wireDismissal()
  wireBrowse(handlers)
  api.onBrowser(browser.receive)
  wireFolderDrop()
  api.onIslandAction?.((action) => handlers.islandAction(action))
  // Coming to the window, or leaving it, changes what 已完成 waits for (done-notice-actions.ts).
  for (const type of ['focus', 'blur']) window.addEventListener(type, () => doneNotice?.check())
  document.addEventListener('visibilitychange', () => {
    doneNotice?.check()
    if (state.drawer !== 'browse') return
    if (document.hidden) { filesActions.leaveReader(); dispatch({ type: 'files_leave' }) }
    else if (state.files.browser) updateWebLayout()
    else if (state.files.selected || state.files.requested) void filesActions.refreshPreview()
    else filesActions.refreshTaskFiles()
  })
  api.onFocusComposer?.(() => dom.input.focus())
  api.onEvent(value => initialization.receive(value))
  if (state.memory.open) void memoryActions.loadMemory()
  void workDirActions.refresh()
  void loadSettings()
  void scheduleActions.loadSchedules()
  // The tasks the last launch kept: ended ones, and those it quit on.
  void taskActions.loadKept()
  void initializeConversation()
  dom.follower.jumpToLatest()
  dom.scroll.addEventListener('scroll', () => timelineActions.onScroll(), { passive: true })
  void mountHistorySearchFrame(dom.historySearch).then((searchDocument) => {
    if (searchDocument) {
      registerLanguageDocument(searchDocument)
      registerThemeDocument(searchDocument)
      const frame = document.getElementById('history-search-frame')
      if (frame) frame.dataset.i18nTitle = 'shell.search.conversations'
      wireDismissal(searchDocument)
      wireFolderDrop(searchDocument)
    }
  })
  setInterval(() => renderTick(dom, state, handlers), TICK_MS)
  // Opened on a dsh at work (a reload): what the conversation waits on the user for, which the backend says on the
  // live channel, in its place among the pushes (waits-state.ts, system-design §12.1).
  dom.input.focus()
}

boot().catch((err) => dispatch({ type: 'error', message: errorMessage(err) }))
