import { webReference, type TaskFileKey, type TaskFileList } from '../shared/file-preview.ts'
import { writtenPath } from './task-session-state.ts'
import { resolveWorkspaceFile } from './workspace-files.ts'
import { t } from '../shared/i18n/translate.ts'

type Owner = TaskFileKey & { cwd: string, title: string }
type Run = {
  owner: Owner, calls: Map<string, { path: string } | { href: string }>,
  links: Map<string, number>, dirty: boolean, queued: Map<string, number>, files: Map<string, number>,
  interrupted: boolean, limited: boolean, version: number, ended: boolean, timer?: ReturnType<typeof setTimeout>,
}
type History = (taskId: string) => { name: string, args: unknown, at: number }[]
const same = (a: Owner, b: TaskFileKey) => a.taskId === b.taskId && a.runId === b.runId && a.segmentId === b.segmentId
const MAX_FILES = 20

/** Only paired, completed writes and fetches are candidates. Never retain tool bodies. */
export function createTaskFiles(root: () => string, lookup: (id: string) => Owner | null,
  history: History, changed: (owner: Owner) => void, now = Date.now) {
  const runs = new Map<string, Run>()
  // Only a run observed from its opening in this workspace can support single-file shortcuts.
  const openings = new Map<string, string>()
  let epoch = 0
  function begin(id: string, runId: string) {
    drop(id)
    openings.set(id, runId)
  }
  function drop(id: string) {
    clearTimeout(runs.get(id)?.timer)
    openings.delete(id)
    runs.delete(id)
  }
  function clear() {
    epoch++
    openings.clear()
    for (const id of runs.keys()) drop(id)
  }
  function flush(run: Run) {
    clearTimeout(run.timer)
    run.timer = undefined
    if (runs.get(run.owner.taskId) !== run || root() !== run.owner.cwd) return
    const before = run.version
    for (const [raw, at] of run.queued) {
      try {
        const path = resolveWorkspaceFile(run.owner.cwd, raw)
        if (!run.files.has(path) && run.files.size >= MAX_FILES) { run.limited = true; continue }
        run.files.set(path, at)
        run.version++
      } catch { /* Missing and out-of-scope targets do not establish a file. */ }
    }
    run.queued.clear()
    const notify = run.dirty || run.version !== before
    run.dirty = false
    if (!run.ended && notify) changed(run.owner)
  }
  function accept(id: string, runId: string, update: Record<string, unknown>) {
    const call = update.toolCallId
    if (typeof call !== 'string' || !call || call.length > 512) return
    let run = runs.get(id)
    if (run && run.owner.runId !== runId) return
    if (run?.ended) return
    if (update.sessionUpdate === 'tool_call') {
      const path = writtenPath(update.title, update.rawInput)
      const input = update.rawInput
      const href = update.title === 'web_fetch' && input && typeof input === 'object' && 'url' in input
        ? webReference(input.url) : null
      run?.calls.delete(call)
      if (!href && (!path || path.length > 1000 || path.endsWith('…'))) return
      if (!run) {
        const owner = lookup(id)
        if (!owner || owner.runId !== runId || owner.cwd !== root()) return
        if (runs.size >= 12) {
          const oldest = [...runs.values()].find(item => item.ended)
          if (!oldest) return
          drop(oldest.owner.taskId)
        }
        run = { owner, interrupted: openings.get(id) !== runId, links: new Map(), dirty: false, calls: new Map(), files: new Map(), queued: new Map(), version: 0, ended: false, limited: false }
        runs.set(id, run)
      }
      if (run.calls.size >= 32) run.limited = true
      else if (href) run.calls.set(call, { href })
      else if (path) run.calls.set(call, { path })
    } else if (run && update.sessionUpdate === 'tool_call_update') {
      const item = run.calls.get(call)
      if (!item || update.status === 'in_progress') return
      run.calls.delete(call)
      if (update.status !== 'completed') return
      if ('href' in item) {
        if (run.links.size >= MAX_FILES && !run.links.has(item.href)) { run.limited = true; return }
        run.links.set(item.href, now())
        run.version++
        run.dirty = true
      } else {
        const { path } = item
        if (run.queued.size >= MAX_FILES && !run.queued.has(path)) { run.limited = true; return }
        run.queued.set(path, now())
      }
      const current = run
      run.timer ??= setTimeout(() => flush(current), 250)
    }
  }
  function summary(id: string, runId: string, ended = false) {
    if (ended && openings.get(id) === runId) openings.delete(id)
    const run = runs.get(id)
    if (!run || run.owner.runId !== runId || root() !== run.owner.cwd) return {}
    if (ended && !run.ended) {
      run.ended = true
      run.calls.clear()
      flush(run)
    }
    const artifactCount = run.files.size + run.links.size
    return artifactCount ? { artifactCount, artifactVersion: run.version } : {}
  }
  function list(cwd: string, key: TaskFileKey | null): TaskFileList {
    if (!cwd || cwd !== root()) throw new Error(t('browse.rootChanged'))
    const rows: TaskFileList['rows'] = []
    let limited = false, historical = false
    const owners = key ? [key] : [...runs.values()].map(item => item.owner)
    for (const requested of owners) {
      const owner = lookup(requested.taskId)
      if (!owner || owner.cwd !== cwd || !same(owner, requested)) {
        if (key) throw new Error(t('browse.invalid'))
        continue
      }
      const run = runs.get(owner.taskId)
      const files = new Map<string, number>()
      if (run && same(run.owner, owner) && run.owner.cwd === cwd && (run.files.size || run.links.size)) {
        const { taskId, runId, segmentId, title } = owner
        for (const [href, at] of run.links) rows.push({ taskId, runId, segmentId, title, href, at })
        limited ||= run.limited || run.interrupted
        for (const [path, at] of run.files) files.set(path, at)
      }
      if (key && (!files.size && !rows.length || run?.interrupted)) {
        historical = true
        const seen = new Set<string>()
        for (const step of history(owner.taskId)) {
          const raw = writtenPath(step.name, step.args)
          if (!raw || seen.has(raw) || raw.endsWith('…')) continue
          if (seen.size >= MAX_FILES) { limited = true; break }
          seen.add(raw)
          try {
            const path = resolveWorkspaceFile(cwd, raw)
            if (!files.has(path)) files.set(path, step.at)
          } catch { /* History is evidence of a write, not proof the file still exists. */ }
        }
      }
      const { taskId, runId, segmentId, title } = owner
      for (const [path, at] of files) rows.push({ taskId, runId, segmentId, title, path, at, historical })
    }
    rows.sort((a, b) => b.at - a.at)
    return { rows: rows.slice(0, key ? MAX_FILES * 2 : 12), historical, limited, epoch }
  }
  function resolve(cwd: string, key: TaskFileKey, path: string, expected: number) {
    if (expected !== epoch || !list(cwd, key).rows.some(row => 'path' in row && row.path === path)
        || resolveWorkspaceFile(cwd, path) !== path) throw new Error(t('browse.invalid'))
    return path
  }
  return { begin, accept, summary, drop, clear, list, resolve }
}
