import { checkConversationQuote, isResourceQuote, type ConversationQuote } from '../shared/file-quote.ts'
import { t } from '../shared/i18n/translate.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readerQueries } from './history-reader.ts'
import { reviewQueries } from './history-review.ts'
import { APP_DB_PRAGMAS, transaction as inTransaction } from './app-db.ts'
import { assertId, autoTitle, normalizeMessage, normalizeMessages, normalizeTitle, type Receipt, type StoredMessage } from './history-schema.ts'
import { CONVERSATION_WINDOW_MESSAGES } from '../shared/renderer-sync.ts'
import { retainedMessagePositions, retainedMessageBoundary } from '../shared/message-order.ts'

const PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200
const SEARCH_LIMIT = 30
const SEARCH_SCAN_LIMIT = 300
const MAX_QUERY_CHARS = 100
/** Words apart in a search (「报销 模板」): each must be in the message; past this many the rest are left out. */
const MAX_QUERY_TERMS = 5
/** The trigram index needs three characters; shorter queries fall back to LIKE. */
const TRIGRAM_MIN_CHARS = 3
const SNIPPET_BEFORE = 20
const SNIPPET_AFTER = 40
const SNIPPET_TOKEN_EXTENSION = 24
/** How much of the message before and after a search hit is shown with it. */
const CONTEXT_CHARS = 60
/** Why a segment hangs off another instead of being in the timeline: a turn moved to the background, or a task started on its own (start_background_task); none, a path left behind by going back. */
const FOLD_KINDS = new Set(['task', 'side'])
const QUESTION_TIMES_LIMIT = 1000
/** Earlier segments of the timeline read back at a time, and the most at once. */
const SEGMENT_PAGE = 5
const MAX_SEGMENT_PAGE = 50
const DELETED_TOMBSTONES_LIMIT = 10_000
const TOMBSTONE_MAX_AGE_MS = 30 * 86_400_000
export const LEGACY_FEED_ARCHIVE_ID = 'legacy-feed-archive'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    title_custom INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    session_id TEXT,
    mode TEXT,
    model TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    -- The working directory the segment's dsh session ran in.
    cwd TEXT,
    -- The segment it went on from (another directory, or back to an earlier point), so the timeline reads as one.
    parent_id TEXT,
    -- The segment that took its place, which it hangs off folded after its first folded_at messages; fold_kind
    -- 'task' for a turn moved to the background, 'side' for a task started on its own (start_background_task), null for a path
    -- left behind by going back.
    folded_into TEXT,
    folded_at INTEGER,
    fold_kind TEXT,
    -- The topic the segment is part of: its parent's, or its own id; set when it is first written, never again.
    topic_id TEXT
  );
  CREATE INDEX IF NOT EXISTS conversations_order ON conversations (deleted_at, pinned, updated_at);
  CREATE INDEX IF NOT EXISTS conversations_topic ON conversations (topic_id);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    receipt TEXT,
    session_id TEXT,
    created_at INTEGER NOT NULL,
    -- The pictures pasted with a question, as JSON [{ id }] (shared/images.ts); the files are in the pictures folder.
    images TEXT,
    -- Quoted assistant reply metadata for a user message, as JSON (shared/message-quote.ts).
    quote TEXT,
    source_id TEXT,
    source_key TEXT,
    foreground_only INTEGER NOT NULL DEFAULT 0,
    UNIQUE (conversation_id, seq)
  );
  CREATE INDEX IF NOT EXISTS messages_user_order ON messages (id DESC, conversation_id, created_at) WHERE role = 'user';
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5 (
    text, content = 'messages', content_rowid = 'id', tokenize = 'trigram'
  );
  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;
  -- Host-owned admission receipts. Renderer saves cannot change delivery authority.
  CREATE TABLE IF NOT EXISTS main_selection (slot INTEGER PRIMARY KEY CHECK(slot=1), conversation_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS prompt_deliveries (source TEXT PRIMARY KEY,state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS native_session_projects (session TEXT PRIMARY KEY, scope TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS id_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  -- A background task's result the model read, as the record its conversation shows (system-design §11.5).
  -- Only the backend writes these, with the report done (report-records.ts); the window's saves never touch them.
  -- after_seq: how many of the conversation's messages were stored when it came, the place it is drawn at.
  CREATE TABLE IF NOT EXISTS report_records (
    report_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    after_seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS report_records_conversation ON report_records (conversation_id, after_seq);
  -- A conversation not stored yet (a blank topic) may already have a record, so no foreign key: they go with it.
  CREATE TRIGGER IF NOT EXISTS report_records_gone AFTER DELETE ON conversations BEGIN
    DELETE FROM report_records WHERE conversation_id = old.id;
  END;
  -- Tombstones of physically purged conversations so late crash-recovery report receipts never resurrect them.
  CREATE TABLE IF NOT EXISTS deleted_conversations (
    id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS conversations_purged AFTER DELETE ON conversations BEGIN
    INSERT OR REPLACE INTO deleted_conversations (id, deleted_at) VALUES (old.id, COALESCE(old.deleted_at, unixepoch() * 1000));
  END;
`
/**
 * A message's id is what a link or a search hit names it by. SQLite gives a new row the largest id plus one,
 * so after the last messages are cut off the next one would take an id a link still names; the ids are counted here
 * instead, never given twice.
 */
const COUNT_MESSAGE_IDS = "INSERT OR IGNORE INTO id_counters (name, value) VALUES ('messages', 0);"

/** A message as a link or a search hit names it: its segment and place, and its id when known. */
export type MessageRef = { segmentId: string, seq: number, messageId?: number }
/** Where such a message is now (history-db.ts locate). */
export type Located =
  | { status: 'found', segmentId: string, seq: number, messageId: number }
  | { status: 'missing', segmentId: string, seq: number | null }
  | { status: 'deleted', segmentId: string }

/** A row as a query selects it: its columns by name. */
type Row = Record<string, any>
type Statement = { get: (...params: any[]) => any, all: (...params: any[]) => any[], run: (...params: any[]) => { changes: number | bigint } }


/** An incremental O(1) mutation applied by the backend foreground history writer. */
export type HistoryMessageMutation =
  | { kind: 'append_user', message: StoredMessage }
  | { kind: 'upsert_assistant', message: StoredMessage, beforeKey?: string, foregroundOnly?: boolean }
  | { kind: 'remove_stream', key: string }
  | { kind: 'append_note', message: StoredMessage }
  | { kind: 'attach_receipt', receipt: Receipt, key?: string }
  | { kind: 'remove_last_assistant', key?: string }

/** A segment of the one timeline, as the app holds it: saved once it has messages. */
export interface Conversation {
  id: string
  title: string
  titleCustom: boolean
  createdAt: number
  updatedAt: number
  sessionId: string | null
  mode: string | null
  model: string | null
  cwd: string | null
  parentId: string | null
  /** The topic it is part of; null until written, when it takes its parent's (or, with none, its own id). */
  topicId: string | null
}

const toConversation = (row: Row): Conversation => ({
  id: row.id,
  title: row.title,
  titleCustom: Boolean(row.title_custom),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  sessionId: row.session_id,
  mode: row.mode,
  model: row.model,
  cwd: row.cwd ?? null,
  parentId: row.parent_id ?? null,
  topicId: row.topic_id ?? null,
})

const toSummary = (row: Row) => ({
  id: row.id, title: row.title, updatedAt: row.updated_at, model: row.model, mode: row.mode, pinned: Boolean(row.pinned),
})

/**
 * A background task's result the model read, as its conversation shows it: which report, when it came (ms), the note
 * as given (no token), and how many of the conversation's messages come before it.
 */
export interface ReportRecord { reportId: string, at: number, text: string, after: number }
const toRecord = (row: Row): ReportRecord => ({ reportId: row.report_id, at: Number(row.at), text: row.text, after: Number(row.after_seq) })

const toMessage = (row: Row): StoredMessage => ({
  role: row.role, text: row.text, receipt: row.receipt ? JSON.parse(row.receipt) : null,
  ...(row.images ? { images: JSON.parse(row.images) } : {}),
  ...(row.quote ? { quote: checkConversationQuote(JSON.parse(row.quote)) ?? undefined } : {}),
  ...(typeof row.source_id === 'string' ? { sourceId: row.source_id } : {}),
  ...(row.delivery === 'pending' ? { delivery: 'pending' as const } : row.delivery === 'not-sent' ? { delivery: 'not-sent' as const } : {}),
  ...(typeof row.source_key === 'string' ? { key: row.source_key } : {}),
})
/** A message of an earlier segment of the timeline: its id, where it is, and when it was written (ms). */
const toTimelineMessage = (row: Row) => ({ id: row.id, seq: row.seq, ...toMessage(row), at: row.created_at })

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`)
const ftsPhrase = (text: string) => `"${text.replaceAll('"', '""')}"`

/** The text around the first match, split so the view can highlight it without HTML. */
function snippetOf(text: string, query: string) {
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return { before: '', hit: '', after: text.slice(0, SNIPPET_AFTER) }
  const end = index + query.length
  const from = Math.max(0, index - SNIPPET_BEFORE)
  let to = Math.min(text.length, end + SNIPPET_AFTER)
  // Avoid presenting a clipped path as a different extension, e.g. ".js…" for ".json".
  const token = /[a-zA-Z0-9_./-]/
  if (to < text.length && token.test(text[to - 1])) {
    const limit = Math.min(text.length, to + SNIPPET_TOKEN_EXTENSION)
    while (to < limit && token.test(text[to])) to++
  }
  return {
    before: `${from > 0 ? '…' : ''}${text.slice(from, index)}`,
    hit: text.slice(index, end),
    after: `${text.slice(end, to)}${to < text.length ? '…' : ''}`,
  }
}

/** The word of a search the snippet is cut around: the first of them the text has. */
const firstTermIn = (text: string, terms: readonly string[]) => terms.find((term) => text.toLowerCase().includes(term.toLowerCase())) ?? terms[0]

/** A message next to a search hit, cut short; null when there is none. */
function contextOf(row: Row | undefined) {
  if (!row) return null
  const text = row.text.replace(/\s+/g, ' ').trim()
  return { role: row.role, text: text.length > CONTEXT_CHARS ? `${text.slice(0, CONTEXT_CHARS)}…` : text }
}

/**
 * Permanent conversation history, on the app database (src/backend/app-db.ts), or in a file of its own for a test.
 * Stores what the conversation column shows, plus which dsh session each message came from,
 * so the trace can be read back from dsh's own logs later.
 */
export function openHistoryDb({ file, db: given, now = Date.now, newId = randomUUID }: { file?: string, db?: DatabaseSync, now?: () => number, newId?: () => string }) {
  if (!given && !file) throw new Error('openHistoryDb needs a file or a database')
  if (!given) fs.mkdirSync(path.dirname(file!), { recursive: true })
  const db = given ?? new DatabaseSync(file!)
  if (!given) db.exec(APP_DB_PRAGMAS)
  db.exec(SCHEMA)
  inTransaction(db, () => {
    db.exec('DROP TABLE IF EXISTS stars')
    const names = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name))
    if (!names.has('source_key')) db.exec('ALTER TABLE messages ADD COLUMN source_key TEXT')
    if (!names.has('foreground_only')) db.exec('ALTER TABLE messages ADD COLUMN foreground_only INTEGER NOT NULL DEFAULT 0')
    if (!names.has('source_id')) db.exec('ALTER TABLE messages ADD COLUMN source_id TEXT')
    if (!names.has('quote')) db.exec('ALTER TABLE messages ADD COLUMN quote TEXT')
  })
  db.exec(COUNT_MESSAGE_IDS)
  // Prompts still in `'queued'` never began native dispatch before the previous process exited; recover them as retryable not-sent.
  db.exec("UPDATE prompt_deliveries SET state = 'not-sent' WHERE state = 'queued'")
  db.exec('CREATE INDEX IF NOT EXISTS messages_source ON messages(source_id) WHERE source_id IS NOT NULL')
  db.exec('CREATE INDEX IF NOT EXISTS messages_key ON messages(conversation_id, source_key) WHERE source_key IS NOT NULL')
  const reviewing = reviewQueries(db)
  const reading = readerQueries(db, reviewing.reviewTopic)

  /** A row is a record of what its query selects; each function below says what it returns. */
  const sql: Record<string, Statement> = {
    conversation: db.prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL'),
    anyConversation: db.prepare('SELECT title, title_custom FROM conversations WHERE id = ?'),
    upsert: db.prepare(`
      INSERT INTO conversations (id, title, created_at, updated_at, session_id, mode, model, cwd, parent_id, topic_id)
      VALUES (:id, :title, :createdAt, :updatedAt, :sessionId, :mode, :model, :cwd, :parentId, :topicId)
      ON CONFLICT (id) DO UPDATE SET title = :title, updated_at = :updatedAt,
        session_id = :sessionId, mode = :mode, model = :model, cwd = :cwd`),
    topicOf: db.prepare('SELECT topic_id FROM conversations WHERE id = ?'),
    storedMessage: db.prepare('SELECT role, text, images, quote, source_key, source_id, session_id, foreground_only FROM messages WHERE conversation_id = ? AND seq = ?'),
    dropMessage: db.prepare('DELETE FROM messages WHERE conversation_id = ? AND seq = ?'),
    messageById: db.prepare(`SELECT m.id, m.conversation_id, m.seq, c.deleted_at FROM messages m
      JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?`),
    messageAt: db.prepare(`SELECT m.id, m.conversation_id, m.seq, c.deleted_at FROM messages m
      JOIN conversations c ON c.id = m.conversation_id WHERE m.conversation_id = ? AND m.seq = ?`),
    messageLinkByKey: db.prepare(`SELECT m.id, m.seq, m.role FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.conversation_id = ? AND m.source_key = ? AND c.deleted_at IS NULL
      ORDER BY m.seq DESC LIMIT 1`),
    messageLinkBySeq: db.prepare(`SELECT m.id, m.seq, m.role FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.conversation_id = ? AND m.seq = ? AND c.deleted_at IS NULL
      LIMIT 1`),
    nearest: db.prepare('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY abs(seq - ?), seq LIMIT 1'),
    segmentRow: db.prepare('SELECT id, deleted_at FROM conversations WHERE id = ?'),
    purgedConversation: db.prepare('SELECT 1 FROM deleted_conversations WHERE id = ?'),
    position: db.prepare('SELECT created_at, rowid FROM conversations WHERE id = ?'),
    segmentsBefore: db.prepare(`SELECT * FROM conversations WHERE deleted_at IS NULL AND folded_into IS NULL AND id != 'legacy-feed-archive'
      AND (created_at < :createdAt OR (created_at = :createdAt AND rowid < :rowid))
      ORDER BY created_at DESC, rowid DESC LIMIT :limit`),
    timelineMessages: db.prepare(`SELECT id, seq, role, text, receipt, images, quote, source_key, source_id, created_at,
      (SELECT CASE WHEN p.state='queued' THEN 'pending' ELSE p.state END FROM prompt_deliveries p WHERE p.source=messages.source_id) delivery FROM messages WHERE conversation_id = ? ORDER BY seq`),
    messages: db.prepare(`SELECT role, text, receipt, images, quote, source_key, source_id, session_id,
      (SELECT CASE WHEN p.state='queued' THEN 'pending' ELSE p.state END FROM prompt_deliveries p WHERE p.source=messages.source_id) delivery FROM messages WHERE conversation_id = ? ORDER BY seq`),
    messageCount: db.prepare('SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?'),
    tailMessages: db.prepare(`SELECT role, text, receipt, images, quote, source_key, source_id, session_id,
      (SELECT CASE WHEN p.state='queued' THEN 'pending' ELSE p.state END FROM prompt_deliveries p WHERE p.source=messages.source_id) delivery FROM messages WHERE conversation_id = ? AND seq >= ? ORDER BY seq`),
    sliceMessages: db.prepare(`SELECT role, text, receipt, images, quote, source_key, source_id, session_id,
      (SELECT CASE WHEN p.state='queued' THEN 'pending' ELSE p.state END FROM prompt_deliveries p WHERE p.source=messages.source_id) delivery FROM messages WHERE conversation_id = ? AND seq >= ? AND seq < ? ORDER BY seq`),
    keysBefore: db.prepare('SELECT source_key FROM messages WHERE conversation_id = ? AND seq < ? AND source_key IS NOT NULL'),
    messageBySource: db.prepare('SELECT seq, role, text, receipt, images, quote, source_key, source_id, session_id FROM messages WHERE conversation_id = ? AND source_id = ? ORDER BY seq DESC LIMIT 1'),
    messageByKey: db.prepare('SELECT seq, role, text, receipt, images, quote, source_key, source_id, session_id FROM messages WHERE conversation_id = ? AND source_key = ? ORDER BY seq DESC LIMIT 1'),
    lastMessage: db.prepare('SELECT seq, role, text, receipt, images, quote, source_key, source_id, session_id FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1'),
    updateReceipt: db.prepare('UPDATE messages SET receipt = ? WHERE conversation_id = ? AND seq = ?'),
    updateMessageSession: db.prepare('UPDATE messages SET session_id = ? WHERE conversation_id = ? AND source_id = ?'),
    updateTitle: db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND title_custom = 0'),
    promptQueue: db.prepare(`INSERT INTO prompt_deliveries VALUES (?,'queued')
      ON CONFLICT(source) DO UPDATE SET state='queued' WHERE state='not-sent'`),
    promptReserve: db.prepare(`INSERT INTO prompt_deliveries VALUES (?,'pending')
      ON CONFLICT(source) DO UPDATE SET state='pending' WHERE state IN ('not-sent','queued')`),
    promptSettle: db.prepare(`UPDATE prompt_deliveries SET state=? WHERE source=? AND state!='sent'`),
    promptUndeliveredOne: db.prepare("SELECT 1 FROM prompt_deliveries WHERE source=? AND state!='sent'"),
    promptPendingOne: db.prepare("SELECT 1 FROM prompt_deliveries WHERE source=? AND state IN ('queued','pending')"),
    promptNotSentOne: db.prepare("SELECT 1 FROM prompt_deliveries WHERE source=? AND state='not-sent'"),
    promptState: db.prepare('SELECT state FROM prompt_deliveries WHERE source=?'),
    promptText: db.prepare("SELECT text, quote FROM messages WHERE source_id=? AND role='user' LIMIT 1"),
    shiftMessagesUp: db.prepare('UPDATE messages SET seq = -seq WHERE conversation_id = ? AND seq < 0'),
    shiftMessagesDown: db.prepare('UPDATE messages SET seq = -seq - 2 WHERE conversation_id = ? AND seq < 0'),
    shiftRecordsUp: db.prepare('UPDATE report_records SET after_seq = after_seq + 1 WHERE conversation_id = ? AND after_seq > ?'),
    shiftRecordsDown: db.prepare('UPDATE report_records SET after_seq = after_seq - 1 WHERE conversation_id = ? AND after_seq > ?'),
    shiftSidesUp: db.prepare("UPDATE conversations SET folded_at = folded_at + 1 WHERE folded_into = ? AND fold_kind = 'side' AND folded_at > ?"),
    shiftSidesDown: db.prepare("UPDATE conversations SET folded_at = folded_at - 1 WHERE folded_into = ? AND fold_kind = 'side' AND folded_at > ?"),
    records: db.prepare('SELECT report_id, after_seq, at, text FROM report_records WHERE conversation_id = ? ORDER BY after_seq, at, report_id'),
    tailRecords: db.prepare('SELECT report_id, after_seq, at, text FROM report_records WHERE conversation_id = ? AND after_seq >= ? ORDER BY after_seq, at, report_id'),
    recordTimes: db.prepare('SELECT report_id, at FROM report_records WHERE conversation_id = ?'),
    addRecord: db.prepare(`INSERT OR IGNORE INTO report_records (report_id, conversation_id, after_seq, at, text)
      VALUES (?, ?, COALESCE((SELECT MIN(seq) FROM messages WHERE conversation_id = ? AND source_id = ?),
        MIN(COALESCE(?, (SELECT COUNT(*) FROM messages WHERE conversation_id = ?)), (SELECT COUNT(*) FROM messages WHERE conversation_id = ?))), ?, ?)`),
    hasRecord: db.prepare('SELECT 1 AS held FROM report_records WHERE report_id = ?'),
    moveRecords: db.prepare('UPDATE report_records SET conversation_id = ? WHERE conversation_id = ? AND after_seq <= ?'),
    bySession: db.prepare('SELECT * FROM conversations WHERE session_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1'),
    neighbour: db.prepare('SELECT role, text FROM messages WHERE conversation_id = ? AND seq = ?'),
    trim: db.prepare('DELETE FROM messages WHERE conversation_id = ? AND seq >= ?'),
    stageMessagePositions: db.prepare('UPDATE messages SET seq = -seq - 1 WHERE conversation_id = ? AND seq >= ?'),
    moveMessagePosition: db.prepare('UPDATE messages SET seq = ? WHERE conversation_id = ? AND seq = ?'),
    moveRecordPosition: db.prepare('UPDATE report_records SET after_seq = ? WHERE report_id = ?'),
    sidePositions: db.prepare("SELECT id, folded_at FROM conversations WHERE folded_into = ? AND fold_kind = 'side'"),
    moveSidePosition: db.prepare('UPDATE conversations SET folded_at = ? WHERE id = ?'),
    update: db.prepare(`UPDATE messages SET role = ?, text = ?, receipt = ?, images = ?, quote = ?,
      source_key = COALESCE(?, source_key), source_id = COALESCE(?, source_id) WHERE conversation_id = ? AND seq = ?`),
    nextMessageId: db.prepare(`UPDATE id_counters SET value = value + 1 WHERE name = 'messages' RETURNING value`),
    insert: db.prepare(`INSERT INTO messages (id, conversation_id, seq, role, text, receipt, images, quote, session_id, created_at, source_key, source_id, foreground_only)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    limitToForeground: db.prepare('UPDATE messages SET foreground_only=1 WHERE conversation_id=? AND seq=?'),
    latest: db.prepare("SELECT id FROM conversations WHERE deleted_at IS NULL AND folded_into IS NULL AND id != 'legacy-feed-archive' ORDER BY updated_at DESC, rowid DESC LIMIT 1"),
    fold: db.prepare('UPDATE conversations SET folded_into = ?, folded_at = ?, fold_kind = ? WHERE id = ? AND deleted_at IS NULL'),
    foldsOf: db.prepare(`SELECT c.id, c.folded_at, c.fold_kind, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS total
      FROM conversations c WHERE c.folded_into = ? AND c.deleted_at IS NULL ORDER BY c.created_at, c.rowid`),
    sideTaskHost: db.prepare(`SELECT c.folded_into, c.folded_at, c.rowid AS position FROM conversations c
      JOIN conversations p ON p.id = c.folded_into WHERE c.id = ? AND c.fold_kind = 'side'
      AND c.deleted_at IS NULL AND p.deleted_at IS NULL`),
    list: db.prepare(`SELECT * FROM conversations WHERE deleted_at IS NULL
      ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ? OFFSET ?`),
    sessions: db.prepare(`SELECT session_id FROM messages WHERE conversation_id = ? AND session_id IS NOT NULL
      GROUP BY session_id ORDER BY MIN(seq)`),
    ftsHits: db.prepare(`SELECT m.conversation_id AS id, m.text FROM messages_fts
      JOIN messages m ON m.id = messages_fts.rowid JOIN conversations c ON c.id = m.conversation_id
      WHERE messages_fts MATCH ? AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, m.seq LIMIT ${SEARCH_SCAN_LIMIT}`),
    likeHits: db.prepare(`SELECT m.conversation_id AS id, m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.text LIKE ? ESCAPE '\\' AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, m.seq LIMIT ${SEARCH_SCAN_LIMIT}`),
    titleHits: db.prepare(`SELECT id, title AS text FROM conversations
      WHERE title LIKE ? ESCAPE '\\' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ${SEARCH_SCAN_LIMIT}`),
    questionTimes: db.prepare(`SELECT m.created_at FROM messages m
      CROSS JOIN conversations c ON c.id = m.conversation_id WHERE m.role = 'user' AND c.deleted_at IS NULL AND m.conversation_id != 'legacy-feed-archive'
      ORDER BY m.id DESC LIMIT ?`),
  }

  const transaction = <T>(work: () => T): T => inTransaction(db, work)

  /**
   * Skip the unchanged prefix, including when committed output repairs an earlier message. An insertion preserves
   * retained message identities and report anchors. A message keeps its id while it is finishing: same speaker,
   * its text going on from what was kept. Said again differently (a turn redone), it is another message with a new id.
   */
  function syncMessages(id: string, messages: ReturnType<typeof normalizeMessages>, sessionId: string | null | undefined, at: number,
    copy?: { from: string, count: number }) {
    const previous = sql.messages.all(id)
    let start = 0
    while (start < Math.min(previous.length, messages.length)) {
      const old = previous[start], next = messages[start]
      if (old.role !== next.role || old.text !== next.text || old.receipt !== (next.receipt ? JSON.stringify(next.receipt) : null)
        || old.images !== (next.images?.length ? JSON.stringify(next.images) : null)
        || old.quote !== (next.quote ? JSON.stringify(next.quote) : null)
        || (next.key && old.source_key !== next.key) || (next.sourceId && old.source_id !== next.sourceId)) break
      start += 1
    }
    if (messages.length > previous.length && start < previous.length) {
      const positions = retainedMessagePositions(previous, messages, (old, next) => old.role === next.role
        && (old.source_key || next.key ? old.source_key === next.key : old.text === next.text)
        && (!next.sourceId || old.source_id === next.sourceId)
        && (!old.source_id || old.text === next.text)
        && old.images === (next.images?.length ? JSON.stringify(next.images) : null)
        && old.quote === (next.quote ? JSON.stringify(next.quote) : null))
      if (positions) {
        sql.stageMessagePositions.run(id, start)
        for (let index = start; index < positions.length; index += 1) {
          sql.moveMessagePosition.run(positions[index], id, -index - 1)
        }
        for (const record of sql.records.all(id)) sql.moveRecordPosition.run(retainedMessageBoundary(record.after_seq, positions), record.report_id)
        for (const side of sql.sidePositions.all(id)) sql.moveSidePosition.run(retainedMessageBoundary(side.folded_at, positions), side.id)
      }
    }
    sql.trim.run(id, messages.length)
    for (let seq = start; seq < messages.length; seq += 1) {
      const { role, text, receipt, images, quote, key, sourceId } = messages[seq]
      const json = receipt ? JSON.stringify(receipt) : null
      const pictures = images?.length ? JSON.stringify(images) : null
      const quoteJson = quote ? JSON.stringify(quote) : null
      const kept = sql.storedMessage.get(id, seq)
      const sameMessage = kept && (!sourceId || !kept.source_id || sourceId === kept.source_id)
        && (role !== 'user' || !kept.source_id || text === kept.text && pictures === kept.images && quoteJson === kept.quote)
        && (key && kept.source_key ? kept.source_key === key : text.startsWith(kept.text))
      if (kept && kept.role === role && sameMessage) {
        sql.update.run(role, text, json, pictures, quoteJson, key ?? null, sourceId ?? null, id, seq)
        continue
      }
      if (kept) {
        sql.dropMessage.run(id, seq)
      }
      const copied = copy && seq < copy.count ? sql.storedMessage.get(copy.from, seq) : null
      const origin = copied?.role === role && copied.text === text && copied.images === pictures && copied.quote === quoteJson
        && (!sourceId || !copied.source_id || sourceId === copied.source_id) ? copied : null
      sql.insert.run(sql.nextMessageId.get().value, id, seq, role, text, json, pictures, quoteJson,
        origin ? origin.session_id : sessionId ?? null, at, key ?? origin?.source_key ?? null, sourceId ?? origin?.source_id ?? null, origin?.foreground_only ?? 0)
    }
  }

  /** A segment's topic as it is first saved: the one given, its parent's, or (with neither) its own. */
  function topicFor(id: string, conversation: Partial<Conversation>): string {
    if (conversation.topicId) return conversation.topicId
    const parent = conversation.parentId ? sql.topicOf.get(conversation.parentId) : undefined
    return parent?.topic_id ?? id
  }

  const conversationOf = (id: string) => sql.conversation.get(id)
  const hasConversation = (id: unknown): boolean => Boolean(sql.conversation.get(assertId(id)))
  const conversationMeta = (id: unknown): Conversation | null => {
    const row = sql.conversation.get(assertId(id))
    return row ? toConversation(row) : null
  }

  function get(id: unknown) {
    const row = sql.conversation.get(assertId(id))
    return row ? { conversation: toConversation(row), messages: sql.messages.all(id).map(toMessage), records: recordsOf(row.id) } : null
  }

  /** Latest `limit` messages of a segment plus total count and starting seq offset, in O(limit) time. */
  function getTail(id: unknown, limit = CONVERSATION_WINDOW_MESSAGES) {
    const cid = assertId(id)
    const row = sql.conversation.get(cid)
    if (!row) return null
    const total = Number(sql.messageCount.get(cid)?.count ?? 0)
    if (limit === 0) {
      return { conversation: toConversation(row), messages: [], offset: total, total, records: [] }
    }
    const size = Math.max(1, Math.trunc(limit) || CONVERSATION_WINDOW_MESSAGES)
    const offset = Math.max(0, total - size)
    return {
      conversation: toConversation(row),
      messages: sql.tailMessages.all(cid, offset).map(toMessage),
      offset,
      total,
      records: offset > 0 ? sql.tailRecords.all(row.id, offset).map(toRecord) : recordsOf(row.id),
    }
  }

  /** Messages in `[from, to)` by seq order, for windowed rewind responses without scanning earlier rows. */
  function sliceMessages(id: unknown, from: number, to: number): StoredMessage[] {
    const cid = assertId(id)
    const start = Math.max(0, Math.trunc(from))
    const end = Math.max(start, Math.trunc(to))
    return start < end ? sql.sliceMessages.all(cid, start, end).map(toMessage) : []
  }

  /** Stream keys already persisted before `offset`, so mid-turn replay does not re-append out-of-window streams. */
  function streamKeysBefore(id: unknown, offset: number): Set<string> {
    const cid = assertId(id)
    const limit = Math.max(0, Math.trunc(offset))
    if (limit <= 0) return new Set()
    return new Set(sql.keysBefore.all(cid, limit).map(row => String(row.source_key)))
  }

  /** The task records a conversation shows, in their places (report_records). */
  const recordsOf = (id: string): ReportRecord[] => sql.records.all(id).map(toRecord)
  const messageCount = (id: unknown): number => Number(sql.messageCount.get(assertId(id))?.count ?? 0)
  const recordTimesOf = (id: unknown): Array<{ reportId: string, at: number }> =>
    sql.recordTimes.all(assertId(id)).map((row) => ({ reportId: String(row.report_id), at: Number(row.at) }))

  /**
   * A task's record, kept once (a report is recorded once, whatever conversation): after the messages stored there
   * now. False when it is kept already.
   */
  function addRecord({ conversationId, reportId, at, text, beforeSource, after }: { conversationId: string, reportId: string, at: number, text: string, beforeSource?: string, after?: number }): boolean {
    const id = assertId(conversationId)
    const anchored = typeof after === 'number' && Number.isFinite(after) ? Math.max(0, Math.trunc(after)) : null
    return transaction(() => {
      return Number(sql.addRecord.run(reportId, id, id, beforeSource ?? null, anchored, id, id, Math.max(0, Math.trunc(at)), text).changes) > 0
    })
  }

  const withRecords = (id: string): { records?: ReportRecord[] } => {
    const records = recordsOf(id)
    return records.length ? { records } : {}
  }

  /**
   * The records of the part two paths share (going back, or back onto a folded path): with the path that goes on.
   * Those after it stay with the path folded.
   */
  const moveRecords = ({ from, to, upTo }: { from: string, to: string, upTo: number }): number =>
    Number(sql.moveRecords.run(assertId(to), assertId(from), Math.max(0, Math.trunc(upTo))).changes)

  /** Whether a report's record is kept. */
  const hasRecord = (reportId: string): boolean => Boolean(sql.hasRecord.get(reportId))

  /** The conversation (segment) a dsh session belongs to, the latest one; null when none is kept. */
  function bySession(sessionId: string): Conversation | null {
    const row = sql.bySession.get(sessionId)
    return row ? toConversation(row) : null
  }

  /** Updates a queued user message's session when a stale native session is reopened before prompt delivery. */
  function rebindMessageSession(conversationId: string, sourceId: string, sessionId: string) {
    sql.updateMessageSession.run(sessionId, assertId(conversationId), sourceId)
  }

  /** An unconfirmed native turn must not be reopened from a later cold launch. */
  function detachNativeSession(conversationId: string, expectedSessionId: string) {
    db.prepare('UPDATE conversations SET session_id = NULL WHERE id = ? AND session_id = ?')
      .run(conversationId, expectedSessionId)
  }

  /** An unsaved conversation; it reaches the database with its first message. */
  function create({ sessionId = null, mode = null, model = null, cwd = null, parentId = null, topicId = null }: Partial<Pick<Conversation, 'sessionId' | 'mode' | 'model' | 'cwd' | 'parentId' | 'topicId'>> = {}): Conversation {
    const at = now()
    return { id: newId(), title: '', titleCustom: false, createdAt: at, updatedAt: at, sessionId, mode, model, cwd, parentId, topicId }
  }

  /** The topic a stored segment is part of, or null when there is no such segment. */
  const topicOf = (id: unknown): string | null => sql.topicOf.get(assertId(id))?.topic_id ?? null

  function sourceLink(sourceId: string, segmentId = ''): string | null {
    const row = db.prepare(`SELECT m.id,m.conversation_id,m.seq FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE m.source_id=? AND c.deleted_at IS NULL ORDER BY m.conversation_id=? DESC,m.id LIMIT 1`)
      .get(sourceId, segmentId) as { id: number, conversation_id: string, seq: number } | undefined
    return row ? `viva://timeline/${row.conversation_id}/${row.seq}/${row.id}` : null
  }

  /**
   * Resolves a foreground thread message id (`stream:<key>:text` or `m<seq>`) in `conversationId` to its canonical
   * `viva://timeline/<segment>/<seq>/<id>` link, optionally restricted to a specific speaker role.
   */
  function messageLink(conversationId: string, messageId: string, role?: StoredMessage['role']): string | null {
    if (!conversationId || !messageId) return null
    let cid: string
    try { cid = assertId(conversationId) } catch { return null }
    if (cid === LEGACY_FEED_ARCHIVE_ID) return null
    const stream = /^stream:(.+):text$/.exec(messageId)
    const seq = stream ? null : /^m(\d{1,6})$/.exec(messageId)
    const row = stream
      ? sql.messageLinkByKey.get(cid, stream[1]) as { id: number, seq: number, role: string } | undefined
      : seq
        ? sql.messageLinkBySeq.get(cid, Number(seq[1])) as { id: number, seq: number, role: string } | undefined
        : undefined
    if (!row || (role && row.role !== role)) return null
    return `viva://timeline/${cid}/${row.seq}/${row.id}`
  }

  /** keepEmpty retains the identity of a conversation hosting standalone background tasks. */
  function save<C extends Partial<Conversation> & { id: string }>(conversation: C, input: unknown,
    { keepEmpty = false, copy, sourceSession = conversation.sessionId }: { keepEmpty?: boolean, sourceSession?: string | null, copy?: { from: string, count: number } } = {}): C | Conversation {
    const id = assertId(conversation.id)
    const incoming = normalizeMessages(input)
    if (incoming.length === 0 && !keepEmpty) return conversation
    const at = now()
    return transaction(() => {
      const messages = incoming
      const existing = sql.anyConversation.get(id)
      sql.upsert.run({
        id,
        title: existing?.title_custom ? existing.title : autoTitle(messages),
        createdAt: conversation.createdAt ?? at,
        updatedAt: at,
        sessionId: conversation.sessionId ?? null,
        mode: conversation.mode ?? null,
        model: conversation.model ?? null,
        cwd: conversation.cwd ?? null,
        parentId: conversation.parentId ?? null,
        // Only taken when the segment is first written: an update keeps the topic it has.
        topicId: existing ? null : topicFor(id, conversation),
      })
      syncMessages(id, messages, sourceSession, at, copy)
      return toConversation(sql.conversation.get(id) ?? { ...existing, ...conversation })
    })
  }

  /**
   * Incremental O(1) write path for the backend foreground writer: applies a small batch of message mutations in one
   * transaction without loading or diffing earlier rows in the segment.
   */
  function commit<C extends Partial<Conversation> & { id: string }>(
    conversation: C,
    ops: readonly HistoryMessageMutation[],
    { sourceSession = conversation.sessionId }: { sourceSession?: string | null } = {},
  ): C | Conversation {
    const id = assertId(conversation.id)
    if (ops.length === 0) return conversation
    const at = now()
    return transaction(() => {
      let existing = sql.anyConversation.get(id)
      const hasInsert = ops.some(op => op.kind === 'append_user' || op.kind === 'upsert_assistant' || op.kind === 'append_note')
      if (!existing && !hasInsert) return conversation
      const ensureRow = (titleCandidate?: StoredMessage) => {
        const nextTitle = existing?.title_custom ? existing.title
          : existing?.title ? existing.title
            : titleCandidate ? autoTitle([titleCandidate]) : ''
        sql.upsert.run({
          id,
          title: nextTitle,
          createdAt: conversation.createdAt ?? at,
          updatedAt: at,
          sessionId: conversation.sessionId ?? null,
          mode: conversation.mode ?? null,
          model: conversation.model ?? null,
          cwd: conversation.cwd ?? null,
          parentId: conversation.parentId ?? null,
          topicId: existing ? null : topicFor(id, conversation),
        })
        existing = { title: nextTitle, title_custom: existing?.title_custom ?? 0 }
      }
      const nextSeq = () => Number(sql.messageCount.get(id)?.count ?? 0)
      const insertAt = (seq: number, message: StoredMessage, foregroundOnly = false) => {
        const json = message.receipt ? JSON.stringify(message.receipt) : null
        const pictures = message.images?.length ? JSON.stringify(message.images) : null
        const quoteJson = message.quote ? JSON.stringify(message.quote) : null
        sql.insert.run(sql.nextMessageId.get().value, id, seq, message.role, message.text, json, pictures, quoteJson,
          sourceSession ?? null, at, message.key ?? null, message.sourceId ?? null, Number(foregroundOnly))
      }
      const deleteAt = (seq: number) => {
        sql.dropMessage.run(id, seq)
        sql.stageMessagePositions.run(id, seq + 1)
        sql.shiftMessagesDown.run(id)
        sql.shiftRecordsDown.run(id, seq)
        sql.shiftSidesDown.run(id, seq)
      }
      for (const op of ops) {
        if (op.kind === 'append_user') {
          const normalized = normalizeMessage({ ...op.message, role: 'user' })
          const prior = normalized.sourceId ? sql.messageBySource.get(id, normalized.sourceId) : undefined
          if (prior) { ensureRow(); continue }
          ensureRow(normalized)
          insertAt(nextSeq(), normalized)
          if (!existing.title_custom && !existing.title && normalized.text) {
            const title = autoTitle([normalized])
            sql.updateTitle.run(title, id)
            existing = { ...existing, title }
          }
          continue
        }
        if (op.kind === 'upsert_assistant') {
          const normalized = normalizeMessage({ ...op.message, role: 'assistant' })
          const prior = normalized.key ? sql.messageByKey.get(id, normalized.key) : undefined
          ensureRow()
          const json = normalized.receipt ? JSON.stringify(normalized.receipt) : null
          if (prior) {
            sql.update.run('assistant', normalized.text, json, null, null, normalized.key ?? null, null, id, prior.seq)
            if (op.foregroundOnly) sql.limitToForeground.run(id, prior.seq)
            continue
          }
          if (op.beforeKey) {
            const anchor = sql.messageByKey.get(id, op.beforeKey)
            if (anchor) {
              sql.stageMessagePositions.run(id, anchor.seq)
              sql.shiftMessagesUp.run(id)
              sql.shiftRecordsUp.run(id, anchor.seq)
              sql.shiftSidesUp.run(id, anchor.seq)
              insertAt(anchor.seq, normalized, op.foregroundOnly)
              continue
            }
          }
          insertAt(nextSeq(), normalized, op.foregroundOnly)
          continue
        }
        if (op.kind === 'remove_stream') {
          const prior = sql.messageByKey.get(id, op.key)
          if (prior) {
            ensureRow()
            deleteAt(prior.seq)
          }
          continue
        }
        if (op.kind === 'append_note') {
          const normalized = normalizeMessage({ ...op.message, role: 'note' })
          ensureRow()
          insertAt(nextSeq(), normalized)
          continue
        }
        if (op.kind === 'attach_receipt') {
          const receipt = normalizeMessage({ role: 'note', text: '', receipt: op.receipt }).receipt
          const target = op.key ? sql.messageByKey.get(id, op.key) : sql.lastMessage.get(id)
          if (!target || target.role !== 'assistant' || !receipt) continue
          if (target.text === '') continue
          ensureRow()
          sql.updateReceipt.run(JSON.stringify(receipt), id, target.seq)
          continue
        }
        if (op.kind === 'remove_last_assistant') {
          const target = op.key ? sql.messageByKey.get(id, op.key) : sql.lastMessage.get(id)
          if (target && target.role === 'assistant' && (!op.key || target.source_key === op.key)) {
            ensureRow()
            deleteAt(target.seq)
          }
        }
      }
      const row = sql.conversation.get(id)
      return row ? toConversation(row) : conversation
    })
  }

  function latest() {
    const row = sql.latest.get()
    return row ? get(row.id) : null
  }

  const mainSelection = db.prepare('SELECT conversation_id AS id FROM main_selection WHERE slot=1')
  const selectMain = db.prepare('INSERT OR REPLACE INTO main_selection VALUES (1, ?)')
  function rememberMain(next: Conversation) {
    transaction(() => {
      if (!sql.conversation.get(next.id)) save(next, [], { keepEmpty: true })
      selectMain.run(next.id)
    })
  }
  function latestConversation(): Conversation | null {
    const row = mainSelection.get() ?? sql.latest.get()
    const found = row ? sql.conversation.get(row.id) : null
    return found ? toConversation(found) : null
  }

  function list({ offset = 0, limit = PAGE_SIZE } = {}) {
    const size = Math.min(Math.max(1, Math.trunc(limit) || PAGE_SIZE), MAX_PAGE_SIZE)
    const rows = sql.list.all(size + 1, Math.max(0, Math.trunc(offset) || 0))
    return { items: rows.slice(0, size).map(toSummary), hasMore: rows.length > size }
  }

  /** One result per conversation, newest first, with a snippet around the first hit. */
  function search(input: unknown) {
    const query = typeof input === 'string' ? input.trim().slice(0, MAX_QUERY_CHARS) : ''
    if (!query) return []
    const like = `%${escapeLike(query)}%`
    const messageHits = [...query].length >= TRIGRAM_MIN_CHARS ? sql.ftsHits.all(ftsPhrase(query)) : sql.likeHits.all(like)
    const firstHit = new Map<string, string>()
    for (const hit of [...messageHits, ...sql.titleHits.all(like)]) {
      if (!firstHit.has(hit.id)) firstHit.set(hit.id, hit.text)
    }
    return [...firstHit.entries()]
      .map(([id, text]) => {
        const row = sql.conversation.get(id)
        return row && { ...toSummary(row), snippet: snippetOf(text, query) }
      })
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, SEARCH_LIMIT)
  }

  /**
   * The segments of the timeline right before `id`, oldest first, each with its messages and when they were
   * written; `hasMore` when there are earlier ones still. Deleted segments are left out.
   */
  function segmentsBefore(id: unknown, { limit = SEGMENT_PAGE }: { limit?: number } = {}) {
    // A segment not yet written (it reaches the database with its first message) comes after all that are.
    const position = sql.position.get(assertId(id)) ?? { created_at: Number.MAX_SAFE_INTEGER, rowid: Number.MAX_SAFE_INTEGER }
    const size = Math.min(Math.max(1, Math.trunc(limit) || SEGMENT_PAGE), MAX_SEGMENT_PAGE)
    const rows = sql.segmentsBefore.all({ createdAt: position.created_at, rowid: position.rowid, limit: size + 1 })
    const segments = rows.slice(0, size).reverse().map((row) => ({
      id: row.id,
      cwd: row.cwd ?? null,
      parentId: row.parent_id ?? null,
      createdAt: row.created_at,
      messages: sql.timelineMessages.all(row.id).map(toTimelineMessage),
      // Its task records (report_records), when it has any.
      ...withRecords(row.id),
    }))
    return { segments, hasMore: rows.length > size }
  }

  /**
   * Messages that have every one of several words (「报销 模板」): the words of three characters or more through the
   * trigram index, the shorter ones by LIKE, in one query.
   */
  function allTermsHits(terms: readonly string[], { since, until, includeArchive = true }: { since: number, until: number, includeArchive?: boolean }) {
    const long = terms.filter((term) => [...term].length >= TRIGRAM_MIN_CHARS)
    const short = terms.filter((term) => [...term].length < TRIGRAM_MIN_CHARS)
    const likes = short.map(() => `m.text LIKE ? ESCAPE '\\'`)
    const archiveClause = includeArchive ? '' : `AND c.id != '${LEGACY_FEED_ARCHIVE_ID}'`
    const from = long.length
      ? `messages_fts JOIN messages m ON m.id = messages_fts.rowid JOIN conversations c ON c.id = m.conversation_id WHERE messages_fts MATCH ?`
      : `messages m JOIN conversations c ON c.id = m.conversation_id WHERE 1`
    const params = [...(long.length ? [long.map(ftsPhrase).join(' AND ')] : []), ...short.map((term) => `%${escapeLike(term)}%`), since, until]
    return db.prepare(`SELECT m.id AS message_id, m.conversation_id AS segment_id, m.seq, m.role, m.text, m.created_at, c.cwd FROM ${from}
      ${likes.map((like) => `AND ${like}`).join(' ')} AND c.deleted_at IS NULL AND c.folded_into IS NULL ${archiveClause}
      AND m.created_at >= ? AND m.created_at < ?
      ORDER BY m.created_at DESC, m.id DESC LIMIT ${SEARCH_LIMIT}`).all(...params) as Row[]
  }

  /**
   * Messages of the whole timeline that contain `input` (or, its words apart, every one of them), newest first,
   * with where each is, its directory, and the messages right before and after it in its segment; `since` and
   * `until` (ms), only those written from the one and before the other.
   */
  function searchMessages(input: unknown, { since = 0, until = Number.MAX_SAFE_INTEGER, includeArchive = true }: { since?: number, until?: number, includeArchive?: boolean } = {}) {
    const query = typeof input === 'string' ? input.trim().slice(0, MAX_QUERY_CHARS) : ''
    if (!query) return []
    const terms = [...new Set(query.split(/\s+/).filter(Boolean))].slice(0, MAX_QUERY_TERMS)
    // One word goes the same way: through the trigram index when it is long enough, else by LIKE.
    const rows = allTermsHits(terms.length === 1 ? [query] : terms, { since, until, includeArchive })
    return rows.map((row) => ({
      messageId: row.message_id, segmentId: row.segment_id, seq: row.seq, role: row.role, at: row.created_at, cwd: row.cwd ?? null, snippet: snippetOf(row.text, firstTermIn(row.text, terms)),
      before: contextOf(sql.neighbour.get(row.segment_id, row.seq - 1)),
      after: contextOf(sql.neighbour.get(row.segment_id, row.seq + 1)),
    }))
  }

  /**
   * Where a message named by a link or a search hit is now, read straight from the history (no paging):
   * - 'found': it is there (by its id when the reference has one, else by its place);
   * - 'missing': its segment is there but it is not (cut off, or said again differently): `seq` is the nearest
   *   message left, or null when the segment has none;
   * - 'deleted': its segment was deleted.
   */
  function locate(ref: MessageRef): Located {
    const segmentId = assertId(ref.segmentId)
    const byId = ref.messageId === undefined ? undefined : sql.messageById.get(ref.messageId)
    const row = byId && byId.conversation_id === segmentId ? byId
      : ref.messageId === undefined ? sql.messageAt.get(segmentId, ref.seq) : undefined
    if (row) return row.deleted_at ? { status: 'deleted', segmentId } : { status: 'found', segmentId, seq: row.seq, messageId: row.id }
    const segment = sql.segmentRow.get(segmentId)
    if (!segment || segment.deleted_at) return { status: 'deleted', segmentId }
    return { status: 'missing', segmentId, seq: sql.nearest.get(segmentId, ref.seq)?.seq ?? null }
  }

  function changeOne(statement: Pick<Statement, 'run'>, ...params: unknown[]) {
    if (statement.run(...params).changes === 0) throw new Error(t("main.history-db.conversation.not.found"))
  }

  /**
   * The user went back to an earlier point of `id` and on from there in `into`: `id` leaves the timeline and
   * hangs, folded, off `into` after its first `at` messages (the ones both have).
   */
  const fold = (id: unknown, { into, at, kind = null as string | null }: { into: unknown, at: number, kind?: string | null }) => changeOne(sql.fold, assertId(into), Math.max(0, Math.trunc(at) || 0), kind !== null && FOLD_KINDS.has(kind) ? kind : null, assertId(id))
  /** A segment's messages with where each is and when it was written (ms). */
  const timelineOf = (id: unknown) => sql.timelineMessages.all(assertId(id)).map(toTimelineMessage)

  /** `id` is back in the timeline (the user switched back to it). */
  const unfold = (id: unknown) => changeOne(sql.fold, null, null, null, assertId(id))

  /**
   * The paths folded off `id`: where each hangs (after that many of `id`'s messages), how many it folds, and
   * whether it is a path left behind ('path') or a turn moved to the background ('task').
   */
  const foldsOf = (id: unknown) => sql.foldsOf.all(assertId(id))
    // A task started on its own (start_background_task) has its card in the conversation, not a line where it folds.
    .filter((row) => row.fold_kind !== 'side')
    .map((row) => ({ id: row.id, at: row.folded_at, count: Math.max(0, row.total - row.folded_at), kind: row.fold_kind ?? 'path' }))

  /** A retained task's (start_background_task) original card position; deleted parents/segments must not resurrect a card. */
  function sideTaskHost(id: unknown): { conversationId: string, at: number, order: number } | null {
    const row = sql.sideTaskHost.get(assertId(id))
    if (!row || typeof row.folded_into !== 'string' || typeof row.folded_at !== 'number'
      || !Number.isSafeInteger(row.folded_at) || row.folded_at < 0 || typeof row.position !== 'number') return null
    return { conversationId: row.folded_into, at: row.folded_at, order: row.position }
  }

  const rename = (id: unknown, title: unknown) => changeOne(
    db.prepare('UPDATE conversations SET title = ?, title_custom = 1 WHERE id = ? AND deleted_at IS NULL'), normalizeTitle(title), assertId(id))
  const setPinned = (id: unknown, pinned: boolean) => changeOne(
    db.prepare('UPDATE conversations SET pinned = ? WHERE id = ? AND deleted_at IS NULL'), pinned ? 1 : 0, assertId(id))
  const softDelete = (id: unknown) => changeOne(
    db.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL'), now(), assertId(id))
  const restore = (id: unknown) => changeOne(
    db.prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL'), assertId(id))

  /** Preserves retired feed_items into a dedicated local UI-only historical topic searchable and readable in 回顾. */
  function archiveLegacyFeed(items: ReadonlyArray<{ key: string, title: string, sourceLabel: string, originRef?: string | null, body: string, at: number }>): string | null {
    if (!items.length) return null
    return transaction(() => {
      const id = LEGACY_FEED_ARCHIVE_ID
      const existing = sql.anyConversation.get(id)
      const knownKeys = new Set(
        (db.prepare('SELECT source_key FROM messages WHERE conversation_id = ? AND source_key IS NOT NULL').all(id) as Array<{ source_key: string }>)
          .map((row) => row.source_key),
      )
      const fresh = items.filter((item) => !knownKeys.has(item.key))
      if (!fresh.length) return id
      const times = fresh.map((item) => (Number.isFinite(item.at) && item.at > 0 ? Math.trunc(item.at) : now()))
      const minAt = Math.min(...times)
      const maxAt = Math.max(...times)
      const title = t('main.legacy-feed.archive.title')
      sql.upsert.run({
        id,
        title,
        createdAt: minAt,
        updatedAt: maxAt,
        sessionId: null,
        mode: null,
        model: null,
        cwd: null,
        parentId: null,
        topicId: existing ? null : id,
      })
      db.prepare('UPDATE conversations SET title = ?, title_custom = 1, updated_at = MAX(updated_at, ?) WHERE id = ?').run(title, maxAt, id)
      let seq = Number(sql.messageCount.get(id)?.count ?? 0)
      fresh.forEach((item, index) => {
        const createdAt = times[index]!
        const refSuffix = item.originRef ? `（${item.originRef}）` : ''
        const head = `【${item.sourceLabel}】${item.title}${refSuffix}`
        sql.insert.run(sql.nextMessageId.get().value, id, seq++, 'user', head, null, null, null, null, createdAt, null, null, 1)
        sql.insert.run(sql.nextMessageId.get().value, id, seq++, 'assistant', item.body || '（没有文字）', null, null, null, null, createdAt, item.key, null, 1)
      })
      return id
    })
  }

  /** Removes conversations deleted at least `olderThanMs` ago, messages and index entries included. */
  function purgeDeleted({ olderThanMs, retainIds, pruneTombstones = true }: {
    olderThanMs: number
    retainIds?: Iterable<string>
    pruneTombstones?: boolean
  }) {
    const at = now()
    const changes = db.prepare('DELETE FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ?').run(at - olderThanMs).changes
    if (pruneTombstones) {
      const protectedIds = retainIds ? [...retainIds].filter((value) => typeof value === 'string' && value.length > 0) : []
      db.prepare(`DELETE FROM deleted_conversations
        WHERE deleted_at <= ?
          AND rowid NOT IN (SELECT rowid FROM deleted_conversations ORDER BY deleted_at DESC, rowid DESC LIMIT ?)
          AND id NOT IN (SELECT value FROM json_each(?))`).run(
        at - TOMBSTONE_MAX_AGE_MS,
        DELETED_TOMBSTONES_LIMIT,
        JSON.stringify(protectedIds),
      )
    }
    return changes
  }

  const sessionIds = (id: unknown): string[] => sql.sessions.all(assertId(id)).map((row) => row.session_id)

  /** When the user asked their latest questions (ms), newest first; feeds the habit analysis. @returns {number[]} */
  const questionTimes = (limit = QUESTION_TIMES_LIMIT) => sql.questionTimes
    .all(Math.min(Math.max(1, Math.trunc(limit) || 1), QUESTION_TIMES_LIMIT))
    .map((row) => Number(row.created_at))

  function queuePromptDelivery(sources: readonly string[]) {
    return transaction(() => sources.reduce((count, source) => count + Number(sql.promptQueue.run(source).changes), 0))
  }
  function reservePromptDelivery(sources: readonly string[]) {
    return transaction(() => sources.reduce((count, source) => count + Number(sql.promptReserve.run(source).changes), 0))
  }
  function settlePromptDelivery(sources: readonly string[], delivered: boolean) {
    return transaction(() => sources.reduce((count, source) => count + Number(sql.promptSettle.run(delivered ? 'sent' : 'not-sent', source).changes), 0))
  }
  const promptDeliverable = (source?: string | null) => !source || !sql.promptUndeliveredOne.get(source)
  const promptPending = (sources: readonly string[]) => sources.some(source => Boolean(sql.promptPendingOne.get(source)))
  const promptUndelivered = (sources: readonly string[]) => sources.filter(source => Boolean(sql.promptNotSentOne.get(source)))
  const promptDelivery = (source: string): 'pending' | 'not-sent' | 'sent' | undefined => {
    const state = (sql.promptState.get(source) as { state: 'queued' | 'pending' | 'not-sent' | 'sent' } | undefined)?.state
    return state === 'queued' ? 'pending' : state
  }
  function matchesPromptText(sources: readonly string[], text: string, quote?: ConversationQuote) {
    if (!sources.length || new Set(sources).size !== sources.length) return false
    const rows = sources.map(source => sql.promptText.get(source))
    for (const row of rows) {
      const original = row?.quote ? checkConversationQuote(JSON.parse(String(row.quote))) : undefined
      if (original === null) return false
      if ((isResourceQuote(original) || isResourceQuote(quote)) && (sources.length !== 1 || JSON.stringify(original) !== JSON.stringify(checkConversationQuote(quote)))) return false
    }
    const originals = rows.map(row => row?.text)
    return originals.every(original => typeof original === 'string') && originals.join('\n\n') === text
  }

  return {
    queuePromptDelivery, reservePromptDelivery, settlePromptDelivery, promptDeliverable, promptPending, promptUndelivered, promptDelivery, matchesPromptText,
    addRecord, hasRecord, moveRecords, recordsOf, recordTimesOf, messageCount, hasConversation, conversationMeta, archiveLegacyFeed, bySession, detachNativeSession, rebindMessageSession,
    hasAnyConversation: (id: unknown) => {
      const cid = assertId(id)
      return Boolean(sql.segmentRow.get(cid) || sql.purgedConversation.get(cid))
    },
    nativeProject(session: string) {
      const scope = db.prepare('SELECT scope FROM native_session_projects WHERE session=?').get(session)?.scope
      return typeof scope === 'string' ? scope : undefined
    },
    recordNativeProject(session: string, scope: string) {
      if (scope !== 'unknown') db.prepare('INSERT OR IGNORE INTO native_session_projects VALUES (?,?)').run(session, scope)
    },
    create, save, commit, get, getTail, sliceMessages, streamKeysBefore, workspaceOf: (id: string) => {
      const row = conversationOf(id)
      return row ? { cwd: row.cwd, sessionId: row.session_id } : null
    }, latest, latestConversation, rememberMain, list, search, rename, setPinned, softDelete, restore, purgeDeleted, sessionIds, topicOf, locate, sourceLink, messageLink,
    questionTimes, segmentsBefore, searchMessages, timelineOf, fold, unfold, foldsOf, sideTaskHost, ...reviewing, ...reading,
    // The app database is the backend's to close.
    close: () => { if (!given) db.close() },
  }
}
