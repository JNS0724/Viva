import { onLocaleChange } from '../shared/i18n/locale.ts'
import { t } from '../shared/i18n/translate.ts'
import fs from 'node:fs/promises'
import { readSessionTrace, type ReadNativeTrace } from './dsh-log.ts'
import { exportFileName, toMarkdown } from './history-export.ts'
import type { Conversation, openHistoryDb } from './history-db.ts'
import { assertId } from './history-schema.ts'
import { CARRY_TURNS, carriedRecords, type HistoryCarry } from './history-carry.ts'
import { ResumeError } from './resume-failure.ts'
import { handlerOf, type IpcRegistry } from '../shared/ipc-contract.ts'
import type { openTraceDb } from '../../plugins/trace/lib/store.ts'
import { CONVERSATION_WINDOW_MESSAGES } from '../shared/renderer-sync.ts'

/** How long "已删除 · 撤销" stays up; the conversation is purged for good after that. */
export const UNDO_WINDOW_MS = 8000
const PURGE_SLACK_MS = 1000
const MAX_QUERY_CHARS = 200

type HistoryDb = ReturnType<typeof openHistoryDb>
/** The agent as it started on a session (acp-bridge.ts): the session, where it runs, whether dsh had it still. */
export type StartedAgent = Omit<Partial<import('../shared/agent-info.ts').AgentInfo>, 'cwd'> & { sessionId: string | null, cwd?: string | null, resumed?: boolean }
type SwitchAgent = (sessionId: string | null, cwd?: string | null, options?: { exactly?: boolean }) => Promise<StartedAgent>
type SelectSession = <T>(work: (ops: { switchAgent: SwitchAgent, select: (conversation: Conversation) => void }) => Promise<T>) => Promise<T>

const summaryOf = (conversation: Pick<Conversation, 'id' | 'title' | 'updatedAt'>) => ({ id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt })
/** With what it goes on from and when it began: the window draws where its topic starts (renderer/topics.js). */
const viewOf = (found: ReturnType<HistoryDb['getTail']>) => (found
  ? { ...summaryOf(found.conversation), parentId: found.conversation.parentId, createdAt: found.conversation.createdAt, messages: found.messages, offset: found.offset, total: found.total, records: found.records }
  : null)
let BUSY = t("main.history-ipc.wait.for.this.turn.to.finish.before")
let GONE = t("main.history-ipc.cannot.resume.that.topic.the.assistant.no")

function assertQuery(value: unknown) {
  if (typeof value !== 'string' || value.length > MAX_QUERY_CHARS) throw new Error('invalid search query')
  return value
}

/**
 * IPC for the history panel. The main process owns "the conversation on screen" and the agent;
 * they are reached through the callbacks so this module stays testable without Electron.
 */
export function registerHistoryIpc(ipcMain: Pick<IpcRegistry, 'handle'>, deps: {
  db: HistoryDb,
  dshHome: string,
  traceDb?: () => ReturnType<typeof openTraceDb> | null,
  readNativeTrace?: ReadNativeTrace,
  current: () => Conversation, setCurrent?: (conversation: Conversation) => void,
  agentInfo: () => { mode: string | null, model: string | null },
  selectSession: SelectSession,
  chooseExportPath: (defaultName: string) => Promise<string | null>,
  schedule?: (fn: () => void, ms: number) => void,
  isBusy?: () => boolean,
  /** Whether a directory is there; the one the agent is in now. */
  folderExists?: (dir: string) => boolean,
  workDir?: () => string | null,
  /** Records to go with the first question of a conversation (main.ts agent:prompt). */
  carryNext?: (conversationId: string, text: string) => void,
  staleSession?: (id: string | null) => boolean | Promise<boolean>,
  filteredCarry?: (conversationId: string, userOnly?: boolean, targetCwd?: string) => Promise<HistoryCarry>,
  publishCarry?: (target: Conversation, carry: HistoryCarry) => Promise<boolean>,
  recordSession?: (id: string | null) => void | Promise<void>,
  deleteHistory?: (id: string) => Promise<void>,
  retainTombstones?: () => Iterable<string>,
}) {
  const { db, dshHome, traceDb, current, agentInfo, chooseExportPath } = deps
  const selectSession = deps.selectSession
  const folderExists = deps.folderExists ?? (() => true)
  const workDir = deps.workDir ?? (() => null)
  const carryNext = deps.carryNext ?? (() => {})
  const isBusy = deps.isBusy ?? (() => false)
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref?.())
  const handle = handlerOf(ipcMain)

  /**
   * The conversation on screen (trailing `CONVERSATION_WINDOW_MESSAGES` window, matching `view/thread.ts` `THREAD_MAX`
   * and `test/smoke/smoke-perf.ts` `BUDGET.drawn` — earlier messages in the segment are read in 回顾 via `.thread-rest`
   * and `history:read`), with the paths folded off it where the user went back (rewind-ipc.ts).
   */
  handle('history:load', () => {
    const view = viewOf(db.getTail(current().id, CONVERSATION_WINDOW_MESSAGES))
    return view && { ...view, folds: db.foldsOf(view.id) }
  })

  handle('history:list', (offset = 0) => db.list({ offset: Number(offset) || 0 }))
  handle('history:search', (query) => db.search(assertQuery(query)))
  /** The one timeline: the segments before `id` (the window scrolls up into them), and search across all of it. */
  handle('history:segments-before', (id, limit) => db.segmentsBefore(assertId(id), { limit: Number(limit) || undefined }))
  handle('history:search-messages', (query) => db.searchMessages(assertQuery(query)))
  /**
   * 回顾: the topics, the one last talked in first, a page after the topic named last; a part of a topic's or a
   * segment's messages to read (history-reader.ts); the stars, putting one on saying whether it changed anything.
   * Reading never touches the agent: it stays on the conversation it is on, in its directory.
   */
  handle('history:review', (after, filter) => db.review({ after: after ?? null, filter: filter ?? 'all' }))
  handle('history:read', (key, request) => db.read(key, request ?? {}))
  /** A link, search hit or star: where the message is now, and where 回顾 reads it (history-db.ts locate). */
  handle('history:locate', (ref) => {
    const located = db.locate(ref)
    const reader = located.status === 'deleted' ? null : db.readerOf(located.segmentId)
    return reader ? { ...located, reader } : { status: 'deleted' as const, segmentId: located.segmentId, reader: null }
  })
  handle('history:star', (id, seq, starred) => db.setStar(id, seq, starred === true))
  handle('history:stars-in', (ids) => db.starsIn(ids))
  handle('history:starred', () => db.starredMessages())

  /**
   * Before 继续这个话题: the directory it goes on in, whether that is still there, and whether it is the one the
   * agent is in now (the window says so before switching, and asks for another when it is gone).
   */
  handle('history:resume-check', (id) => {
    const found = db.get(assertId(id))
    if (!found) throw new Error(t("main.history-ipc.conversation.not.found.it.may.have.been"))
    const { cwd } = found.conversation
    return { cwd, exists: Boolean(cwd && folderExists(cwd)), same: Boolean(cwd && cwd === workDir()) }
  })

  /**
   * 继续这个话题, and 撤销 a new topic: the agent takes up that segment's own session again, in its own directory,
   * and what is said from now on goes in a new segment at the end of the timeline that goes on from it. When it
   * cannot (resume-failure.ts) the agent stays where it was and the window is told why: `info`, where it is now.
   */
  handle('history:resume-topic', async (id) => {
    if (isBusy()) throw new Error(BUSY)
    const found = db.get(assertId(id))
    if (!found) throw new Error(t("main.history-ipc.conversation.not.found.it.may.have.been"))
    const { sessionId, cwd } = found.conversation
    if (!sessionId) return { ok: false as const, reason: 'gone' as const, message: GONE, cwd, info: null }
    try {
      return await selectSession(async ({ switchAgent, select }) => {
        const stale = await deps.staleSession?.(sessionId) ?? false
        const carried = stale ? await deps.filteredCarry?.(found.conversation.id, true) : null
        const started = await switchAgent(stale ? null : sessionId, cwd, { exactly: true })
        const { mode, model } = agentInfo()
        const topicId = found.conversation.topicId ?? found.conversation.id
        const next = db.create({ sessionId: started.sessionId, mode, model, cwd: started.cwd ?? cwd, parentId: found.conversation.id, topicId })
        select(next)
        if (stale) await deps.recordSession?.(started.sessionId)
        if (carried?.turns) {
          await deps.publishCarry?.(next, carried)
        }
        return { ok: true as const, info: { ...started, remembersHistory: !stale, conversationId: next.id, topicId }, parentId: found.conversation.id }
      })
    } catch (err) {
      if (!(err instanceof ResumeError)) throw err
      return { ok: false as const, reason: err.reason, message: err.message, cwd, info: err.info && { ...err.info, remembersHistory: Boolean(err.info.resumed) } }
    }
  })

  /**
   * The topic's own session gone (or its directory): it goes on in a new session in `dir`, its latest turns carried
   * with the first question as records to refer to (history-carry.ts); the new segment goes on from it.
   */
  handle('history:continue-from-records', async (id, dir) => {
    if (isBusy()) throw new Error(BUSY)
    const found = db.get(assertId(id))
    if (!found) throw new Error(t("main.history-ipc.conversation.not.found.it.may.have.been"))
    if (found.conversation.id === 'legacy-feed-archive') throw new Error(GONE)
    if (typeof dir !== 'string' || !folderExists(dir)) throw new Error(t("workspace.missing.choose"))
    const topicId = db.topicOf(found.conversation.id)
    const part = topicId ? db.read(`t:${topicId}`, { from: Number.MAX_SAFE_INTEGER, count: CARRY_TURNS * 2 }) : null
    const filtered = await deps.filteredCarry?.(found.conversation.id, false, dir)
    const carried = filtered ?? carriedRecords(part?.messages ?? found.messages)
    return selectSession(async ({ switchAgent, select }) => {
      const started = await switchAgent(null, dir)
      const { mode, model } = agentInfo()
      const next = db.create({ sessionId: started.sessionId, mode, model, cwd: started.cwd ?? dir, parentId: found.conversation.id, topicId: topicId ?? found.conversation.id })
      select(next)
      await deps.recordSession?.(started.sessionId)
      let turns = carried.turns
      if (turns && filtered) {
        if (!await deps.publishCarry?.(next, filtered)) turns = 0
      } else if (turns) carryNext(next.id, carried.text)
      return { info: { ...started, remembersHistory: false, conversationId: next.id, topicId: next.topicId ?? next.id }, parentId: found.conversation.id,
        turns }
    })
  })

  handle('history:trace', (id, until) => {
    const sessions = db.sessionIds(assertId(id))
    const read = async (visible: readonly string[]) => {
      const result = await readSessionTrace({ dshHome, traceDb: traceDb?.() ?? null, sessionIds: visible,
        until: typeof until === 'number' && Number.isFinite(until) ? until : Date.now() })
      return { ...result, missing: result.missing + sessions.length - visible.length }
    }
    return deps.readNativeTrace ? deps.readNativeTrace(sessions, read) : read(sessions)
  })

  handle('history:model-request', (conversationId, sessionId, turn, step) => {
    const owner = assertId(conversationId)
    const session = assertId(sessionId)
    if (!db.sessionIds(owner).includes(session) || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 1 || step < 1) return null
    const read = (visible: readonly string[]) => {
      if (!visible.includes(session)) return null
      const store = traceDb?.()
      if (!store) return null
      return store.callOfBounded ? store.callOfBounded(session, turn, step) : store.callOf(session, turn, step)
    }
    return deps.readNativeTrace ? deps.readNativeTrace([session], read) : read([session])
  })

  handle('history:rename', (id, title) => db.rename(id, title))
  handle('history:pin', (id, pinned) => db.setPinned(id, pinned === true))
  handle('history:delete', (id) => {
    const purge = () => {
      schedule(
        () => db.purgeDeleted({ olderThanMs: UNDO_WINDOW_MS, retainIds: deps.retainTombstones?.() }),
        UNDO_WINDOW_MS + PURGE_SLACK_MS,
      )
    }
    if (deps.deleteHistory) return deps.deleteHistory(assertId(id)).then(purge)
    db.softDelete(id)
    purge()
  })
  handle('history:restore', (id) => db.restore(id))

  handle('history:export', async (id) => {
    const conversationId = assertId(id)
    const found = db.get(conversationId)
    if (!found) throw new Error(t("main.history-ipc.conversation.not.found.it.may.have.been"))
    const file = await chooseExportPath(exportFileName(found.conversation.title))
    if (!file) return { saved: false }
    const current = db.get(conversationId)
    if (!current) throw new Error(t("main.history-ipc.conversation.not.found.it.may.have.been"))
    await fs.writeFile(file, toMarkdown(current.conversation, current.messages), 'utf8')
    return { saved: true, file }
  })
}

onLocaleChange(() => {
  BUSY = t("main.history-ipc.wait.for.this.turn.to.finish.before")
  GONE = t("main.history-ipc.cannot.resume.that.topic.the.assistant.no")
})
