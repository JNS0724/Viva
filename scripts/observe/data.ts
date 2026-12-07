import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { decompressBlob, MAX_DECOMPRESSED_BLOB_BYTES } from '../../plugins/trace/lib/codec.ts'
import { CONTRACT_VERSION, DEFAULT_MAX_PAYLOAD_BYTES, DEFAULT_MAX_STEP_BYTES } from '../../plugins/trace/lib/store.ts'
import { diagnosticAlias } from '../../src/diagnostics/node/identity.ts'
import { boundModelCallDetail, MAX_STORED_REQUEST_PARSE_CHARS, type ModelCallDetail, type ModelCallSummary, type ModelRequest } from '../../src/shared/trace.ts'
import {
  buildTraceTree,
  createDiagnosticsReader,
  primaryResolvedTargets,
  readDiagnosticIdentity,
  resolveDiagnosticRecord,
  type AliasTarget,
  type DiagnosticRecordView,
  type SpanNode,
  type TraceTreeData,
} from './diagnostics.ts'

export type { AliasTarget, DiagnosticRecordView, SpanNode, TraceTreeData }

const DEFAULT_SLOW_CALL_MS = 10_000
const DEFAULT_TIMELINE_LIMIT = 200
const MAX_TIMELINE_LIMIT = 500
const MAX_STEP_PREVIEW_SOURCE_BYTES = 64 * 1024

export function defaultVivaDataDir(platform = process.platform, env = process.env, home = os.homedir()): string {
  if (env.VIVA_DATA_DIR?.trim()) return path.resolve(env.VIVA_DATA_DIR.trim())
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Viva')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Viva')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Viva')
}

export interface FileFootprint {
  exists: boolean
  bytes: number
  walBytes: number
  shmBytes: number
  totalBytes: number
}

export interface EntityMeta {
  kind: 'main' | 'task' | 'unknown'
  sessionId: string
  conversationId: string | null
  taskId: string | null
  title: string
  cwd: string | null
  status: string | null
  model: string | null
  updatedAt: number
}

export interface OverviewData {
  dataDir: string
  generatedAt: number
  storage: {
    traceDb: FileFootprint & {
      filePath: string
      contractVersion: number | null
      unsupportedVersion: 'legacy' | 'newer' | null
      readError: string | null
      callCount: number
      stepCount: number
      payloadLogicalBytes: number
      payloadBudgetBytes: number
      stepLogicalBytes: number
      stepBudgetBytes: number
    }
    appDb: FileFootprint & {
      readError: string | null
      conversationCount: number
      taskCount: number
      pendingEffectsCount: number
      retryingEffectsCount: number
    }
    memoryDb: FileFootprint
    diagnostics: {
      exists: boolean
      fileCount: number
      totalBytes: number
      hasIdentity: boolean
      loadedRecords: number
    }
  }
  problemCounts: {
    failedOrSlowCalls: number
    failedSteps: number
    diagnosticProblems: number
    pendingEffects: number
  }
}

export interface ProblemCallItem {
  call: ModelCallSummary
  session: EntityMeta
  rawChars: number | null
  reasons: string[]
}

export interface ProblemStepItem {
  sessionId: string
  seq: number
  at: number
  name: string
  status: string
  errorCode: string | null
  argsPreview: string
  session: EntityMeta
}

export interface PendingEffectItem {
  kind: string
  key: string
  attempts: number
  dueAt: number
  cooldownUntil: number
  overdueMs: number
  payloadPreview: string
}

export interface ProblemsData {
  slowCallMs: number
  calls: ProblemCallItem[]
  steps: ProblemStepItem[]
  diagnostics: DiagnosticRecordView[]
  effects: PendingEffectItem[]
}

export interface SessionListItem {
  session: EntityMeta
  callCount: number
  failedCalls: number
  retriedCalls: number
  slowCalls: number
  stepCount: number
  failedSteps: number
  totalInputTokens: number
  totalOutputTokens: number
  totalDurationMs: number
  payloadBytes: number
  lastAt: number
}

export interface TimelineCallItem {
  itemKind: 'call'
  at: number
  call: ModelCallSummary
  rawChars: number | null
  manifestBytes: number | null
  hasPayload: boolean
}

export interface TimelineStepItem {
  itemKind: 'step'
  at: number
  seq: number
  kind: 'thought' | 'tool'
  name: string | null
  status: string | null
  preview: string
  bytes: number
}

export interface TimelineDiagItem {
  itemKind: 'diagnostic'
  at: number
  scope: 'session' | 'conversation'
  record: DiagnosticRecordView
}

export type SessionTimelineItem = TimelineCallItem | TimelineStepItem | TimelineDiagItem

export interface SessionTimelineData {
  session: EntityMeta
  summary: {
    callCount: number
    failedCalls: number
    stepCount: number
    failedSteps: number
    diagCount: number
    totalInputTokens: number
    totalOutputTokens: number
    totalDurationMs: number
    payloadBytes: number
  }
  hasMore: boolean
  nextCursor: string | null
  items: SessionTimelineItem[]
}

export interface CallDetailWithDelta {
  detail: ModelCallDetail
  rawChars: number | null
  manifestBytes: number | null
  compressedBytes: number | null
  previousStep: { turn: number, step: number } | null
  changedMessageIndices: number[]
  unchangedPrefixCount: number
  deltaTruncated: boolean
}

export interface StepDetailData {
  sessionId: string
  seq: number
  at: number
  kind: string
  callId: string | null
  name: string | null
  status: string | null
  text: string | null
  args: unknown
  result: unknown
  meta: unknown
  bytes: number
}

interface TimelineCursor {
  at: number
  kind: 0 | 1 | 2
  turn?: number
  step?: number
  seq?: number
  dSeq?: number
  dId?: string
}

function timelineKindRank(item: SessionTimelineItem): 0 | 1 | 2 {
  return item.itemKind === 'call' ? 0 : item.itemKind === 'step' ? 1 : 2
}

/** Strict global descending total order shared across all streams, cursor bounds, and UI display. */
function compareTimelineDesc(a: SessionTimelineItem, b: SessionTimelineItem): number {
  if (a.at !== b.at) return b.at - a.at
  const ka = timelineKindRank(a)
  const kb = timelineKindRank(b)
  if (ka !== kb) return kb - ka
  if (a.itemKind === 'call' && b.itemKind === 'call') {
    if (a.call.turn !== b.call.turn) return b.call.turn - a.call.turn
    return b.call.step - a.call.step
  }
  if (a.itemKind === 'step' && b.itemKind === 'step') return b.seq - a.seq
  if (a.itemKind === 'diagnostic' && b.itemKind === 'diagnostic') {
    if (a.record.sequence !== b.record.sequence) return b.record.sequence - a.record.sequence
    return a.record.id === b.record.id ? 0 : (b.record.id > a.record.id ? 1 : -1)
  }
  return 0
}

function timelineCursorOf(item: SessionTimelineItem): TimelineCursor {
  if (item.itemKind === 'call') return { at: item.at, kind: 0, turn: item.call.turn, step: item.call.step }
  if (item.itemKind === 'step') return { at: item.at, kind: 1, seq: item.seq }
  return { at: item.at, kind: 2, dSeq: item.record.sequence, dId: item.record.id }
}

function encodeTimelineCursor(c: TimelineCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')
}

function decodeTimelineCursor(raw?: string): TimelineCursor | null {
  if (!raw || raw.length > 512) return null
  try {
    const p = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<TimelineCursor>
    if (typeof p.at !== 'number' || !Number.isFinite(p.at)) return null
    if (p.kind === 0 && typeof p.turn === 'number' && Number.isSafeInteger(p.turn) && typeof p.step === 'number' && Number.isSafeInteger(p.step)) {
      return { at: p.at, kind: 0, turn: p.turn, step: p.step }
    }
    if (p.kind === 1 && typeof p.seq === 'number' && Number.isSafeInteger(p.seq)) {
      return { at: p.at, kind: 1, seq: p.seq }
    }
    if (p.kind === 2 && typeof p.dSeq === 'number' && Number.isFinite(p.dSeq) && typeof p.dId === 'string') {
      return { at: p.at, kind: 2, dSeq: p.dSeq, dId: p.dId }
    }
    return null
  } catch {
    return null
  }
}

function isOmittedMessagesMarker(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') return false
  const rec = msg as { role?: unknown, content?: unknown }
  if (rec.role !== 'developer' || !Array.isArray(rec.content) || rec.content.length !== 1) return false
  const first = rec.content[0] as { type?: unknown } | undefined
  return first?.type === 'omitted-messages'
}

function statSize(file: string): number {
  try { return fs.statSync(file).size } catch { return 0 }
}

function fileFootprint(file: string): FileFootprint {
  const exists = fs.existsSync(file)
  const bytes = exists ? statSize(file) : 0
  const walBytes = statSize(`${file}-wal`)
  const shmBytes = statSize(`${file}-shm`)
  return { exists, bytes, walBytes, shmBytes, totalBytes: bytes + walBytes + shmBytes }
}

/**
 * Short-lived read-only SQLite helper: opens `{ readOnly: true }`, sets `query_only = ON` and
 * `busy_timeout = 1000`, executes `fn`, and ALWAYS closes immediately so Viva's WAL checkpoints never stall.
 */
function withReadOnlyDb<T>(file: string, fn: (db: DatabaseSync) => T, fallback: T, onError?: (msg: string) => void): T {
  if (!fs.existsSync(file)) return fallback
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;')
    return fn(db)
  } catch (err) {
    onError?.(err instanceof Error ? err.message : String(err))
    return fallback
  } finally {
    try { db?.close() } catch {}
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function readContractVersion(db: DatabaseSync): number | null {
  if (!hasTable(db, 'meta')) return null
  return Number((db.prepare("SELECT value FROM meta WHERE key = 'contract_version'").get() as { value?: string } | undefined)?.value ?? 0) || null
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function clipPreview(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function summarizeArgs(rawArgs: string | null): string {
  if (!rawArgs) return ''
  const parsed = safeJson<Record<string, unknown> | null>(rawArgs, null)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const primary = parsed.file_path ?? parsed.path ?? parsed.command ?? parsed.query ?? parsed.pattern ?? parsed.url ?? parsed.title ?? parsed.goal
    if (typeof primary === 'string' && primary.trim()) return clipPreview(primary, 120)
  }
  return clipPreview(rawArgs, 120)
}

function unknownEntity(sessionId: string): EntityMeta {
  return {
    kind: 'unknown', sessionId, conversationId: null, taskId: null,
    title: `会话 ${sessionId.slice(0, 8)}`, cwd: null, status: null, model: null, updatedAt: 0,
  }
}

export function createObserverStore(dataDir: string) {
  const root = path.resolve(dataDir)
  const traceFile = path.join(root, 'trace.db')
  const appFile = path.join(root, 'app.db')
  const memoryFile = path.join(root, 'memory', 'memory.db')
  const diagDir = path.join(root, 'diagnostics')
  const diagReader = createDiagnosticsReader(diagDir)

  /** Only reads v3 trace.db; legacy v1/v2 files short-circuit immediately so the user is prompted to delete them. */
  function withTraceV3<T>(fn: (db: DatabaseSync) => T, fallback: T): T {
    return withReadOnlyDb(traceFile, (db) => {
      if (readContractVersion(db) !== CONTRACT_VERSION) return fallback
      return fn(db)
    }, fallback)
  }

  function readAppContext(opts?: { includeEffects?: boolean }) {
    const entitiesBySession = new Map<string, EntityMeta>()
    const conversationTitleById = new Map<string, { title: string, sessionId: string | null }>()
    const taskTitleById = new Map<string, string>()
    const effects: PendingEffectItem[] = []

    withReadOnlyDb(appFile, (db) => {
      if (hasTable(db, 'conversations')) {
        const rows = db.prepare(`
          SELECT id, title, session_id, cwd, model, updated_at, deleted_at
          FROM conversations
          ORDER BY updated_at DESC
          LIMIT 2000
        `).all() as Array<{
          id: string, title: string, session_id: string | null, cwd: string | null, model: string | null, updated_at: number, deleted_at: number | null,
        }>
        for (const row of rows) {
          const title = row.title?.trim() || `对话 ${row.id.slice(0, 8)}`
          conversationTitleById.set(row.id, { title, sessionId: row.session_id })
          if (row.session_id && !entitiesBySession.has(row.session_id)) {
            entitiesBySession.set(row.session_id, {
              kind: 'main', sessionId: row.session_id, conversationId: row.id, taskId: null,
              title, cwd: row.cwd, status: row.deleted_at ? 'deleted' : 'active',
              model: row.model, updatedAt: Number(row.updated_at) || 0,
            })
          }
        }
        if (hasTable(db, 'messages')) {
          // Reverse integer PK scan stopping at 2,000 live rows (zero coroutine, zero temp B-tree, exact even after deletions).
          const msgSessions = db.prepare(`
            SELECT session_id, conversation_id
            FROM messages
            ORDER BY id DESC
            LIMIT 2000
          `).all() as Array<{ session_id: string | null, conversation_id: string }>
          for (const row of msgSessions) {
            if (!row.session_id || entitiesBySession.has(row.session_id)) continue
            const conv = conversationTitleById.get(row.conversation_id)
            entitiesBySession.set(row.session_id, {
              kind: 'main', sessionId: row.session_id, conversationId: row.conversation_id, taskId: null,
              title: conv?.title ?? `对话 ${row.conversation_id.slice(0, 8)}`,
              cwd: null, status: null, model: null, updatedAt: 0,
            })
          }
        }
      }

      if (hasTable(db, 'background_tasks')) {
        const rows = db.prepare(`
          SELECT id,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.title') ELSE NULL END AS title,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.segmentId') ELSE NULL END AS segment_id,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.cwd') ELSE NULL END AS cwd,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.status') ELSE NULL END AS status,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.model') ELSE NULL END AS model,
            CASE WHEN json_valid(task) THEN COALESCE(json_extract(task, '$.endedAt'), json_extract(task, '$.lastTouchAt'), json_extract(task, '$.startedAt'), 0) ELSE 0 END AS updated_at
          FROM background_tasks
          ORDER BY rowid DESC
          LIMIT 1000
        `).all() as Array<{
          id: string, title: unknown, segment_id: unknown, cwd: unknown, status: unknown, model: unknown, updated_at: unknown,
        }>
        for (const row of rows) {
          const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : `后台任务 ${row.id.slice(0, 8)}`
          taskTitleById.set(row.id, title)
          entitiesBySession.set(row.id, {
            kind: 'task', sessionId: row.id,
            conversationId: typeof row.segment_id === 'string' ? row.segment_id : null,
            taskId: row.id, title,
            cwd: typeof row.cwd === 'string' ? row.cwd : null,
            status: typeof row.status === 'string' ? row.status : null,
            model: typeof row.model === 'string' ? row.model : null,
            updatedAt: Number(row.updated_at) || 0,
          })
        }
      }

      if (opts?.includeEffects && hasTable(db, 'effects')) {
        const now = Date.now()
        const rows = db.prepare('SELECT kind, key, SUBSTR(payload, 1, 200) AS payload_head, attempts, due_at, cooldown_until FROM effects ORDER BY attempts DESC, due_at ASC LIMIT 200').all() as Array<{
          kind: string, key: string, payload_head: string, attempts: number, due_at: number, cooldown_until: number,
        }>
        for (const row of rows) {
          effects.push({
            kind: row.kind, key: row.key,
            attempts: Number(row.attempts) || 0,
            dueAt: Number(row.due_at) || 0,
            cooldownUntil: Number(row.cooldown_until) || 0,
            overdueMs: Math.max(0, now - (Number(row.due_at) || now)),
            payloadPreview: clipPreview(row.payload_head ?? '', 160),
          })
        }
      }
    }, undefined)

    return { entitiesBySession, conversationTitleById, taskTitleById, effects }
  }

  /** Lightweight single-session metadata lookup used by `sessionTimeline` (avoids loading all conversations/tasks & 3k HMACs). */
  function readSessionMeta(sessionId: string): EntityMeta {
    return withReadOnlyDb(appFile, (db) => {
      if (hasTable(db, 'background_tasks')) {
        const task = db.prepare(`
          SELECT id,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.title') ELSE NULL END AS title,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.segmentId') ELSE NULL END AS segment_id,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.cwd') ELSE NULL END AS cwd,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.status') ELSE NULL END AS status,
            CASE WHEN json_valid(task) THEN json_extract(task, '$.model') ELSE NULL END AS model,
            CASE WHEN json_valid(task) THEN COALESCE(json_extract(task, '$.endedAt'), json_extract(task, '$.lastTouchAt'), json_extract(task, '$.startedAt'), 0) ELSE 0 END AS updated_at
          FROM background_tasks WHERE id = ?
        `).get(sessionId) as {
          id: string, title: unknown, segment_id: unknown, cwd: unknown, status: unknown, model: unknown, updated_at: unknown,
        } | undefined
        if (task) {
          const title = typeof task.title === 'string' && task.title.trim() ? task.title.trim() : `后台任务 ${task.id.slice(0, 8)}`
          return {
            kind: 'task', sessionId: task.id,
            conversationId: typeof task.segment_id === 'string' ? task.segment_id : null,
            taskId: task.id, title,
            cwd: typeof task.cwd === 'string' ? task.cwd : null,
            status: typeof task.status === 'string' ? task.status : null,
            model: typeof task.model === 'string' ? task.model : null,
            updatedAt: Number(task.updated_at) || 0,
          }
        }
      }
      if (hasTable(db, 'conversations')) {
        const conv = db.prepare(`
          SELECT id, title, session_id, cwd, model, updated_at, deleted_at
          FROM conversations WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1
        `).get(sessionId) as {
          id: string, title: string, session_id: string, cwd: string | null, model: string | null, updated_at: number, deleted_at: number | null,
        } | undefined
        if (conv) {
          return {
            kind: 'main', sessionId, conversationId: conv.id, taskId: null,
            title: conv.title?.trim() || `对话 ${conv.id.slice(0, 8)}`,
            cwd: conv.cwd, status: conv.deleted_at ? 'deleted' : 'active',
            model: conv.model, updatedAt: Number(conv.updated_at) || 0,
          }
        }
        if (hasTable(db, 'messages')) {
          const msgRows = db.prepare(`
            SELECT session_id, conversation_id FROM messages
            ORDER BY id DESC LIMIT 2000
          `).all() as Array<{ session_id: string | null, conversation_id: string }>
          const msg = msgRows.find(r => r.session_id === sessionId)
          if (msg?.conversation_id) {
            const parent = db.prepare('SELECT id, title FROM conversations WHERE id = ?').get(msg.conversation_id) as { id: string, title: string } | undefined
            return {
              kind: 'main', sessionId, conversationId: msg.conversation_id, taskId: null,
              title: parent?.title?.trim() || `对话 ${msg.conversation_id.slice(0, 8)}`,
              cwd: null, status: null, model: null, updatedAt: 0,
            }
          }
        }
      }
      return unknownEntity(sessionId)
    }, unknownEntity(sessionId))
  }

  function listTraceSessionIds(): string[] {
    return withTraceV3((db) => {
      const set = new Set<string>()
      for (const r of db.prepare('SELECT DISTINCT session_id FROM calls LIMIT 2000').all() as Array<{ session_id: string }>) set.add(r.session_id)
      for (const r of db.prepare('SELECT DISTINCT session_id FROM step_meta LIMIT 2000').all() as Array<{ session_id: string }>) set.add(r.session_id)
      return [...set]
    }, [])
  }

  function buildAliasMap(appCtx: ReturnType<typeof readAppContext>): Map<string, AliasTarget> {
    const identity = readDiagnosticIdentity(diagDir)
    const aliasMap = new Map<string, AliasTarget>()
    if (!identity) return aliasMap

    for (const [sid, meta] of appCtx.entitiesBySession) {
      aliasMap.set(diagnosticAlias(identity, sid), {
        kind: meta.kind === 'task' ? 'task' : 'session', rawId: sid, sessionId: sid, title: meta.title,
      })
    }
    for (const [cid, conv] of appCtx.conversationTitleById) {
      aliasMap.set(diagnosticAlias(identity, cid), {
        kind: 'conversation', rawId: cid, sessionId: conv.sessionId, title: conv.title,
      })
    }
    for (const [tid, title] of appCtx.taskTitleById) {
      aliasMap.set(diagnosticAlias(identity, tid), { kind: 'task', rawId: tid, sessionId: tid, title })
    }
    for (const sid of listTraceSessionIds()) {
      const a = diagnosticAlias(identity, sid)
      if (!aliasMap.has(a)) {
        aliasMap.set(a, { kind: 'session', rawId: sid, sessionId: sid, title: `会话 ${sid.slice(0, 8)}` })
      }
    }
    return aliasMap
  }

  function entityOf(appCtx: ReturnType<typeof readAppContext>, sessionId: string): EntityMeta {
    return appCtx.entitiesBySession.get(sessionId) ?? unknownEntity(sessionId)
  }

  function overview(): OverviewData {
    const traceFootprint = fileFootprint(traceFile)
    const appFootprint = fileFootprint(appFile)
    const memoryFootprint = fileFootprint(memoryFile)

    let appReadError: string | null = null
    const appCounts = withReadOnlyDb(appFile, (db) => {
      const conversationCount = hasTable(db, 'conversations')
        ? Number((db.prepare('SELECT COUNT(*) AS c FROM conversations WHERE deleted_at IS NULL').get() as { c: number }).c)
        : 0
      const taskCount = hasTable(db, 'background_tasks')
        ? Number((db.prepare('SELECT COUNT(*) AS c FROM background_tasks').get() as { c: number }).c)
        : 0
      let pendingEffectsCount = 0
      let retryingEffectsCount = 0
      if (hasTable(db, 'effects')) {
        const row = db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END), 0) AS retrying FROM effects').get() as {
          total: number, retrying: number,
        }
        pendingEffectsCount = Number(row.total) || 0
        retryingEffectsCount = Number(row.retrying) || 0
      }
      return { conversationCount, taskCount, pendingEffectsCount, retryingEffectsCount }
    }, { conversationCount: 0, taskCount: 0, pendingEffectsCount: 0, retryingEffectsCount: 0 }, (msg) => { appReadError = msg })

    let traceReadError: string | null = null
    const emptyTraceStats: {
      contractVersion: number | null
      unsupportedVersion: 'legacy' | 'newer' | null
      callCount: number
      stepCount: number
      payloadLogicalBytes: number
      stepLogicalBytes: number
      failedOrSlowCalls: number
      failedSteps: number
    } = {
      contractVersion: null, unsupportedVersion: null, callCount: 0, stepCount: 0,
      payloadLogicalBytes: 0, stepLogicalBytes: 0, failedOrSlowCalls: 0, failedSteps: 0,
    }
    const traceStats = withReadOnlyDb(traceFile, (db) => {
      const contractVersion = readContractVersion(db)
      if (contractVersion !== CONTRACT_VERSION) {
        return {
          ...emptyTraceStats,
          contractVersion,
          unsupportedVersion: contractVersion !== null && contractVersion > CONTRACT_VERSION ? ('newer' as const) : ('legacy' as const),
        }
      }
      const callCount = Number((db.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c)
      const stepCount = Number((db.prepare('SELECT COUNT(*) AS c FROM step_meta').get() as { c: number }).c)
      const payloadLogicalBytes = Number((db.prepare('SELECT COALESCE(SUM(total_bytes), 0) AS t FROM session_payload_stats').get() as { t: number }).t)
      const stepLogicalBytes = Number((db.prepare("SELECT value FROM meta WHERE key = 'steps_bytes'").get() as { value?: string } | undefined)?.value ?? 0) || 0
      const failedOrSlowCalls = Number((db.prepare("SELECT COUNT(*) AS c FROM calls WHERE status = 'failed' OR attempts > 1 OR duration_ms >= ?").get(DEFAULT_SLOW_CALL_MS) as { c: number }).c)
      const failedSteps = Number((db.prepare("SELECT COUNT(*) AS c FROM step_meta WHERE status != 'completed'").get() as { c: number }).c)
      return { contractVersion, unsupportedVersion: null, callCount, stepCount, payloadLogicalBytes, stepLogicalBytes, failedOrSlowCalls, failedSteps }
    }, emptyTraceStats, (msg) => { traceReadError = msg })

    const hasIdentity = readDiagnosticIdentity(diagDir) !== null
    const rawDiag = diagReader.readRaw()
    const diagnosticProblems = rawDiag.records.reduce((count, rec) => count + (rec.isProblem ? 1 : 0), 0)

    return {
      dataDir: root,
      generatedAt: Date.now(),
      storage: {
        traceDb: {
          ...traceFootprint,
          filePath: traceFile,
          contractVersion: traceStats.contractVersion,
          unsupportedVersion: traceStats.unsupportedVersion,
          readError: traceReadError,
          callCount: traceStats.callCount,
          stepCount: traceStats.stepCount,
          payloadLogicalBytes: traceStats.payloadLogicalBytes,
          payloadBudgetBytes: DEFAULT_MAX_PAYLOAD_BYTES,
          stepLogicalBytes: traceStats.stepLogicalBytes,
          stepBudgetBytes: DEFAULT_MAX_STEP_BYTES,
        },
        appDb: {
          ...appFootprint,
          readError: appReadError,
          conversationCount: appCounts.conversationCount,
          taskCount: appCounts.taskCount,
          pendingEffectsCount: appCounts.pendingEffectsCount,
          retryingEffectsCount: appCounts.retryingEffectsCount,
        },
        memoryDb: memoryFootprint,
        diagnostics: {
          exists: fs.existsSync(diagDir),
          fileCount: rawDiag.fileCount,
          totalBytes: rawDiag.totalBytes,
          hasIdentity,
          loadedRecords: rawDiag.records.length,
        },
      },
      problemCounts: {
        failedOrSlowCalls: traceStats.failedOrSlowCalls,
        failedSteps: traceStats.failedSteps,
        diagnosticProblems,
        pendingEffects: appCounts.pendingEffectsCount,
      },
    }
  }

  function problems(opts?: { slowCallMs?: number, limit?: number }): ProblemsData {
    const slowCallMs = Math.max(500, Math.trunc(opts?.slowCallMs ?? DEFAULT_SLOW_CALL_MS) || DEFAULT_SLOW_CALL_MS)
    const limit = Math.min(200, Math.max(10, Math.trunc(opts?.limit ?? 60) || 60))
    const appCtx = readAppContext({ includeEffects: true })

    const traceProblems = withTraceV3((db) => {
      const calls: ProblemCallItem[] = []
      const steps: ProblemStepItem[] = []

      const callRows = db.prepare(`
        SELECT top.session_id, top.turn, top.step, top.at, top.status, top.provider, top.model, top.attempts,
               top.input_tokens, top.output_tokens, top.duration_ms, p.raw_chars
        FROM (
          SELECT session_id, turn, step, at, status, provider, model, attempts,
                 input_tokens, output_tokens, duration_ms
          FROM calls
          WHERE status = 'failed' OR attempts > 1 OR duration_ms >= ?
          ORDER BY at DESC LIMIT ?
        ) AS top
        LEFT JOIN call_payloads p ON p.session_id = top.session_id AND p.turn = top.turn AND p.step = top.step
        ORDER BY top.at DESC
      `).all(slowCallMs, limit) as Array<{
        session_id: string, turn: number, step: number, at: number, status: ModelCallSummary['status'],
        provider: string, model: string, attempts: number, input_tokens: number | null,
        output_tokens: number | null, duration_ms: number | null, raw_chars: number | null,
      }>
      for (const r of callRows) {
        const reasons: string[] = []
        if (r.status === 'failed') reasons.push('failed')
        if (r.attempts > 1) reasons.push(`retry×${r.attempts}`)
        if (r.duration_ms !== null && r.duration_ms >= slowCallMs) reasons.push(`slow ${(r.duration_ms / 1000).toFixed(1)}s`)
        calls.push({
          call: {
            sessionId: r.session_id, turn: r.turn, step: r.step, at: r.at, status: r.status,
            provider: r.provider, model: r.model, attempts: r.attempts,
            inputTokens: r.input_tokens, outputTokens: r.output_tokens, durationMs: r.duration_ms,
          },
          session: entityOf(appCtx, r.session_id),
          rawChars: r.raw_chars ?? null,
          reasons,
        })
      }

      const stepRows = db.prepare(`
        SELECT top.session_id, top.seq, top.at, top.name, top.status, top.meta,
               SUBSTR(COALESCE(s.args, ''), 1, 512) AS args_head
        FROM (
          SELECT session_id, seq, at, name, status, meta
          FROM step_meta
          WHERE status != 'completed'
          ORDER BY at DESC LIMIT ?
        ) AS top
        LEFT JOIN steps s ON s.session_id = top.session_id AND s.seq = top.seq
        ORDER BY top.at DESC
      `).all(limit) as Array<{
        session_id: string, seq: number, at: number, name: string | null, status: string, args_head: string, meta: string | null,
      }>
      for (const r of stepRows) {
        steps.push({
          sessionId: r.session_id, seq: r.seq, at: r.at, name: r.name ?? 'tool', status: r.status,
          errorCode: r.status === 'failed' && r.meta ? r.meta : null,
          argsPreview: summarizeArgs(r.args_head),
          session: entityOf(appCtx, r.session_id),
        })
      }
      return { calls, steps }
    }, { calls: [], steps: [] })

    const aliasMap = buildAliasMap(appCtx)
    const rawDiag = diagReader.readRaw()
    const diagProblems = rawDiag.records.filter(r => r.isProblem).slice(0, limit).map(r => resolveDiagnosticRecord(r, aliasMap))
    return { slowCallMs, calls: traceProblems.calls, steps: traceProblems.steps, diagnostics: diagProblems, effects: appCtx.effects }
  }

  function sessions(opts?: { filter?: string, query?: string, limit?: number }): SessionListItem[] {
    const filter = opts?.filter ?? 'all'
    const query = (opts?.query ?? '').trim().toLowerCase()
    const limit = Math.min(300, Math.max(10, Math.trunc(opts?.limit ?? 100) || 100))
    const appCtx = readAppContext()

    const bySession = new Map<string, SessionListItem>()
    const ensure = (sid: string): SessionListItem => {
      let item = bySession.get(sid)
      if (!item) {
        const meta = entityOf(appCtx, sid)
        item = {
          session: meta,
          callCount: 0, failedCalls: 0, retriedCalls: 0, slowCalls: 0, stepCount: 0, failedSteps: 0,
          totalInputTokens: 0, totalOutputTokens: 0, totalDurationMs: 0, payloadBytes: 0,
          lastAt: meta.updatedAt,
        }
        bySession.set(sid, item)
      }
      return item
    }

    withTraceV3((db) => {
      const callRows = db.prepare(`
        SELECT session_id,
          COUNT(*) AS call_count,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_calls,
          SUM(CASE WHEN attempts > 1 THEN 1 ELSE 0 END) AS retried_calls,
          SUM(CASE WHEN duration_ms >= ? THEN 1 ELSE 0 END) AS slow_calls,
          COALESCE(SUM(input_tokens), 0) AS in_tokens,
          COALESCE(SUM(output_tokens), 0) AS out_tokens,
          COALESCE(SUM(duration_ms), 0) AS dur_ms,
          MAX(at) AS max_at
        FROM calls
        GROUP BY session_id
      `).all(DEFAULT_SLOW_CALL_MS) as Array<{
        session_id: string, call_count: number, failed_calls: number, retried_calls: number, slow_calls: number,
        in_tokens: number, out_tokens: number, dur_ms: number, max_at: number,
      }>
      for (const r of callRows) {
        const item = ensure(r.session_id)
        item.callCount = Number(r.call_count) || 0
        item.failedCalls = Number(r.failed_calls) || 0
        item.retriedCalls = Number(r.retried_calls) || 0
        item.slowCalls = Number(r.slow_calls) || 0
        item.totalInputTokens = Number(r.in_tokens) || 0
        item.totalOutputTokens = Number(r.out_tokens) || 0
        item.totalDurationMs = Number(r.dur_ms) || 0
        if (r.max_at > item.lastAt) item.lastAt = r.max_at
      }

      const stepRows = db.prepare(`
        SELECT session_id,
          COUNT(*) AS step_count,
          SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END) AS failed_steps,
          MAX(at) AS max_at
        FROM step_meta
        GROUP BY session_id
      `).all() as Array<{ session_id: string, step_count: number, failed_steps: number, max_at: number }>
      for (const r of stepRows) {
        const item = ensure(r.session_id)
        item.stepCount = Number(r.step_count) || 0
        item.failedSteps = Number(r.failed_steps) || 0
        if (r.max_at > item.lastAt) item.lastAt = r.max_at
      }

      const statRows = db.prepare('SELECT session_id, total_bytes FROM session_payload_stats').all() as Array<{ session_id: string, total_bytes: number }>
      for (const r of statRows) ensure(r.session_id).payloadBytes = Number(r.total_bytes) || 0
    }, undefined)

    for (const sid of appCtx.entitiesBySession.keys()) ensure(sid)

    let list = [...bySession.values()]
    if (filter === 'main') list = list.filter(i => i.session.kind === 'main')
    else if (filter === 'task') list = list.filter(i => i.session.kind === 'task')
    else if (filter === 'errors') list = list.filter(i => i.failedCalls > 0 || i.retriedCalls > 0 || i.failedSteps > 0 || i.slowCalls > 0)

    if (query) {
      list = list.filter(i =>
        i.session.sessionId.toLowerCase().includes(query)
        || (i.session.conversationId?.toLowerCase().includes(query) ?? false)
        || i.session.title.toLowerCase().includes(query)
        || (i.session.cwd?.toLowerCase().includes(query) ?? false),
      )
    }

    list.sort((a, b) => b.lastAt - a.lastAt)
    return list.slice(0, limit)
  }

  function sessionTimeline(sessionId: string, opts?: { limit?: number, cursor?: string }): SessionTimelineData {
    const id = String(sessionId)
    const limit = Math.min(MAX_TIMELINE_LIMIT, Math.max(20, Math.trunc(opts?.limit ?? DEFAULT_TIMELINE_LIMIT) || DEFAULT_TIMELINE_LIMIT))
    const fetchLimit = limit + 1
    const cursor = decodeTimelineCursor(opts?.cursor)
    const meta = readSessionMeta(id)

    const callQ: TimelineCallItem[] = []
    const stepQ: TimelineStepItem[] = []
    const diagQ: TimelineDiagItem[] = []
    let callCount = 0
    let failedCalls = 0
    let stepCount = 0
    let failedSteps = 0
    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalDurationMs = 0
    let payloadBytes = 0

    withTraceV3((db) => {
      const agg = db.prepare(`
        SELECT COUNT(*) AS call_count,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_calls,
          COALESCE(SUM(input_tokens), 0) AS in_tokens,
          COALESCE(SUM(output_tokens), 0) AS out_tokens,
          COALESCE(SUM(duration_ms), 0) AS dur_ms
        FROM calls WHERE session_id = ?
      `).get(id) as { call_count: number, failed_calls: number, in_tokens: number, out_tokens: number, dur_ms: number }
      callCount = Number(agg.call_count) || 0
      failedCalls = Number(agg.failed_calls) || 0
      totalInputTokens = Number(agg.in_tokens) || 0
      totalOutputTokens = Number(agg.out_tokens) || 0
      totalDurationMs = Number(agg.dur_ms) || 0

      const callWhere = !cursor
        ? 'session_id = ?'
        : cursor.kind === 0
          ? 'session_id = ? AND (at, turn, step) < (?, ?, ?)'
          : 'session_id = ? AND at <= ?'
      const callParams: Array<string | number> = !cursor
        ? [id, fetchLimit]
        : cursor.kind === 0
          ? [id, cursor.at, cursor.turn!, cursor.step!, fetchLimit]
          : [id, cursor.at, fetchLimit]
      const callRows = db.prepare(`
        SELECT top.session_id, top.turn, top.step, top.at, top.status, top.provider, top.model, top.attempts,
               top.input_tokens, top.output_tokens, top.duration_ms, p.raw_chars, p.manifest_bytes,
               CASE WHEN p.id IS NOT NULL THEN 1 ELSE 0 END AS has_payload
        FROM (
          SELECT session_id, turn, step, at, status, provider, model, attempts,
                 input_tokens, output_tokens, duration_ms
          FROM calls
          WHERE ${callWhere}
          ORDER BY at DESC, turn DESC, step DESC
          LIMIT ?
        ) AS top
        LEFT JOIN call_payloads p ON p.session_id = top.session_id AND p.turn = top.turn AND p.step = top.step
        ORDER BY top.at DESC, top.turn DESC, top.step DESC
      `).all(...callParams) as Array<{
        session_id: string, turn: number, step: number, at: number, status: ModelCallSummary['status'],
        provider: string, model: string, attempts: number, input_tokens: number | null,
        output_tokens: number | null, duration_ms: number | null, raw_chars: number | null,
        manifest_bytes: number | null, has_payload: number,
      }>
      for (const r of callRows) {
        callQ.push({
          itemKind: 'call', at: r.at,
          call: {
            sessionId: r.session_id, turn: r.turn, step: r.step, at: r.at, status: r.status,
            provider: r.provider, model: r.model, attempts: r.attempts,
            inputTokens: r.input_tokens, outputTokens: r.output_tokens, durationMs: r.duration_ms,
          },
          rawChars: r.raw_chars ?? null, manifestBytes: r.manifest_bytes ?? null, hasPayload: r.has_payload === 1,
        })
      }

      stepCount = Number((db.prepare('SELECT COUNT(*) AS c FROM steps WHERE session_id = ?').get(id) as { c: number }).c)
      failedSteps = Number((db.prepare("SELECT COUNT(*) AS c FROM step_meta WHERE session_id = ? AND status != 'completed'").get(id) as { c: number }).c)

      const stepWhere = !cursor
        ? 'session_id = ?'
        : cursor.kind === 2
          ? 'session_id = ? AND at <= ?'
          : cursor.kind === 1
            ? 'session_id = ? AND (at, seq) < (?, ?)'
            : 'session_id = ? AND at < ?'
      const stepParams: Array<string | number> = !cursor
        ? [id, fetchLimit, id]
        : cursor.kind === 2
          ? [id, cursor.at, fetchLimit, id]
          : cursor.kind === 1
            ? [id, cursor.at, cursor.seq!, fetchLimit, id]
            : [id, cursor.at, fetchLimit, id]
      const stepRows = db.prepare(`
        SELECT s.seq, s.at, s.kind, s.name, s.status, s.bytes,
          CASE WHEN OCTET_LENGTH(s.text) <= ${MAX_STEP_PREVIEW_SOURCE_BYTES} THEN SUBSTR(s.text, 1, 240)
               WHEN s.text IS NOT NULL THEN '[文本较大，点击查看详情]' ELSE '' END AS text_head,
          CASE WHEN OCTET_LENGTH(s.args) <= ${MAX_STEP_PREVIEW_SOURCE_BYTES} THEN SUBSTR(s.args, 1, 512)
               WHEN s.args IS NOT NULL THEN '[参数较大，点击查看详情]' ELSE '' END AS args_head
        FROM (
          SELECT seq, at FROM steps
          WHERE ${stepWhere}
          ORDER BY at DESC, seq DESC
          LIMIT ?
        ) AS top
        JOIN steps s ON s.session_id = ? AND s.seq = top.seq
        ORDER BY top.at DESC, top.seq DESC
      `).all(...stepParams) as Array<{
        seq: number, at: number, kind: string, name: string | null, status: string | null,
        text_head: string, args_head: string, bytes: number,
      }>
      for (const r of stepRows) {
        stepQ.push({
          itemKind: 'step', at: r.at, seq: r.seq,
          kind: r.kind === 'thought' ? 'thought' : 'tool',
          name: r.name, status: r.status,
          preview: r.kind === 'thought' ? clipPreview(r.text_head, 160) : summarizeArgs(r.args_head),
          bytes: Number(r.bytes) || 0,
        })
      }

      payloadBytes = Number((db.prepare('SELECT total_bytes FROM session_payload_stats WHERE session_id = ?').get(id) as { total_bytes?: number } | undefined)?.total_bytes ?? 0)
    }, undefined)

    // Compute only 1-3 HMAC aliases for this single session (never full-table 3,000x HMAC work).
    let diagCount = 0
    const identity = readDiagnosticIdentity(diagDir)
    if (identity) {
      const selfSessionAlias = diagnosticAlias(identity, id)
      const selfTaskAlias = meta.taskId ? diagnosticAlias(identity, meta.taskId) : null
      const selfConvAlias = meta.conversationId ? diagnosticAlias(identity, meta.conversationId) : null
      const localAliasMap = new Map<string, AliasTarget>()
      localAliasMap.set(selfSessionAlias, { kind: meta.kind === 'task' ? 'task' : 'session', rawId: id, sessionId: id, title: meta.title })
      if (selfTaskAlias) localAliasMap.set(selfTaskAlias, { kind: 'task', rawId: meta.taskId!, sessionId: id, title: meta.title })
      if (selfConvAlias) localAliasMap.set(selfConvAlias, { kind: 'conversation', rawId: meta.conversationId!, sessionId: id, title: meta.title })

      const rawDiag = diagReader.readRaw()
      const allMatched: TimelineDiagItem[] = []
      for (const rec of rawDiag.records) {
        const recSid = typeof rec.identities.sessionId === 'string' ? rec.identities.sessionId : null
        const recTid = typeof rec.identities.taskId === 'string' ? rec.identities.taskId : null
        const recCid = typeof rec.identities.conversationId === 'string' ? rec.identities.conversationId : null
        let scope: 'session' | 'conversation' | null = null
        if (recSid || recTid) {
          if (recSid === selfSessionAlias || recTid === selfSessionAlias || (selfTaskAlias && recTid === selfTaskAlias)) scope = 'session'
        } else if (selfConvAlias && recCid === selfConvAlias) {
          scope = 'conversation'
        }
        if (scope) {
          diagCount += 1
          allMatched.push({ itemKind: 'diagnostic', at: rec.at, scope, record: resolveDiagnosticRecord(rec, localAliasMap) })
        }
      }
      allMatched.sort(compareTimelineDesc)
      const filtered = cursor
        ? allMatched.filter(it => {
          if (cursor.kind === 2) {
            if (it.at !== cursor.at) return it.at < cursor.at
            if (it.record.sequence !== cursor.dSeq!) return it.record.sequence < cursor.dSeq!
            return it.record.id < cursor.dId!
          }
          return it.at < cursor.at
        })
        : allMatched
      for (const item of filtered.slice(0, fetchLimit)) diagQ.push(item)
    }

    const page: SessionTimelineItem[] = []
    let ci = 0
    let si = 0
    let di = 0
    while (page.length < limit) {
      const c = callQ[ci]
      const s = stepQ[si]
      const d = diagQ[di]
      if (!c && !s && !d) break
      let pick: 'c' | 's' | 'd' = c ? 'c' : s ? 's' : 'd'
      let best: SessionTimelineItem = c ?? s ?? d!
      if (s && compareTimelineDesc(s, best) < 0) { pick = 's'; best = s }
      if (d && compareTimelineDesc(d, best) < 0) { pick = 'd'; best = d }
      page.push(best)
      if (pick === 'c') ci += 1
      else if (pick === 's') si += 1
      else di += 1
    }

    const hasMore = ci < callQ.length || si < stepQ.length || di < diagQ.length
    const nextCursor = hasMore && page.length > 0 ? encodeTimelineCursor(timelineCursorOf(page[page.length - 1]!)) : null
    page.reverse()
    return {
      session: meta,
      summary: { callCount, failedCalls, stepCount, failedSteps, diagCount, totalInputTokens, totalOutputTokens, totalDurationMs, payloadBytes },
      hasMore,
      nextCursor,
      items: page,
    }
  }

  function callDetail(sessionId: string, turn: number, step: number): CallDetailWithDelta | null {
    const id = String(sessionId)
    return withTraceV3((db) => {
      const summaryRow = db.prepare(`
        SELECT session_id, turn, step, at, status, provider, model, attempts, input_tokens, output_tokens, duration_ms
        FROM calls WHERE session_id = ? AND turn = ? AND step = ?
      `).get(id, turn, step) as {
        session_id: string, turn: number, step: number, at: number, status: ModelCallSummary['status'],
        provider: string, model: string, attempts: number, input_tokens: number | null,
        output_tokens: number | null, duration_ms: number | null,
      } | undefined
      if (!summaryRow) return null
      const call: ModelCallSummary = {
        sessionId: summaryRow.session_id, turn: summaryRow.turn, step: summaryRow.step, at: summaryRow.at,
        status: summaryRow.status, provider: summaryRow.provider, model: summaryRow.model, attempts: summaryRow.attempts,
        inputTokens: summaryRow.input_tokens, outputTokens: summaryRow.output_tokens, durationMs: summaryRow.duration_ms,
      }

      const manifest = db.prepare(`
        SELECT id, config_hash, tools_hash, message_hashes_json, raw_chars, manifest_bytes
        FROM call_payloads WHERE session_id = ? AND turn = ? AND step = ?
      `).get(id, turn, step) as {
        id: number, config_hash: string, tools_hash: string, message_hashes_json: string, raw_chars: number, manifest_bytes: number,
      } | undefined
      if (!manifest || manifest.raw_chars > MAX_STORED_REQUEST_PARSE_CHARS) {
        return {
          detail: { call, request: null },
          rawChars: manifest?.raw_chars ?? null,
          manifestBytes: manifest?.manifest_bytes ?? null,
          compressedBytes: null,
          previousStep: null,
          changedMessageIndices: [],
          unchangedPrefixCount: 0,
          deltaTruncated: false,
        }
      }

      const messageHashes = safeJson<string[]>(manifest.message_hashes_json, [])
      const prev = db.prepare(`
        SELECT turn, step, message_hashes_json
        FROM call_payloads WHERE session_id = ? AND id < ?
        ORDER BY id DESC LIMIT 1
      `).get(id, manifest.id) as { turn: number, step: number, message_hashes_json: string } | undefined
      const prevHashes = prev ? safeJson<string[]>(prev.message_hashes_json, []) : []

      let unchangedPrefixCount = 0
      while (unchangedPrefixCount < prevHashes.length && unchangedPrefixCount < messageHashes.length
        && prevHashes[unchangedPrefixCount] === messageHashes[unchangedPrefixCount]) {
        unchangedPrefixCount += 1
      }
      const changedMessageIndices: number[] = []
      for (let i = unchangedPrefixCount; i < messageHashes.length; i += 1) {
        if (prevHashes[i] !== messageHashes[i]) changedMessageIndices.push(i)
      }

      const needed = [...new Set([manifest.config_hash, manifest.tools_hash, ...messageHashes])]
      const blobRows = db.prepare(`
        SELECT b.hash, b.data
        FROM json_each(?) AS j
        CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value
      `).all(JSON.stringify(needed), id) as Array<{ hash: string, data: Uint8Array }>

      let compressedBytes = manifest.manifest_bytes
      const rawByHash = new Map<string, Uint8Array>()
      for (const r of blobRows) {
        rawByHash.set(r.hash, r.data)
        compressedBytes += r.data.byteLength
      }

      const maxTotalBytes = Math.max(MAX_DECOMPRESSED_BLOB_BYTES, MAX_STORED_REQUEST_PARSE_CHARS * 4 + 1024)
      let usedBytes = 0
      const parsedByHash = new Map<string, unknown>()
      const decode = (h: string): { ok: boolean, value: unknown } => {
        if (parsedByHash.has(h)) return { ok: true, value: parsedByHash.get(h) }
        const data = rawByHash.get(h)
        if (!data) return { ok: false, value: null }
        const remaining = maxTotalBytes - usedBytes
        if (remaining <= 0) return { ok: false, value: null }
        const text = decompressBlob(data, remaining)
        if (text === null) return { ok: false, value: null }
        usedBytes += Buffer.byteLength(text, 'utf8')
        try {
          const val = JSON.parse(text)
          parsedByHash.set(h, val)
          return { ok: true, value: val }
        } catch {
          return { ok: false, value: null }
        }
      }

      const cfg = decode(manifest.config_hash)
      const tools = decode(manifest.tools_hash)
      let request: ModelRequest | null = null
      if (cfg.ok && tools.ok && cfg.value && typeof cfg.value === 'object' && !Array.isArray(cfg.value) && Array.isArray(tools.value)) {
        const messages: unknown[] = []
        let allOk = true
        for (const h of messageHashes) {
          const dec = decode(h)
          if (!dec.ok) { allOk = false; break }
          messages.push(dec.value)
        }
        if (allOk) {
          request = { provider: call.provider, model: call.model, config: cfg.value as Readonly<Record<string, unknown>>, messages, tools: tools.value }
        }
      }

      const bounded = boundModelCallDetail({ call, request })
      const deltaTruncated = Boolean(
        request && bounded.request && (
          bounded.request.messages.length !== request.messages.length
          || (bounded.request.messages.length >= 3
            && isOmittedMessagesMarker(bounded.request.messages[2])
            && !isOmittedMessagesMarker(request.messages[2]))
        ),
      )
      return {
        detail: bounded,
        rawChars: manifest.raw_chars,
        manifestBytes: manifest.manifest_bytes,
        compressedBytes,
        previousStep: prev ? { turn: prev.turn, step: prev.step } : null,
        changedMessageIndices: deltaTruncated ? [] : changedMessageIndices,
        unchangedPrefixCount: deltaTruncated ? 0 : unchangedPrefixCount,
        deltaTruncated,
      }
    }, null)
  }

  function stepDetail(sessionId: string, seq: number): StepDetailData | null {
    const id = String(sessionId)
    return withTraceV3((db) => {
      const row = db.prepare(`
        SELECT s.session_id, s.seq, s.at, s.kind, s.call_id, s.name, s.status, s.text, s.args, s.result, s.bytes, m.meta
        FROM steps s
        LEFT JOIN step_meta m ON m.session_id = s.session_id AND m.seq = s.seq
        WHERE s.session_id = ? AND s.seq = ?
      `).get(id, seq) as {
        session_id: string, seq: number, at: number, kind: string, call_id: string | null, name: string | null,
        status: string | null, text: string | null, args: string | null, result: string | null, bytes: number, meta: string | null,
      } | undefined
      if (!row) return null
      return {
        sessionId: row.session_id, seq: row.seq, at: row.at, kind: row.kind, callId: row.call_id,
        name: row.name, status: row.status, text: row.text,
        args: row.args ? safeJson<unknown>(row.args, row.args) : null,
        result: row.result ? safeJson<unknown>(row.result, row.result) : null,
        meta: row.meta ? safeJson<unknown>(row.meta, row.meta) : null,
        bytes: Number(row.bytes) || 0,
      }
    }, null)
  }

  function diagnostics(opts?: {
    component?: string, operation?: string, onlyProblems?: boolean, traceId?: string, query?: string, limit?: number,
  }): { totalLoaded: number, items: DiagnosticRecordView[] } {
    const aliasMap = readDiagnosticIdentity(diagDir) ? buildAliasMap(readAppContext()) : new Map<string, AliasTarget>()
    const diag = diagReader.readResolved(aliasMap)
    const limit = Math.min(500, Math.max(10, Math.trunc(opts?.limit ?? 150) || 150))
    const query = (opts?.query ?? '').trim().toLowerCase()
    const traceFilter = (opts?.traceId ?? '').trim().toLowerCase()

    let list = diag.records
    if (opts?.component) list = list.filter(r => r.component === opts.component)
    if (opts?.operation) list = list.filter(r => r.operation === opts.operation)
    if (opts?.onlyProblems) list = list.filter(r => r.isProblem)
    if (traceFilter) list = list.filter(r => r.traceId.toLowerCase() === traceFilter)
    if (query) {
      list = list.filter(r =>
        r.operation.toLowerCase().includes(query)
        || r.event.toLowerCase().includes(query)
        || (r.reason?.toLowerCase().includes(query) ?? false)
        || (r.stage?.toLowerCase().includes(query) ?? false)
        || r.traceId.toLowerCase().includes(query)
        || r.spanId.toLowerCase().includes(query)
        || primaryResolvedTargets(r).some(target =>
          target.title.toLowerCase().includes(query) || target.rawId.toLowerCase().includes(query)),
      )
    }
    return { totalLoaded: diag.records.length, items: list.slice(0, limit) }
  }

  function traceTree(traceId: string): TraceTreeData | null {
    const aliasMap = readDiagnosticIdentity(diagDir) ? buildAliasMap(readAppContext()) : new Map<string, AliasTarget>()
    return buildTraceTree(diagReader.readResolved(aliasMap).records, traceId)
  }

  function jump(rawQuery: string): {
    kind: 'session' | 'trace' | 'search'
    sessionId?: string
    traceId?: string
    query?: string
  } {
    const q = rawQuery.trim()
    if (!q) return { kind: 'search', query: '' }

    // 1. Exact PK-indexed point lookups first (never full-scans conversations).
    const directAppSession = withReadOnlyDb(appFile, (db) => {
      if (hasTable(db, 'conversations')) {
        const byId = db.prepare('SELECT session_id FROM conversations WHERE id = ?').get(q) as { session_id?: string | null } | undefined
        if (byId?.session_id) return byId.session_id
      }
      if (hasTable(db, 'background_tasks')) {
        const task = db.prepare('SELECT id FROM background_tasks WHERE id = ?').get(q) as { id?: string } | undefined
        if (task?.id) return task.id
      }
      return null
    }, null)
    if (directAppSession) return { kind: 'session', sessionId: directAppSession }

    const directTraceHit = withTraceV3((db) => (
      Boolean(db.prepare('SELECT 1 FROM calls WHERE session_id = ? LIMIT 1').get(q))
      || Boolean(db.prepare('SELECT 1 FROM step_meta WHERE session_id = ? LIMIT 1').get(q))
      || Boolean(db.prepare('SELECT 1 FROM steps WHERE session_id = ? LIMIT 1').get(q))
    ), false)
    if (directTraceHit) return { kind: 'session', sessionId: q }

    // 2. Bounded recent context + HMAC alias / traceId lookup.
    const appCtx = readAppContext()
    if (appCtx.entitiesBySession.has(q)) return { kind: 'session', sessionId: q }
    const lower = q.toLowerCase()
    if (/^[a-f0-9]{32}$/.test(lower)) {
      const aliasHit = buildAliasMap(appCtx).get(lower)
      if (aliasHit?.sessionId) return { kind: 'session', sessionId: aliasHit.sessionId }
      if (diagReader.readRaw().records.some(r => r.traceId.toLowerCase() === lower)) {
        return { kind: 'trace', traceId: lower }
      }
    }
    return { kind: 'search', query: q }
  }

  return {
    dataDir: root,
    overview,
    problems,
    sessions,
    sessionTimeline,
    callDetail,
    stepDetail,
    diagnostics,
    traceTree,
    jump,
  }
}

export type ObserverStore = ReturnType<typeof createObserverStore>
