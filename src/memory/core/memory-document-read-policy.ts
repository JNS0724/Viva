import { dailyPath, digestPath } from '../contracts/memory-file-contract.ts'
import type { MemoryFileDependency } from '../contracts/records.ts'
import type { MemorySourceReference } from '../contracts/service.ts'
import type { MemoryNotes } from './ports/notes.ts'
import type { MemorySource } from './ports/store.ts'
import { inspectMemoryDocumentText, stripTrustedMemoryLinks } from './memory-dream-material.ts'
import type { DocumentSnapshot, DocumentSourceRef, MemoryDocuments, MemoryPhysicalFile, ReadMemoryPhysicalFile } from './ports/documents.ts'
import { documentSourceProofCurrent } from './memory-source-proof.ts'
import { traceLineHistory, type MemoryLineChange, type MemoryLineRevision } from './memory-line-history.ts'

type ReadNotes = Pick<MemoryNotes, 'read' | 'registered' | 'registeredAt' | 'references' | 'snapshot' | 'sources'>
type ReadDocuments = Pick<MemoryDocuments, 'read' | 'registered'> & Partial<Pick<MemoryDocuments, 'revisionHistory' | 'registeredPaths'>>
type FileLocation = { workspace: string, path: string }
type PhysicalSnapshot = (workspace: string, path: string) => MemoryPhysicalFile | null
const locationKey = (workspace: string, path: string) => JSON.stringify([workspace, path])
const MAX_READ_BATCH_FILES = 512
export const MEMORY_DOCUMENT_READ_CONCURRENCY = 3

export interface MemoryDocumentEvidenceCache {
  workspacePaths: Map<string, string[]>
  readable: Map<string, boolean>
  sources: Map<string, MemorySource | undefined>
  tokens: Map<string, string | null>
  originalAllowed: Map<string, boolean>
}

export function createEvidenceCache(): MemoryDocumentEvidenceCache {
  return {
    workspacePaths: new Map(),
    readable: new Map(),
    sources: new Map(),
    tokens: new Map(),
    originalAllowed: new Map(),
  }
}

export interface MemoryDocumentReadBatch {
  load(files: readonly FileLocation[], phaseSignal?: AbortSignal): Promise<void>
  read(workspace: string, path: string): MemoryDocumentView | null
  readStrict?(workspace: string, path: string): MemoryDocumentView | null
  physical(workspace: string, path: string): MemoryPhysicalFile | null
  readObservation(workspace: string, path: string): MemoryDocumentView | null | undefined
  managementRead(workspace: string, path: string): MemoryDocumentManagementView | null
  managementObservation(workspace: string, path: string): MemoryDocumentManagementView | null | undefined
  /** A confirmed missing file returns null; an unread or unavailable file returns undefined. */
  observedRevision(workspace: string, path: string): string | null | undefined
  incomplete(): boolean
}

/** Single authorized view shared by Dream and all file retrieval paths. */
export interface MemoryDocumentView {
  id: string
  workspace: string
  kind: 'daily' | 'digest'
  path: string
  revision: string
  usageVersion: number
  policyToken: string
  day?: string
  session?: string
  updatedAt: number
  markdown: string
  sources: MemorySourceReference[]
  sourceTokens: DocumentSourceRef[]
  backing: DocumentSnapshot | null
}
export function fileDependency(view: MemoryDocumentView): MemoryFileDependency {
  const { workspace, id, path, revision, usageVersion, policyToken } = view
  const sourceRanges = mergeDocumentSources(view.sourceTokens)
    .map(({ id: sourceId, spans }) => ({ sourceId, ...(spans ? { spans } : {}) }))
  return { workspace, id, path, revision, usageVersion, policyToken, sourceRanges }
}

/** Trusted management projection only; never an input to model retrieval/injection. */
export interface MemoryDocumentManagementView extends MemoryDocumentView { enabled: boolean }

export function mergeDocumentSources(refs: readonly DocumentSourceRef[]): DocumentSourceRef[] {
  const merged = new Map<string, DocumentSourceRef>()
  for (const ref of refs) {
    const previous = merged.get(ref.id)
    if (previous && previous.token !== ref.token) throw new Error('memory-document-source-version')
    const spans = previous ? previous.spans && ref.spans ? [...previous.spans, ...ref.spans] : undefined : ref.spans
    const ranges: Array<{ start: number, end: number }> = []
    for (const span of [...spans ?? []].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const last = ranges.at(-1)
      if (last && span.start <= last.end) last.end = Math.max(last.end, span.end)
      else ranges.push({ ...span })
    }
    const dependencyOnly = previous ? Boolean(previous.dependencyOnly && ref.dependencyOnly) : Boolean(ref.dependencyOnly)
    const next: DocumentSourceRef = {
      id: ref.id,
      token: ref.token,
      ...(spans ? { spans: ranges } : {}),
      ...(dependencyOnly ? { dependencyOnly: true } : {}),
    }
    merged.set(ref.id, next)
  }
  return [...merged.values()]
}

/** Source and prose validation is shared with write jobs; backend-issued hashes are
 * removed only from their exact trusted path/metadata positions for credential checks. */
export function createMemoryDocumentEvidence({ notes, documents, hash, source, readable, allowsText, proseIndependentOfSource = false }: {
  notes: Pick<MemoryNotes, 'snapshot' | 'registeredForSources'>, documents: ReadDocuments, hash(text: string): string,
  source(id: string): MemorySource | undefined, readable(id: string): boolean,
  allowsText(text: string, source: MemorySource): boolean,
  /** Opt-in when `allowsText` inspects only `text` (independent of `source`), allowing single-pass prose validation. */
  proseIndependentOfSource?: boolean,
}) {
  const sourceIndependentAllows = proseIndependentOfSource
  const lookupReadable = (id: string, cache?: MemoryDocumentEvidenceCache): boolean => {
    if (!cache) return readable(id)
    const cached = cache.readable.get(id)
    if (cached !== undefined) return cached
    const ok = readable(id)
    cache.readable.set(id, ok)
    return ok
  }
  const lookupSource = (id: string, cache?: MemoryDocumentEvidenceCache): MemorySource | undefined => {
    if (!cache) return source(id)
    if (cache.sources.has(id)) return cache.sources.get(id)
    const value = source(id)
    cache.sources.set(id, value)
    return value
  }
  const workspaceDocPaths = (workspace: string, cache?: MemoryDocumentEvidenceCache, strict = false): string[] => {
    if (strict) return documents.registered(workspace).map(doc => doc.path)
    if (cache) {
      const cached = cache.workspacePaths.get(workspace)
      if (cached) return cached
    }
    const resolved = documents.registeredPaths
      ? documents.registeredPaths(workspace)
      : documents.registered(workspace).map(doc => doc.path)
    cache?.workspacePaths.set(workspace, resolved)
    return resolved
  }
  const refsCurrent = (refs: readonly DocumentSourceRef[], cache?: MemoryDocumentEvidenceCache) => {
    if (!refs.length) return false
    const missingTokenIds: string[] = []
    const seen = new Set<string>()
    for (const ref of refs) {
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      if (!lookupReadable(ref.id, cache)) return false
      if (!cache || !cache.tokens.has(ref.id)) missingTokenIds.push(ref.id)
    }
    let latest: Map<string, string> | undefined
    if (missingTokenIds.length) {
      latest = new Map(notes.snapshot(missingTokenIds).map(item => [item.id, item.token]))
      if (cache) {
        for (const id of missingTokenIds) cache.tokens.set(id, latest.get(id) ?? null)
      }
    }
    return refs.every(ref => {
      const original = lookupSource(ref.id, cache)
      const token = cache ? cache.tokens.get(ref.id) : latest?.get(ref.id)
      return Boolean(original?.text && token && documentSourceProofCurrent(ref, original.text, token))
    })
  }
  const materialAllowed = (text: string, refs: readonly DocumentSourceRef[], cache?: MemoryDocumentEvidenceCache, strict = false) => {
    const uniqueIds: string[] = []
    const originals: Array<MemorySource & { text: string }> = []
    const seen = new Set<string>()
    for (const ref of refs) {
      if (seen.has(ref.id)) continue
      seen.add(ref.id)
      const original = lookupSource(ref.id, cache)
      if (!original?.text) return false
      uniqueIds.push(ref.id)
      originals.push(original as MemorySource & { text: string })
    }
    if (!originals.length) return true
    const scoped = notes.registeredForSources(uniqueIds)
    const workspaces = [...new Set([
      ...scoped.map(note => note.workspace),
      ...originals.map(original => hash(JSON.stringify([original.scope, original.context, original.project ?? null]))),
    ])]
    const paths = [
      ...scoped.map(note => note.path),
      ...workspaces.flatMap(workspace => workspaceDocPaths(workspace, cache, strict)),
      ...originals.flatMap(original => original.session ? [`session/dialog/${hash(original.session)}.jsonl`] : []),
    ]
    const prose = inspectMemoryDocumentText(text, paths, originals.flatMap(original =>
      original.session ? [{ key: 'session_id', value: original.session }] : []))
    if (sourceIndependentAllows && !allowsText(prose, originals[0]!)) return false
    for (const original of originals) {
      if (!sourceIndependentAllows && !allowsText(prose, original)) return false
      if (original.author === 'manual') {
        const inspectedOriginal = stripTrustedMemoryLinks(original.text, paths)
        if (!allowsText(inspectedOriginal, original)) return false
        continue
      }
      if (sourceIndependentAllows && cache) {
        const key = `${original.id}:${original.version}`
        const cached = cache.originalAllowed.get(key)
        if (cached !== undefined) {
          if (!cached) return false
          continue
        }
        const ok = allowsText(original.text, original)
        cache.originalAllowed.set(key, ok)
        if (!ok) return false
      } else if (!allowsText(original.text, original)) {
        return false
      }
    }
    return true
  }
  return { refsCurrent, materialAllowed }
}

export function createMemoryDocumentReadPolicy({ notes, documents, hash, refsCurrent, materialAllowed, reference, readPhysicalFile, revision }: {
  notes: ReadNotes
  documents: ReadDocuments
  hash(text: string): string
  /** Includes source version, authorization and any caller-specific project binding. */
  refsCurrent(refs: readonly DocumentSourceRef[], cache?: MemoryDocumentEvidenceCache): boolean
  materialAllowed(text: string, refs: readonly DocumentSourceRef[], cache?: MemoryDocumentEvidenceCache, strict?: boolean): boolean
  reference(id: string): MemorySourceReference | null
  readPhysicalFile?: ReadMemoryPhysicalFile
  revision?: () => number
}) {
  function read(workspace: string, path: string, snapshot?: PhysicalSnapshot, cache?: MemoryDocumentEvidenceCache): MemoryDocumentView | null {
    try { return readAccepted(workspace, path, false, undefined, snapshot, cache, false) ?? null } catch { return null }
  }
  function readStrict(workspace: string, path: string, snapshot?: PhysicalSnapshot, cache?: MemoryDocumentEvidenceCache): MemoryDocumentView | null {
    return readAccepted(workspace, path, false, undefined, snapshot, cache, true) ?? null
  }
  function readAccepted(workspace: string, path: string, includeDisabled = false, acceptedDigest?: DocumentSnapshot, snapshot?: PhysicalSnapshot, cache?: MemoryDocumentEvidenceCache, strict = false): MemoryDocumentManagementView | null {
    const registered = path.startsWith('daily/') ? notes.registeredAt(workspace, path) : undefined
    const physical = snapshot?.(workspace, path)
    const note = registered ? notes.read(registered.key, physical) : undefined
    if (note && note.fileRevision !== registered?.file_revision) return null
    const digest = path.startsWith('digest/') ? acceptedDigest ?? documents.read(workspace, path, { includeDisabled, physical }) : null
    if (!note && !digest) return null
    const refs = note ? notes.references(note.key) : digest!.sources
    const enabled = note?.enabled ?? digest!.enabled
    if (!enabled && !includeDisabled) return null
    const markdown = note ? note.document : digest!.markdown
    if (!refsCurrent(refs, cache) || !materialAllowed(markdown, refs, cache, strict)) return null
    const combined = mergeDocumentSources(refs)
    const sources: MemorySourceReference[] = []
    for (const ref of combined) {
      const value = reference(ref.id)
      if (!value) return null
      if (!ref.dependencyOnly) sources.push(value)
    }
    const revision = note ? note.fileRevision : digest!.revision
    const usageVersion = note ? note.revision : digest!.usageVersion
    const policyToken = hash(JSON.stringify([revision, usageVersion, combined]))
    return {
      id: note ? `daily:${hash(note.key)}` : digest!.id, workspace, kind: note ? 'daily' : 'digest', path,
      revision, usageVersion, policyToken, enabled, ...(note ? { day: note.day, session: note.session } : {}), updatedAt: note?.updatedAt ?? 0,
      markdown, sources, sourceTokens: combined, backing: digest,
    }
  }
  function readBatch(signal?: AbortSignal, maxFiles = MAX_READ_BATCH_FILES): MemoryDocumentReadBatch | undefined {
    const readPhysical = readPhysicalFile
    if (!readPhysical) return
    const loaded = new Map<string, MemoryPhysicalFile | null>()
    let incomplete = false
    let cacheRevision = revision?.()
    let evidenceCache = createEvidenceCache()
    const readCache = new Map<string, MemoryDocumentView | null>()
    const strictCache = new Map<string, MemoryDocumentView | null>()
    const mgmtCache = new Map<string, MemoryDocumentManagementView | null>()
    const resetDerived = () => {
      cacheRevision = revision?.()
      evidenceCache = createEvidenceCache()
      readCache.clear()
      strictCache.clear()
      mgmtCache.clear()
    }
    const syncDerived = () => {
      if (revision !== undefined && revision() !== cacheRevision) resetDerived()
    }
    const snapshot: PhysicalSnapshot = (workspace, path) => loaded.get(locationKey(workspace, path)) ?? null

    const load = async (files: readonly FileLocation[], phaseSignal?: AbortSignal) => {
      resetDerived()
      const active = signal && phaseSignal ? AbortSignal.any([signal, phaseSignal]) : signal ?? phaseSignal
      const queue = new Map<string, FileLocation>()
      for (const file of files) {
        if (active?.aborted) break
        const key = locationKey(file.workspace, file.path)
        if (loaded.has(key) || queue.has(key)) continue
        if (queue.size + loaded.size >= maxFiles) { incomplete = true; break }
        // Legacy or invalid locators are conclusively unusable without physical I/O.
        if (!/^[a-f0-9]{64}$/u.test(file.workspace)
          || !(dailyPath.safeParse(file.path).success || digestPath.safeParse(file.path).success)) {
          loaded.set(key, null)
        } else queue.set(key, file)
      }
      const tasks = queue.entries()
      await Promise.all(Array.from({ length: Math.min(queue.size, MEMORY_DOCUMENT_READ_CONCURRENCY) }, async () => {
        for (const [key, file] of tasks) {
          if (active?.aborted) break
          try {
            loaded.set(key, await readPhysical(file.workspace, file.path, active))
          } catch {
            incomplete = true
          }
        }
      }))
      incomplete ||= Boolean(active?.aborted || files.some(file => !loaded.has(locationKey(file.workspace, file.path))))
      resetDerived()
    }
    function observe<T>(
      workspace: string,
      path: string,
      cache: Map<string, T> | null,
      build: (snapshot: PhysicalSnapshot, evidence: MemoryDocumentEvidenceCache) => T,
    ) {
      const key = locationKey(workspace, path)
      if (signal?.aborted || !loaded.has(key)) return undefined
      if (!snapshot(workspace, path)) return null
      syncDerived()
      if (cache && cache.has(key)) return cache.get(key)
      let verified = true
      const evidence = cache ? evidenceCache : createEvidenceCache()
      const view = build((area, file) => {
        if (!loaded.has(locationKey(area, file))) verified = false
        return snapshot(area, file)
      }, evidence)
      if (!verified) return undefined
      cache?.set(key, view)
      return view
    }
    const useBatchCache = revision !== undefined
    const readObservation = (workspace: string, path: string) =>
      observe(workspace, path, useBatchCache ? readCache : null, (verified, evidence) => read(workspace, path, verified, evidence))
    const readStrictObservation = (workspace: string, path: string) =>
      observe(workspace, path, useBatchCache ? strictCache : null, (verified, evidence) => readStrict(workspace, path, verified, evidence))
    const managementObservation = (workspace: string, path: string) =>
      observe(workspace, path, useBatchCache ? mgmtCache : null, (verified, evidence) => managementRead(workspace, path, verified, evidence))
    return {
      load, managementObservation, readObservation, physical: snapshot,
      read: (workspace, path) => readObservation(workspace, path) ?? null,
      readStrict: (workspace, path) => readStrictObservation(workspace, path) ?? null,
      managementRead: (workspace, path) => managementObservation(workspace, path) ?? null,
      observedRevision: (workspace, path) => {
        const physical = loaded.get(locationKey(workspace, path))
        return physical === null ? null : physical?.revision
      },
      incomplete: () => incomplete,
    }
  }
  function paths(workspace: string, kind?: 'daily' | 'digest') {
    const paths = [
      ...(kind === 'digest' ? [] : notes.registered().filter(item => item.workspace === workspace).map(item => item.path)),
      ...(kind === 'daily' ? [] : documents.registered(workspace).filter(item => item.state !== 'forgotten').map(item => item.path)),
    ]
    return [...new Set(paths)]
  }
  function list(workspace: string, kind?: 'daily' | 'digest') {
    return paths(workspace, kind).flatMap(path => read(workspace, path) ?? [])
  }
  function managementRead(workspace: string, path: string, snapshot?: PhysicalSnapshot, cache?: MemoryDocumentEvidenceCache): MemoryDocumentManagementView | null {
    try {
      return readAccepted(workspace, path, true, undefined, snapshot, cache)
    } catch { return null }
  }
  function managementList(workspace: string): MemoryDocumentManagementView[] {
    return paths(workspace).flatMap(path => managementRead(workspace, path) ?? [])
  }
  function managementCurrent(before: DocumentSnapshot, policyToken: string, after: DocumentSnapshot, staged?: MemorySource): boolean {
    try {
      // The journal has verified the accepted row and physical hashes. Its own pending
      // replacement is hidden from ordinary reads until the receipt has been committed.
      const accepted = readAccepted(before.workspace, before.path, true, before)
      const existing = staged ? after.sources.filter(ref => ref.id !== staged.id) : after.sources
      return accepted?.policyToken === policyToken && refsCurrent(existing) && materialAllowed(after.markdown, existing)
    } catch { return false }
  }
  function lineHistory(workspace: string, view: MemoryDocumentView, startLine: number, endLine: number): MemoryLineChange | null {
    if (view.kind !== 'digest' || !documents.revisionHistory) return null
    try {
      const liveTokens = new Map(view.sourceTokens.map(ref => [ref.id, ref]))
      const entries = documents.revisionHistory(workspace, view.id, 20)
      const verified: MemoryLineRevision[] = []
      let expectedRevision = view.revision
      for (const entry of entries) {
        if (!entry.before || !entry.after || entry.after.revision !== expectedRevision) break
        const beforeRefs = entry.before.sources
        const covered = beforeRefs.length > 0 && beforeRefs.every(ref => {
          const live = liveTokens.get(ref.id)
          if (!live || live.token !== ref.token) return false
          if (live.spans && (!ref.spans || !ref.spans.every(span => live.spans!.some(parent => parent.start <= span.start && span.end <= parent.end)))) return false
          return true
        })
        if (!covered || !refsCurrent(beforeRefs)) break
        const beforeMarkdown = entry.before.markdown
        const afterMarkdown = entry.after.markdown
        if (verified.length === 0 && afterMarkdown !== view.markdown) break
        if (!materialAllowed(beforeMarkdown, beforeRefs)) break
        verified.push({ at: entry.at, before: beforeMarkdown, after: afterMarkdown })
        expectedRevision = entry.before.revision
      }
      return verified.length ? traceLineHistory(verified, startLine, endLine) : null
    } catch { return null }
  }
  return { read, readStrict, readBatch, paths, list, managementRead, managementList, managementCurrent, lineHistory }
}
