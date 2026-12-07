import fs from 'node:fs'
import path from 'node:path'
import { type DiagnosticIdentity } from '../../src/diagnostics/node/identity.ts'
import { DIAGNOSTIC_FILE } from '../../src/diagnostics/node/quota.ts'

/** Maximum diagnostic bytes read per file tail (bounded & sub-50ms even on a full 100 MB diagnostics directory). */
const MAX_DIAG_TAIL_BYTES_PER_FILE = 1024 * 1024
const MAX_DIAG_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_DIAG_RECORDS_CACHED = 4_000

export interface AliasTarget {
  kind: 'session' | 'conversation' | 'task'
  rawId: string
  sessionId: string | null
  title: string
}

export interface DiagnosticRecordView {
  id: string
  file: string
  time: string
  at: number
  sequence: number
  component: string
  event: string
  operation: string
  stage: string | null
  outcome: string | null
  reason: string | null
  traceId: string
  spanId: string
  parentSpanId: string | null
  links: Array<{ traceId: string, spanId: string }>
  metrics: Record<string, number | boolean>
  identities: Record<string, string | number | null>
  resolved: Partial<Record<'sessionId' | 'conversationId' | 'taskId', AliasTarget>>
  primaryTarget: AliasTarget | null
  isProblem: boolean
}

export type RawDiagnosticRecord = Omit<DiagnosticRecordView, 'resolved' | 'primaryTarget'>

export interface SpanNode {
  spanId: string
  parentSpanId: string | null
  parentMissing: boolean
  component: string
  operation: string
  startAt: number
  endAt: number
  offsetMs: number
  durationMs: number
  outcome: string | null
  reason: string | null
  stages: string[]
  isProblem: boolean
  resolved: Partial<Record<'sessionId' | 'conversationId' | 'taskId', AliasTarget>>
  events: DiagnosticRecordView[]
  children: SpanNode[]
}

export interface TraceTreeData {
  traceId: string
  startAt: number
  endAt: number
  totalDurationMs: number
  eventCount: number
  linkedSessions: AliasTarget[]
  roots: SpanNode[]
}

interface CachedDiagFile {
  mtimeMs: number
  size: number
  readBytes: number
  records: RawDiagnosticRecord[]
}

export function isDiagnosticProblem(rec: {
  event: string, stage: string | null, outcome: string | null, reason: string | null, metrics?: Record<string, number | boolean>,
}): boolean {
  if (rec.outcome && rec.outcome !== 'completed') return true
  if (rec.stage === 'failed') return true
  if (rec.event === 'operation.slow' || rec.event === 'retry.scheduled' || rec.event === 'context.dropped') return true
  if (rec.event === 'process.exit' && rec.reason && rec.reason !== 'normal') return true
  if (rec.event === 'sink.status') {
    if (rec.metrics?.blocked === true || (typeof rec.metrics?.droppedCount === 'number' && rec.metrics.droppedCount > 0)) return true
    if (rec.reason && rec.reason !== 'normal') return true
  }
  if (rec.event === 'health' && (rec.stage === 'unavailable' || rec.metrics?.ok === false)) return true
  return false
}

export function primaryResolvedTargets(rec: Pick<DiagnosticRecordView, 'identities' | 'resolved'>): AliasTarget[] {
  const hasConcrete = typeof rec.identities.sessionId === 'string' || typeof rec.identities.taskId === 'string'
  if (hasConcrete) {
    const out: AliasTarget[] = []
    if (rec.resolved.sessionId) out.push(rec.resolved.sessionId)
    if (rec.resolved.taskId && rec.resolved.taskId.sessionId !== rec.resolved.sessionId?.sessionId) {
      out.push(rec.resolved.taskId)
    }
    return out
  }
  return rec.resolved.conversationId ? [rec.resolved.conversationId] : []
}

export function resolveDiagnosticRecord(rec: RawDiagnosticRecord, aliasMap: Map<string, AliasTarget>): DiagnosticRecordView {
  const resolved: DiagnosticRecordView['resolved'] = {}
  for (const key of ['sessionId', 'conversationId', 'taskId'] as const) {
    const raw = rec.identities[key]
    if (typeof raw === 'string') {
      const hit = aliasMap.get(raw)
      if (hit) resolved[key] = hit
    }
  }
  const primaryTarget = primaryResolvedTargets({ identities: rec.identities, resolved })[0] ?? null
  return { ...rec, resolved, primaryTarget }
}

export function readDiagnosticIdentity(diagDir: string): DiagnosticIdentity | null {
  const file = path.join(diagDir, 'identity.json')
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 1024) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DiagnosticIdentity>
    if (parsed.version === 1 && typeof parsed.runId === 'string' && typeof parsed.salt === 'string' && /^[a-f0-9]{64}$/.test(parsed.salt)) {
      return parsed as DiagnosticIdentity
    }
  } catch {}
  return null
}

export function createDiagnosticsReader(diagDir: string) {
  /** Active-window tail cache keyed by filename, invalidated on `(mtimeMs, size, readBytes)`. */
  const cache = new Map<string, CachedDiagFile>()

  function readRaw(): { fileCount: number, totalBytes: number, records: RawDiagnosticRecord[] } {
    if (!fs.existsSync(diagDir)) {
      cache.clear()
      return { fileCount: 0, totalBytes: 0, records: [] }
    }
    let entries: Array<{ name: string, full: string, size: number, mtimeMs: number }> = []
    try {
      entries = fs.readdirSync(diagDir)
        .filter(name => DIAGNOSTIC_FILE.test(name))
        .map(name => {
          const full = path.join(diagDir, name)
          const st = fs.statSync(full)
          return { name, full, size: st.size, mtimeMs: st.mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
    } catch {
      return { fileCount: 0, totalBytes: 0, records: [] }
    }

    const totalBytes = entries.reduce((sum, f) => sum + f.size, 0)

    // Two-pass fair tail budget within 4 MiB: guarantee every active component's newest file gets a share first, then distribute remainder.
    const latestByComponent: typeof entries = []
    const seenComponents = new Set<string>()
    for (const entry of entries) {
      const comp = entry.name.split('-')[0] || 'unknown'
      if (!seenComponents.has(comp)) {
        seenComponents.add(comp)
        latestByComponent.push(entry)
      }
    }

    let bytesBudget = MAX_DIAG_TOTAL_BYTES
    const alloc = new Map<string, number>()
    const fairShare = Math.min(MAX_DIAG_TAIL_BYTES_PER_FILE, Math.floor(MAX_DIAG_TOTAL_BYTES / Math.max(1, latestByComponent.length)))
    for (const entry of latestByComponent) {
      if (bytesBudget <= 0) break
      const take = Math.min(entry.size, fairShare, bytesBudget)
      if (take > 0) { alloc.set(entry.name, take); bytesBudget -= take }
    }
    for (const entry of entries) {
      if (bytesBudget <= 0) break
      const cur = alloc.get(entry.name) ?? 0
      const extra = Math.min(entry.size - cur, MAX_DIAG_TAIL_BYTES_PER_FILE - cur, bytesBudget)
      if (extra > 0) { alloc.set(entry.name, cur + extra); bytesBudget -= extra }
    }

    const usedNames = new Set<string>()
    const allTailRecords: RawDiagnosticRecord[] = []

    for (const entry of entries) {
      const readBytes = alloc.get(entry.name) ?? 0
      if (readBytes <= 0) continue
      usedNames.add(entry.name)
      const cached = cache.get(entry.name)
      let fileRecords: RawDiagnosticRecord[]
      if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size && cached.readBytes === readBytes) {
        fileRecords = cached.records
      } else {
        fileRecords = []
        let fd: number | null = null
        try {
          fd = fs.openSync(entry.full, 'r')
          const buf = Buffer.allocUnsafe(readBytes)
          const startOffset = Math.max(0, entry.size - readBytes)
          const actual = fs.readSync(fd, buf, 0, readBytes, startOffset)
          let text = buf.subarray(0, actual).toString('utf8')
          if (startOffset > 0) {
            const nl = text.indexOf('\n')
            text = nl >= 0 ? text.slice(nl + 1) : ''
          }
          const lines = text.split('\n')
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i]?.trim()
            if (!line) continue
            let parsed: Record<string, unknown>
            try { parsed = JSON.parse(line) as Record<string, unknown> } catch { continue }
            if (parsed.schemaVersion !== 1 || typeof parsed.time !== 'string' || typeof parsed.event !== 'string' || typeof parsed.operation !== 'string') continue
            const at = Date.parse(parsed.time)
            if (!Number.isFinite(at)) continue
            const stage = typeof parsed.stage === 'string' ? parsed.stage : null
            const outcome = typeof parsed.outcome === 'string' ? parsed.outcome : null
            const reason = typeof parsed.reason === 'string' ? parsed.reason : null
            const metrics = parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)
              ? parsed.metrics as Record<string, number | boolean>
              : {}
            fileRecords.push({
              id: `${entry.name}:${String(parsed.sequence ?? i)}`,
              file: entry.name,
              time: parsed.time,
              at,
              sequence: Number(parsed.sequence) || 0,
              component: typeof parsed.component === 'string' ? parsed.component : 'unknown',
              event: parsed.event,
              operation: parsed.operation,
              stage,
              outcome,
              reason,
              traceId: typeof parsed.traceId === 'string' ? parsed.traceId : '',
              spanId: typeof parsed.spanId === 'string' ? parsed.spanId : '',
              parentSpanId: typeof parsed.parentSpanId === 'string' ? parsed.parentSpanId : null,
              links: Array.isArray(parsed.links)
                ? parsed.links.filter((l): l is { traceId: string, spanId: string } => Boolean(l && typeof l === 'object' && typeof (l as { traceId?: unknown }).traceId === 'string' && typeof (l as { spanId?: unknown }).spanId === 'string'))
                : [],
              metrics,
              identities: parsed.identities && typeof parsed.identities === 'object' && !Array.isArray(parsed.identities)
                ? parsed.identities as Record<string, string | number | null>
                : {},
              isProblem: isDiagnosticProblem({ event: parsed.event, stage, outcome, reason, metrics }),
            })
          }
        } catch {} finally {
          if (fd !== null) try { fs.closeSync(fd) } catch {}
        }
        cache.set(entry.name, { mtimeMs: entry.mtimeMs, size: entry.size, readBytes, records: fileRecords })
      }
      for (const rec of fileRecords) allTailRecords.push(rec)
    }

    for (const key of cache.keys()) if (!usedNames.has(key)) cache.delete(key)

    allTailRecords.sort((a, b) => b.at - a.at || b.sequence - a.sequence)
    return { fileCount: entries.length, totalBytes, records: allTailRecords.slice(0, MAX_DIAG_RECORDS_CACHED) }
  }

  function readResolved(aliasMap: Map<string, AliasTarget>): {
    fileCount: number
    totalBytes: number
    records: DiagnosticRecordView[]
  } {
    const raw = readRaw()
    return {
      fileCount: raw.fileCount,
      totalBytes: raw.totalBytes,
      records: raw.records.map(rec => resolveDiagnosticRecord(rec, aliasMap)),
    }
  }

  return { readRaw, readResolved }
}

export function buildTraceTree(records: readonly DiagnosticRecordView[], traceId: string): TraceTreeData | null {
  const targetTrace = traceId.trim().toLowerCase()
  if (!targetTrace) return null
  const matched = records
    .filter(r => r.traceId.toLowerCase() === targetTrace)
    .sort((a, b) => a.at - b.at || a.sequence - b.sequence)
  if (!matched.length) return null

  let startAt = matched[0]!.at
  let endAt = matched[matched.length - 1]!.at
  const bySpan = new Map<string, SpanNode>()
  const linkedSessions = new Map<string, AliasTarget>()

  for (const rec of matched) {
    for (const target of primaryResolvedTargets(rec)) {
      if (target.sessionId) linkedSessions.set(target.sessionId, target)
    }
    const metricDur = typeof rec.metrics.durationMs === 'number' && rec.metrics.durationMs > 0 ? rec.metrics.durationMs : 0
    const inferredStart = (rec.event === 'operation.end' || rec.event === 'operation.slow') && metricDur > 0
      ? rec.at - metricDur
      : rec.at

    let node = bySpan.get(rec.spanId)
    if (!node) {
      node = {
        spanId: rec.spanId,
        parentSpanId: rec.parentSpanId,
        parentMissing: false,
        component: rec.component,
        operation: rec.operation,
        startAt: inferredStart,
        endAt: rec.at,
        offsetMs: 0,
        durationMs: metricDur,
        outcome: rec.outcome,
        reason: rec.reason,
        stages: [],
        isProblem: rec.isProblem,
        resolved: { ...rec.resolved },
        events: [],
        children: [],
      }
      bySpan.set(rec.spanId, node)
    }
    node.events.push(rec)
    if (inferredStart < node.startAt) node.startAt = inferredStart
    if (rec.at > node.endAt) node.endAt = rec.at
    if (rec.parentSpanId && !node.parentSpanId) node.parentSpanId = rec.parentSpanId
    if (rec.outcome) node.outcome = rec.outcome
    if (rec.reason) node.reason = rec.reason
    if (rec.stage && !node.stages.includes(rec.stage)) node.stages.push(rec.stage)
    if (rec.isProblem) node.isProblem = true
    Object.assign(node.resolved, rec.resolved)
    node.durationMs = Math.max(node.durationMs, node.endAt - node.startAt, metricDur)
    if (node.startAt < startAt) startAt = node.startAt
    if (node.endAt > endAt) endAt = node.endAt
  }

  const roots: SpanNode[] = []
  for (const node of bySpan.values()) {
    node.offsetMs = Math.max(0, node.startAt - startAt)
    if (node.parentSpanId && node.parentSpanId !== node.spanId && bySpan.has(node.parentSpanId)) {
      bySpan.get(node.parentSpanId)!.children.push(node)
    } else {
      node.parentMissing = Boolean(node.parentSpanId && node.parentSpanId !== node.spanId)
      roots.push(node)
    }
  }
  const sortTree = (nodes: SpanNode[]) => {
    nodes.sort((a, b) => a.startAt - b.startAt)
    for (const n of nodes) sortTree(n.children)
  }
  sortTree(roots)

  return {
    traceId: matched[0]!.traceId,
    startAt,
    endAt,
    totalDurationMs: Math.max(1, endAt - startAt),
    eventCount: matched.length,
    linkedSessions: [...linkedSessions.values()],
    roots,
  }
}
