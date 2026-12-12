import { t } from '../shared/i18n/translate.ts'
import fs from 'node:fs/promises'
import { readSessionTrace, type ReadNativeTrace } from './dsh-log.ts'
import { exportFileName, toMarkdown } from './history-export.ts'
import type { Conversation, openHistoryDb } from './history-db.ts'
import { assertId } from './history-schema.ts'
import { handlerOf, type IpcRegistry } from '../shared/ipc-contract.ts'
import type { openTraceDb } from '../../plugins/trace/lib/store.ts'
import { CONVERSATION_WINDOW_MESSAGES } from '../shared/renderer-sync.ts'

/** How long "已删除 · 撤销" stays up; the conversation is purged for good after that. */
export const UNDO_WINDOW_MS = 8000
const PURGE_SLACK_MS = 1000
const MAX_QUERY_CHARS = 200

type HistoryDb = ReturnType<typeof openHistoryDb>
const summaryOf = (conversation: Pick<Conversation, 'id' | 'title' | 'updatedAt'>) => ({ id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt })
/** With what it goes on from and when it began: the window draws where its topic starts (renderer/topics.js). */
const viewOf = (found: ReturnType<HistoryDb['getTail']>) => (found
  ? { ...summaryOf(found.conversation), parentId: found.conversation.parentId, createdAt: found.conversation.createdAt, messages: found.messages, offset: found.offset, total: found.total, records: found.records }
  : null)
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
  current: () => Conversation,
  chooseExportPath: (defaultName: string) => Promise<string | null>,
  schedule?: (fn: () => void, ms: number) => void,
  deleteHistory?: (id: string) => Promise<void>,
  retainTombstones?: () => Iterable<string>,
}) {
  const { db, dshHome, traceDb, current, chooseExportPath } = deps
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
   * segment's messages to read (history-reader.ts).
   * Reading never touches the agent: it stays on the conversation it is on, in its directory.
   */
  handle('history:review', (after, filter) => db.review({ after: after ?? null, filter: filter ?? 'all' }))
  handle('history:read', (key, request) => db.read(key, request ?? {}))
  /** A link or search hit: where the message is now, and where 回顾 reads it (history-db.ts locate). */
  handle('history:locate', (ref) => {
    const located = db.locate(ref)
    const reader = located.status === 'deleted' ? null : db.readerOf(located.segmentId)
    return reader ? { ...located, reader } : { status: 'deleted' as const, segmentId: located.segmentId, reader: null }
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
