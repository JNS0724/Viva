import { checkConversationQuote } from '../shared/file-quote.ts'
import type { DatabaseSync } from 'node:sqlite'
import { FILES_HEADER } from '../shared/attachments.ts'
import { assertId, autoTitle } from './history-schema.ts'

/**
 * 回顾 (view/review.ts): the one timeline read back a topic at a time, the topic last talked in first, each with
 * what all of it holds (history-topics.ts says which segments are one topic); a topic's messages to read. A segment folded off another is part of its topic only when it is a background task
 * (started by the agent, or moved there before), listed under the topic on its own line; a path left behind by going back is not listed.
 */
const REVIEW_PAGE = 30
const MAX_REVIEW_PAGE = 100
export const REVIEW_FILTERS = Object.freeze(['all', 'tasks', 'files'] as const)
export type ReviewFilter = typeof REVIEW_FILTERS[number]

/** A background task of a topic, as 回顾 lists it under the topic. */
export interface ReviewTask {
  id: string
  createdAt: number
  title: string
  turns: number
  hasFiles: boolean
}

/**
 * A topic as 回顾 lists it, the same however much of the history has been read: named and dated by its first
 * segment, placed by when it was last talked in; turns over the conversation itself (its tasks count their own).
 * `segments`: the conversation's segments, oldest first; `head`, the newest, what 继续这个话题 goes on from.
 */
export interface ReviewTopic {
  id: string
  title: string
  startedAt: number
  lastAt: number
  turns: number
  hasFiles: boolean
  cwds: string[]
  segments: string[]
  head: string | null
  tasks: ReviewTask[]
}

/** Where 回顾 reads a segment: in its topic (the conversation), or on its own (a background task, a path left behind). */
export type ReaderPlace = { key: string, topicId: string | null }

type Row = Record<string, any>
type Cursor = { lastAt: number, topicId: string }

/**
 * Where a segment's own messages start. A turn moved to the background (fold_kind 'task', from earlier versions' 放到后台) keeps
 * the talk before it, shared with the conversation, in its first folded_at messages: the task is what comes after.
 */
const OWN_FROM = `(CASE WHEN c.fold_kind = 'task' THEN COALESCE(c.folded_at, 0) ELSE 0 END)`
/** The first question of a segment's own messages: a moved turn's name. */
const FIRST_QUESTION = `(SELECT q.text FROM messages q WHERE q.conversation_id = c.id AND q.role = 'user' AND q.seq >= ${OWN_FROM}
  ORDER BY q.seq LIMIT 1)`
/** The segments 回顾 lists: not deleted; the conversation, or a background task folded off it. */
const LISTED = `c.deleted_at IS NULL AND (c.folded_into IS NULL OR c.fold_kind IN ('task', 'side'))`
const HAS_FILES = `m.role = 'user' AND (m.images IS NOT NULL OR instr(m.text, :header) > 0)`
/** No cursor: from the topic last talked in. */
const NEWEST: Cursor = { lastAt: Number.MAX_SAFE_INTEGER, topicId: '￿' }

/** A moved turn is named by its own first question; anything else keeps its title (it may be one the user gave). */
const titleOf = (row: Row) => (row.fold_kind === 'task' ? autoTitle([{ role: 'user', text: row.first_question ?? '' }]) : row.title)

/** The directories a topic went through, in order, each once where it changed. */
const directoriesOf = (rows: readonly Row[]) => rows.reduce<string[]>((cwds, row) => (row.cwd && cwds.at(-1) !== row.cwd ? [...cwds, row.cwd] : cwds), [])

/** A topic from all its listed segments (oldest first). */
function topicOf(id: string, rows: readonly Row[]): ReviewTopic {
  const talk = rows.filter((row) => !row.folded_into)
  const tasks = rows.filter((row) => row.folded_into)
  const named = talk[0] ?? rows[0]
  return {
    id,
    title: titleOf(named),
    startedAt: Math.min(...rows.map((row) => row.created_at)),
    lastAt: Math.max(...rows.map((row) => row.updated_at)),
    turns: talk.reduce((sum, row) => sum + row.turns, 0),
    hasFiles: rows.some((row) => row.files > 0),
    cwds: directoriesOf(talk),
    segments: talk.map((row) => row.id),
    head: id === 'legacy-feed-archive' ? null : talk.at(-1)?.id ?? null,
    tasks: tasks.map((row) => ({ id: row.id, createdAt: row.created_at, title: titleOf(row), turns: row.turns, hasFiles: row.files > 0 })),
  }
}

export function reviewQueries(db: DatabaseSync) {
  const sql = {
    topics: db.prepare(`WITH t AS (
        SELECT c.topic_id, MAX(c.updated_at) AS last_at FROM conversations c WHERE ${LISTED} GROUP BY c.topic_id)
      SELECT t.topic_id, t.last_at FROM t
      WHERE (t.last_at < :lastAt OR (t.last_at = :lastAt AND t.topic_id < :topicId))
        AND (:filter = 'all'
          OR (:filter = 'tasks' AND EXISTS (SELECT 1 FROM conversations c WHERE c.topic_id = t.topic_id AND ${LISTED} AND c.folded_into IS NOT NULL))
          OR (:filter = 'files' AND EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m.conversation_id = c.id
            WHERE c.topic_id = t.topic_id AND ${LISTED} AND m.seq >= ${OWN_FROM} AND ${HAS_FILES})))
      ORDER BY t.last_at DESC, t.topic_id DESC LIMIT :limit`),
    place: db.prepare('SELECT topic_id, folded_into, deleted_at FROM conversations WHERE id = ?'),
    own: db.prepare(`SELECT m.id, m.seq, m.role, m.text, m.receipt, m.images, m.quote, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.conversation_id = :id AND (:whole = 1 OR m.seq >= ${OWN_FROM}) ORDER BY m.seq`),
  }

  /** The listed segments of these topics, oldest first, each with its own turns and files counted. */
  function segmentsOf(topicIds: readonly string[]): Row[] {
    if (!topicIds.length) return []
    const named = Object.fromEntries(topicIds.map((id, i) => [`t${i}`, id]))
    return db.prepare(`SELECT c.id, c.topic_id, c.created_at, c.updated_at, c.title, c.cwd, c.folded_into, c.fold_kind,
        ${FIRST_QUESTION} AS first_question,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user' AND m.seq >= ${OWN_FROM}) AS turns,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.seq >= ${OWN_FROM} AND ${HAS_FILES}) AS files
      FROM conversations c WHERE c.topic_id IN (${Object.keys(named).map((key) => `:${key}`).join(', ')}) AND ${LISTED}
      ORDER BY c.created_at, c.rowid`).all({ header: FILES_HEADER, ...named }) as Row[]
  }

  function topicsById(topicIds: readonly string[]): ReviewTopic[] {
    const rows = segmentsOf(topicIds)
    return topicIds.flatMap((id) => {
      const own = rows.filter((row) => row.topic_id === id)
      return own.length ? [topicOf(id, own)] : []
    })
  }

  /**
   * A page of topics, the one last talked in first, after the topic named by `after` (its last time and id, so
   * topics last talked in at the same moment are not skipped); `filter` keeps topics with background tasks or with
   * files, over all of each topic. `hasMore` when there are more.
   */
  function review({ after, filter = 'all', limit = REVIEW_PAGE }: { after?: Cursor | null, filter?: string, limit?: number } = {}) {
    const size = Math.min(Math.max(1, Math.trunc(limit) || REVIEW_PAGE), MAX_REVIEW_PAGE)
    const from = after ? { lastAt: after.lastAt, topicId: assertId(after.topicId) } : NEWEST
    const kept = (REVIEW_FILTERS as readonly string[]).includes(filter) ? filter : 'all'
    const page = sql.topics.all({ lastAt: from.lastAt, topicId: from.topicId, filter: kept, limit: size + 1, header: FILES_HEADER }) as Row[]
    return { topics: topicsById(page.slice(0, size).map((row) => row.topic_id)), hasMore: page.length > size }
  }

  /** One topic as 回顾 lists it, or null when nothing of it is listed (all deleted). */
  const reviewTopic = (topicId: unknown): ReviewTopic | null => topicsById([assertId(topicId)])[0] ?? null

  const toReaderMessage = (row: Row) => ({
    id: row.id, seq: row.seq, role: row.role, text: row.text, receipt: row.receipt ? JSON.parse(row.receipt) : null,
    ...(row.images ? { images: JSON.parse(row.images) } : {}), ...(row.quote ? { quote: checkConversationQuote(JSON.parse(row.quote)) ?? undefined } : {}), at: row.created_at,
  })

  /**
   * A segment's own messages, to read in 回顾, each with its id and its place (seq) as kept;
   * `whole`, a moved turn's with the talk before it too (a link may be on that part).
   */
  const segmentMessages = (id: unknown, whole = false) => (sql.own.all({ id: assertId(id), whole: whole ? 1 : 0 }) as Row[]).map(toReaderMessage)

  /** A topic to read: as listed, and the messages of its conversation, segment after segment. Null when it is gone. */
  function topicMessages(topicId: unknown) {
    const topic = reviewTopic(topicId)
    if (!topic) return null
    const messages = topic.segments.flatMap((segmentId) => segmentMessages(segmentId).map((message) => ({ ...message, segmentId })))
    return { topic, messages }
  }

  /** Where 回顾 reads a stored segment: its topic for the conversation, else the segment alone. Null when it is gone. */
  function readerOf(segmentId: unknown): ReaderPlace | null {
    const id = assertId(segmentId)
    const row = sql.place.get(id) as Row | undefined
    if (!row || row.deleted_at) return null
    return row.folded_into ? { key: `s:${id}`, topicId: row.topic_id ?? null } : { key: `t:${row.topic_id}`, topicId: row.topic_id ?? null }
  }

  return { review, reviewTopic, topicMessages, segmentMessages, readerOf }
}
