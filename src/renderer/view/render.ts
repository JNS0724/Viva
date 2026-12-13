import { isFileQuote } from '../../shared/file-quote.ts'
import { onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { localeRevision } from '../../shared/i18n/locale.ts'
import { contextBusy, isBusy } from '../state.ts'
import { setupView } from '../selectors.ts'
import type { SetupCopy } from '../selectors.ts'
import type { Dom } from '../page-elements.ts'
import { h } from './dom.ts'
import { renderDrawer } from './drawer.ts'
import { renderEarlier } from './earlier.ts'
import { queueLayout } from './reconcile.ts'
import { renderExecution, releaseExecution } from './execution.ts'
import { renderHistoryPanel, renderToast } from './history-panel.ts'
import { renderHome } from './home.ts'
import { renderHub } from './hub.ts'
import { hubPage } from '../hub-state.ts'
import { renderSchedulesPage } from './schedules-page.ts'
import { renderTasksPage } from './tasks-page.ts'
import { icon } from './icons.ts'
import { renderIsland } from './island.ts'
import { renderModelPicker } from './model-picker.ts'
import { renderProfilePanel } from './profile-panel.ts'
import { renderRewindConfirm } from './rewind.ts'
import { renderSettings, updateThemeControl } from './settings.ts'
import { renderCapabilitiesPage } from './capabilities.ts'
import { capabilityProblems } from '../capabilities-state.ts'
import { renderThread } from './thread.ts'
import { renderDraftQuote } from './quote.ts'
import { renderTaskProgress } from './task-progress.ts'
import { renderTopicLabel } from './topic-label.ts'
import { renderPermissionPicker } from './permission-picker.ts'
import { renderWorkDir } from './workdir.ts'
import { cardedTasks } from './task-card.ts'
import { waitingTaskPrompts } from '../tasks-state.ts'

let renderedSettings: unknown[] = []
let renderedProfile: unknown = null
let renderedProfileLocale = -1
let renderedDrawerInputs: unknown[] = []
let renderedHistoryInputs: unknown[] = []
let renderedEarlierInputs: unknown[] = []
let renderedToast: unknown = null

/**
 * The earlier part of the timeline changes only when a page comes in, the conversation moves on, or the topic
 * on screen changes.
 */
function renderEarlierIfChanged(container: HTMLElement, state: State, handlers: Handlers) {
  const inputs = [localeRevision(), state.earlier, state.info.cwd, state.topic.parentId, state.topic.startedAt]
  if (inputs.every((value, i) => value === renderedEarlierInputs[i])) {
    return
  }
  renderedEarlierInputs = inputs
  renderEarlier(container, state, handlers)
}

let renderedTopicInputs: unknown[] = []

/** The label by the input: redrawn when what the assistant has in mind, or how full it is, changes. */
function renderTopicLabelIfChanged(area: HTMLElement | null, state: State, handlers: Handlers) {
  if (!area) return
  const ready = !setupView(state.info) && state.info.mode !== 'connecting'
  const busy = contextBusy(state)
  const inputs = [localeRevision(), state.topic.menu, state.usage, ready, busy, state.switching, state.compacting]
  if (inputs.every((value, i) => value === renderedTopicInputs[i])) return
  renderedTopicInputs = inputs
  renderTopicLabel(area, state, handlers, { ready, busy })
}

let renderedPermissionInputs: unknown[] = []
let changedQuote: State['quote'] = null
let renderedQuoteInputs: unknown[] = []

function renderDraftQuoteIfChanged(container: HTMLElement | null, state: State, handlers: Handlers) {
  if (!container) return
  const shown = state.question ? null : state.quote
  if (changedQuote !== state.quote) changedQuote = null
  if (isFileQuote(shown) && state.files.preview?.documentId === shown.documentId &&
    (state.files.updated || state.files.preview.version !== shown.version)) changedQuote = shown
  const changed = !!shown && changedQuote === shown
  const inputs = [localeRevision(), shown, changed]
  if (inputs.every((value, i) => value === renderedQuoteInputs[i])) return
  renderedQuoteInputs = inputs
  renderDraftQuote(container, shown, handlers, changed)
}

/** The permission picker by the input: redrawn when the level, its menu or whether a turn runs changes. */
function renderPermissionIfChanged(area: HTMLElement | null, state: State, handlers: Handlers) {
  if (!area) return
  const ready = !setupView(state.info) && state.info.mode !== 'connecting'
  const { permission, permissionMenu, permissionBusy } = state.settings
  const inputs = [localeRevision(), permission, permissionMenu, permissionBusy, ready, isBusy(state)]
  if (inputs.every((value, i) => value === renderedPermissionInputs[i])) return
  renderedPermissionInputs = inputs
  renderPermissionPicker(area, state.settings, handlers, { ready, busy: isBusy(state) })
}

function renderSettingsIfChanged(container: HTMLElement, state: State, handlers: Handlers) {
  const inputs = [localeRevision(), state.settings, state.models, state.diagnostics, state.info.models, state.theme.theme, state.theme.pending, state.theme.failed]
  if (inputs.every((value, i) => value === renderedSettings[i])) return
  const onlyThemeChanged = renderedSettings.length === inputs.length && inputs.slice(0, 5).every((value, i) => value === renderedSettings[i])
  renderedSettings = inputs
  if (onlyThemeChanged && updateThemeControl(container, state.theme)) return
  renderSettings(container, state.settings, state.models, handlers, state.diagnostics, state.theme, state.info.models)
}
let renderedCapabilities: unknown[] = []
/** 能力, and how many need looking at by its name in the hub, depend on the skills, servers and plugins, how the servers stand now, and on itself. */
function renderCapabilitiesIfChanged(dom: Dom, state: State, handlers: Handlers) {
  const connected = state.info.mode === 'live'
  const inputs = [localeRevision(), state.capabilities, state.extensions, state.plugins, state.importFlow, connected, state.info.mcp]
  if (inputs.every((value, i) => value === renderedCapabilities[i])) return
  renderedCapabilities = inputs
  const problems = capabilityProblems(state)
  dom.capabilitiesCount.hidden = problems === 0
  dom.capabilitiesCount.textContent = String(problems)
  renderCapabilitiesPage(dom.capabilities, state, handlers, { connected })
}

function renderProfileIfChanged(container: HTMLElement, memory: State['memory'], handlers: Handlers) {
  if (memory === renderedProfile && renderedProfileLocale === localeRevision()) return
  renderedProfileLocale = localeRevision()
  renderedProfile = memory
  renderProfilePanel(container, memory, handlers)
}

function latestQuestionTop(thread: HTMLElement, scroll: HTMLElement) {
  const questions = thread.querySelectorAll<HTMLElement>('.msg-user')
  // Bubbles may have positioned row wrappers. Measure in the scroll container's coordinates.
  return questions.length ? questions[questions.length - 1].getBoundingClientRect().top
    - scroll.getBoundingClientRect().top + scroll.scrollTop - scroll.clientTop : null
}

let renderedThreadInputs: unknown[] = []

function threadInputs(thread: HTMLElement, state: State, now: number): unknown[] {
  const hasWorkingTurn = state.phase === 'working' && Boolean(state.turn)
  const tick = hasWorkingTurn ? Math.floor(now / 1_000)
    : state.restored ? Math.floor(now / 60_000) : 0
  return [
    thread, localeRevision(), tick, state.initialization,
    state.phase, state.messages, state.historyOffset, state.thoughts, state.tools, state.modelCalls, state.timeline,
    state.permission, state.question, state.secret, state.turn, state.stoppedReplayLost, state.stopUnconfirmed,
    state.error, state.records, state.conversationId, state.restored, state.restoredTrace, state.rewind,
    state.folds, state.proposals, state.tasks, state.taskCards, state.info,
  ]
}

/** Re-render the thread, then let the follower decide whether (and how far) to scroll. */
function renderThreadFollowing(dom: Dom, state: State, handlers: Handlers, now: number, inputs = threadInputs(dom.thread, state, now)) {
  renderedThreadInputs = inputs
  // Stream updates grow retained text nodes even when the thread's direct children stay attached.
  renderThread(dom.thread, state, handlers, now, state.initialization)
  queueLayout(dom.thread, () => {
    if (!dom.thread.isConnected || dom.thread.hidden) return
    return dom.follower.measureAfterRender(() => latestQuestionTop(dom.thread, dom.scroll))
  })
}

function renderThreadIfChanged(dom: Dom, state: State, handlers: Handlers, now: number) {
  const inputs = threadInputs(dom.thread, state, now)
  if (inputs.length === renderedThreadInputs.length && inputs.every((value, i) => value === renderedThreadInputs[i])) return
  renderThreadFollowing(dom, state, handlers, now, inputs)
}

/** The drawer only depends on these slices; skipping identical renders keeps its scroll and hover state intact. */
function renderDrawerIfChanged(container: HTMLElement, state: State, handlers: Handlers) {
  const inputs: unknown[] = state.drawer === 'browse' ? [state.files, state.tabs] : []
  inputs.unshift(localeRevision(), state.drawer, Boolean(state.permission || state.question || state.secret))
  if (inputs.length === renderedDrawerInputs.length && inputs.every((value, i) => value === renderedDrawerInputs[i])) return
  renderedDrawerInputs = inputs
  renderDrawer(container, state, handlers)
}

/** The panel only depends on its own slice; skipping identical renders keeps hover and focus in the list. */
function renderHistoryIfChanged(dom: Dom, state: State, handlers: Handlers) {
  const active = Boolean(state.history.open && state.history.execution)
  const inputs = [localeRevision(), state.history, state.review, ...(active ?
    [state.timeline, state.tools, state.modelCalls, state.thoughts, state.usage, state.restoredTrace, state.traceDetail] : [])]
  if (inputs.length === renderedHistoryInputs.length && inputs.every((value, i) => value === renderedHistoryInputs[i])) return
  renderedHistoryInputs = inputs
  dom.execution.hidden = !active
  dom.historyList.hidden = active
  dom.historyList.parentElement!.querySelector<HTMLElement>('.history-search')!.hidden = active
  dom.executionButton.setAttribute('aria-pressed', String(active))
  dom.conversationsButton.setAttribute('aria-pressed', String(!active))
  if (active) renderExecution(dom.execution, state, handlers)
  else {
    releaseExecution(dom.execution)
    renderHistoryPanel(dom, state, handlers)
  }
}

let renderedTasksPage: unknown[] = []
let renderedSchedulesPage: unknown[] = []

/** The 后台 page depends on the tasks and on itself; a task at work changes it as it goes. */
function renderTasksPageIfChanged(container: HTMLElement, state: State, handlers: Handlers, now: number) {
  const inputs = [localeRevision(), state.tasks.list, state.tasks.page, state.tasks.listFolded, state.traceDetail, state.info.models]
  if (inputs.every((value, i) => value === renderedTasksPage[i])) return
  renderedTasksPage = inputs
  renderTasksPage(container, state, handlers, now)
}

function renderSchedulesPageIfChanged(container: HTMLElement, state: State, handlers: Handlers, now: number) {
  const inputs = [localeRevision(), state.schedules, state.info.model, state.info.modelValue, state.info.models, state.schedules.open ? Math.floor(now / 60_000) : 0]
  if (inputs.every((value, i) => value === renderedSchedulesPage[i])) return
  renderedSchedulesPage = inputs
  renderSchedulesPage(container, state, handlers, now)
}

function renderToastIfChanged(container: HTMLElement, toast: State['toast'], handlers: Handlers) {
  if (toast === renderedToast) return
  renderedToast = toast
  renderToast(container, toast, handlers)
}

let ANSWER_PLACEHOLDER = t("render.type.your.answer.enter.to.send")
let STEER_PLACEHOLDER = t("render.add.or.change.instructions.for.the.next")

/**
 * While the agent cannot start, the composer is disabled and says why; while switching, only sending waits;
 * while the agent asks, it takes the answer; while it works, what is typed goes into the turn.
 */
function renderComposerAvailability(dom: Dom, setup: SetupCopy | null, switching: boolean, { asking, busy }: { asking: boolean, busy: boolean }) {
  dom.input.dataset.placeholder ??= dom.input.placeholder
  dom.input.disabled = Boolean(setup)
  const placeholder = switching ? t("render.preparing.a.new.topic.you.can.type") : asking ? ANSWER_PLACEHOLDER : busy ? STEER_PLACEHOLDER : dom.input.dataset.placeholder
  dom.input.placeholder = setup?.placeholder ?? placeholder
  dom.sendBtn.disabled = Boolean(setup) || switching
  // A question the agent asks is answered here, not handed to the background.
}

/** While the agent works the button stops it, unless there are words to send into the turn. */
export function renderSendButton(dom: Dom, state: State) {
  const stopping = state.phase === 'stopping'
  const stops = stopping || isBusy(state) && !dom.input.value.trim() && !Number(dom.composer.dataset.attachments ?? 0)
  if (dom.sendBtn.dataset.busy === String(stops) && dom.sendBtn.dataset.stopping === String(stopping) && dom.sendBtn.dataset.locale === String(localeRevision())) return
  dom.sendBtn.dataset.locale = String(localeRevision())
  dom.sendBtn.dataset.busy = String(stops)
  dom.sendBtn.dataset.stopping = String(stopping)
  dom.sendBtn.setAttribute('aria-label', stopping ? t("conversation.stop.pending") : stops ? t("island-dom.stop") : t("render.send"))
  dom.sendBtn.replaceChildren(icon(stops ? 'stop' : 'send', 22))
}

function renderComposer(dom: Dom, state: State, handlers: Handlers) {
  renderDraftQuoteIfChanged(dom.draftQuote, state, handlers)
  renderComposerAvailability(dom, setupView(state.info), state.initialization.status !== 'ready' || state.switching, { asking: Boolean(state.question), busy: isBusy(state) })
  if (state.phase === 'stopping' || state.stopUnconfirmed) dom.sendBtn.disabled = true
  renderSendButton(dom, state)
  renderWorkDir(dom, state, handlers, document.documentElement.dataset.platform ?? 'darwin')
  renderTopicLabelIfChanged(dom.ctxArea, state, handlers)
  renderPermissionIfChanged(dom.permArea, state, handlers)
  dom.toggleDrawer.setAttribute('aria-pressed', String(Boolean(state.drawer)))
  renderModelPicker(dom, state, handlers)
}

/** Cards are conversation content even when no foreground user bubble was created. */
export const showsHome = (state: State) => state.messages.length === 0 && state.records.length === 0 && state.earlier.segments.length === 0
  && cardedTasks(state).length === 0 && waitingTaskPrompts(state).length === 0
  && !state.stopUnconfirmed && state.phase !== 'stopping' && state.phase !== 'error'

/** Full render of every region. The composer textarea is static markup, so typing is never interrupted. */
export function render(dom: Dom, state: State, handlers: Handlers, now = Date.now()) {
  // One timeline: the welcome is only for someone with nothing said yet, anywhere in it.
  const isHome = showsHome(state)
  if (isHome && !hubPage(state)) dom.island.replaceChildren()
  else renderIsland(dom.island, state, handlers, now)
  dom.home.hidden = !isHome
  dom.thread.hidden = isHome
  if (isHome) {
    renderedThreadInputs = []
    renderHome(dom.home, state, handlers, now)
  } else renderThreadIfChanged(dom, state, handlers, now)
  renderEarlierIfChanged(dom.earlier, state, handlers)
  renderDrawerIfChanged(dom.drawer, state, handlers)
  if (dom.taskProgress) renderTaskProgress(dom.taskProgress, state, handlers, now, Boolean(hubPage(state)))
  renderComposer(dom, state, handlers)
  renderSettingsIfChanged(dom.settings, state, handlers)
  renderProfileIfChanged(dom.profile, state.memory, handlers)
  renderHub(dom, state)
  renderTasksPageIfChanged(dom.tasksPage, state, handlers, now)
  renderSchedulesPageIfChanged(dom.schedulesPage, state, handlers, now)
  renderCapabilitiesIfChanged(dom, state, handlers)
  renderHistoryIfChanged(dom, state, handlers)
  renderToastIfChanged(dom.toast, state.toast, handlers)
  renderRewindConfirm(dom.rewindConfirm, state, handlers)
  if (dom.app) dom.app.inert = Boolean(state.workDir.confirm || state.rewind.confirm)
}

/** Per-frame update while text is being typed out: only the thread and the status island. */
export function renderStream(dom: Dom, state: State, handlers: Handlers, now = Date.now()) {
  if (state.messages.length === 0) return
  renderThreadFollowing(dom, state, handlers, now)
  if (!showsHome(state) || hubPage(state)) renderIsland(dom.island, state, handlers, now)
}

/** Once-a-second refresh of the elapsed time in the island while the agent works. */
export function renderTick(dom: Dom, state: State, handlers: Handlers, now = Date.now()) {
  if ((!showsHome(state) || hubPage(state)) && (isBusy(state) || state.phase === 'stopping')) renderIsland(dom.island, state, handlers, now)
}

onLocaleChange(() => {
  ANSWER_PLACEHOLDER = t("render.type.your.answer.enter.to.send")
  STEER_PLACEHOLDER = t("render.add.or.change.instructions.for.the.next")
})
