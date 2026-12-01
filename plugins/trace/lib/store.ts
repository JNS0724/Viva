import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { extractCommittedPatchFiles, type Step, type ToolStepWindow } from './steps.ts'
import {
  boundModelCallDetail,
  MAX_STORED_REQUEST_PARSE_CHARS,
  sanitizeModelRequest,
  type ModelCallDetail,
  type ModelCallSummary,
  type ModelRequest,
} from '../../../src/shared/trace.ts'

/**
 * trace.db: the steps and model requests of every turn, written by the trace plugin inside dsh and read by the app.
 * The steps contract remains compatible with version 1; version 2 adds full model requests for the detail view.
 */
export const CONTRACT_VERSION = 2
const MAX_STEPS = 100_000
const MAX_CALLS = 20_000

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS steps (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    call_id TEXT,
    name TEXT,
    args TEXT,
    text TEXT,
    status TEXT,
    result TEXT,
    PRIMARY KEY (session_id, seq)
  );
  CREATE TABLE IF NOT EXISTS step_meta (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    name TEXT NOT NULL,
    meta TEXT NOT NULL,
    PRIMARY KEY (session_id, seq DESC)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS step_meta_sessions (
    session_id TEXT PRIMARY KEY,
    from_seq INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS calls (
    session_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    step INTEGER NOT NULL,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    duration_ms INTEGER,
    request_json TEXT,
    PRIMARY KEY (session_id, turn, step)
  );
  CREATE TABLE IF NOT EXISTS request_erasure_holds (effect TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(effect,session_id));
  CREATE INDEX IF NOT EXISTS request_erasure_sessions ON request_erasure_holds(session_id);
  CREATE TABLE IF NOT EXISTS request_erasure_done (effect TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS hold_erased_request BEFORE INSERT ON calls
    WHEN EXISTS(SELECT 1 FROM request_erasure_holds WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(IGNORE); END;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

export function traceStepDigest(step: Step) {
  const payload = step.kind === 'thought' ? [step.text] : [step.callId, step.name, step.args]
  return createHash('sha256').update(JSON.stringify([step.kind, step.seq, step.at, payload])).digest('hex')
}

interface StepRow {
  session_id: string, seq: number, at: number, kind: string, call_id: string | null, name: string | null,
  args: string | null, text: string | null, status: string | null, result: string | null
}
interface CallSummaryRow {
  session_id: string, turn: number, step: number, at: number, status: ModelCallSummary['status'], provider: string, model: string,
  attempts: number, input_tokens: number | null, output_tokens: number | null, duration_ms: number | null
}
interface CallRow extends CallSummaryRow {
  request_json: string | null
}
const CALL_SUMMARY_COLUMNS = 'session_id, turn, step, at, status, provider, model, attempts, input_tokens, output_tokens, duration_ms'

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function parseStepResult(raw: string | null): { content?: unknown, error?: unknown, meta?: unknown } | null | undefined {
  const parsed = parseJson<Record<string, unknown> | null>(raw, undefined as unknown as null)
  if (!parsed || typeof parsed !== 'object') return parsed
  return parsed.error === null ? { ...parsed, error: undefined } : parsed
}

function serializeStepArgs(raw: unknown): { argsJson: string, parsedArgs: Record<string, unknown> | null } {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown> | null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { argsJson: '{}', parsedArgs: null }
      return { argsJson: raw, parsedArgs: parsed }
    } catch {
      return { argsJson: '{}', parsedArgs: null }
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { argsJson: '{}', parsedArgs: null }
  const obj = raw as Record<string, unknown>
  return { argsJson: JSON.stringify(obj), parsedArgs: obj }
}

function serializeStepResult(result: { content?: unknown, error?: unknown, meta?: unknown } | null | undefined): string {
  if (!result || typeof result !== 'object') return 'null'
  return JSON.stringify({ error: result.error ?? null, content: result.content, meta: result.meta })
}

function extractResultText(result: { content?: unknown } | null | undefined): string {
  const content = result?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .filter(Boolean)
    .join(' ')
}

function extractAbortOrErrorCode(result: { error?: unknown } | null | undefined): string {
  const err = result?.error
  if (!err || typeof err !== 'object' || Array.isArray(err)) return 'ERR'
  const rec = err as { code?: unknown, info?: unknown }
  if (typeof rec.code === 'string' && rec.code) return rec.code.slice(0, 64)
  const info = rec.info
  if (info && typeof info === 'object' && !Array.isArray(info) && typeof (info as { code?: unknown }).code === 'string') {
    const code = (info as { code: string }).code
    if (code) return code.slice(0, 64)
  }
  return 'ERR'
}

export function callArgStateMeta(name: string, args: Record<string, unknown> | null): string {
  if (!args) return ''
  if (name === 'write' || name === 'edit') {
    const fp = typeof args.file_path === 'string' ? args.file_path : ''
    return fp && fp.length <= 1024 ? JSON.stringify({ file_path: fp }) : '{}'
  }
  if (name === 'str_replace_editor') {
    if (args.command === 'view') return ''
    const p = typeof args.path === 'string' ? args.path : ''
    return p.length <= 1024 ? JSON.stringify({ command: args.command ?? '', path: p }) : '{}'
  }
  return ''
}

export function settledStateMeta(
  name: string,
  callMeta: string,
  status: string,
  result: { content?: unknown, error?: unknown, meta?: unknown } | null | undefined,
): string {
  if (status === 'in_progress') return callMeta
  if (status === 'failed') return extractAbortOrErrorCode(result)
  if (status === 'completed') {
    if (name === 'write' || name === 'edit') return callMeta || '{}'
    if (name === 'str_replace_editor') return callMeta
    if (name === 'apply_patch') {
      const rendered = extractResultText(result)
      if (!rendered) return '{}'
      const files = extractCommittedPatchFiles(rendered, result?.meta)
        .map(file => (file.length > 240 ? `${file.slice(0, 239)}…` : file))
        .slice(-50)
      const head = files.length ? files.slice(0, 6).join(', ') : (rendered.split('\n')[0] ?? 'apply_patch')
      const summary = head.length > 160 ? `${head.slice(0, 159)}…` : head
      return JSON.stringify({ files, summary })
    }
  }
  return ''
}

export type LiveStepOp =
  | { kind: 'thought', sessionId: string, seq: number, at: number, text: string }
  | { kind: 'call', sessionId: string, seq: number, at: number, callId: string, name: string, rawArgs: unknown, status: string, result?: { content?: unknown, error?: unknown, meta?: unknown } }
  | { kind: 'settle', sessionId: string, seq: number, name: string, callMeta: string, status: string, result: { content?: unknown, error?: unknown, meta?: unknown } }

const toStep = (row: StepRow): Step => (row.kind === 'thought'
  ? { seq: row.seq, at: row.at, kind: 'thought', text: row.text ?? '' }
  : { seq: row.seq, at: row.at, kind: 'tool', callId: row.call_id ?? '', name: row.name ?? '', args: parseJson<object>(row.args, {}), status: row.status ?? '',
      ...(row.result ? { result: parseStepResult(row.result) ?? undefined } : {}) })
const toCall = (row: CallSummaryRow): ModelCallSummary => ({
  sessionId: row.session_id, turn: row.turn, step: row.step, at: row.at, status: row.status,
  provider: row.provider, model: row.model, attempts: row.attempts,
  inputTokens: row.input_tokens, outputTokens: row.output_tokens, durationMs: row.duration_ms,
})
function toDetail(row: CallRow): ModelCallDetail {
  let request: ModelRequest | null = null
  if (row.request_json) {
    try { request = JSON.parse(row.request_json) as ModelRequest } catch { request = null }
  }
  return { call: toCall(row), request }
}

export function openTraceDb({ file }: { file: string }) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try { return bindTraceDb(db) }
  catch (error) { db.close(); throw error }
}

function bindTraceDb(db: DatabaseSync) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 3000;')
  db.exec(SCHEMA)
  const stepCols = new Set((db.prepare('PRAGMA table_info(steps)').all() as Array<{ name: string }>).map(column => column.name))
  if (!stepCols.has('result')) db.exec('ALTER TABLE steps ADD COLUMN result TEXT')
  if (!(db.prepare('PRAGMA table_info(step_meta_sessions)').all() as Array<{ name: string }>).some(column => column.name === 'from_seq')) {
    db.exec('DROP TABLE IF EXISTS step_meta_sessions; DROP TABLE IF EXISTS step_meta;')
    db.exec(SCHEMA)
  }

  const pageStepColumns = `session_id, seq, at, kind, call_id, name,
      CASE
        WHEN args IS NULL THEN NULL
        WHEN name = 'apply_patch' AND status = 'completed' AND result IS NOT NULL THEN '{}'
        WHEN name IN ('write', 'edit', 'str_replace_editor') THEN json_remove(args, '$.content', '$.new_str', '$.old_str', '$.new_string', '$.old_string', '$.file_text')
        WHEN OCTET_LENGTH(args) <= 16384 THEN args
        WHEN OCTET_LENGTH(args) <= 262144 THEN json_remove(args, '$.content', '$.new_str', '$.old_str', '$.new_string', '$.old_string', '$.file_text')
        ELSE json_remove(args, '$.content', '$.new_str', '$.old_str', '$.new_string', '$.old_string', '$.file_text', '$.input')
      END AS args,
      NULL AS text, status,
      CASE
        WHEN status = 'failed' AND name IN ('read', 'read_image') AND result IS NOT NULL THEN json_object('error', json_extract(result, '$.error'))
        WHEN status = 'failed' AND OCTET_LENGTH(result) <= 65536 THEN result
        WHEN status = 'failed' AND result IS NOT NULL THEN json_object('error', json_extract(result, '$.error'), 'content', SUBSTR(COALESCE(json_extract(result, '$.content[0].text'), json_extract(result, '$.content'), ''), 1, 600))
        WHEN name = 'prepare_worktree' AND OCTET_LENGTH(result) <= 16384 THEN result
        WHEN name = 'apply_patch' AND status = 'completed' AND result IS NOT NULL THEN json_object('content', COALESCE(json_extract(result, '$.content[0].text'), json_extract(result, '$.content'), ''))
        ELSE NULL
      END AS result`
  const todoStepColumns = `session_id, seq, at, kind, call_id, name,
      CASE WHEN OCTET_LENGTH(args) <= 65536 THEN args ELSE '{}' END AS args,
      NULL AS text, status, NULL AS result`
  const worktreeStepColumns = `session_id, seq, at, kind, call_id, name,
      json_object('repo', json_extract(args, '$.repo'), 'name', json_extract(args, '$.name')) AS args,
      NULL AS text, status,
      CASE WHEN OCTET_LENGTH(result) <= 16384 THEN result ELSE NULL END AS result`

  const sql = {
    upsert: db.prepare(`INSERT INTO steps (session_id, seq, at, kind, call_id, name, args, text, status, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, seq) DO UPDATE SET status = excluded.status, result = excluded.result
      WHERE steps.status IS NOT excluded.status OR steps.result IS NOT excluded.result`),
    settle: db.prepare(`UPDATE steps SET status = ?, result = ?
      WHERE session_id = ? AND seq = ? AND (status IS NOT ? OR result IS NOT ?)`),
    upsertMeta: db.prepare(`INSERT INTO step_meta (session_id, seq, at, status, name, meta) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, seq) DO UPDATE SET status = excluded.status, meta = excluded.meta
      WHERE step_meta.status IS NOT excluded.status OR step_meta.meta IS NOT excluded.meta`),
    settleMeta: db.prepare(`UPDATE step_meta SET status = ?, meta = ?
      WHERE session_id = ? AND seq = ? AND (status IS NOT ? OR meta IS NOT ?)`),
    markMetaSession: db.prepare(`INSERT OR IGNORE INTO step_meta_sessions (session_id, from_seq)
      VALUES (?, CASE WHEN EXISTS(SELECT 1 FROM steps WHERE session_id = ? AND kind = 'tool' AND seq < ? LIMIT 1) THEN ? ELSE 0 END)`),
    metaSessionFromSeq: db.prepare('SELECT from_seq FROM step_meta_sessions WHERE session_id = ?'),
    countToolSteps: db.prepare('SELECT COUNT(*) AS count FROM step_meta WHERE session_id = ?'),
    countNewerMetaSteps: db.prepare('SELECT COUNT(*) AS count FROM step_meta WHERE session_id = ? AND seq >= ?'),
    toolIndexPage: db.prepare('SELECT seq, at, status, name, meta FROM step_meta WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
    toolIndexPageBounded: db.prepare('SELECT seq, at, status, name, meta FROM step_meta WHERE session_id = ? AND seq < ? AND seq >= ? ORDER BY seq DESC LIMIT ?'),
    newerMetaSteps: db.prepare('SELECT seq, at, status, name, meta FROM step_meta WHERE session_id = ? AND seq >= ? ORDER BY seq ASC'),
    latestTodoSeq: db.prepare(`SELECT seq FROM step_meta WHERE session_id = ? AND status = 'completed' AND name = 'todo_write' ORDER BY seq DESC LIMIT 1`),
    worktreeSeqs: db.prepare(`SELECT seq FROM step_meta WHERE session_id = ? AND status = 'completed' AND name = 'prepare_worktree' ORDER BY seq DESC LIMIT 20`),
    mutationIndexSteps: db.prepare(`SELECT seq, at, name, status, meta FROM step_meta
      WHERE session_id = ? AND status = 'completed'
        AND name IN ('write', 'edit', 'str_replace_editor', 'apply_patch')
        AND meta != ''
      ORDER BY seq DESC LIMIT 500`),
    unsettledCandidates: db.prepare(`SELECT seq FROM step_meta
      WHERE session_id = ? AND at >= ?
        AND (status = 'in_progress' OR (status = 'failed' AND meta IN ('ABORTED', 'APPROVAL_CANCELLED')))
      ORDER BY seq DESC LIMIT 1`),
    legacyToolCount: db.prepare(`SELECT COUNT(*) AS count FROM steps WHERE session_id = ? AND kind = 'tool' AND seq < ?`),
    legacyPageSteps: db.prepare(`SELECT ${pageStepColumns} FROM steps WHERE session_id = ? AND kind = 'tool' AND seq < ? ORDER BY seq DESC LIMIT ?`),
    legacyStateRows: db.prepare(`SELECT seq, at, name, status,
        CASE
          WHEN name IN ('write', 'edit') AND args IS NOT NULL THEN json_object('file_path', json_extract(args, '$.file_path'))
          WHEN name = 'str_replace_editor' AND args IS NOT NULL THEN json_object('command', json_extract(args, '$.command'), 'path', json_extract(args, '$.path'))
          ELSE NULL
        END AS narrow_args,
        CASE
          WHEN status = 'failed' AND result IS NOT NULL THEN COALESCE(json_extract(result, '$.error.code'), json_extract(result, '$.error.info.code'), 'ERR')
          WHEN name = 'apply_patch' AND status = 'completed' AND result IS NOT NULL THEN COALESCE(json_extract(result, '$.content[0].text'), json_extract(result, '$.content'), '')
          ELSE NULL
        END AS narrow_result
      FROM steps
      WHERE session_id = ? AND kind = 'tool' AND seq < ?
        AND (name IN ('write', 'edit', 'str_replace_editor', 'apply_patch', 'todo_write', 'prepare_worktree') OR status != 'completed')
      ORDER BY seq ASC`),
    ofSession: db.prepare('SELECT * FROM steps WHERE session_id = ? AND at <= ? ORDER BY seq'),
    pageStepBySeq: db.prepare(`SELECT ${pageStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    todoStepBySeq: db.prepare(`SELECT ${todoStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    worktreeStepBySeq: db.prepare(`SELECT ${worktreeStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    hasSession: db.prepare('SELECT 1 AS found FROM steps WHERE session_id = ? LIMIT 1'),
    newest: db.prepare('SELECT MAX(rowid) AS id FROM steps'),
    pruneMeta: db.prepare('DELETE FROM step_meta WHERE (session_id, seq) IN (SELECT session_id, seq FROM steps WHERE rowid <= ? - ?)'),
    prune: db.prepare('DELETE FROM steps WHERE rowid <= ? - ?'),
    pruneMetaSessions: db.prepare('DELETE FROM step_meta_sessions WHERE NOT EXISTS (SELECT 1 FROM steps WHERE steps.session_id = step_meta_sessions.session_id)'),
    atPosition: db.prepare('SELECT * FROM steps WHERE session_id=? AND seq=?'),
    remove: db.prepare('DELETE FROM steps WHERE session_id=? AND seq=?'),
    removeMeta: db.prepare('DELETE FROM step_meta WHERE session_id=? AND seq=?'),
    upsertCall: db.prepare(`INSERT INTO calls (session_id, turn, step, at, status, provider, model, attempts, input_tokens, output_tokens, duration_ms, request_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, turn, step) DO UPDATE SET
        at=excluded.at, status=excluded.status, provider=excluded.provider, model=excluded.model, attempts=excluded.attempts,
        input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, duration_ms=excluded.duration_ms,
        request_json=COALESCE(excluded.request_json, calls.request_json)`),
    callOf: db.prepare('SELECT * FROM calls WHERE session_id=? AND turn=? AND step=?'),
    callOfBounded: db.prepare(`SELECT ${CALL_SUMMARY_COLUMNS},
      CASE
        WHEN OCTET_LENGTH(request_json) <= ? THEN request_json
        WHEN OCTET_LENGTH(request_json) <= ? * 4 AND LENGTH(request_json) <= ? THEN request_json
        ELSE NULL
      END AS request_json
      FROM calls WHERE session_id=? AND turn=? AND step=?`),
    callSummaryOf: db.prepare(`SELECT ${CALL_SUMMARY_COLUMNS} FROM calls WHERE session_id=? AND turn=? AND step=?`),
    callsOf: db.prepare(`SELECT ${CALL_SUMMARY_COLUMNS} FROM calls WHERE session_id=? AND at<=? ORDER BY at, turn, step`),
    hasCalls: db.prepare('SELECT 1 AS found FROM calls WHERE session_id=? LIMIT 1'),
    newestCall: db.prepare('SELECT MAX(rowid) AS id FROM calls'),
    pruneCalls: db.prepare('DELETE FROM calls WHERE rowid <= ? - ?'),
    eraseCalls: db.prepare('DELETE FROM calls WHERE session_id=?'),
    meta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  }

  const found = Number(sql.meta.get('contract_version')?.value ?? 0)
  if (found > CONTRACT_VERSION) throw new Error(`trace.db 由更新的版本（约定 ${found}）写入，当前只支持到 ${CONTRACT_VERSION}`)
  if (found < CONTRACT_VERSION) sql.setMeta.run('contract_version', String(CONTRACT_VERSION))

  const PRUNE_INTERVAL = 256
  let writesSincePrune = PRUNE_INTERVAL

  function maybePrune(insertedCount: number) {
    writesSincePrune += insertedCount
    if (writesSincePrune < PRUNE_INTERVAL) return
    writesSincePrune = 0
    const newestId = Number(sql.newest.get()?.id ?? 0)
    if (newestId > MAX_STEPS) {
      sql.pruneMeta.run(newestId, MAX_STEPS)
      sql.prune.run(newestId, MAX_STEPS)
      sql.pruneMetaSessions.run()
    }
  }

  interface MetaIndexEntry {
    seq: number
    at: number
    status: string
    name: string
    meta: string
  }

  function recordSteps(sessionId: string, steps: readonly Step[]) {
    if (!steps.length) return
    db.exec('BEGIN IMMEDIATE')
    try {
      const id = String(sessionId)
      let minToolSeq = Number.MAX_SAFE_INTEGER
      for (const step of steps) {
        if (step.kind === 'tool' && step.seq < minToolSeq) minToolSeq = step.seq
      }
      if (minToolSeq < Number.MAX_SAFE_INTEGER) {
        sql.markMetaSession.run(id, id, minToolSeq, minToolSeq)
      }
      for (const step of steps) {
        if (step.kind === 'tool') {
          const { argsJson, parsedArgs } = serializeStepArgs(step.args)
          const meta = settledStateMeta(step.name, callArgStateMeta(step.name, parsedArgs), step.status, step.result)
          sql.upsert.run(id, step.seq, step.at, step.kind, step.callId, step.name,
            argsJson, null, step.status, serializeStepResult(step.result))
          sql.upsertMeta.run(id, step.seq, step.at, step.status, step.name, meta)
        } else {
          sql.upsert.run(id, step.seq, step.at, step.kind, null, null, null, step.text, null, null)
        }
      }
      maybePrune(steps.length)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  function applyLiveBatch(ops: readonly LiveStepOp[]) {
    if (!ops.length) return
    db.exec('BEGIN IMMEDIATE')
    try {
      let inserted = 0
      const minCallSeqBySession = new Map<string, number>()
      for (const op of ops) {
        if (op.kind === 'call') {
          const id = String(op.sessionId)
          const prev = minCallSeqBySession.get(id)
          if (prev === undefined || op.seq < prev) minCallSeqBySession.set(id, op.seq)
        }
      }
      for (const [id, minSeq] of minCallSeqBySession) {
        sql.markMetaSession.run(id, id, minSeq, minSeq)
      }
      for (const op of ops) {
        const id = String(op.sessionId)
        if (op.kind === 'thought') {
          sql.upsert.run(id, op.seq, op.at, 'thought', null, null, null, op.text, null, null)
          inserted += 1
        } else if (op.kind === 'call') {
          const { argsJson, parsedArgs } = serializeStepArgs(op.rawArgs)
          const meta = settledStateMeta(op.name, callArgStateMeta(op.name, parsedArgs), op.status, op.result)
          sql.upsert.run(id, op.seq, op.at, 'tool', op.callId, op.name,
            argsJson, null, op.status, serializeStepResult(op.result))
          sql.upsertMeta.run(id, op.seq, op.at, op.status, op.name, meta)
          inserted += 1
        } else {
          const resultJson = serializeStepResult(op.result)
          const meta = settledStateMeta(op.name, op.callMeta, op.status, op.result)
          sql.settle.run(op.status, resultJson, id, op.seq, op.status, resultJson)
          sql.settleMeta.run(op.status, meta, id, op.seq, op.status, meta)
        }
      }
      if (inserted > 0) maybePrune(inserted)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  function recordCall(call: ModelCallSummary, request?: ModelRequest) {
    const id = String(call.sessionId)
    const storedRequest = request ? sanitizeModelRequest(request) : undefined
    sql.upsertCall.run(id, call.turn, call.step, call.at, call.status, call.provider, call.model, call.attempts,
      call.inputTokens, call.outputTokens, call.durationMs, storedRequest ? JSON.stringify(storedRequest) : null)
    sql.pruneCalls.run(Number(sql.newestCall.get()?.id ?? 0), MAX_CALLS)
  }

  function checkpointErasure() {
    db.exec('PRAGMA busy_timeout=0')
    try {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      return checkpoint?.busy === 0 && checkpoint.log === checkpoint.checkpointed
    } finally { db.exec('PRAGMA busy_timeout=3000') }
  }

  // Live callbacks and retries use a separate connection. The trigger fences both
  // until the cold owner verifies the rewritten native inputs, including fork copies.
  function eraseSessionRequests(effect: string, sessions: readonly string[], verifiedCold = false) {
    if (db.prepare('SELECT 1 FROM request_erasure_done WHERE effect=?').get(effect)) return
    db.exec('BEGIN IMMEDIATE')
    try {
      const hold = db.prepare('INSERT OR IGNORE INTO request_erasure_holds VALUES (?,?)')
      for (const session of new Set(sessions)) {
        hold.run(effect, session)
        sql.eraseCalls.run(session)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (!checkpointErasure()) throw new Error('Model request erasure awaits a durable checkpoint')
    if (verifiedCold) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM request_erasure_holds WHERE effect=?').run(effect)
        db.prepare('INSERT OR IGNORE INTO request_erasure_done VALUES (?)').run(effect)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
  }

  function eraseSteps(sessionId: string, positions: readonly { seq: number, digest: string }[]) {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const { seq, digest } of positions) {
        const row = sql.atPosition.get(sessionId, seq) as unknown as StepRow | undefined
        if (row && traceStepDigest(toStep(row)) === digest) {
          sql.remove.run(sessionId, seq)
          sql.removeMeta.run(sessionId, seq)
        }
      }
      // A request contains history as well as the step being replaced. Deleting the session's requests is the only
      // conservative erasure that cannot leave a later prompt carrying the erased content.
      if (positions.length) sql.eraseCalls.run(sessionId)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    if (!checkpointErasure()) return false
    if (!sql.meta.get('secure-erasure')) {
      db.exec('VACUUM')
      sql.setMeta.run('secure-erasure', '1')
      return checkpointErasure()
    }
    return true
  }

  return {
    recordSteps, applyLiveBatch, recordCall, eraseSteps, eraseSessionRequests,
    stepsOf: (sessionId: string, until = Number.MAX_SAFE_INTEGER): Step[] => (sql.ofSession.all(String(sessionId), until) as unknown as StepRow[]).map(toStep),
    toolStepsOf: (sessionId: string, { limit = 20, beforeSeq = Number.MAX_SAFE_INTEGER, startedAt = 0, includeUnsettled = true }: {
      limit?: number, beforeSeq?: number, startedAt?: number, includeUnsettled?: boolean,
    } = {}): ToolStepWindow => {
      const id = String(sessionId)
      const capped = Math.min(Math.max(1, Math.trunc(limit) || 20), 50)
      const metaOrigin = sql.metaSessionFromSeq.get(id) as { from_seq?: number } | undefined
      const resolveEntryStep = (entry: MetaIndexEntry): Step => {
        if (entry.status === 'completed' && entry.meta) {
          if (entry.name === 'write' || entry.name === 'edit' || entry.name === 'str_replace_editor' || entry.name === 'apply_patch') {
            return { seq: entry.seq, at: entry.at, kind: 'tool', callId: '', name: entry.name, args: parseJson<object>(entry.meta, {}), status: entry.status }
          }
        }
        const full = sql.pageStepBySeq.get(id, entry.seq) as unknown as StepRow | undefined
        return full ? toStep(full) : { seq: entry.seq, at: entry.at, kind: 'tool', callId: '', name: entry.name, args: {}, status: entry.status }
      }

      if (metaOrigin?.from_seq === 0) {
        const totalSteps = Number((sql.countToolSteps.get(id) as { count?: number } | undefined)?.count ?? 0)
        if (totalSteps === 0) return { pageSteps: [], totalSteps: 0, hasEarlier: false, stateSteps: [] }
        const rawIndexPage = sql.toolIndexPage.all(id, beforeSeq, capped + 1) as unknown as MetaIndexEntry[]
        const hasEarlier = rawIndexPage.length > capped
        const pageSteps = (hasEarlier ? rawIndexPage.slice(0, capped) : rawIndexPage).reverse().map(resolveEntryStep)
        const stateBySeq = new Map<number, Step>()
        for (const { seq } of (sql.worktreeSeqs.all(id) as Array<{ seq: number }>).reverse()) {
          const row = sql.worktreeStepBySeq.get(id, seq) as unknown as StepRow | undefined
          if (row) stateBySeq.set(seq, toStep(row))
        }
        for (const row of (sql.mutationIndexSteps.all(id) as unknown as MetaIndexEntry[]).reverse()) {
          stateBySeq.set(row.seq, { seq: row.seq, at: row.at, kind: 'tool', callId: '', name: row.name, args: parseJson<object>(row.meta, {}), status: row.status })
        }
        const todoSeq = (sql.latestTodoSeq.get(id) as { seq?: number } | undefined)?.seq
        if (todoSeq !== undefined) {
          const todo = sql.todoStepBySeq.get(id, todoSeq) as unknown as StepRow | undefined
          if (todo) stateBySeq.set(todo.seq, toStep(todo))
        }
        if (includeUnsettled) {
          const cand = sql.unsettledCandidates.get(id, startedAt) as { seq?: number } | undefined
          if (cand?.seq !== undefined) {
            const row = sql.pageStepBySeq.get(id, cand.seq) as unknown as StepRow | undefined
            if (row) stateBySeq.set(cand.seq, toStep(row))
          }
        }
        return { pageSteps, totalSteps, hasEarlier, stateSteps: [...stateBySeq.values()].sort((a, b) => a.seq - b.seq) }
      }

      // Read-only fallback for pre-upgrade sessions (`metaOrigin === undefined` or `from_seq > 0`).
      const legacyCutoff = metaOrigin?.from_seq ?? Number.MAX_SAFE_INTEGER
      const legacyCount = Number((sql.legacyToolCount.get(id, legacyCutoff) as { count?: number } | undefined)?.count ?? 0)
      const newerCount = metaOrigin
        ? Number((sql.countNewerMetaSteps.get(id, legacyCutoff) as { count?: number } | undefined)?.count ?? 0)
        : 0
      const totalSteps = legacyCount + newerCount
      if (totalSteps === 0) return { pageSteps: [], totalSteps: 0, hasEarlier: false, stateSteps: [] }

      const newerIndexPage = metaOrigin && beforeSeq > legacyCutoff
        ? (sql.toolIndexPageBounded.all(id, beforeSeq, legacyCutoff, capped + 1) as unknown as MetaIndexEntry[])
        : []
      const needLegacy = (capped + 1) - newerIndexPage.length
      const legacyPageRows = needLegacy > 0 && legacyCount > 0
        ? (sql.legacyPageSteps.all(id, Math.min(beforeSeq, legacyCutoff), needLegacy) as unknown as StepRow[])
        : []
      const combinedCount = newerIndexPage.length + legacyPageRows.length
      const hasEarlier = combinedCount > capped
      const takeTotal = Math.min(capped, combinedCount)
      const takeNewer = Math.min(newerIndexPage.length, takeTotal)
      const takeLegacy = takeTotal - takeNewer
      const pageSteps = [
        ...legacyPageRows.slice(0, takeLegacy).reverse().map(toStep),
        ...newerIndexPage.slice(0, takeNewer).reverse().map(resolveEntryStep),
      ]

      const legacyEntries: MetaIndexEntry[] = []
      if (legacyCount > 0) {
        const iter = sql.legacyStateRows.iterate(id, legacyCutoff) as IterableIterator<{
          seq: number, at: number, name: string | null, status: string | null, narrow_args: string | null, narrow_result: string | null
        }>
        for (const row of iter) {
          const toolName = row.name ?? ''
          const status = row.status ?? ''
          let meta = ''
          if (status === 'failed') meta = (row.narrow_result || 'ERR').slice(0, 64)
          else if (status === 'completed') {
            if (toolName === 'write' || toolName === 'edit' || toolName === 'str_replace_editor') {
              meta = callArgStateMeta(toolName, parseJson<Record<string, unknown> | null>(row.narrow_args, null))
            } else if (toolName === 'apply_patch') {
              meta = settledStateMeta('apply_patch', '', 'completed', { content: row.narrow_result ?? '' })
            }
          }
          legacyEntries.push({ seq: row.seq, at: row.at, status, name: toolName, meta })
        }
      }
      const newerEntries = metaOrigin ? (sql.newerMetaSteps.all(id, legacyCutoff) as unknown as MetaIndexEntry[]) : []
      const allStateEntries = [...legacyEntries, ...newerEntries]

      const stateBySeq = new Map<number, Step>()
      for (const wt of allStateEntries.filter(e => e.status === 'completed' && e.name === 'prepare_worktree').slice(-20)) {
        const row = sql.worktreeStepBySeq.get(id, wt.seq) as unknown as StepRow | undefined
        if (row) stateBySeq.set(wt.seq, toStep(row))
      }
      const mutCandidates = allStateEntries
        .filter(e => e.status === 'completed' && e.meta !== '' && (e.name === 'write' || e.name === 'edit' || e.name === 'str_replace_editor' || e.name === 'apply_patch'))
        .slice(-500)
      for (const row of mutCandidates) {
        stateBySeq.set(row.seq, { seq: row.seq, at: row.at, kind: 'tool', callId: '', name: row.name, args: parseJson<object>(row.meta, {}), status: row.status })
      }
      const latestTodo = [...allStateEntries].reverse().find(e => e.status === 'completed' && e.name === 'todo_write')
      if (latestTodo) {
        const todo = sql.todoStepBySeq.get(id, latestTodo.seq) as unknown as StepRow | undefined
        if (todo) stateBySeq.set(todo.seq, toStep(todo))
      }
      if (includeUnsettled) {
        const cand = [...allStateEntries].reverse().find(e => e.at >= startedAt && (e.status === 'in_progress' || (e.status === 'failed' && (e.meta === 'ABORTED' || e.meta === 'APPROVAL_CANCELLED'))))
        if (cand) {
          const row = sql.pageStepBySeq.get(id, cand.seq) as unknown as StepRow | undefined
          if (row) stateBySeq.set(cand.seq, toStep(row))
        }
      }
      return { pageSteps, totalSteps, hasEarlier, stateSteps: [...stateBySeq.values()].sort((a, b) => a.seq - b.seq) }
    },
    callSummaryOf: (sessionId: string, turn: number, step: number): ModelCallSummary | null => {
      const row = sql.callSummaryOf.get(String(sessionId), turn, step) as unknown as CallSummaryRow | undefined
      return row ? toCall(row) : null
    },
    callOf: (sessionId: string, turn: number, step: number): ModelCallDetail | null => {
      const row = sql.callOf.get(String(sessionId), turn, step) as unknown as CallRow | undefined
      return row ? toDetail(row) : null
    },
    callOfBounded: (sessionId: string, turn: number, step: number, maxJsonChars = MAX_STORED_REQUEST_PARSE_CHARS): ModelCallDetail | null => {
      const row = sql.callOfBounded.get(maxJsonChars, maxJsonChars, maxJsonChars, String(sessionId), turn, step) as unknown as CallRow | undefined
      return row ? boundModelCallDetail(toDetail(row)) : null
    },
    callsOf: (sessionId: string, until = Number.MAX_SAFE_INTEGER): ModelCallSummary[] =>
      (sql.callsOf.all(String(sessionId), until) as unknown as CallSummaryRow[]).map(toCall),
    hasSession: (sessionId: string) => Boolean(sql.hasSession.get(String(sessionId)) || sql.hasCalls.get(String(sessionId))),
    close: () => db.close(),
  }
}
