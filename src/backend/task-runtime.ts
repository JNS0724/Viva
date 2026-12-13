import { createTaskFiles } from './task-files.ts'
import { createTaskProgress, type SummarizeProgress } from './task-progress.ts'
import { randomUUID } from 'node:crypto'
import { emitDiagnostic, emitDiagnosticFailure, withDetachedOperation, withOperation } from '../diagnostics/node/context.ts'
import { t } from '../shared/i18n/translate.ts'
import type { Conversation } from './history-db.ts'
import type { StoredMessage } from './history-schema.ts'
import type { Apply } from './journal.ts'
import type { Effects } from './effects.ts'
import { GATHER_MS, REPORT, reportId, reportsOf, REQUEST_CHARS, windowReportOutput, type ReportPayload } from './task-reports.ts'
import type { EndedTaskMeta, StoredTask, TaskStore } from './task-store.ts'
import { createTaskRegistry, endedStatus, MAX_TERMINAL_MESSAGE_CHARS, type PendingTaskQuestion, type TaskSnapshot } from './task-registry.ts'
import { extractTaskArtifacts, type TaskStepQueryOptions, type TaskStepSource } from './task-session-state.ts'
import { createTaskWords, type TaskWordsDeps } from './task-words.ts'
import type { ImageRef } from '../shared/images.ts'
import type { KeptMessage, KeptTask, TaskOpening, TaskStartResult, TaskSummary } from '../shared/ipc-results.ts'
import { DAILY_MEMORY_DEFAULTS } from '../memory/contracts/memory-daily-defaults.ts'
import { MAX_MESSAGE_CHARS as MAX_TEXT_CHARS } from '../shared/text-limits.ts'
import { formatHostDay as todayAt } from '../shared/request-routing/provenance.ts'
import {
  ARCHIVED_PREVIEW_CHARS,
  effectiveTaskStage,
  KEEP_ARCHIVED_ARTIFACTS,
  KEEP_ZERO_ARTIFACT_ENDED,
  resolveTaskIdPrefix,
  taskTouchAt,
  WINDOW_ARCHIVED_LIMIT,
  type ExplicitTaskStage,
  type TaskWorktreeRef,
} from '../shared/work-list.ts'
export { KEEP_ARCHIVED_ARTIFACTS, WINDOW_ARCHIVED_LIMIT } from '../shared/work-list.ts'

/**
 * TaskRuntime (docs/system-design.md §11.2): the one writer of the background tasks. The agent starts a task
 * (start_background_task) in a fresh session of its own, from its brief, its segment hanging off the conversation,
 * out of the timeline. It holds each task's life (task-registry.ts: at work, waiting, how it
 * ended), what the task says (task-words.ts) and what is kept of it (task-store.ts); no other module writes these.
 *
 * - Each change is one transaction with its event (`apply`): `task.started`, `task.restarted`, `task.ended`,
 *   `task.closed`, each with the `taskId` and, for a run, its `runId`. The window's snapshots go out once it commits.
 * - A run is a task's turn: from the turn that started it, or the message that set it going again (接着问, taken
 *   up), to that turn's end. Its `runId` is on the task's snapshots and events.
 * - Callers get narrow faces: `window` (task-ipc.ts), `agent` (the viva-tasks tools), `dsh` (what it reports),
 *   `reports` (task-reports.ts, for results back in the conversation).
 * - A run's end queues its `report` (effects.ts) in the same transaction, keyed by the run (`reportId`); a new run,
 *   or the task closed, cancels the report of the run before.
 * - The window's order (§11.3): what a task's run says reaches the window from here, each piece numbered (`taskSeq`,
 *   one count per task; not the event core's `seq`, which a push to the window carries too) with its `runId`, after it is taken in and before the snapshot it changed; each snapshot says the
 *   last piece it already includes. The snapshot that makes a task, or begins a new run of it, goes out (with what
 *   the run begins with: `opening`) before the run's first piece, since the run is asked only once it is kept. What
 *   dsh says of a task unknown, or no longer at work, is no task's and goes nowhere: nothing waits for a task to be
 *   known.
 */
const MAX_TITLE_CHARS = 40

export const taskProblems = (): Readonly<Record<string, string>> & { going: string, gone: string, lost: string } => ({
  invalid: t("main.task-ipc.the.current.task.is.not.in.the"),
  missing: t("handoff.task.no.session"),
  connecting: t("handoff.task.connecting"),
  unavailable: t("main.task-ipc.this.assistant.version.does.not.support.background"),
  lost: t("main.task-ipc.cannot.resume.previous.record.missing.you.can"),
  gone: t("main.task-ipc.cannot.resume.previous.record.missing.you.can.2"),
  going: t("main.task-ipc.this.task.is.running.your.message.will"),
})

/** Without a store (tests that do not need one), nothing is kept between launches. */
const NO_STORE: TaskStore = Object.freeze({ list: () => [], get: () => null, ids: () => [], endedMeta: () => [], add: () => {}, remove: () => {} })
/** Without the event core (tests that do not look at events), a change is only its write. */
const NO_EVENTS: Apply = (_kind, _data, write) => ({ value: write() })
/**
 * dsh says a turn ended once; an end that could not be kept (the database refused it) is kept again after these
 * waits, the last repeated, for as long as that run is the task's (dsh restarting meanwhile too): a later run of the
 * task, or its closing, lets it go.
 */
export const END_RETRY_MS: readonly number[] = Object.freeze([1_000, 5_000, 30_000, 60_000])
/**
 * Ended tasks kept to be asked again, the latest so many: the user no longer closes each one once read (a task
 * seen stops reminding), so enough are kept that the 后台 page's 做完了 rarely offers one already let go.
 */
export const KEEP_ENDED = KEEP_ZERO_ARTIFACT_ENDED
/** Bounded wait for an in-flight `task_end` over the local DSH socket right after `steerTask` observes `idle`. */
const TURN_SETTLE_WAIT_MS = 1_500
/** At most this many tasks actively work at once; waiting tasks do not consume an active slot. */
export const MAX_RUNNING = 5
/** Hard cap on open (running + waiting) task sessions in one launch, preventing unbounded session leaks. */
export const MAX_LIVE = 15
const ENDED_STATUSES = new Set(['done', 'stopped', 'error'])

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_TEXT_CHARS
const isEnded = (entry: StoredTask | null | undefined) => Number.isFinite(entry?.endedAt)
const summaryOf = ({ id, segmentId, title, words, model }: StoredTask): TaskSummary => ({
  id, segmentId, title, words, ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
})
const titleOf = (words: string) => {
  const line = words.trim().split('\n')[0]
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line
}
/** Latest run's messages starting at `runStart` when tracked (falling back to after the last user message for legacy tasks). */
function runMessages<T extends { role?: unknown, text?: unknown }>(messages: readonly T[], runStart?: number): T[] {
  let start = 0
  if (typeof runStart === 'number' && Number.isSafeInteger(runStart) && runStart >= 0) {
    start = runStart
  } else {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') { start = i + 1; break }
    }
  }
  return messages.slice(start)
}
/** Latest run's full assistant text, anchored at `runStart` when tracked so mid-run steers and question answers never drop earlier output from the same run. */
function latestRunOutput(messages: ReadonlyArray<{ role?: unknown, text?: unknown }>, runStart?: number): string {
  return runMessages(messages, runStart)
    .filter(message => message.role === 'assistant' && typeof message.text === 'string' && message.text.length > 0)
    .map(message => String(message.text))
    .join('\n')
}

import type { HostWorktreeAdoptionGrant } from '../shared/dsh-host-protocol.ts'
import type { TaskDispatchMeta, TaskPromptImage } from './dsh-task-sessions.ts'

export interface TaskImages {
  refs: readonly ImageRef[]
  payloads: readonly TaskPromptImage[]
}

/** A task's session as dsh started it (its id), or why not (dsh-bridge.ts startTask). */
type StartedTask = { ok: boolean, taskId?: string, reason?: string }
type Maybe<T> = T | Promise<T>
/** What the runtime asks of dsh for its tasks (compose.ts taskAgent, over dsh-bridge.ts). */
export interface TaskAgent {
  startTask: (options?: { cwd?: string, adoptWorktrees?: HostWorktreeAdoptionGrant }) => Maybe<StartedTask>
  promptTask: (taskId: string, text: string, meta?: TaskDispatchMeta, images?: readonly TaskPromptImage[]) => unknown
  steerTask: (taskId: string, text: string, meta?: TaskDispatchMeta) => Maybe<{ ok: boolean, reason?: string, delivery?: string } | null | undefined>
  resumeTask: (request: { taskId: string, cwd?: string }) => Maybe<{ ok: boolean, reason?: string }>
  cancelTask: (taskId: string, options?: { confirm?: boolean }) => unknown
  closeTask: (taskId: string) => unknown
}

/** What the background tasks need from the app: the history, the task store, the conversation on screen, the agent. */
export interface TaskRuntimeDeps {
  db: ReturnType<typeof import('./history-db.ts').openHistoryDb>
  store?: TaskStore
  current: () => Conversation
  agentInfo: () => { mode?: string, model?: string }
  agent: TaskAgent
  workspaceRoot?: () => string
  writtenFilesOf?: Parameters<typeof createTaskFiles>[2]
  summariesEnabled?: () => boolean
  summarizeProgress?: SummarizeProgress
  /** Timers for saving what tasks say along the way (tests pass their own). */
  timers?: Pick<TaskWordsDeps, 'later' | 'cancel'>
  /** What a task held still waits on the user for (acp-bridge.ts taskWaits), for a window that opens meanwhile. */
  waitsOf?: (taskId: string) => { permissions: readonly unknown[], questions: readonly unknown[] }
  /** Persisted steps of a task session (trace.db toolStepsOf), for read-only session state queries. */
  stepsOf?: (taskId: string, options: TaskStepQueryOptions) => TaskStepSource
  /** A change and its event in one transaction (event-core.ts apply). The task store and the history are written only inside one. */
  apply?: Apply
  /** To the window, in order: a piece of a task's stream, and, once a change has committed, a task's snapshot. */
  publish?: (push: TaskPush) => void
  /**
   * A task's run ended and that is kept (after the commit): its result goes back to the conversation, a gap follows
   * (compose.ts). Not called for an end that could not be kept yet.
   */
  onEnd?: (taskId: string, status: string) => void
  /** The effects queue (effects.ts): a run's report is queued with its end. Without it, no report is queued. */
  effects?: Pick<Effects, 'queue' | 'cancel' | 'cancelStarting'> | null
  /** Capture the completed run's owner-authenticated inputs before creating a report. */
  /** Check whether an interrupted task may be resumed directly from the window (task:resume). */
  now?: () => number
  timezone?: () => string
  newRunId?: () => string
}

/** A snapshot as the window gets it: the last piece of the task's stream it includes, and what a run begins with. */
export type { WindowSnapshot } from '../shared/ipc-results.ts'
import type { WindowSnapshot } from '../shared/ipc-results.ts'
/**
 * What goes to the window of a task, in order: a piece of its run's stream (what dsh said: task_update, task_end, a
 * wait beginning or ending), numbered, or its snapshot.
 */
export type TaskPiece = { type: string, taskId: string, runId: string, taskSeq: number, [field: string]: unknown }
export type TaskPush = { type: 'task_snapshot', taskId: string, snapshot: WindowSnapshot } | TaskPiece

type PendingEnd = { runId: string, event: Record<string, unknown>, timer?: unknown }

export function createTaskRuntime({ db, store = NO_STORE, current, agentInfo, agent, summarizeProgress, summariesEnabled, workspaceRoot = () => current()?.cwd ?? '', writtenFilesOf = () => [], timers = {},
  waitsOf = () => ({ permissions: [], questions: [] }), stepsOf = () => [], apply = NO_EVENTS, publish = () => {}, onEnd = () => {}, effects = null,
  now = Date.now, timezone = () => DAILY_MEMORY_DEFAULTS.timezone, newRunId = randomUUID }: TaskRuntimeDeps) {
  const later = timers.later ?? setTimeout
  const cancel = timers.cancel ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  /** taskId → the end of its run still to be kept, and its next try. */
  let disposed = false
  const pendingEnds = new Map<string, PendingEnd>()
  /** Snapshots of a change still being written, and what is let go of once it commits (`change`), not before. */
  let queued: TaskSnapshot[] = []
  let afterCommit: Array<() => void> = []
  let depth = 0
  /** taskId → the last piece of its stream numbered (one count per task, across its runs). */
  const seqs = new Map<string, number>()
  const waitArrivals = new Map<string, { taskId: string, at: number }>()
  let lastWaitAt = 0
  /** taskId → what the run a change begins starts with, for the snapshot that goes out once it commits. */
  let openings = new Map<string, TaskOpening>()
  const seqOf = (taskId: string) => seqs.get(taskId) ?? 0
  const progress = createTaskProgress(summarizeProgress, (taskId, runId) => {
    const snapshot = registry.progressSnapshot(taskId, runId)
    if (snapshot && !disposed && !pendingEnds.has(taskId)) sendSnapshot(snapshot)
  }, { enabled: summariesEnabled })
  function sendSnapshot(snapshot: TaskSnapshot, opening?: TaskOpening) {
    const { taskId, runId, status } = snapshot
    if (opening || (status !== 'running' && status !== 'waiting')) progress.drop(taskId)
    if (opening) taskFiles.begin(taskId, runId)
    const files = taskFiles.summary(taskId, runId, status !== 'running' && status !== 'waiting')
    const line = status === 'running' ? progress.text(taskId, runId) : undefined
    publish({ type: 'task_snapshot', taskId, snapshot: { ...snapshot, ...files, taskSeq: seqOf(taskId),
      ...(line ? { progress: line } : {}), ...(opening ? { opening } : {}) } })
  }
  /** A piece of a task's stream to the window, numbered; the run it is of. */
  function pushPiece(taskId: string, runId: string, event: Record<string, unknown>) {
    const taskSeq = seqOf(taskId) + 1
    seqs.set(taskId, taskSeq)
    const update = event.type === 'task_update' && event.update && typeof event.update === 'object'
      ? event.update as Record<string, unknown> : null
    if (update && 'progressTurn' in update) {
      const { progressTurn: _private, ...visible } = update
      event = { ...event, update: visible }
    }
    publish({ ...event, type: String(event.type), taskId, runId, taskSeq })
    if (update && !disposed && !pendingEnds.has(taskId) && registry.runOf(taskId) === runId) {
      taskFiles.accept(taskId, runId, update)
      progress.accept(taskId, runId, taskSeq, update)
    }
  }
  const readQuestion = (taskId: string): PendingTaskQuestion | null => {
    const first = waitsOf(taskId).questions[0]
    if (!first || typeof first !== 'object') return null
    const candidate = first as Record<string, unknown>
    if (typeof candidate.questionId !== 'string' || !Array.isArray(candidate.questions)) return null
    return first as PendingTaskQuestion
  }
  const readPermission = (taskId: string): string | null => {
    const first = waitsOf(taskId).permissions[0]
    if (!first || typeof first !== 'object') return null
    const toolCall = (first as { toolCall?: unknown }).toolCall
    const title = toolCall && typeof toolCall === 'object' ? (toolCall as { title?: unknown }).title : undefined
    return typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : null
  }
  const registry = createTaskRegistry({ now, readOutput: (taskId) => fullOutputOf(taskId), readQuestion, readSteps: stepsOf, readPermission, changed: (snapshot) => {
    queued = [...queued, snapshot]
    ended(snapshot)
    if (depth === 0) pushQueued()
  } })
  function pushQueued() {
    const out = queued
    const then = afterCommit
    queued = []
    afterCommit = []
    for (const run of then) run()
    for (const snapshot of out) {
      emitDiagnostic({ event: 'state.changed', operation: 'task',
        stage: snapshot.waitingFor ? 'waiting' : snapshot.status === 'running' ? 'running' : snapshot.status === 'interrupted' ? 'recovering' : snapshot.status === 'error' ? 'failed' : 'complete',
        identities: { taskId: snapshot.taskId, taskRunId: snapshot.runId },
        ...(snapshot.status === 'error' ? { outcome: 'failed', reason: 'unknown_error' } as const : {}) })
      const opening = openings.get(snapshot.taskId)
      if (opening) openings = new Map([...openings].filter(([id]) => id !== snapshot.taskId))
      sendSnapshot(snapshot, opening)
    }
  }
  /** What a run a change begins starts with: on its snapshot, once the change commits. */
  const opens = (taskId: string, opening: TaskOpening) => { openings = new Map([...openings, [taskId, opening]]) }
  /**
   * One change of a task: its writes and its event in one transaction, then the window's snapshots. Undone, the
   * database is as it was, and so is the task in memory (how it stands, what it said): a later end can be kept.
   */
  function change<T>(
    kind: string,
    data: { taskId: string, [field: string]: unknown },
    write: () => T,
    extraTaskIds: readonly string[] = [],
  ): T {
    const checkpointedIds = [data.taskId, ...extraTaskIds.filter(id => id && id !== data.taskId)]
    const undo = checkpointedIds.flatMap(id => [registry.checkpoint(id), taskWords.checkpoint(id)])
    depth += 1
    try {
      return apply(kind, data, write).value
    } catch (err) {
      undo.forEach((restore) => restore())
      if (depth === 1) { queued = []; afterCommit = []; openings = new Map() }
      throw err
    } finally {
      depth -= 1
      if (depth === 0) pushQueued()
    }
  }
  const storeGet = (id: string): StoredTask | null =>
    store.get ? store.get(id) : (store.list().find(entry => entry.id === id) ?? null)
  const storeIds = (): string[] =>
    store.ids ? store.ids() : store.list().map(entry => entry.id)

  const restoredSummary = (entry: StoredTask) => {
    const host = db.sideTaskHost(entry.segmentId)
    return { ...summaryOf(entry), ...(host ? { host } : {}) }
  }

  const taskFiles = createTaskFiles(workspaceRoot, taskId => {
    const row = storeGet(taskId)
    if (!row || !row.cwd || !row.runId) return null
    return { taskId, runId: row.runId, segmentId: row.segmentId, cwd: row.cwd, title: row.title }
  }, writtenFilesOf, ({ taskId, runId }) => {
    if (disposed || pendingEnds.has(taskId)) return
    const snapshot = registry.progressSnapshot(taskId, runId, true)
    if (snapshot) sendSnapshot(snapshot)
  }, now)

  const initAt = now()
  for (const task of store.list()) {
    const isArchived = isEnded(task) && effectiveTaskStage(task, initAt, false) === 'archived'
    const resultPreview = task.resultPreview
      ?? (isArchived
        ? ''
        : db.get(task.segmentId)?.messages.slice((task.keep ?? 0) + (task.runStart ?? 0)).filter(message => message.role === 'assistant').at(-1)?.text)
      ?? ''
    registry.put({ ...task, resultPreview }, true)
  }
  /** taskId → { id, segmentId, title, words, keep, next } (next: the segment the conversation went on in) */
  const tasks = new Map<string, StoredTask>()
  /** Tasks whose dsh session this launch holds: moved here, or taken up again. Others must be taken up first. */
  let attached = new Set<string>()
  const unconfirmedStops = new Set<string>()
  const turnEndWaiters = new Map<string, Set<() => void>>()

  function notifyTurnSettled(taskId?: string) {
    if (taskId !== undefined) {
      const set = turnEndWaiters.get(taskId)
      if (!set) return
      turnEndWaiters.delete(taskId)
      for (const wake of set) wake()
      return
    }
    const allSets = [...turnEndWaiters.values()]
    turnEndWaiters.clear()
    for (const set of allSets) for (const wake of set) wake()
  }

  function waitForTurnSettled(taskId: string): Promise<void> {
    if (disposed) return Promise.resolve()
    return new Promise<void>(resolve => {
      let set = turnEndWaiters.get(taskId)
      if (!set) {
        set = new Set()
        turnEndWaiters.set(taskId, set)
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        set?.delete(finish)
        if (set && set.size === 0) turnEndWaiters.delete(taskId)
        resolve()
      }
      const timer = setTimeout(finish, TURN_SETTLE_WAIT_MS)
      timer.unref?.()
      set.add(finish)
    })
  }

  /** What a task has said, from its own words on, into its segment after what came before them. */
  function persist(taskId: string, messages: readonly unknown[]) {
    const task = tasks.get(taskId) ?? storeGet(taskId)
    const found = task ? db.get(task.segmentId) : null
    if (!task || !found) return
    db.save(found.conversation, [...found.messages.slice(0, task.keep), ...messages])
  }
  const taskWords = createTaskWords({
    ...timers, persist,
    onError: (err) => emitDiagnosticFailure('task', err, { stage: 'checkpoint' }),
  })

  function fullOutputOf(taskId: string): { text: string, complete: boolean } | null {
    const stored = storeGet(taskId)
    const entry = stored ?? tasks.get(taskId)
    if (!entry) return null
    const runStart = typeof entry.runStart === 'number' ? entry.runStart : undefined
    const endedStored = Boolean(stored && isEnded(stored))
    if (attached.has(taskId) && !endedStored) {
      const live = taskWords.current(taskId)
      if (live) return { text: latestRunOutput(live, runStart), complete: true }
    }
    const segment = db.get(entry.segmentId)
    if (!segment) return null
    const slice = segment.messages.slice(entry.keep ?? 0)
    const run = runMessages(slice, runStart)
    const withheld = run.some(message => message.role === 'assistant' && (!message.text || message.text.length === 0))
    return { text: latestRunOutput(slice, runStart), complete: !withheld }
  }

  const briefMessage = (text: string, images?: readonly ImageRef[]): StoredMessage => ({
    role: 'user', text, receipt: null, ...(images?.length ? { images: [...images] } : {}),
  })

  function topicForConversation(conv: Pick<Conversation, 'id' | 'topicId' | 'parentId'>): string {
    return db.topicOf(conv.id)
      ?? conv.topicId
      ?? (conv.parentId ? db.topicOf(conv.parentId) : null)
      ?? conv.id
  }

  function topicForTask(hostId: string | null | undefined, fallbackSegmentId: string): string {
    if (typeof hostId === 'string' && hostId) {
      const saved = db.topicOf(hostId)
      if (saved) return saved
      try {
        const selected = current()
        if (selected.id === hostId) return topicForConversation(selected)
      } catch {
        // Ignore if no selected conversation is open yet.
      }
      return hostId
    }
    return fallbackSegmentId
  }

  type TaskDispatch = {
    origin: 'human' | 'router'
    threadOwner?: 'caller' | 'task'
    callerConversationId?: string
    callerTopicId?: string
    sourceId?: string
  }

  const taskById = (taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('no such task')
    const task = tasks.get(taskId) ?? storeGet(taskId)
    if (!task) throw new Error('no such task')
    return task
  }

  const detach = (taskId: string) => { attached = new Set([...attached].filter((id) => id !== taskId)) }

  /**
   * Runs being begun and not yet kept, each holding a place among the MAX_RUNNING and MAX_LIVE limits. Every new run
   * (a new task, one asked again, one taken up) begins through `reserveRun`, before anything it awaits, so runs begun
   * together cannot all pass the count; the place goes once the run is kept (counted as at work by the registry) or
   * has failed.
   */
  let places = new Set<string>()
  /**
   * Waiting tasks whose last wait is being resolved (`waitKey` → `taskId`): already counted in `registry.live()`, so
   * they reserve only an active `MAX_RUNNING` slot until the close event flips them back to `running` (or fails).
   */
  let waitPlaces = new Map<string, string>()
  /** Non-final waits currently being resolved (`waitKey` → `taskId`), so simultaneous multi-wait closes still gate the last one. */
  let resolvingWaits = new Map<string, string>()
  /** Tasks beginning a run now: one session takes one turn at a time. */
  let beginning = new Set<string>()
  let runsBegun = 0
  const releaseWaitPlace = (waitKey: string) => {
    if (waitPlaces.has(waitKey)) waitPlaces = new Map([...waitPlaces].filter(([key]) => key !== waitKey))
    if (resolvingWaits.has(waitKey)) resolvingWaits = new Map([...resolvingWaits].filter(([key]) => key !== waitKey))
  }
  const clearTaskWaitPlaces = (taskId: string) => {
    for (const [key, wait] of waitArrivals) if (wait.taskId === taskId) waitArrivals.delete(key)
    if ([...waitPlaces.values()].includes(taskId)) waitPlaces = new Map([...waitPlaces].filter(([, owner]) => owner !== taskId))
    if ([...resolvingWaits.values()].includes(taskId)) resolvingWaits = new Map([...resolvingWaits].filter(([, owner]) => owner !== taskId))
  }
  /**
   * Reserve an active `MAX_RUNNING` slot before resolving a waiting background task's permission or question.
   * Only required when the wait belongs to a `waiting` task and resolving it will leave zero pending waits (causing
   * the task to resume running). Returns a `release` handle to call if the resolution is rejected or fails.
   */
  function reserveWaitResume(kind: 'permission' | 'answer', id: string): { release: () => void } | { problem: string } {
    const taskId = registry.taskOfWait(kind, id)
    if (!taskId) return { release: () => {} }
    const stands = registry.snapshotOf(taskId)
    if (!stands || stands.status !== 'waiting') return { release: () => {} }
    const waitKey = `${kind === 'permission' ? 'p' : 'q'}:${id}`
    if (waitPlaces.has(waitKey) || resolvingWaits.has(waitKey)) return { release: () => {} }
    const inFlight = [...waitPlaces.values(), ...resolvingWaits.values()].filter((owner) => owner === taskId).length
    if (registry.waitCountOf(taskId) - inFlight > 1) {
      resolvingWaits = new Map([...resolvingWaits, [waitKey, taskId]])
      return { release: () => releaseWaitPlace(waitKey) }
    }
    if (registry.running() + places.size + waitPlaces.size >= MAX_RUNNING) {
      return { problem: t('main.task-ipc.full', { max: MAX_RUNNING }) }
    }
    waitPlaces = new Map([...waitPlaces, [waitKey, taskId]])
    return { release: () => releaseWaitPlace(waitKey) }
  }
  /**
   * A place for a run to begin, or why not: all taken, or (`taskId` given) that task already beginning a run (whether
   * it is at work is each way's own to say: 接着问 only when it ended, taken up only when no session of it is held).
   * `counted` hands the place to the registry, at once, as the change that begins the run commits (from then on it
   * counts the run as at work, and two counts of one run would refuse another); `release` is called whatever happens
   * after, giving back what is still held. Both may be called more than once.
   */
  function reserveRun(taskId: string | null): { counted: () => void, release: () => void } | { problem: string } {
    if (taskId !== null && beginning.has(taskId)) return { problem: taskProblems().going }
    if (registry.running() + places.size + waitPlaces.size >= MAX_RUNNING) return { problem: t('main.task-ipc.full', { max: MAX_RUNNING }) }
    if (registry.live() + places.size >= MAX_LIVE) return { problem: t('main.task-ipc.live.full', { max: MAX_LIVE }) }
    runsBegun += 1
    const place = `run:${runsBegun}`
    places = new Set([...places, place])
    if (taskId !== null) beginning = new Set([...beginning, taskId])
    const counted = () => { places = new Set([...places].filter((held) => held !== place)) }
    return {
      counted,
      release: () => {
        counted()
        if (taskId !== null) beginning = new Set([...beginning].filter((held) => held !== taskId))
      },
    }
  }

  type BeginMeta = {
    goal?: string
    worktrees?: readonly TaskWorktreeRef[]
    hasFileWrites?: boolean
  }

  /**
   * A task begun from the agent's brief (start_background_task), in a fresh session. The conversation on screen
   * stays where it is; the task's segment hangs off it, out of the timeline, and is kept like any task going on.
   */
  async function begin(text: string, name?: string, stillSelected?: () => boolean, images?: TaskImages, meta?: BeginMeta): Promise<TaskStartResult> {
    const main = current()
    const { mode, model } = agentInfo()
    if (mode === 'connecting') return { ok: false as const, problem: taskProblems().connecting }
    const place = reserveRun(null)
    if ('problem' in place) return { ok: false as const, problem: place.problem }
    try {
      return await withDetachedOperation('task', () => beginReserved(text, main, mode, model, place.counted, name, stillSelected, images, meta), { stage: 'dispatch' })
    } finally {
      place.release()
    }
  }

  async function beginReserved(text: string, main: Conversation, mode: string | undefined, model: string | undefined,
    counted: () => void, name?: string, stillSelected?: () => boolean, images?: TaskImages, meta?: BeginMeta): Promise<TaskStartResult> {
    const started = await withOperation('task', () => agent.startTask(), { stage: 'connecting' })
    if (!started.ok || !started.taskId) {
      const reason = started.reason ?? 'missing'
      return { ok: false as const, problem: taskProblems()[reason] ?? t("main.task-ipc.could.not.start.in.background", { reason }) }
    }
    const taskId = started.taskId
    if (stillSelected && !stillSelected()) {
      await agent.closeTask(taskId)
      return { ok: false, problem: t('main.requests.start.elsewhere') }
    }
    const runId = newRunId()
    const trimmedGoal = meta?.goal?.trim() ? meta.goal.trim().slice(0, 500) : undefined
    const inheritedWorktrees = meta?.worktrees?.length ? [...meta.worktrees] : undefined
    const inheritedWrites = meta?.hasFileWrites === true ? true : undefined
    const { initial, task, startedAt } = keepOrClose(taskId, () => change('task.started', { taskId, runId }, () => {
      const startedAt = now()
      const initial = briefMessage(text, images?.refs)
      // A conversation whose only turns started background tasks may have no messages kept yet. Keep its identity too,
      // otherwise the task points at an absent parent and its history row cannot return after a restart.
      if (!db.hasConversation(main.id)) db.save(main, [], { keepEmpty: true })
      const segment = db.save(db.create({ sessionId: taskId, mode, model, cwd: main.cwd, parentId: main.id }), [initial])
      db.fold(segment.id, { into: main.id, at: db.messageCount(main.id), kind: 'side' })
      const begun: TaskSummary = { id: taskId, segmentId: segment.id, title: titleOf(name?.trim() || text), words: text }
      const lifecycleMeta = {
        lastTouchAt: startedAt,
        ...(trimmedGoal ? { goal: trimmedGoal } : {}),
        ...(inheritedWorktrees ? { worktrees: inheritedWorktrees } : {}),
        ...(inheritedWrites ? { hasFileWrites: true } : {}),
      }
      store.add({ ...begun, runId, runStart: 0, keep: 0, next: main.id, cwd: main.cwd ?? '', startedAt, by: 'agent', ...lifecycleMeta })
      opens(taskId, { words: text, ...(images?.refs.length ? { images: [...images.refs] } : {}), task: begun, hostSession: main.sessionId ?? null })
      registry.put({ ...begun, runId, cwd: main.cwd ?? '', startedAt, ...lifecycleMeta })
      return { initial, task: begun, startedAt }
    }))
    counted()
    tasks.set(task.id, {
      ...task,
      runStart: 0,
      keep: 0,
      next: main.id,
      startedAt,
      lastTouchAt: startedAt,
      ...(trimmedGoal ? { goal: trimmedGoal } : {}),
      ...(inheritedWorktrees ? { worktrees: inheritedWorktrees } : {}),
      ...(inheritedWrites ? { hasFileWrites: true } : {}),
    })
    attached = new Set([...attached, task.id])
    taskWords.track(task.id, [initial])
    agent.promptTask(task.id, text, {
      origin: 'router',
      conversationId: task.segmentId,
      threadId: topicForTask(main.id, task.segmentId),
      hostDay: todayAt(startedAt, timezone()),
    }, images?.payloads)
    return { ok: true as const, task }
  }

  /**
   * The task's session made, its start kept, or, refused (the database), the session let go again: no task holds it,
   * and none will (a session made and its start not kept is dsh's to forget; Viva quitting in between leaves it so).
   */
  function keepOrClose<T>(taskId: string, keep: () => T): T {
    try {
      return keep()
    } catch (err) {
      Promise.resolve(agent.closeTask(taskId)).catch((closing: unknown) =>
        emitDiagnosticFailure('task', closing, { stage: 'closed' }))
      throw err
    }
  }

  function dropStoredTask(id: string) {
    store.remove(id)
    afterCommit = [...afterCommit, () => registry.remove(id)]
  }

  /**
   * 1-year bounded retention:
   * - Zero-artifact tasks (`!hasTaskArtifacts`) leaving `cooling` (`archived`) are deleted immediately;
   *   completed (`done`) zero-artifact Q&A tasks are capped at `KEEP_ENDED` (30).
   * - Artifact-bearing tasks (`worktrees.length > 0 || hasFileWrites === true`) entering `archived`
   *   trim `resultPreview` to `<= ARCHIVED_PREVIEW_CHARS` (300) while preserving bounded `terminalMessage`
   *   for full output reads, and retain up to `KEEP_ARCHIVED_ARTIFACTS` (500).
   */
  function pruneStoredTasks(currentNow: number) {
    const allEnded: EndedTaskMeta[] = store.endedMeta
      ? store.endedMeta()
      : store.list().filter(isEnded).map(item => ({
          id: item.id,
          ...(typeof item.startedAt === 'number' ? { startedAt: item.startedAt } : {}),
          endedAt: item.endedAt as number,
          ...(typeof item.lastTouchAt === 'number' ? { lastTouchAt: item.lastTouchAt } : {}),
          ...(typeof item.status === 'string' ? { status: item.status } : {}),
          ...(item.explicitStage ? { explicitStage: item.explicitStage } : {}),
          ...(typeof item.stageAt === 'number' ? { stageAt: item.stageAt } : {}),
          hasFileWrites: item.hasFileWrites === true,
          hasWorktrees: Boolean(item.worktrees?.length),
          previewLen: typeof item.resultPreview === 'string' ? item.resultPreview.length : 0,
        }))

    const zeroArtifactEnded: typeof allEnded = []
    const archivedArtifacts: typeof allEnded = []

    for (const meta of allEnded) {
      const artifacts = meta.hasFileWrites || meta.hasWorktrees
      const stage = effectiveTaskStage(
        {
          status: meta.status ?? 'done',
          startedAt: meta.startedAt,
          endedAt: meta.endedAt,
          lastTouchAt: meta.lastTouchAt,
          explicitStage: meta.explicitStage,
          stageAt: meta.stageAt,
          hasFileWrites: artifacts,
        },
        currentNow,
        false,
      )
      if (!artifacts) {
        if (stage === 'archived') {
          dropStoredTask(meta.id)
        } else if (meta.status === 'done') {
          zeroArtifactEnded.push(meta)
        }
        continue
      }
      if (stage === 'archived') {
        if (meta.previewLen > ARCHIVED_PREVIEW_CHARS) {
          const fullItem = storeGet(meta.id)
          if (fullItem && typeof fullItem.resultPreview === 'string' && fullItem.resultPreview.length > ARCHIVED_PREVIEW_CHARS) {
            const trimmedPreview = fullItem.resultPreview.slice(0, ARCHIVED_PREVIEW_CHARS)
            const nextItem: StoredTask = {
              ...fullItem,
              resultPreview: trimmedPreview,
              resultTruncated: true,
            }
            store.add(nextItem)
            afterCommit = [...afterCommit, () => {
              if (tasks.has(meta.id)) tasks.set(meta.id, nextItem)
              registry.updateLifecycle(meta.id, {
                resultPreview: trimmedPreview,
                previewTruncated: true,
              }, false)
            }]
          }
        }
        archivedArtifacts.push(meta)
      }
    }

    zeroArtifactEnded
      .sort((a, b) => taskTouchAt(b) - taskTouchAt(a) || b.endedAt - a.endedAt)
      .slice(KEEP_ENDED)
      .forEach(old => dropStoredTask(old.id))

    archivedArtifacts
      .sort((a, b) => taskTouchAt(b) - taskTouchAt(a) || b.endedAt - a.endedAt)
      .slice(KEEP_ARCHIVED_ARTIFACTS)
      .forEach(old => dropStoredTask(old.id))
  }

  /**
   * A task's run ended, as the registry decided it (its snapshot): the one place its ending is
   * kept, with the registry's status, time and last words, so the store and the window say the same. Beyond the
   * lifecycle retention caps, the oldest are let go. A snapshot already kept (a task restored at launch) changes nothing.
   */
  function ended(snapshot: TaskSnapshot) {
    if (snapshot.endedAt === null || !ENDED_STATUSES.has(snapshot.status)) return
    const entry = storeGet(snapshot.taskId)
    if (!entry || (entry.endedAt === snapshot.endedAt && entry.status === snapshot.status)) return
    const end = pendingEnds.get(snapshot.taskId)
    const terminalMessage = typeof end?.event.message === 'string' && end.event.message ? end.event.message : null
    const persistedTerminalMessage = terminalMessage && terminalMessage.length <= MAX_TERMINAL_MESSAGE_CHARS ? terminalMessage : undefined
    const resultTruncated = registry.resultTruncatedOf(snapshot.taskId)
    const resultFromTerminal = registry.resultFromTerminalOf(snapshot.taskId)
    const effectiveModel = snapshot.model ?? (typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : undefined)
    const artifacts = extractTaskArtifacts(stepsOf(snapshot.taskId, { limit: 1 }), {
      worktrees: entry.worktrees,
      hasFileWrites: entry.hasFileWrites,
    })
    snapshot.lastTouchAt = snapshot.endedAt
    if (artifacts.hasFileWrites) snapshot.hasFileWrites = true
    if (artifacts.worktrees.length > 0) snapshot.worktrees = artifacts.worktrees
    registry.updateLifecycle(snapshot.taskId, {
      lastTouchAt: snapshot.endedAt,
      hasFileWrites: artifacts.hasFileWrites,
      worktrees: artifacts.worktrees,
    }, false)

    const nextEntry: StoredTask = {
      ...entry,
      runId: snapshot.runId,
      endedAt: snapshot.endedAt,
      lastTouchAt: snapshot.endedAt,
      status: snapshot.status,
      resultKey: registry.resultKeyOf(snapshot.taskId),
      resultPreview: snapshot.resultPreview,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(artifacts.hasFileWrites ? { hasFileWrites: true } : { hasFileWrites: undefined }),
      ...(artifacts.worktrees.length > 0 ? { worktrees: artifacts.worktrees } : { worktrees: undefined }),
      ...(resultTruncated ? { resultTruncated: true } : { resultTruncated: undefined }),
      ...(resultFromTerminal ? { resultFromTerminal: true } : { resultFromTerminal: undefined }),
      ...(persistedTerminalMessage ? { terminalMessage: persistedTerminalMessage } : { terminalMessage: undefined }),
    }
    store.add(nextEntry)
    if (tasks.has(snapshot.taskId)) tasks.set(snapshot.taskId, nextEntry)

    const saved = storeGet(snapshot.taskId)
    const verifiedOutput = resultFromTerminal ? null : fullOutputOf(snapshot.taskId)
    const reportOutput = terminalMessage ?? (resultFromTerminal ? snapshot.resultPreview : (verifiedOutput?.text ?? ''))
    const persistedTranscript = !resultFromTerminal
      ? latestRunOutput(db.get(entry.segmentId)?.messages.slice(entry.keep ?? 0) ?? [], typeof entry.runStart === 'number' ? entry.runStart : undefined)
      : ''
    const durablyReadable = terminalMessage
      ? saved?.terminalMessage === terminalMessage
      : (!resultFromTerminal && Boolean(verifiedOutput?.complete) && persistedTranscript.length >= reportOutput.length && reportOutput.length > 0)
    const windowedOutput = windowReportOutput(reportOutput, { readable: durablyReadable })
    const branches = artifacts.worktrees.map(wt => wt.branch).filter(Boolean)
    const report: ReportPayload = { taskId: snapshot.taskId, runId: snapshot.runId, title: snapshot.title, status: snapshot.status,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      host: typeof entry.next === 'string' ? entry.next : null, output: windowedOutput.text,
      ...(windowedOutput.truncated ? { outputTruncated: true } : {}), token: randomUUID().replaceAll('-', ''),
      request: typeof entry.words === 'string' ? entry.words.slice(0, REQUEST_CHARS) : '',
      startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : null, by: entry.by === 'agent' || entry.by === 'user' ? entry.by : null,
      ...(branches.length ? { branches } : {}) }
    effects?.queue(REPORT, reportId(snapshot.taskId, snapshot.runId), report, now() + GATHER_MS)
    pruneStoredTasks(now())
  }

  async function close(taskId: string): Promise<void> {
    taskById(taskId)
    change('task.closed', { taskId }, () => {
      // Every report of the task, whether it is still kept or was let go among the oldest ended meanwhile.
      effects?.cancelStarting(REPORT, reportsOf(taskId))
      store.remove(taskId)
      registry.remove(taskId)
    })
    progress.drop(taskId)
    letEndGo(taskId)
    unconfirmedStops.delete(taskId)
    notifyTurnSettled(taskId)
    clearTaskWaitPlaces(taskId)
    taskWords.drop(taskId)
    taskFiles.drop(taskId)
    tasks.delete(taskId)
    detach(taskId)
    await agent.closeTask(taskId)
  }

  /**
   * Every task kept, for a window that opens (at launch, or reloaded while tasks go on): how it stands, as its
   * snapshot says it (the registry's, the one place that works it out: at work, waiting, ended, interrupted), with
   * what it said, and, at work, what it waits on the user for (dsh's, for the window to show and answer it).
   */
  function finished(): KeptTask[] {
    const observedAt = now()
    const allStored = store.list()
    const nonArchived: StoredTask[] = []
    const archived: StoredTask[] = []
    for (const entry of allStored) {
      if (isEnded(entry) && effectiveTaskStage(entry, observedAt, false) === 'archived') {
        archived.push(entry)
      } else {
        nonArchived.push(entry)
      }
    }
    archived.sort((a, b) => taskTouchAt(b) - taskTouchAt(a) || (b.endedAt ?? 0) - (a.endedAt ?? 0))

    const toKeptTask = (entry: StoredTask): KeptTask | null => {
      const found = db.get(entry.segmentId)
      if (!found) return null
      if (!tasks.has(entry.id)) tasks.set(entry.id, entry)
      const stands = registry.snapshotOf(entry.id)
      const entryWithModel = stands?.model ? { ...entry, model: stands.model } : entry
      const status = stands?.status ?? (isEnded(entry) ? entry.status : 'interrupted')
      const held = attached.has(entry.id)
      const messages: KeptMessage[] = (held ? taskWords.current(entry.id) : null) ?? found.messages.slice(entry.keep)
      // What it said so far includes its stream to here: a piece in flight at or below this is not taken again.
      const mark = typeof entry.runId === 'string' && entry.runId
        ? { mark: { runId: entry.runId, seq: seqOf(entry.id), revision: registry.revisionOf(entry.id) ?? 0 } } : {}
      const lifecycle = {
        ...taskFiles.summary(entry.id, entry.runId),
        ...(entry.goal ? { goal: entry.goal } : {}),
        ...(typeof entry.lastTouchAt === 'number' ? { lastTouchAt: entry.lastTouchAt } : {}),
        ...(entry.explicitStage ? { explicitStage: entry.explicitStage } : {}),
        ...(typeof entry.stageAt === 'number' ? { stageAt: entry.stageAt } : {}),
        ...(entry.hasFileWrites === true ? { hasFileWrites: true } : {}),
        ...(entry.worktrees?.length ? { worktrees: entry.worktrees } : {}),
      }
      if (status === 'running' || status === 'waiting') {
        const line = status === 'running' && entry.runId ? progress.text(entry.id, entry.runId) : undefined
        const waits = waitsOf(entry.id)
        const withArrival = (value: unknown, kind: 'p' | 'q', field: 'requestId' | 'questionId') => {
          if (!value || typeof value !== 'object') return value
          const wait = value as Record<string, unknown>
          const arrival = waitArrivals.get(`${kind}:${wait[field]}`)
          return arrival?.taskId === entry.id ? { ...wait, requestedAt: arrival.at } : value
        }
        return { task: restoredSummary(entryWithModel), status, ...(line ? { progress: line } : {}), endedAt: null, startedAt: stands?.startedAt ?? entry.startedAt ?? null, messages,
          waits: { permissions: waits.permissions.map(wait => withArrival(wait, 'p', 'requestId')),
            questions: waits.questions.map(wait => withArrival(wait, 'q', 'questionId')) }, tools: registry.activeTools(entry.id), ...mark, ...lifecycle }
      }
      return { task: restoredSummary(entryWithModel), status, endedAt: stands?.endedAt ?? entry.endedAt ?? entry.startedAt ?? observedAt, messages, ...mark, ...lifecycle }
    }

    const restored: KeptTask[] = []
    for (const entry of nonArchived) {
      const kept = toKeptTask(entry)
      if (kept) restored.push(kept)
    }
    let archivedLoaded = 0
    for (const entry of archived) {
      if (archivedLoaded >= WINDOW_ARCHIVED_LIMIT) break
      const kept = toKeptTask(entry)
      if (kept) {
        restored.push(kept)
        archivedLoaded += 1
      }
    }
    return restored
  }

  /**
   * 接着问: a task that ended is asked `text` as its next question, in its own session, which remembers all it
   * did; taken up first when an earlier launch held it. It is going again, so kept as going.
   */
  async function ask(
    taskId: string,
    text: unknown,
    stillSelected?: () => boolean,
    dispatch: TaskDispatch = { origin: 'router', threadOwner: 'task' },
    images?: TaskImages,
  ) {
    if (!isText(text)) throw new Error('invalid task request')
    if (unconfirmedStops.has(taskId)) {
      return { ok: false, problem: t('main.acp-bridge.stopped.a.command.started.earlier.did.not') }
    }
    const kept = storeGet(taskId)
    // Let go since the window listed it (beyond the latest kept): said plainly, not as an error.
    if (!kept) return { ok: false, problem: taskProblems().gone }
    if (!isEnded(kept)) return { ok: false, problem: taskProblems().going }
    const place = reserveRun(taskId)
    if ('problem' in place) return { ok: false, problem: place.problem }
    try {
      return await withDetachedOperation(
        'task',
        () => askReserved(taskId, text, kept, place.counted, stillSelected, dispatch, images),
        { stage: 'dispatch', identities: { taskId } },
      )
    } finally {
      place.release()
    }
  }

  function buildWorktreeHandoffPrompt(kept: StoredTask, worktrees: readonly TaskWorktreeRef[], followUpText: string): string {
    return [
      '【同线续接】前序后台会话已失效，现从原隔离分支无损续接同一任务目标。',
      `任务标题：${kept.title}`,
      ...(kept.goal && kept.goal !== kept.title ? [`任务目标：${kept.goal}`] : []),
      ...(typeof kept.resultPreview === 'string' && kept.resultPreview.trim()
        ? [`前序摘要：${kept.resultPreview.trim().slice(0, 600)}`]
        : []),
      '原隔离分支（请先对目标仓库调用 prepare_worktree 并传入对应 reuseBranch 原地接管，严禁新建平行分支）：',
      ...worktrees.map(wt => `- repo="${wt.repo ?? '.'}", reuseBranch="${wt.branch}"（原路径：${wt.worktreePath}）`),
      '',
      '本轮用户跟进请求：',
      followUpText,
    ].join('\n')
  }

  function resolveKnownWorktreeArtifacts(taskId: string, kept: StoredTask): { worktrees: TaskWorktreeRef[], hasFileWrites: boolean } {
    return extractTaskArtifacts(stepsOf(taskId, { limit: 1 }), {
      worktrees: kept.worktrees,
      hasFileWrites: kept.hasFileWrites,
    })
  }

  async function handoffLostWorktreeTask(
    oldTaskId: string,
    followUpText: string,
    kept: StoredTask,
    knownArtifacts: { worktrees: readonly TaskWorktreeRef[], hasFileWrites: boolean },
    counted: () => void,
    stillSelected: (() => boolean) | undefined,
    dispatch: TaskDispatch,
    images: TaskImages | undefined,
  ): Promise<{ ok: true, handoffTaskId: string, task: TaskSummary } | { ok: false, problem: string }> {
    if (kept.replacedByTaskId) return { ok: false, problem: taskProblems().gone }
    const targetCwd = typeof kept.cwd === 'string' ? kept.cwd.trim() : ''
    if (!targetCwd) return { ok: false, problem: taskProblems().lost }
    const main = current()
    const { mode, model } = agentInfo()
    if (mode === 'connecting') return { ok: false, problem: taskProblems().connecting }

    const branches = [...new Set(knownArtifacts.worktrees.map(wt => wt.branch).filter(Boolean))]
    const started = await withOperation(
      'task',
      () => agent.startTask({
        cwd: targetCwd,
        adoptWorktrees: { previousSessionId: oldTaskId, branches },
      }),
      { stage: 'connecting' },
    )
    if (!started.ok || !started.taskId) {
      const reason = started.reason ?? 'missing'
      return { ok: false, problem: taskProblems()[reason] ?? t('main.task-ipc.could.not.start.in.background', { reason }) }
    }
    const newTaskId = started.taskId
    if (stillSelected && !stillSelected()) {
      await agent.closeTask(newTaskId)
      return { ok: false, problem: t('main.requests.start.elsewhere') }
    }
    const latestOld = storeGet(oldTaskId)
    if (!latestOld || latestOld.replacedByTaskId || (latestOld.runId ?? '') !== (kept.runId ?? '') || attached.has(oldTaskId)) {
      await agent.closeTask(newTaskId)
      return { ok: false, problem: !latestOld ? taskProblems().gone : taskProblems().going }
    }

    const prompt = buildWorktreeHandoffPrompt(latestOld, knownArtifacts.worktrees, followUpText)
    const runId = newRunId()
    const trimmedGoal = (latestOld.goal ?? latestOld.title).trim().slice(0, 500) || undefined
    const inheritedWorktrees = [...knownArtifacts.worktrees]
    const inheritedWrites = knownArtifacts.hasFileWrites === true ? true : undefined

    const preferredHostId = dispatch.threadOwner === 'caller' && dispatch.callerConversationId
      ? dispatch.callerConversationId
      : (typeof latestOld.next === 'string' && latestOld.next ? latestOld.next : main.id)

    const committed = keepOrClose(
      newTaskId,
      () => change('task.started', { taskId: newTaskId, runId, replacedTaskId: oldTaskId }, () => {
        const currentOld = storeGet(oldTaskId)
        if (!currentOld || currentOld.replacedByTaskId || (currentOld.runId ?? '') !== (kept.runId ?? '')) {
          throw new Error(taskProblems().gone)
        }
        const startedAt = now()
        const archivedStatus = currentOld.status && ENDED_STATUSES.has(currentOld.status) ? currentOld.status : 'stopped'
        const archivedEndedAt = typeof currentOld.endedAt === 'number' && Number.isFinite(currentOld.endedAt)
          ? currentOld.endedAt
          : startedAt
        const archivedOld: StoredTask = {
          ...currentOld,
          endedAt: archivedEndedAt,
          status: archivedStatus,
          worktrees: inheritedWorktrees,
          ...(inheritedWrites ? { hasFileWrites: true } : {}),
          explicitStage: 'archived',
          stageAt: startedAt,
          replacedByTaskId: newTaskId,
        }
        cancelReport(currentOld)
        store.add(archivedOld)
        registry.updateLifecycle(oldTaskId, {
          status: archivedStatus,
          endedAt: archivedEndedAt,
          worktrees: inheritedWorktrees,
          hasFileWrites: Boolean(inheritedWrites),
          explicitStage: 'archived',
          stageAt: startedAt,
        })

        let hostId = preferredHostId
        if (!db.hasConversation(hostId)) {
          if (hostId === main.id) {
            db.save(main, [], { keepEmpty: true })
          } else if (db.hasConversation(main.id)) {
            hostId = main.id
          } else {
            db.save(main, [], { keepEmpty: true })
            hostId = main.id
          }
        }
        const initial = briefMessage(prompt, images?.refs)
        const segment = db.save(db.create({ sessionId: newTaskId, mode, model, cwd: targetCwd, parentId: hostId }), [initial])
        db.fold(segment.id, { into: hostId, at: db.messageCount(hostId), kind: 'side' })
        const begun: TaskSummary = { id: newTaskId, segmentId: segment.id, title: titleOf(currentOld.title || prompt), words: prompt }
        const lifecycleMeta = {
          lastTouchAt: startedAt,
          ...(trimmedGoal ? { goal: trimmedGoal } : {}),
          worktrees: inheritedWorktrees,
          ...(inheritedWrites ? { hasFileWrites: true } : {}),
        }
        const newStored: StoredTask = {
          ...begun,
          runId,
          runStart: 0,
          keep: 0,
          next: hostId,
          cwd: targetCwd,
          startedAt,
          by: 'agent',
          ...lifecycleMeta,
        }
        store.add(newStored)
        const hostMeta = db.conversationMeta(hostId)
        opens(newTaskId, {
          words: prompt,
          ...(images?.refs.length ? { images: [...images.refs] } : {}),
          task: begun,
          hostSession: hostMeta?.sessionId ?? (hostId === main.id ? (main.sessionId ?? null) : null),
        })
        registry.put({ ...begun, runId, cwd: targetCwd, startedAt, ...lifecycleMeta })
        pruneStoredTasks(startedAt)
        return { initial, task: begun, startedAt, archivedOld, newStored, hostId }
      }, [oldTaskId]),
    )

    counted()
    letEndGo(oldTaskId)
    if (tasks.has(oldTaskId)) tasks.set(oldTaskId, committed.archivedOld)
    tasks.set(newTaskId, committed.newStored)
    attached = new Set([...attached, newTaskId])
    taskWords.track(newTaskId, [committed.initial])
    const threadId = dispatch.threadOwner === 'caller' && (dispatch.callerTopicId || dispatch.callerConversationId)
      ? (dispatch.callerTopicId ?? topicForTask(dispatch.callerConversationId, committed.task.segmentId))
      : topicForTask(committed.hostId, committed.task.segmentId)
    agent.promptTask(newTaskId, prompt, {
      origin: dispatch.origin,
      conversationId: committed.task.segmentId,
      threadId,
      hostDay: todayAt(committed.startedAt, timezone()),
    }, images?.payloads)
    return { ok: true, handoffTaskId: newTaskId, task: committed.task }
  }

  async function askReserved(
    taskId: string,
    text: string,
    kept: StoredTask,
    counted: () => void,
    stillSelected?: () => boolean,
    dispatch: TaskDispatch = { origin: 'router', threadOwner: 'task' },
    images?: TaskImages,
  ) {
    const reattached = !attached.has(taskId)
    if (reattached) {
      if (kept.replacedByTaskId) return { ok: false, problem: taskProblems().gone }
      const taken = await agent.resumeTask({ taskId, ...(kept.cwd ? { cwd: kept.cwd } : {}) })
      if (!taken.ok) {
        if (taken.reason !== 'missing') {
          const reason = taken.reason ?? 'unavailable'
          return { ok: false, problem: taskProblems()[reason] ?? taskProblems().unavailable }
        }
        if (dispatch.origin === 'router') {
          const knownArtifacts = resolveKnownWorktreeArtifacts(taskId, kept)
          if (knownArtifacts.worktrees.length > 0) {
            return handoffLostWorktreeTask(taskId, text, kept, knownArtifacts, counted, stillSelected, dispatch, images)
          }
        }
        return { ok: false, problem: taskProblems().gone }
      }
    }
    if (stillSelected && !stillSelected()) {
      if (reattached) await agent.closeTask(taskId)
      return { ok: false, problem: t('main.requests.start.elsewhere') }
    }
    if (reattached) attached = new Set([...attached, taskId])
    const sourceId = dispatch.origin === 'human' ? (dispatch.sourceId ?? randomUUID()) : undefined
    const runId = newRunId()
    const rebindHost = dispatch.threadOwner === 'caller' && dispatch.callerConversationId ? dispatch.callerConversationId : undefined
    const { running, dispatchedAt } = change('task.restarted', { taskId, runId }, () => {
      const currentKept = storeGet(taskId) ?? kept
      const {
        endedAt: _endedAt,
        status: _status,
        resultPreview: _resultPreview,
        resultTruncated: _resultTruncated,
        resultFromTerminal: _resultFromTerminal,
        terminalMessage: _terminalMessage,
        explicitStage: _explicitStage,
        stageAt: _stageAt,
        ...going
      } = currentKept
      const savedBefore = db.get(currentKept.segmentId)?.messages.slice(currentKept.keep) ?? []
      const before = (taskWords.has(taskId) ? taskWords.current(taskId) : null) ?? savedBefore
      const runStart = before.length
      const dispatchedAt = now()
      const running: StoredTask = {
        ...going,
        runId,
        runStart,
        startedAt: dispatchedAt,
        lastTouchAt: dispatchedAt,
        ...(rebindHost ? { next: rebindHost } : {}),
      }
      cancelReport(currentKept)
      store.add(running)
      if (!taskWords.has(taskId)) taskWords.track(taskId, savedBefore)
      taskWords.userSaid(taskId, text, undefined, sourceId, images?.refs, { strict: true })
      const hostSession = running.next ? (db.conversationMeta(running.next)?.sessionId ?? null) : null
      opens(taskId, {
        words: text,
        ...(images?.refs.length ? { images: [...images.refs] } : {}),
        task: restoredSummary(currentKept),
        hostSession,
      })
      registry.restart(taskId, runId, dispatchedAt)
      return { running, dispatchedAt }
    })
    counted()
    tasks.set(taskId, running)
    const threadId = dispatch.threadOwner === 'caller' && (dispatch.callerTopicId || dispatch.callerConversationId)
      ? (dispatch.callerTopicId ?? topicForTask(dispatch.callerConversationId, kept.segmentId))
      : topicForTask(running.next, kept.segmentId)
    agent.promptTask(taskId, text, {
      origin: dispatch.origin,
      conversationId: kept.segmentId,
      threadId,
      hostDay: todayAt(dispatchedAt, timezone()),
      ...(sourceId ? { sourceId } : {}),
    }, images?.payloads)
    return { ok: true, ...(sourceId ? { sourceId } : {}) }
  }

  /**
   * Taken up again: its dsh session is reattached as a task and asked `words` (the agent's); the window gets what
   * it had said, from its own words on, and those words, to show it as it was.
   */
  async function resume(
    taskId: string,
    words: string,
    stillSelected?: () => boolean,
    dispatch: TaskDispatch = { origin: 'router', threadOwner: 'task' },
    images?: TaskImages,
  ) {
    const kept = storeGet(taskId)
    if (!kept) throw new Error('no such task')
    const place = reserveRun(taskId)
    if ('problem' in place) return { ok: false, problem: place.problem }
    try {
      return await withDetachedOperation('task', () => resumeReserved(taskId, words, kept, place.counted, stillSelected, dispatch, images), { stage: 'recovering', identities: { taskId } })
    } finally {
      place.release()
    }
  }

  async function resumeReserved(
    taskId: string,
    words: string,
    kept: StoredTask,
    counted: () => void,
    stillSelected?: () => boolean,
    dispatch: TaskDispatch = { origin: 'router', threadOwner: 'task' },
    images?: TaskImages,
  ) {
    if (kept.replacedByTaskId) return { ok: false, problem: taskProblems().gone }
    const taken = await agent.resumeTask({ taskId, ...(kept.cwd ? { cwd: kept.cwd } : {}) })
    if (!taken.ok) {
      if (taken.reason !== 'missing') {
        const reason = taken.reason ?? 'unavailable'
        return { ok: false, problem: taskProblems()[reason] ?? taskProblems().unavailable }
      }
      if (dispatch.origin === 'router') {
        const knownArtifacts = resolveKnownWorktreeArtifacts(taskId, kept)
        if (knownArtifacts.worktrees.length > 0) {
          return handoffLostWorktreeTask(taskId, words, kept, knownArtifacts, counted, stillSelected, dispatch, images)
        }
      }
      return { ok: false, problem: taskProblems().lost }
    }
    if (stillSelected && !stillSelected()) {
      await agent.closeTask(taskId)
      return { ok: false, problem: t('main.requests.start.elsewhere') }
    }
    const sourceId = dispatch.origin === 'human' ? (dispatch.sourceId ?? randomUUID()) : undefined
    const brief = { ...briefMessage(words, images?.refs), ...(sourceId ? { sourceId } : {}) }
    const runId = newRunId()
    const rebindHost = dispatch.threadOwner === 'caller' && dispatch.callerConversationId ? dispatch.callerConversationId : undefined
    const { running, said, dispatchedAt } = change('task.restarted', { taskId, runId }, () => {
      const currentKept = storeGet(taskId) ?? kept
      const before = db.get(currentKept.segmentId)?.messages.slice(currentKept.keep) ?? []
      const said = [...before, brief]
      const runStart = before.length
      const {
        endedAt: _endedAt,
        status: _status,
        resultPreview: _resultPreview,
        resultTruncated: _resultTruncated,
        resultFromTerminal: _resultFromTerminal,
        terminalMessage: _terminalMessage,
        explicitStage: _explicitStage,
        stageAt: _stageAt,
        ...keptWithoutTruncated
      } = currentKept
      const dispatchedAt = now()
      const running: StoredTask = {
        ...keptWithoutTruncated,
        runId,
        runStart,
        startedAt: dispatchedAt,
        lastTouchAt: dispatchedAt,
        ...(rebindHost ? { next: rebindHost } : {}),
      }
      cancelReport(currentKept)
      store.add(running)
      const found = db.get(currentKept.segmentId)
      if (found) db.save(found.conversation, [...found.messages.slice(0, currentKept.keep), ...said])
      const hostSession = running.next ? (db.conversationMeta(running.next)?.sessionId ?? null) : null
      opens(taskId, {
        words,
        ...(images?.refs.length ? { images: [...images.refs] } : {}),
        task: restoredSummary(currentKept),
        hostSession,
      })
      registry.restart(taskId, runId, dispatchedAt)
      return { running, said, dispatchedAt }
    })
    counted()
    letEndGo(taskId)
    tasks.set(taskId, running)
    attached = new Set([...attached, taskId])
    taskWords.track(taskId, said)
    if (sourceId) taskWords.flush()
    const threadId = dispatch.threadOwner === 'caller' && (dispatch.callerTopicId || dispatch.callerConversationId)
      ? (dispatch.callerTopicId ?? topicForTask(dispatch.callerConversationId, kept.segmentId))
      : topicForTask(running.next, kept.segmentId)
    agent.promptTask(taskId, words, {
      origin: dispatch.origin,
      conversationId: kept.segmentId,
      threadId,
      hostDay: todayAt(dispatchedAt, timezone()),
      ...(sourceId ? { sourceId } : {}),
    }, images?.payloads)
    return { ok: true, task: restoredSummary(kept), messages: said, ...(sourceId ? { sourceId } : {}) }
  }

  const followReplacement = (initialId: string): string => {
    let cur = initialId
    const seen = new Set<string>([cur])
    for (let hop = 0; hop < 4; hop += 1) {
      const nextId = storeGet(cur)?.replacedByTaskId
      if (typeof nextId !== 'string' || !nextId || seen.has(nextId) || !storeGet(nextId)) break
      seen.add(nextId)
      cur = nextId
    }
    return cur
  }

  const resolveTaskId = (idOrPrefix: string): string => {
    const trimmed = idOrPrefix.trim()
    if (!trimmed) throw new Error(taskProblems().gone)
    const exact = store !== NO_STORE ? storeGet(trimmed) : (tasks.get(trimmed) ?? null)
    if (exact) return exact.id
    const known = store !== NO_STORE
      ? new Set<string>(storeIds())
      : new Set<string>(tasks.keys())
    const resolved = resolveTaskIdPrefix(trimmed, known)
    if (!resolved.ok) throw new Error(taskProblems().gone)
    return resolved.taskId
  }

  const keptTask = (taskId: string) => {
    const kept = storeGet(taskId)
    if (!kept) throw new Error(taskProblems().gone)
    return kept
  }

  /** A task the main agent's decision starts: its brief, and the name its card shows (else the brief's first line). */
  async function agentStart(brief: string, title?: string, stillSelected?: () => boolean, images?: TaskImages, goal?: string) {
    const started = await begin(brief, title, stillSelected, images, goal ? { goal } : undefined)
    if (!started.ok) throw new Error(started.problem)
    return { taskId: started.task.id, title: started.task.title, status: 'running' }
  }

  /** stop_background_task: its turn stops; the task stays, to be messaged later. */
  async function agentStop(idOrPrefix: string) {
    const taskId = resolveTaskId(idOrPrefix)
    const kept = keptTask(taskId)
    const pendingEnd = pendingEnds.get(taskId)
    const pendingEndedStatus = pendingEnd ? endedStatus(pendingEnd.event.stopReason) : null
    if ((isEnded(kept) || (pendingEndedStatus && ENDED_STATUSES.has(pendingEndedStatus))) && !unconfirmedStops.has(taskId)) {
      return { taskId, stopped: false, confirmed: true, status: isEnded(kept) ? kept.status : pendingEndedStatus! }
    }
    if (!attached.has(taskId)) return { taskId, stopped: false, status: 'interrupted' }
    const res = await agent.cancelTask(taskId, { confirm: true })
    if (res && typeof res === 'object' && 'ok' in res && (res as { ok?: unknown }).ok === false) {
      if (unconfirmedStops.has(taskId)) return { taskId, stopped: true, confirmed: false }
      throw new Error(t('task-actions.this.task.has.stopped.your.message.was'))
    }
    const confirmed = res !== null && typeof res === 'object' && 'confirmed' in res
      ? (res as { confirmed?: unknown }).confirmed === true
      : Boolean(isEnded(storeGet(taskId)))
    if (confirmed) unconfirmedStops.delete(taskId)
    return { taskId, stopped: true, confirmed }
  }

  async function agentTriage(idOrPrefix: string, stage: ExplicitTaskStage, options?: { allowLiveStopping?: boolean }) {
    const taskId = resolveTaskId(idOrPrefix)
    const kept = keptTask(taskId)
    if (unconfirmedStops.has(taskId)) {
      throw new Error(t('main.acp-bridge.stopped.a.command.started.earlier.did.not'))
    }
    const pendingEnd = pendingEnds.get(taskId)
    const pendingConfirmedEnded = Boolean(pendingEnd && ENDED_STATUSES.has(endedStatus(pendingEnd.event.stopReason)))
    const stands = registry.snapshotOf(taskId)
    const isLive = !isEnded(kept) && !pendingConfirmedEnded && (attached.has(taskId) || stands?.status === 'running' || stands?.status === 'waiting')
    if (isLive && !options?.allowLiveStopping) {
      throw new Error(t('main.requests.triage.live.must.stop'))
    }
    const stageAt = now()
    change('task.triaged', { taskId, stage }, () => {
      const updated: StoredTask = { ...kept, explicitStage: stage, stageAt }
      store.add(updated)
      if (tasks.has(taskId)) tasks.set(taskId, updated)
      registry.updateLifecycle(taskId, { explicitStage: stage, stageAt })
      if (stage === 'archived' && isEnded(updated)) pruneStoredTasks(stageAt)
    })
    return { taskId, title: kept.title, stage }
  }

  /**
   * message_background_task: into its turn while it works; its next question once it ended; taken up again
   * first when an earlier launch left it unfinished.
   */
  /**
   * Words into a task's turn: into what it said, and to the window as a piece of its run's stream (`task_steered`),
   * numbered with that write, so a read of the task (`finished`) has them exactly when its mark counts the piece.
   */
  function said(taskId: string, text: string, key?: string, sourceId?: string): string | null {
    taskWords.userSaid(taskId, text, key, sourceId)
    const runId = registry.runOf(taskId)
    if (runId !== null) pushPiece(taskId, runId, { type: 'task_steered', text, ...(key ? { key } : {}) })
    return runId
  }

  /** Retract a steered message ONLY after dsh explicitly confirms non-delivery (idle/not-sent). */
  function retractSaid(taskId: string, key: string, sentRunId: string | null) {
    taskWords.undoUserSaid(taskId, key)
    const runId = sentRunId ?? registry.runOf(taskId)
    if (runId !== null) pushPiece(taskId, runId, { type: 'task_steer_retracted', key })
  }

  async function deliverTaskMessage(
    taskId: string,
    text: string,
    dispatch: TaskDispatch,
    stillSelected?: () => boolean,
    images?: TaskImages,
  ) {
    let resolvedId = taskId
    let kept = keptTask(resolvedId)
    if (kept.replacedByTaskId) {
      const redirected = followReplacement(resolvedId)
      if (redirected !== resolvedId) {
        resolvedId = redirected
        kept = keptTask(resolvedId)
      }
    }
    const targetId = resolvedId
    if (unconfirmedStops.has(targetId)) {
      throw new Error(t('main.acp-bridge.stopped.a.command.started.earlier.did.not'))
    }
    const activeEntry = tasks.get(targetId) ?? kept
    const activeThreadId = topicForTask(activeEntry.next, kept.segmentId)
    if (!isEnded(kept) && attached.has(targetId) && dispatch.threadOwner === 'caller') {
      const callerThreadId = dispatch.callerTopicId ?? topicForTask(dispatch.callerConversationId, kept.segmentId)
      // A context clear leaves the task in its original memory thread. Only the current
      // host in the same known workspace can add to that run across context boundaries.
      const caller = current()
      const sameWorkspace = activeEntry.next && caller.id === dispatch.callerConversationId &&
        caller.cwd && caller.cwd === kept.cwd && caller.cwd === db.conversationMeta(activeEntry.next)?.cwd
      if (callerThreadId !== activeThreadId && !sameWorkspace) {
        throw new Error(t('main.task-ipc.busy.in.other.topic'))
      }
    }
    if (attached.has(targetId) && pendingEnds.has(targetId)) {
      const pending = pendingEnds.get(targetId)!
      throw new Error(
        endedStatus(pending.event.stopReason) === 'done'
          ? taskProblems().going
          : t('task-actions.this.task.has.stopped.your.message.was'),
      )
    }
    if (isEnded(kept)) {
      const asked = await ask(targetId, text, stillSelected, dispatch, images)
      if (!asked.ok) throw new Error(asked.problem)
      const finalId = 'handoffTaskId' in asked && asked.handoffTaskId ? asked.handoffTaskId : targetId
      return {
        taskId: finalId,
        ...(finalId !== taskId ? { replacedTaskId: taskId } : {}),
        delivered: finalId !== targetId ? 'handoff session' : 'next question',
        ...('sourceId' in asked && asked.sourceId ? { sourceId: asked.sourceId } : {}),
      }
    }
    if (!attached.has(targetId)) {
      const taken = await resume(targetId, text, stillSelected, images ? { ...dispatch } : dispatch, images)
      if (!taken.ok) throw new Error(taken.problem)
      const finalId = 'handoffTaskId' in taken && taken.handoffTaskId ? taken.handoffTaskId : targetId
      return {
        taskId: finalId,
        ...(finalId !== taskId ? { replacedTaskId: taskId } : {}),
        delivered: finalId !== targetId ? 'handoff session' : 'taken up again',
        ...('sourceId' in taken && taken.sourceId ? { sourceId: taken.sourceId } : {}),
      }
    }
    if (stillSelected && !stillSelected()) throw new Error(t('main.requests.start.elsewhere'))
    if (images?.payloads.length) throw new Error(t('main.task-ipc.running.no.images'))
    const sourceId = dispatch.origin === 'human' ? (dispatch.sourceId ?? randomUUID()) : undefined
    const steerKey = sourceId ?? randomUUID()
    const sentRunId = said(targetId, text, steerKey, sourceId)
    const steered = await agent.steerTask(targetId, text, {
      origin: dispatch.origin,
      conversationId: kept.segmentId,
      threadId: activeThreadId,
      hostDay: todayAt(now(), timezone()),
      ...(sourceId ? { sourceId } : {}),
    })
    if (!steered?.ok) {
      // Retract ONLY on confirmed non-delivery (explicit `not-sent` or plugin `idle`).
      // On ACK timeout or post-send bridge disposal (unknown delivery), keep history & sourceId.
      const confirmedNotSent = steered?.delivery === 'not-sent' || steered?.reason === 'idle'
      if (confirmedNotSent) {
        retractSaid(targetId, steerKey, sentRunId)
        if (dispatch.origin === 'router') {
          let latest = storeGet(targetId)
          if (latest && !isEnded(latest) && attached.has(targetId) && !pendingEnds.has(targetId)) {
            await waitForTurnSettled(targetId)
            if (stillSelected && !stillSelected()) throw new Error(t('main.requests.start.elsewhere'))
            latest = storeGet(targetId)
          }
          if (latest && isEnded(latest) && latest.status === 'done') {
            const asked = await ask(targetId, text, stillSelected, dispatch, images)
            if (!asked.ok) throw new Error(asked.problem)
            const finalId = 'handoffTaskId' in asked && asked.handoffTaskId ? asked.handoffTaskId : targetId
            return {
              taskId: finalId,
              ...(finalId !== taskId ? { replacedTaskId: taskId } : {}),
              delivered: finalId !== targetId ? 'handoff session' : 'next question',
            }
          }
        }
      }
      throw new Error(t('task-actions.this.task.has.stopped.your.message.was'))
    }
    const touchedAt = now()
    const touchedEntry = { ...(storeGet(targetId) ?? kept), lastTouchAt: touchedAt }
    change('task.steered', { taskId: targetId }, () => {
      store.add(touchedEntry)
      registry.updateLifecycle(targetId, { lastTouchAt: touchedAt }, false)
    })
    if (tasks.has(targetId)) tasks.set(targetId, touchedEntry)
    return {
      taskId: targetId,
      ...(targetId !== taskId ? { replacedTaskId: taskId } : {}),
      delivered: 'into its turn',
      ...(sourceId ? { sourceId } : {}),
    }
  }

  async function agentMessage(idOrPrefix: string, text: string, stillSelected?: () => boolean, images?: TaskImages) {
    const taskId = resolveTaskId(idOrPrefix)
    const caller = current()
    return deliverTaskMessage(taskId, text, {
      origin: 'router',
      threadOwner: 'caller',
      callerConversationId: caller.id,
      callerTopicId: topicForConversation(caller),
    }, stillSelected, images)
  }

  async function windowMessage(taskId: unknown, text: unknown, sourceId?: string) {
    if (typeof taskId !== 'string' || !taskId) throw new Error(taskProblems().gone)
    if (!isText(text)) throw new Error('invalid task request')
    return deliverTaskMessage(taskId, text, { origin: 'human', threadOwner: 'task', sourceId: sourceId ?? randomUUID() })
  }

  /**
   * What dsh reports of a task, in order: what it says and asks (streamed, no change of its own), and its turn's end.
   * The end is one change: what it said saved, how it ended kept (`ended`), and the `task.ended` event, together.
   */
  function receive(raw: unknown) {
    if (disposed) return
    let event = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const taskId = typeof event.taskId === 'string' ? event.taskId : ''
    if (event.type === 'task_stop_settled') {
      if (taskId) unconfirmedStops.delete(taskId)
      return
    }
    const runId = registry.runOf(taskId)
    // No task's: dsh speaks of one unknown, or no longer at work.
    if (runId === null) return
    if (event.type === 'task_end') {
      clearTaskWaitPlaces(taskId)
      return captureEnd(taskId, runId, event)
    }
    if (event.type === 'task_model') {
      const assigned = typeof event.model === 'string' ? event.model.trim().slice(0, 200) : ''
      const tracked = tasks.get(taskId)
      if (assigned && tracked) tasks.set(taskId, { ...tracked, model: assigned })
      depth += 1
      try {
        registry.receive(event)
      } finally {
        depth -= 1
      }
      if (depth === 0) pushQueued()
      return
    }
    const waitKey = event.type === 'permission' && typeof event.requestId === 'string' ? `p:${event.requestId}`
      : event.type === 'task_question' && typeof event.questionId === 'string' ? `q:${event.questionId}` : null
    if (waitKey) {
      const previous = waitArrivals.get(waitKey)
      const at = previous?.at ?? (lastWaitAt = Math.max(now(), lastWaitAt + 1))
      waitArrivals.set(waitKey, { taskId, at })
      event = { ...event, requestedAt: at }
    }
    // Taken in first, its piece then, the snapshot it changed after (queued, not pushed, while it is taken in).
    depth += 1
    try {
      taskWords.receive(event)
      registry.receive(event)
      if (event.type === 'task_permission_closed' && typeof event.requestId === 'string') {
        waitArrivals.delete(`p:${event.requestId}`)
        releaseWaitPlace(`p:${event.requestId}`)
      }
      if (event.type === 'task_question_closed' && typeof event.questionId === 'string') {
        waitArrivals.delete(`q:${event.questionId}`)
        releaseWaitPlace(`q:${event.questionId}`)
      }
    } finally {
      depth -= 1
    }
    if (depth > 0) {
      afterCommit = [...afterCommit, () => pushPiece(taskId, runId, event)]
      return
    }
    pushPiece(taskId, runId, event)
    pushQueued()
  }

  function captureEnd(taskId: string, runId: string, event: Record<string, unknown>) {
    if (registry.snapshotOf(taskId)?.endedAt != null || pendingEnds.get(taskId)?.runId === runId) return
    if (event.stopUnconfirmed === true) unconfirmedStops.add(taskId)
    else unconfirmedStops.delete(taskId)
    const pending: PendingEnd = { runId, event }
    progress.drop(taskId)
    pendingEnds.set(taskId, pending)
    endRun(taskId, pending, 0)
  }

  /**
   * A run's end, kept: what it said, how it ended and `task.ended` together; then the window's snapshot and its result
   * back to the conversation. Refused by the database, nothing changed, so it is tried again later, with the same run.
   */
  function endRun(taskId: string, pending: PendingEnd, attempt: number) {
    const { runId, event } = pending
    const status = endedStatus(event.stopReason)
    try {
      change('task.ended', { taskId, runId, status }, () => {
        taskWords.receive(event, { strict: true })
        registry.receive(event)
        // The end reaches the window once it is kept, before the snapshot of the run ended.
        afterCommit = [...afterCommit, () => pushPiece(taskId, runId, event)]
      })
    } catch (err) {
      const wait = END_RETRY_MS[Math.min(attempt, END_RETRY_MS.length - 1)]
      emitDiagnosticFailure('task', err, { stage: 'waiting', identities: { taskId, taskRunId: runId }, metrics: { retryDelayMs: wait } })
      pending.timer = later(() => {
        pending.timer = undefined
        // Only the same run: one asked again, taken up, or interrupted since is not ended by this.
        if (pendingEnds.get(taskId) === pending && registry.runOf(taskId) === runId) {
          endRun(taskId, pending, attempt + 1)
        }
      }, wait)
      return
    }
    pendingEnds.delete(taskId)
    if (event.stopUnconfirmed !== true) unconfirmedStops.delete(taskId)
    notifyTurnSettled(taskId)
    if (!disposed) onEnd(taskId, status)
  }

  /** An end still to be kept is let go: its task closed, or a new run of it begun (the end was of the run before). */
  function letEndGo(taskId: string) {
    const pending = pendingEnds.get(taskId)
    if (pending?.timer !== undefined) cancel(pending.timer)
    pendingEnds.delete(taskId)
  }

  /**
   * dsh went (stopped, restarted, crashed): what tasks said is saved now; no task's session is held any more, so the
   * next message to one takes it up again in the new dsh first; those at work are interrupted. One whose end came
   * already is not: that end is still kept, on its next try.
   */
  function gone() {
    progress.clear()
    taskWords.flush()
    attached = new Set()
    unconfirmedStops.clear()
    waitPlaces = new Map()
    resolvingWaits = new Map()
    registry.interrupt(new Set(pendingEnds.keys()))
    notifyTurnSettled()
  }

  /**
   * Whether that run's result is moot: the task is at work again (asked again, taken up) or at another run. A task no
   * longer known is not: one let go among the oldest ended still has its result reported (the report holds all it
   * needs); one the user closed had its report cancelled with it.
   */
  function superseded(taskId: string, runId: string): boolean {
    let task: { status: string, runId: string }
    try {
      task = (registry.query({ op: 'get', taskId }, { taskId }) as { task: { status: string, runId: string } }).task
    } catch {
      return false
    }
    return !ENDED_STATUSES.has(task.status) || task.runId !== runId
  }

  /** The report of a task's run before, which a new run or its closing makes moot. */
  const cancelReport = (entry: StoredTask | undefined) => {
    if (entry && typeof entry.runId === 'string' && entry.runId) effects?.cancel(REPORT, reportId(entry.id, entry.runId))
  }

  return {
    resetTaskFiles: taskFiles.clear,
    resetProgress: progress.reset,
    dispose() {
      disposed = true
      taskFiles.clear()
      progress.clear()
      notifyTurnSettled()
      for (const [taskId, pending] of pendingEnds) {
        if (pending.timer !== undefined) cancel(pending.timer)
        // DSH already ended, so preserve the terminal task while the DB is open.
        if (registry.runOf(taskId) === pending.runId) endRun(taskId, pending, 0)
        letEndGo(taskId)
      }
    },
    /** The window's channels (task-ipc.ts). */
    window: {
      files: taskFiles.list,
      resolveFile: taskFiles.resolve,
      finished,
      close,
      /** Its turn stops; the task stays, to be asked again. */
      stop: async (taskId: unknown): Promise<void> => { await agent.cancelTask(taskById(taskId).id) },
      /** One-click resume for an interrupted task from the conversation card or 后台 page. */
      resume: async (taskId: unknown): Promise<{ ok: boolean, problem?: string }> => {
        if (agentInfo().mode === 'connecting') return { ok: false, problem: taskProblems().connecting }
        if (typeof taskId !== 'string' || !taskId) return { ok: false, problem: taskProblems().gone }
        const kept = storeGet(taskId)
        if (!kept) return { ok: false, problem: taskProblems().gone }
        if (isEnded(kept)) return { ok: false, problem: taskProblems().invalid }
        if (attached.has(taskId) || pendingEnds.has(taskId)) return { ok: false, problem: taskProblems().going }
        const taken = await resume(taskId, t('main.task-ipc.resume.default.prompt'))
        return taken.ok ? { ok: true } : { ok: false, problem: taken.problem }
      },
      /** Direct human follow-up or steer on a background task card with explicit sourceId provenance. */
      message: windowMessage,
    },
    /** The agent's tools (viva-tasks): its queries, and starting, stopping, messaging or triaging a task. */
    agent: {
      query: registry.query,
      workList: (cwd: string | null) => ({ now: now(), items: registry.workListEntries(cwd) }),
      resolveTaskId,
      start: agentStart,
      stop: agentStop,
      message: agentMessage,
      triage: agentTriage,
    },
    /** What dsh reports and asks of tasks. */
    dsh: {
      receive,
      /** Reserve an active MAX_RUNNING slot before resolving a waiting task's permission or question. */
      reserveWaitResume,
      /** The user's answer to a question dsh took: it joins the task that asked it. */
      answer: taskWords.answer,
      /** Before the answer goes to dsh (which closes the question as it takes it): how to keep it once taken. */
      holdQuestion: taskWords.holdQuestion,
      /** Viva quits: what tasks said is saved now. */
      flush: taskWords.flush,
      gone,
    },
    /** Results back in the conversation (task-reports.ts). */
    reports: { superseded },
    /** True while any background task is running, waiting on the user, or reserving a slot to start/resume. */
    hasActiveOrPending: () => registry.live() + places.size > 0,
  }
}
export type TaskRuntime = ReturnType<typeof createTaskRuntime>
export type TaskWindow = TaskRuntime['window']
