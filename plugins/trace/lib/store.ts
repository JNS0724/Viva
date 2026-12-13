import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { extractCommittedPatchFiles, type Step, type ToolStepWindow } from './steps.ts'
import {
  compressBlob,
  decompressBlob,
  encodeModelRequest,
  encodeStepArgs,
  encodeStepResult,
  MAX_DECOMPRESSED_BLOB_BYTES,
} from './codec.ts'
import {
  boundModelCallDetail,
  MAX_STORED_REQUEST_PARSE_CHARS,
  type ModelCallDetail,
  type ModelCallSummary,
  type ModelRequest,
} from '../../../src/shared/trace.ts'

/**
 * trace.db (contract v3): bounded, compressed local activity & model-call store.
 * - `calls` holds lightweight summaries; cold request payloads live in session-scoped zstd CAS tables.
 * - `steps` + `step_meta` bound individual args/results and total logical bytes.
 * - Legacy v1/v2 databases are replaced atomically only by the backend cold-start entry (`resetLegacy: true`).
 */
export const CONTRACT_VERSION = 3

export const DEFAULT_MAX_STEPS = 100_000
export const DEFAULT_MAX_STEP_BYTES = 32 * 1024 * 1024
export const DEFAULT_MAX_CALLS = 20_000
export const DEFAULT_MAX_PAYLOAD_BYTES = 96 * 1024 * 1024

const JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024
const FREELIST_VACUUM_THRESHOLD = 128
const INCREMENTAL_VACUUM_PAGES = 256
const STEP_PRUNE_INTERVAL = 256
const CALL_PRUNE_INTERVAL = 64
const HYSTERESIS_RATIO = 0.9

const V3_SCHEMA = `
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
    bytes INTEGER NOT NULL DEFAULT 0,
    raw_digest TEXT,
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
    PRIMARY KEY (session_id, turn, step)
  );
  CREATE INDEX IF NOT EXISTS calls_session_at ON calls (session_id, at, turn, step);
  CREATE TABLE IF NOT EXISTS call_payloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    step INTEGER NOT NULL,
    config_hash TEXT NOT NULL,
    tools_hash TEXT NOT NULL,
    message_hashes_json TEXT NOT NULL,
    raw_chars INTEGER NOT NULL,
    manifest_bytes INTEGER NOT NULL,
    UNIQUE (session_id, turn, step)
  );
  CREATE TABLE IF NOT EXISTS session_blobs (
    session_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (session_id, hash)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS session_payload_stats (
    session_id TEXT PRIMARY KEY,
    last_id INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS session_payload_stats_last_id ON session_payload_stats (last_id);
  CREATE TABLE IF NOT EXISTS request_erasure_holds (
    effect TEXT NOT NULL,
    session_id TEXT NOT NULL,
    PRIMARY KEY (effect, session_id)
  );
  CREATE INDEX IF NOT EXISTS request_erasure_sessions ON request_erasure_holds (session_id);
  CREATE TABLE IF NOT EXISTS request_erasure_done (effect TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS hold_erased_request BEFORE INSERT ON calls
    WHEN EXISTS(SELECT 1 FROM request_erasure_holds WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(IGNORE); END;
  CREATE TRIGGER IF NOT EXISTS hold_erased_payload BEFORE INSERT ON call_payloads
    WHEN EXISTS(SELECT 1 FROM request_erasure_holds WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(IGNORE); END;
  CREATE TRIGGER IF NOT EXISTS hold_erased_blob BEFORE INSERT ON session_blobs
    WHEN EXISTS(SELECT 1 FROM request_erasure_holds WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(IGNORE); END;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

export function traceStepDigest(step: Step) {
  const payload = step.kind === 'thought' ? [step.text] : [step.callId, step.name, step.args]
  return createHash('sha256').update(JSON.stringify([step.kind, step.seq, step.at, payload])).digest('hex')
}

export interface OpenTraceDbOptions {
  file: string
  /** Enabled only by the backend cold-start entry point (`compose.ts` `openPersonal`). */
  resetLegacy?: boolean
  maxSteps?: number
  maxStepBytes?: number
  maxCalls?: number
  maxPayloadBytes?: number
  /** Internal hooks for deterministic fault-injection and concurrency testing. */
  _testHooks?: {
    beforeStageCommit?: (stagedFile: string) => void
    beforeReplace?: (stagedFile: string, targetFile: string) => void
    beforeCallWriteTx?: () => void
    onIncrementalVacuumAttempt?: () => void
  }
}

export interface SideEffectStepRow {
  at: number
  kind: 'tool'
  name: string
  status?: string
  args: Record<string, string>
}

interface StepRow {
  session_id: string, seq: number, at: number, kind: string, call_id: string | null, name: string | null,
  args: string | null, text: string | null, status: string | null, result: string | null,
  bytes?: number, raw_digest?: string | null,
}

interface CallSummaryRow {
  session_id: string, turn: number, step: number, at: number, status: ModelCallSummary['status'], provider: string, model: string,
  attempts: number, input_tokens: number | null, output_tokens: number | null, duration_ms: number | null,
}

interface PayloadRow {
  id: number, config_hash: string, tools_hash: string, message_hashes_json: string, raw_chars: number, manifest_bytes: number,
}

interface MetaIndexEntry {
  seq: number, at: number, status: string, name: string, meta: string,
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

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName))
}

function initV3Schema(db: DatabaseSync, doneEffects: readonly string[]) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(V3_SCHEMA)
    const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    setMeta.run('contract_version', String(CONTRACT_VERSION))
    setMeta.run('steps_bytes', '0')
    if (doneEffects.length) {
      const insDone = db.prepare('INSERT OR IGNORE INTO request_erasure_done (effect) VALUES (?)')
      for (const effect of doneEffects) insDone.run(effect)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
}

function applyRuntimePragmas(db: DatabaseSync) {
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000; PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`)
}

function cleanupStaged(stagedFile: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { fs.rmSync(`${stagedFile}${suffix}`, { force: true }) } catch {}
  }
}

function buildStagedV3Db(file: string, doneEffects: readonly string[], hooks?: OpenTraceDbOptions['_testHooks']): string {
  const stagedFile = `${file}.v3.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const staged = new DatabaseSync(stagedFile)
    try {
      staged.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 3000;')
      hooks?.beforeStageCommit?.(stagedFile)
      initV3Schema(staged, doneEffects)
    } finally {
      staged.close()
    }
    return stagedFile
  } catch (err) {
    cleanupStaged(stagedFile)
    throw err
  }
}

function replaceLegacyDb(probe: DatabaseSync, file: string, hooks?: OpenTraceDbOptions['_testHooks']): DatabaseSync {
  if (hasTable(probe, 'request_erasure_holds')) {
    const held = probe.prepare('SELECT 1 FROM request_erasure_holds LIMIT 1').get()
    if (held) throw new Error('trace.db 存在未完成的隐私擦除围栏，暂不重置旧库')
  }
  const doneEffects: string[] = hasTable(probe, 'request_erasure_done')
    ? (probe.prepare('SELECT effect FROM request_erasure_done').all() as Array<{ effect: string }>).map(row => String(row.effect))
    : []

  const stagedFile = buildStagedV3Db(file, doneEffects, hooks)
  let probeClosed = false
  try {
    // Drain WAL and require exclusive cold state before closing legacy DB.
    probe.exec('PRAGMA busy_timeout = 0;')
    const ckpt = probe.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number, log?: number, checkpointed?: number } | undefined
    if (ckpt && (ckpt.busy !== 0 || (ckpt.log !== undefined && ckpt.checkpointed !== undefined && ckpt.log !== ckpt.checkpointed))) {
      throw new Error('trace.db 正在被占用，无法安全收束 WAL')
    }
    const mode = probe.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode?: string } | undefined
    if (String(mode?.journal_mode ?? '').toLowerCase() !== 'delete') {
      throw new Error('trace.db 正在被占用，无法切换日志模式')
    }
    probe.close()
    probeClosed = true

    if (fs.existsSync(`${file}-wal`) || fs.existsSync(`${file}-shm`)) {
      throw new Error('trace.db 仍有残留 WAL/SHM 文件，取消替换旧库')
    }
    hooks?.beforeReplace?.(stagedFile, file)
    // Atomic upgrade commit point: after renameSync succeeds, `file` is the committed v3 database.
    fs.renameSync(stagedFile, file)
  } catch (err) {
    cleanupStaged(stagedFile)
    if (!probeClosed) {
      try { probe.close() } catch {}
    }
    throw err
  }

  const fresh = new DatabaseSync(file)
  try {
    applyRuntimePragmas(fresh)
    return fresh
  } catch (err) {
    fresh.close()
    throw err
  }
}

export function openTraceDb(options: OpenTraceDbOptions) {
  const { file, resetLegacy = false, _testHooks } = options
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const mainExists = fs.existsSync(file)
  const walExists = fs.existsSync(`${file}-wal`)
  const shmExists = fs.existsSync(`${file}-shm`)
  const mainSize = mainExists ? fs.statSync(file).size : 0

  if ((!mainExists && (walExists || shmExists)) || (mainExists && mainSize === 0 && (walExists || shmExists))) {
    throw new Error('trace.db 存在孤立的 WAL/SHM 伴生文件，拒绝自动重置')
  }

  if (!mainExists || mainSize === 0) {
    // Stage brand-new creation so an interrupted init never leaves a 1-page meta-less file at `file`.
    const stagedFile = buildStagedV3Db(file, [], _testHooks)
    try {
      _testHooks?.beforeReplace?.(stagedFile, file)
      fs.renameSync(stagedFile, file)
    } catch (err) {
      cleanupStaged(stagedFile)
      throw err
    }
    const db = new DatabaseSync(file)
    try {
      applyRuntimePragmas(db)
      return bindTraceDb(db, options)
    } catch (err) {
      db.close()
      throw err
    }
  }

  const probe = new DatabaseSync(file)
  let db: DatabaseSync | null = null
  try {
    probe.exec('PRAGMA busy_timeout = 3000;')
    if (!hasTable(probe, 'meta')) {
      throw new Error('trace.db 缺少版本元数据表，拒绝自动重置')
    }
    const rawVersion = probe.prepare("SELECT value FROM meta WHERE key = 'contract_version'").get() as { value?: string } | undefined
    const found = rawVersion?.value !== undefined ? Number(rawVersion.value) : Number.NaN
    if (!Number.isInteger(found) || found < 1) {
      throw new Error(`trace.db 版本号无效（${String(rawVersion?.value ?? '缺失')}），拒绝自动重置`)
    }
    if (found > CONTRACT_VERSION) {
      throw new Error(`trace.db 由更新的版本（约定 ${found}）写入，当前只支持到 ${CONTRACT_VERSION}`)
    }
    if (found < CONTRACT_VERSION) {
      if (!resetLegacy) {
        throw new Error(`trace.db 为旧版本（约定 ${found}），需要由后端冷启动重置至约定 ${CONTRACT_VERSION}`)
      }
      db = replaceLegacyDb(probe, file, _testHooks)
    } else {
      applyRuntimePragmas(probe)
      db = probe
    }
  } catch (err) {
    if (!db) {
      try { probe.close() } catch {}
    }
    throw err
  }

  try {
    return bindTraceDb(db, options)
  } catch (err) {
    db.close()
    throw err
  }
}

function bindTraceDb(db: DatabaseSync, options: OpenTraceDbOptions) {
  const maxSteps = Math.max(1, Math.trunc(options.maxSteps ?? DEFAULT_MAX_STEPS))
  const maxStepBytes = Math.max(1, Math.trunc(options.maxStepBytes ?? DEFAULT_MAX_STEP_BYTES))
  const maxCalls = Math.max(1, Math.trunc(options.maxCalls ?? DEFAULT_MAX_CALLS))
  const maxPayloadBytes = Math.max(1, Math.trunc(options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES))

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
    // Steps
    insertStepIgnore: db.prepare(`INSERT OR IGNORE INTO steps
      (session_id, seq, at, kind, call_id, name, args, text, status, result, bytes, raw_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    stepStateForUpdate: db.prepare(`SELECT status, result, bytes,
        OCTET_LENGTH(COALESCE(args, '')) AS args_bytes,
        OCTET_LENGTH(COALESCE(text, '')) AS text_bytes
      FROM steps WHERE session_id = ? AND seq = ?`),
    updateStepSettled: db.prepare('UPDATE steps SET status = ?, result = ?, bytes = ? WHERE session_id = ? AND seq = ?'),
    upsertMeta: db.prepare(`INSERT INTO step_meta (session_id, seq, at, status, name, meta) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, seq) DO UPDATE SET status = excluded.status, meta = excluded.meta
      WHERE step_meta.status IS NOT excluded.status OR step_meta.meta IS NOT excluded.meta`),
    settleMeta: db.prepare(`UPDATE step_meta SET status = ?, meta = ?
      WHERE session_id = ? AND seq = ? AND (status IS NOT ? OR meta IS NOT ?)`),
    countToolSteps: db.prepare('SELECT COUNT(*) AS count FROM step_meta WHERE session_id = ?'),
    toolIndexPage: db.prepare('SELECT seq, at, status, name, meta FROM step_meta WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
    latestTodoSeq: db.prepare("SELECT seq FROM step_meta WHERE session_id = ? AND status = 'completed' AND name = 'todo_write' ORDER BY seq DESC LIMIT 1"),
    worktreeSeqs: db.prepare("SELECT seq FROM step_meta WHERE session_id = ? AND status = 'completed' AND name = 'prepare_worktree' ORDER BY seq DESC LIMIT 20"),
    mutationIndexSteps: db.prepare(`SELECT seq, at, name, status, meta FROM step_meta
      WHERE session_id = ? AND status = 'completed'
        AND name IN ('write', 'edit', 'str_replace_editor', 'apply_patch')
        AND meta != ''
      ORDER BY seq DESC LIMIT 500`),
    unsettledCandidates: db.prepare(`SELECT seq FROM step_meta
      WHERE session_id = ? AND at >= ?
        AND (status = 'in_progress' OR (status = 'failed' AND meta IN ('ABORTED', 'APPROVAL_CANCELLED')))
      ORDER BY seq DESC LIMIT 1`),
    ofSession: db.prepare('SELECT * FROM steps WHERE session_id = ? AND at <= ? ORDER BY seq'),
    sideEffectSteps: db.prepare(`SELECT at, name, status,
        CASE WHEN json_type(args, '$.file_path') = 'text' THEN json_extract(args, '$.file_path') ELSE NULL END AS file_path,
        CASE WHEN json_type(args, '$.command') = 'text' THEN SUBSTR(json_extract(args, '$.command'), 1, 200) ELSE NULL END AS command
      FROM steps
      WHERE session_id = ? AND kind = 'tool' AND at >= ?
        AND name IN ('write', 'edit', 'bash')
        AND COALESCE(status, '') NOT IN ('failed', 'rejected', 'denied', 'cancelled')
      ORDER BY seq`),
    pageStepBySeq: db.prepare(`SELECT ${pageStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    todoStepBySeq: db.prepare(`SELECT ${todoStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    worktreeStepBySeq: db.prepare(`SELECT ${worktreeStepColumns} FROM steps WHERE session_id = ? AND seq = ?`),
    hasSession: db.prepare('SELECT 1 AS found FROM steps WHERE session_id = ? LIMIT 1'),
    newestStep: db.prepare('SELECT MAX(rowid) AS id FROM steps'),
    sumOldStepsBytes: db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM steps WHERE rowid <= ?'),
    oldestStepChunk: db.prepare('SELECT rowid, bytes FROM steps ORDER BY rowid ASC LIMIT 501'),
    pruneMetaByRowId: db.prepare('DELETE FROM step_meta WHERE (session_id, seq) IN (SELECT session_id, seq FROM steps WHERE rowid <= ?)'),
    pruneStepsByRowId: db.prepare('DELETE FROM steps WHERE rowid <= ?'),
    atPosition: db.prepare('SELECT * FROM steps WHERE session_id = ? AND seq = ?'),
    removeStep: db.prepare('DELETE FROM steps WHERE session_id = ? AND seq = ?'),
    removeMeta: db.prepare('DELETE FROM step_meta WHERE session_id = ? AND seq = ?'),

    // Calls & CAS payloads
    hasHold: db.prepare('SELECT 1 FROM request_erasure_holds WHERE session_id = ? LIMIT 1'),
    hasCallRow: db.prepare('SELECT 1 FROM calls WHERE session_id = ? AND turn = ? AND step = ?'),
    upsertCallSummary: db.prepare(`INSERT INTO calls (session_id, turn, step, at, status, provider, model, attempts, input_tokens, output_tokens, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id, turn, step) DO UPDATE SET
        at = excluded.at, status = excluded.status, provider = excluded.provider, model = excluded.model, attempts = excluded.attempts,
        input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, duration_ms = excluded.duration_ms`),
    updateCallSummary: db.prepare(`UPDATE calls SET
        at = ?, status = ?, provider = ?, model = ?, attempts = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?
      WHERE session_id = ? AND turn = ? AND step = ?`),
    callSummaryOf: db.prepare(`SELECT ${CALL_SUMMARY_COLUMNS} FROM calls WHERE session_id = ? AND turn = ? AND step = ?`),
    callsOf: db.prepare(`SELECT ${CALL_SUMMARY_COLUMNS} FROM calls WHERE session_id = ? AND at <= ? ORDER BY at, turn, step`),
    hasCalls: db.prepare('SELECT 1 AS found FROM calls WHERE session_id = ? LIMIT 1'),
    newestCall: db.prepare('SELECT MAX(rowid) AS id FROM calls'),
    prunedCallPayloadSessions: db.prepare(`SELECT DISTINCT p.session_id
      FROM call_payloads p
      JOIN calls c ON c.session_id = p.session_id AND c.turn = p.turn AND c.step = p.step
      WHERE c.rowid <= ?`),
    prunePayloadsByCallRowId: db.prepare(`DELETE FROM call_payloads
      WHERE (session_id, turn, step) IN (SELECT session_id, turn, step FROM calls WHERE rowid <= ?)`),
    pruneCallsByRowId: db.prepare('DELETE FROM calls WHERE rowid <= ?'),
    eraseCalls: db.prepare('DELETE FROM calls WHERE session_id = ?'),
    erasePayloads: db.prepare('DELETE FROM call_payloads WHERE session_id = ?'),
    eraseBlobs: db.prepare('DELETE FROM session_blobs WHERE session_id = ?'),
    erasePayloadStats: db.prepare('DELETE FROM session_payload_stats WHERE session_id = ?'),

    existingBlobs: db.prepare(`SELECT b.hash, length(b.data) AS len
      FROM json_each(?) AS j
      CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value`),
    countExistingBlobs: db.prepare(`SELECT COUNT(*) AS count
      FROM json_each(?) AS j
      CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value`),
    fetchBlobs: db.prepare(`SELECT b.hash, b.data
      FROM json_each(?) AS j
      CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value`),
    insertBlob: db.prepare('INSERT OR IGNORE INTO session_blobs (session_id, hash, data) VALUES (?, ?, ?)'),
    payloadByKey: db.prepare(`SELECT id, config_hash, tools_hash, message_hashes_json, raw_chars, manifest_bytes
      FROM call_payloads WHERE session_id = ? AND turn = ? AND step = ?`),
    insertPayload: db.prepare(`INSERT INTO call_payloads
      (session_id, turn, step, config_hash, tools_hash, message_hashes_json, raw_chars, manifest_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    updatePayload: db.prepare(`UPDATE call_payloads
      SET config_hash = ?, tools_hash = ?, message_hashes_json = ?, raw_chars = ?, manifest_bytes = ?
      WHERE session_id = ? AND turn = ? AND step = ?`),
    deletePayloadByKey: db.prepare('DELETE FROM call_payloads WHERE session_id = ? AND turn = ? AND step = ?'),
    payloadsOfSession: db.prepare('SELECT id, config_hash, tools_hash, message_hashes_json, manifest_bytes FROM call_payloads WHERE session_id = ?'),
    blobHashesOfSession: db.prepare('SELECT hash FROM session_blobs WHERE session_id = ?'),
    deleteUnreferencedBlobs: db.prepare('DELETE FROM session_blobs WHERE session_id = ? AND hash IN (SELECT value FROM json_each(?))'),
    sumSessionBlobBytes: db.prepare('SELECT COALESCE(SUM(length(data)), 0) AS total FROM session_blobs WHERE session_id = ?'),
    addSessionPayloadStats: db.prepare(`INSERT INTO session_payload_stats (session_id, last_id, total_bytes)
      VALUES (?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET
        last_id = MAX(session_payload_stats.last_id, excluded.last_id),
        total_bytes = session_payload_stats.total_bytes + excluded.total_bytes`),
    setSessionPayloadStats: db.prepare(`INSERT INTO session_payload_stats (session_id, last_id, total_bytes)
      VALUES (?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET
        last_id = excluded.last_id,
        total_bytes = excluded.total_bytes`),
    totalPayloadBytes: db.prepare('SELECT COALESCE(SUM(total_bytes), 0) AS total FROM session_payload_stats'),
    oldestOtherPayloadSession: db.prepare('SELECT session_id, total_bytes FROM session_payload_stats WHERE session_id != ? ORDER BY last_id ASC LIMIT 1'),
    sessionPayloadCount: db.prepare('SELECT COUNT(*) AS count FROM call_payloads WHERE session_id = ?'),
    nthSessionPayloadId: db.prepare('SELECT id FROM call_payloads WHERE session_id = ? ORDER BY id ASC LIMIT 1 OFFSET ?'),
    deleteSessionPayloadsUpToId: db.prepare('DELETE FROM call_payloads WHERE session_id = ? AND id <= ?'),

    // Erasure & meta
    isErasureDone: db.prepare('SELECT 1 FROM request_erasure_done WHERE effect = ?'),
    insertHold: db.prepare('INSERT OR IGNORE INTO request_erasure_holds (effect, session_id) VALUES (?, ?)'),
    deleteHold: db.prepare('DELETE FROM request_erasure_holds WHERE effect = ?'),
    insertDone: db.prepare('INSERT OR IGNORE INTO request_erasure_done (effect) VALUES (?)'),
    meta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
    freelistCount: db.prepare('PRAGMA freelist_count'),
  }

  let stepWritesSincePrune = STEP_PRUNE_INTERVAL
  let callWritesSincePrune = CALL_PRUNE_INTERVAL

  function getStepsBytes(): number {
    const val = Number((sql.meta.get('steps_bytes') as { value?: string } | undefined)?.value ?? 0)
    return Number.isFinite(val) && val > 0 ? val : 0
  }

  function adjustStepsBytes(delta: number): number {
    if (delta === 0) return getStepsBytes()
    const next = Math.max(0, getStepsBytes() + delta)
    sql.setMeta.run('steps_bytes', String(next))
    return next
  }

  /** Runs strictly outside write transactions; failures are swallowed so committed batches are never re-queued. */
  function maybeIncrementalVacuum() {
    try {
      const free = Number((sql.freelistCount.get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0)
      if (free >= FREELIST_VACUUM_THRESHOLD) {
        options._testHooks?.onIncrementalVacuumAttempt?.()
        db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`)
      }
    } catch {
      // Skip if busy; next write maintenance tick will reclaim.
    }
  }

  function pruneStepsIfNeeded(insertedCount: number, bytesDelta: number): boolean {
    let deleted = false
    if (insertedCount > 0) {
      stepWritesSincePrune += insertedCount
      if (stepWritesSincePrune >= STEP_PRUNE_INTERVAL) {
        stepWritesSincePrune = 0
        const newestId = Number((sql.newestStep.get() as { id?: number } | undefined)?.id ?? 0)
        if (newestId > maxSteps) {
          const cutoff = newestId - maxSteps
          const removedBytes = Number((sql.sumOldStepsBytes.get(cutoff) as { total?: number } | undefined)?.total ?? 0)
          sql.pruneMetaByRowId.run(cutoff)
          const res = sql.pruneStepsByRowId.run(cutoff)
          if (res.changes > 0) {
            deleted = true
            adjustStepsBytes(-removedBytes)
          }
        }
      }
    }
    if (bytesDelta > 0) {
      let currentBytes = getStepsBytes()
      if (currentBytes > maxStepBytes) {
        const target = Math.floor(maxStepBytes * HYSTERESIS_RATIO)
        while (currentBytes > target) {
          const chunk = sql.oldestStepChunk.all() as Array<{ rowid: number, bytes: number }>
          if (!chunk.length) {
            sql.setMeta.run('steps_bytes', '0')
            break
          }
          const isFinalChunk = chunk.length <= 500
          const limit = Math.min(chunk.length, 500)
          if (currentBytes <= maxStepBytes && isFinalChunk && limit === 1) break
          let acc = 0
          let rowsToDelete = 0
          let lastRowId = chunk[0]!.rowid
          for (let i = 0; i < limit; i += 1) {
            const row = chunk[i]!
            // Never delete the sole remaining valid step just to dip below hysteresis.
            if (currentBytes - acc <= maxStepBytes && isFinalChunk && i === limit - 1) break
            acc += Number(row.bytes) || 0
            lastRowId = row.rowid
            rowsToDelete += 1
            if (currentBytes - acc <= target) break
          }
          if (rowsToDelete === 0) break
          sql.pruneMetaByRowId.run(lastRowId)
          const res = sql.pruneStepsByRowId.run(lastRowId)
          if (res.changes === 0) break
          deleted = true
          currentBytes = adjustStepsBytes(-acc)
        }
      }
    }
    return deleted
  }

  /** Reclaims unreferenced blobs for `sessionId` and reconciles `session_payload_stats` from SQL truth. */
  function gcSessionBlobs(sessionId: string): number {
    const manifests = sql.payloadsOfSession.all(sessionId) as Array<{
      id: number, config_hash: string, tools_hash: string, message_hashes_json: string, manifest_bytes: number,
    }>
    if (!manifests.length) {
      sql.eraseBlobs.run(sessionId)
      sql.erasePayloadStats.run(sessionId)
      return 0
    }
    const referenced = new Set<string>()
    let manifestSum = 0
    let maxId = 0
    for (const m of manifests) {
      referenced.add(m.config_hash)
      referenced.add(m.tools_hash)
      const msgHashes = parseJson<string[]>(m.message_hashes_json, [])
      for (const h of msgHashes) referenced.add(h)
      manifestSum += m.manifest_bytes
      if (m.id > maxId) maxId = m.id
    }
    const storedHashes = sql.blobHashesOfSession.all(sessionId) as Array<{ hash: string }>
    const unreferenced: string[] = []
    for (const row of storedHashes) {
      if (!referenced.has(row.hash)) unreferenced.push(row.hash)
    }
    if (unreferenced.length) {
      sql.deleteUnreferencedBlobs.run(sessionId, JSON.stringify(unreferenced))
    }
    const blobBytes = Number((sql.sumSessionBlobBytes.get(sessionId) as { total?: number } | undefined)?.total ?? 0)
    const totalBytes = blobBytes + manifestSum
    sql.setSessionPayloadStats.run(sessionId, maxId, totalBytes)
    return totalBytes
  }

  function pruneCallsIfNeeded(insertedCalls: number): boolean {
    if (insertedCalls <= 0) return false
    callWritesSincePrune += insertedCalls
    if (callWritesSincePrune < CALL_PRUNE_INTERVAL) return false
    callWritesSincePrune = 0
    const newestId = Number((sql.newestCall.get() as { id?: number } | undefined)?.id ?? 0)
    if (newestId <= maxCalls) return false
    const cutoff = newestId - maxCalls
    const affected = (sql.prunedCallPayloadSessions.all(cutoff) as Array<{ session_id: string }>).map(row => row.session_id)
    sql.prunePayloadsByCallRowId.run(cutoff)
    const res = sql.pruneCallsByRowId.run(cutoff)
    for (const sessionId of affected) gcSessionBlobs(sessionId)
    return res.changes > 0
  }

  function prunePayloadsToBudget(activeSessionId: string): boolean {
    let total = Number((sql.totalPayloadBytes.get() as { total?: number } | undefined)?.total ?? 0)
    if (total <= maxPayloadBytes) return false
    const target = Math.floor(maxPayloadBytes * HYSTERESIS_RATIO)
    let deleted = false
    // Prefer evicting oldest whole non-active sessions (summaries in `calls` remain intact).
    while (total > target) {
      const victim = sql.oldestOtherPayloadSession.get(activeSessionId) as { session_id: string, total_bytes: number } | undefined
      if (!victim) break
      sql.erasePayloads.run(victim.session_id)
      sql.eraseBlobs.run(victim.session_id)
      sql.erasePayloadStats.run(victim.session_id)
      total = Math.max(0, total - victim.total_bytes)
      deleted = true
    }
    // Single-session fallback: halve oldest manifests + GC unreferenced blobs until back under target.
    while (total > target) {
      const count = Number((sql.sessionPayloadCount.get(activeSessionId) as { count?: number } | undefined)?.count ?? 0)
      if (count <= 0) {
        total = gcSessionBlobs(activeSessionId)
        break
      }
      // Keep a sole valid call that already satisfies the hard budget instead of deleting it for hysteresis.
      if (count === 1 && total <= maxPayloadBytes) break
      const dropCount = count === 2 && total > maxPayloadBytes
        ? 1
        : Math.max(1, Math.min(count - 1, Math.ceil(count / 2)))
      const effectiveDrop = count === 1 ? 1 : dropCount
      const cutoff = sql.nthSessionPayloadId.get(activeSessionId, effectiveDrop - 1) as { id?: number } | undefined
      if (cutoff?.id === undefined) break
      sql.deleteSessionPayloadsUpToId.run(activeSessionId, cutoff.id)
      total = gcSessionBlobs(activeSessionId)
      deleted = true
    }
    return deleted
  }

  function recordSteps(sessionId: string, steps: readonly Step[]) {
    if (!steps.length) return
    const id = String(sessionId)
    applyLiveBatch(steps.map((step): LiveStepOp => (step.kind === 'thought'
      ? { kind: 'thought', sessionId: id, seq: step.seq, at: step.at, text: step.text }
      : { kind: 'call', sessionId: id, seq: step.seq, at: step.at, callId: step.callId, name: step.name, rawArgs: step.args, status: step.status, result: step.result })))
  }

  type PreparedLiveOp =
    | { kind: 'thought', sessionId: string, seq: number, at: number, text: string, bytes: number }
    | { kind: 'call', sessionId: string, seq: number, at: number, callId: string, name: string, argsJson: string, status: string, resultJson: string, meta: string, resultBytes: number, metaBytes: number, rowBytes: number, rawDigest: string | null }
    | { kind: 'settle', sessionId: string, seq: number, status: string, resultJson: string, meta: string, resultBytes: number, metaBytes: number }

  function prepareLiveOps(ops: readonly LiveStepOp[]): PreparedLiveOp[] {
    const out: PreparedLiveOp[] = new Array(ops.length)
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]!
      const sessionId = String(op.sessionId)
      if (op.kind === 'thought') {
        out[i] = { kind: 'thought', sessionId, seq: op.seq, at: op.at, text: op.text, bytes: Buffer.byteLength(op.text, 'utf8') }
      } else if (op.kind === 'call') {
        const encArgs = encodeStepArgs(op.rawArgs)
        const encRes = encodeStepResult(op.result)
        const meta = settledStateMeta(op.name, callArgStateMeta(op.name, encArgs.parsedArgs), op.status, op.result)
        const metaBytes = Buffer.byteLength(meta, 'utf8')
        const rawDigest = encArgs.modified
          ? traceStepDigest({ seq: op.seq, at: op.at, kind: 'tool', callId: op.callId, name: op.name, args: encArgs.parsedArgs ?? {}, status: op.status })
          : null
        out[i] = {
          kind: 'call', sessionId, seq: op.seq, at: op.at, callId: op.callId, name: op.name,
          argsJson: encArgs.json, status: op.status, resultJson: encRes.json, meta,
          resultBytes: encRes.bytes, metaBytes, rowBytes: encArgs.bytes + encRes.bytes + metaBytes, rawDigest,
        }
      } else {
        const encRes = encodeStepResult(op.result)
        const meta = settledStateMeta(op.name, op.callMeta, op.status, op.result)
        out[i] = {
          kind: 'settle', sessionId, seq: op.seq, status: op.status, resultJson: encRes.json, meta,
          resultBytes: encRes.bytes, metaBytes: Buffer.byteLength(meta, 'utf8'),
        }
      }
    }
    return out
  }

  function applyLiveBatch(ops: readonly LiveStepOp[]) {
    if (!ops.length) return
    const prepared = prepareLiveOps(ops)
    let pruned = false
    db.exec('BEGIN IMMEDIATE')
    try {
      let inserted = 0
      let bytesDelta = 0
      for (const op of prepared) {
        if (op.kind === 'thought') {
          const ins = sql.insertStepIgnore.run(op.sessionId, op.seq, op.at, 'thought', null, null, null, op.text, null, null, op.bytes, null)
          if (ins.changes > 0) {
            inserted += 1
            bytesDelta += op.bytes
          }
        } else if (op.kind === 'call') {
          const ins = sql.insertStepIgnore.run(op.sessionId, op.seq, op.at, 'tool', op.callId, op.name,
            op.argsJson, null, op.status, op.resultJson, op.rowBytes, op.rawDigest)
          if (ins.changes > 0) {
            sql.upsertMeta.run(op.sessionId, op.seq, op.at, op.status, op.name, op.meta)
            inserted += 1
            bytesDelta += op.rowBytes
          } else {
            const existing = sql.stepStateForUpdate.get(op.sessionId, op.seq) as {
              status: string | null, result: string | null, bytes: number, args_bytes: number, text_bytes: number,
            } | undefined
            if (existing && (existing.status !== op.status || existing.result !== op.resultJson)) {
              const nextBytes = existing.args_bytes + existing.text_bytes + op.resultBytes + op.metaBytes
              sql.updateStepSettled.run(op.status, op.resultJson, nextBytes, op.sessionId, op.seq)
              sql.upsertMeta.run(op.sessionId, op.seq, op.at, op.status, op.name, op.meta)
              bytesDelta += nextBytes - existing.bytes
            }
          }
        } else {
          const existing = sql.stepStateForUpdate.get(op.sessionId, op.seq) as {
            status: string | null, result: string | null, bytes: number, args_bytes: number, text_bytes: number,
          } | undefined
          if (existing && (existing.status !== op.status || existing.result !== op.resultJson)) {
            const nextBytes = existing.args_bytes + existing.text_bytes + op.resultBytes + op.metaBytes
            sql.updateStepSettled.run(op.status, op.resultJson, nextBytes, op.sessionId, op.seq)
            sql.settleMeta.run(op.status, op.meta, op.sessionId, op.seq, op.status, op.meta)
            bytesDelta += nextBytes - existing.bytes
          }
        }
      }
      if (bytesDelta !== 0) adjustStepsBytes(bytesDelta)
      pruned = pruneStepsIfNeeded(inserted, bytesDelta)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    if (pruned) maybeIncrementalVacuum()
  }

  /**
   * Records or updates a model call. Returns `true` if a row was actually written/updated,
   * or `false` when fenced by an active erasure hold or settling a non-existent/erased call.
   */
  function recordCall(call: ModelCallSummary, request?: ModelRequest, writeOptions?: { immutableRefs?: boolean }): boolean {
    const id = String(call.sessionId)
    if (!request) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (sql.hasHold.get(id)) {
          db.exec('COMMIT')
          return false
        }
        const res = sql.updateCallSummary.run(
          call.at, call.status, call.provider, call.model, call.attempts,
          call.inputTokens, call.outputTokens, call.durationMs,
          id, call.turn, call.step,
        )
        db.exec('COMMIT')
        return res.changes > 0
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }
    }

    // Phase 1 (lock-free): sanitize, bound, hash, compute exact raw_chars.
    const encoded = encodeModelRequest(request, writeOptions)
    const allHashes = [...encoded.blobs.keys()]
    const allHashesJson = JSON.stringify(allHashes)

    // Phase 2 (short read, no write lock): batch check existing blobs and fetch their compressed sizes.
    const existingRows = sql.existingBlobs.all(allHashesJson, id) as Array<{ hash: string, len: number }>
    const existingLenByHash = new Map<string, number>()
    for (const row of existingRows) existingLenByHash.set(row.hash, Number(row.len))

    // Phase 3 (lock-free): zstd-compress only missing blobs.
    const compressedNew = new Map<string, Buffer>()
    for (const [hash, producer] of encoded.blobs) {
      if (!existingLenByHash.has(hash)) {
        compressedNew.set(hash, compressBlob(producer.json ?? producer.encodeJson()))
      }
    }

    // Standalone admission check: total bytes required if only this call existed.
    let standaloneBytes = encoded.manifestBytes
    for (const len of existingLenByHash.values()) standaloneBytes += len
    for (const buf of compressedNew.values()) standaloneBytes += buf.length

    // Phase 4 (short write transaction): check hold, write summary + payload, reconcile budget.
    options._testHooks?.beforeCallWriteTx?.()
    let deletedAny = false
    db.exec('BEGIN IMMEDIATE')
    try {
      if (sql.hasHold.get(id)) {
        db.exec('COMMIT')
        return false
      }
      const hadCall = Boolean(sql.hasCallRow.get(id, call.turn, call.step))
      sql.upsertCallSummary.run(
        id, call.turn, call.step, call.at, call.status, call.provider, call.model,
        call.attempts, call.inputTokens, call.outputTokens, call.durationMs,
      )

      // Re-verify only the distinct hash set assumed present before acquiring the write lock.
      if (standaloneBytes <= maxPayloadBytes && existingLenByHash.size > 0) {
        const assumedHashes = [...existingLenByHash.keys()]
        const assumedJson = JSON.stringify(assumedHashes)
        const stillPresent = Number((sql.countExistingBlobs.get(assumedJson, id) as { count?: number } | undefined)?.count ?? 0)
        if (stillPresent < assumedHashes.length) {
          const actualRows = sql.existingBlobs.all(assumedJson, id) as Array<{ hash: string, len: number }>
          const actualSet = new Set(actualRows.map(row => row.hash))
          let recheckStandalone = encoded.manifestBytes
          for (const row of actualRows) recheckStandalone += Number(row.len)
          for (const buf of compressedNew.values()) recheckStandalone += buf.length
          for (const hash of assumedHashes) {
            if (!actualSet.has(hash)) {
              const producer = encoded.blobs.get(hash)!
              const buf = compressBlob(producer.json ?? producer.encodeJson())
              compressedNew.set(hash, buf)
              recheckStandalone += buf.length
            }
          }
          standaloneBytes = recheckStandalone
        }
      }

      if (standaloneBytes > maxPayloadBytes) {
        const del = sql.deletePayloadByKey.run(id, call.turn, call.step)
        if (del.changes > 0) {
          gcSessionBlobs(id)
          deletedAny = true
        }
      } else {
        let addedBlobBytes = 0
        for (const [hash, buf] of compressedNew) {
          const r = sql.insertBlob.run(id, hash, buf)
          if (r.changes > 0) addedBlobBytes += buf.length
        }
        const existingPayload = sql.payloadByKey.get(id, call.turn, call.step) as PayloadRow | undefined
        let bytesIncreased = false
        if (existingPayload) {
          sql.updatePayload.run(
            encoded.configHash, encoded.toolsHash, encoded.messageHashesJson, encoded.rawChars, encoded.manifestBytes,
            id, call.turn, call.step,
          )
          gcSessionBlobs(id)
          bytesIncreased = addedBlobBytes > 0 || encoded.manifestBytes > existingPayload.manifest_bytes
          deletedAny = true
        } else {
          const ins = sql.insertPayload.run(
            id, call.turn, call.step, encoded.configHash, encoded.toolsHash, encoded.messageHashesJson, encoded.rawChars, encoded.manifestBytes,
          )
          const delta = addedBlobBytes + encoded.manifestBytes
          sql.addSessionPayloadStats.run(id, Number(ins.lastInsertRowid), delta)
          bytesIncreased = delta > 0
        }
        if (bytesIncreased && prunePayloadsToBudget(id)) deletedAny = true
      }
      if (pruneCallsIfNeeded(hadCall ? 0 : 1)) deletedAny = true
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    if (deletedAny) maybeIncrementalVacuum()
    return true
  }

  function readCallDetail(sessionId: string, turn: number, step: number, maxChars?: number): ModelCallDetail | null {
    const id = String(sessionId)
    let summary: CallSummaryRow | undefined
    let manifest: PayloadRow | undefined
    let messageHashes: string[] = []
    let blobRows: Array<{ hash: string, data: Uint8Array }> = []

    db.exec('BEGIN DEFERRED')
    try {
      summary = sql.callSummaryOf.get(id, turn, step) as unknown as CallSummaryRow | undefined
      if (!summary) {
        db.exec('COMMIT')
        return null
      }
      manifest = sql.payloadByKey.get(id, turn, step) as unknown as PayloadRow | undefined
      if (!manifest || (maxChars !== undefined && manifest.raw_chars > maxChars)) {
        db.exec('COMMIT')
        return { call: toCall(summary), request: null }
      }
      const parsedHashes = parseJson<unknown>(manifest.message_hashes_json, null)
      if (!Array.isArray(parsedHashes) || !parsedHashes.every((h): h is string => typeof h === 'string')) {
        db.exec('COMMIT')
        return { call: toCall(summary), request: null }
      }
      messageHashes = parsedHashes
      const needed = new Set<string>([manifest.config_hash, manifest.tools_hash, ...messageHashes])
      blobRows = sql.fetchBlobs.all(JSON.stringify([...needed]), id) as Array<{ hash: string, data: Uint8Array }>
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }

    const call = toCall(summary)
    const rawByHash = new Map<string, Uint8Array>()
    for (const row of blobRows) rawByHash.set(row.hash, row.data)

    const maxTotalBytes = maxChars !== undefined
      ? Math.max(MAX_DECOMPRESSED_BLOB_BYTES, maxChars * 4 + 1024)
      : MAX_DECOMPRESSED_BLOB_BYTES * 4
    let decompressedBytes = 0
    const parsedByHash = new Map<string, unknown>()
    const decodeHash = (hash: string): { ok: boolean, value: unknown } => {
      if (parsedByHash.has(hash)) return { ok: true, value: parsedByHash.get(hash) }
      const raw = rawByHash.get(hash)
      if (!raw) return { ok: false, value: null }
      const remaining = maxTotalBytes - decompressedBytes
      if (remaining <= 0) return { ok: false, value: null }
      const text = decompressBlob(raw, remaining)
      if (text === null) return { ok: false, value: null }
      decompressedBytes += Buffer.byteLength(text, 'utf8')
      try {
        const value = JSON.parse(text)
        parsedByHash.set(hash, value)
        return { ok: true, value }
      } catch {
        return { ok: false, value: null }
      }
    }

    const configDec = decodeHash(manifest.config_hash)
    const toolsDec = decodeHash(manifest.tools_hash)
    if (!configDec.ok || !toolsDec.ok || !configDec.value || typeof configDec.value !== 'object' || Array.isArray(configDec.value) || !Array.isArray(toolsDec.value)) {
      return { call, request: null }
    }
    const messages: unknown[] = new Array(messageHashes.length)
    for (let i = 0; i < messageHashes.length; i += 1) {
      const msgDec = decodeHash(messageHashes[i]!)
      if (!msgDec.ok) return { call, request: null }
      messages[i] = msgDec.value
    }
    const request: ModelRequest = {
      provider: summary.provider,
      model: summary.model,
      config: configDec.value as Readonly<Record<string, unknown>>,
      messages,
      tools: toolsDec.value,
    }
    return { call, request }
  }

  function checkpointErasure() {
    db.exec('PRAGMA busy_timeout = 0')
    try {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number, log?: number, checkpointed?: number } | undefined
      return checkpoint?.busy === 0 && checkpoint.log === checkpoint.checkpointed
    } finally {
      db.exec('PRAGMA busy_timeout = 3000')
    }
  }

  function eraseSessionRequestTables(sessionId: string) {
    sql.eraseCalls.run(sessionId)
    sql.erasePayloads.run(sessionId)
    sql.eraseBlobs.run(sessionId)
    sql.erasePayloadStats.run(sessionId)
  }

  // Live callbacks and retries use a separate connection. The triggers + transaction hold check fence both
  // until the cold owner verifies the rewritten native inputs, including fork copies.
  function eraseSessionRequests(effect: string, sessions: readonly string[], verifiedCold = false) {
    if (sql.isErasureDone.get(effect)) return
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const session of new Set(sessions)) {
        sql.insertHold.run(effect, session)
        eraseSessionRequestTables(session)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
    if (!checkpointErasure()) throw new Error('Model request erasure awaits a durable checkpoint')
    if (verifiedCold) {
      db.exec('PRAGMA synchronous = FULL')
      try {
        db.exec('BEGIN IMMEDIATE')
        try {
          sql.deleteHold.run(effect)
          sql.insertDone.run(effect)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch {}
          throw error
        }
      } finally {
        try { db.exec('PRAGMA synchronous = NORMAL') } catch {}
      }
    }
    maybeIncrementalVacuum()
  }

  /**
   * Erases matched step positions and all stored requests of `sessionId`.
   * Precondition: caller must invoke in cold state (session producer stopped and pending live batches drained),
   * as step writes do not install an erasure hold fence.
   */
  function eraseSteps(sessionId: string, positions: readonly { seq: number, digest: string }[]) {
    const id = String(sessionId)
    db.exec('BEGIN IMMEDIATE')
    try {
      let removedStepBytes = 0
      for (const { seq, digest } of positions) {
        const row = sql.atPosition.get(id, seq) as unknown as StepRow | undefined
        if (!row) continue
        const matched = row.raw_digest ? row.raw_digest === digest : traceStepDigest(toStep(row)) === digest
        if (matched) {
          removedStepBytes += Number(row.bytes) || 0
          sql.removeStep.run(id, seq)
          sql.removeMeta.run(id, seq)
        }
      }
      if (removedStepBytes > 0) adjustStepsBytes(-removedStepBytes)
      // A request contains history as well as the step being replaced. Deleting the session's requests is the only
      // conservative erasure that cannot leave a later prompt carrying the erased content.
      if (positions.length) eraseSessionRequestTables(id)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
    // v3 always runs with secure_delete=ON from creation, so no legacy one-shot VACUUM is needed.
    const checkpointed = checkpointErasure()
    if (checkpointed) maybeIncrementalVacuum()
    return checkpointed
  }

  const resolveEntryStep = (id: string, entry: MetaIndexEntry): Step => {
    if (entry.status === 'completed' && entry.meta) {
      if (entry.name === 'write' || entry.name === 'edit' || entry.name === 'str_replace_editor' || entry.name === 'apply_patch') {
        return { seq: entry.seq, at: entry.at, kind: 'tool', callId: '', name: entry.name, args: parseJson<object>(entry.meta, {}), status: entry.status }
      }
    }
    const full = sql.pageStepBySeq.get(id, entry.seq) as unknown as StepRow | undefined
    return full ? toStep(full) : { seq: entry.seq, at: entry.at, kind: 'tool', callId: '', name: entry.name, args: {}, status: entry.status }
  }

  return {
    recordSteps, applyLiveBatch, recordCall, eraseSteps, eraseSessionRequests,
    stepsOf: (sessionId: string, until = Number.MAX_SAFE_INTEGER): Step[] =>
      (sql.ofSession.all(String(sessionId), until) as unknown as StepRow[]).map(toStep),
    sideEffectStepsOf: (sessionId: string, since: number): SideEffectStepRow[] =>
      (sql.sideEffectSteps.all(String(sessionId), since) as Array<{
        at: number, name: string, status: string | null, file_path: string | null, command: string | null,
      }>).map(row => ({
        at: row.at,
        kind: 'tool',
        name: row.name,
        ...(row.status !== null ? { status: row.status } : {}),
        args: {
          ...(row.file_path !== null ? { file_path: row.file_path } : {}),
          ...(row.command !== null ? { command: row.command } : {}),
        },
      })),
    writtenFilesOf: (sessionId: string) => (sql.mutationIndexSteps.all(sessionId) as unknown as MetaIndexEntry[])
      .filter(row => row.name === 'write' || row.name === 'edit')
      .map(row => ({ name: row.name, args: parseJson<object>(row.meta, {}), at: row.at })),
    toolStepsOf: (sessionId: string, { limit = 20, beforeSeq = Number.MAX_SAFE_INTEGER, startedAt = 0, includeUnsettled = true }: {
      limit?: number, beforeSeq?: number, startedAt?: number, includeUnsettled?: boolean,
    } = {}): ToolStepWindow => {
      const id = String(sessionId)
      const capped = Math.min(Math.max(1, Math.trunc(limit) || 20), 50)
      const totalSteps = Number((sql.countToolSteps.get(id) as { count?: number } | undefined)?.count ?? 0)
      if (totalSteps === 0) return { pageSteps: [], totalSteps: 0, hasEarlier: false, stateSteps: [] }
      const rawIndexPage = sql.toolIndexPage.all(id, beforeSeq, capped + 1) as unknown as MetaIndexEntry[]
      const hasEarlier = rawIndexPage.length > capped
      const pageSteps = (hasEarlier ? rawIndexPage.slice(0, capped) : rawIndexPage).reverse().map(entry => resolveEntryStep(id, entry))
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
    },
    callSummaryOf: (sessionId: string, turn: number, step: number): ModelCallSummary | null => {
      const row = sql.callSummaryOf.get(String(sessionId), turn, step) as unknown as CallSummaryRow | undefined
      return row ? toCall(row) : null
    },
    callOf: (sessionId: string, turn: number, step: number): ModelCallDetail | null =>
      readCallDetail(sessionId, turn, step),
    callOfBounded: (sessionId: string, turn: number, step: number, maxJsonChars = MAX_STORED_REQUEST_PARSE_CHARS): ModelCallDetail | null => {
      const detail = readCallDetail(sessionId, turn, step, maxJsonChars)
      return detail ? boundModelCallDetail(detail) : null
    },
    callsOf: (sessionId: string, until = Number.MAX_SAFE_INTEGER): ModelCallSummary[] =>
      (sql.callsOf.all(String(sessionId), until) as unknown as CallSummaryRow[]).map(toCall),
    hasSession: (sessionId: string) => Boolean(sql.hasSession.get(String(sessionId)) || sql.hasCalls.get(String(sessionId))),
    close: () => db.close(),
  }
}
