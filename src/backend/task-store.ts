import type { DatabaseSync } from 'node:sqlite'
import type { ExplicitTaskStage, TaskWorktreeRef } from '../shared/work-list.ts'

/**
 * Background tasks (task-runtime.ts, their one writer), kept in the app database (src/backend/app-db.ts): dsh ends with the app, so a task
 * that had not finished is offered again at the next launch, to go on with or let go, and one that ended (`endedAt`,
 * `status`) comes back to be asked again. A task leaves the store when it is closed or undone, or when it is among
 * the oldest of those that ended.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS background_tasks (
    id TEXT PRIMARY KEY,
    task TEXT NOT NULL
  );
`

/** A task as kept; task-runtime.ts adds what else it needs (words, cwd, startedAt, endedAt, status). */
export interface StoredTask {
  id: string
  segmentId: string
  title: string
  goal?: string
  lastTouchAt?: number
  explicitStage?: ExplicitTaskStage
  stageAt?: number
  hasFileWrites?: boolean
  worktrees?: readonly TaskWorktreeRef[]
  replacedByTaskId?: string
  runStart?: number
  resultTruncated?: boolean
  resultFromTerminal?: boolean
  terminalMessage?: string
  resultKey?: string
  [field: string]: any
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isTask = (entry: any): entry is StoredTask => Boolean(entry) && typeof entry === 'object' && isText(entry.id) && isText(entry.segmentId) && isText(entry.title)

export interface EndedTaskMeta {
  id: string
  startedAt?: number
  endedAt: number
  lastTouchAt?: number
  status?: string
  explicitStage?: ExplicitTaskStage
  stageAt?: number
  hasFileWrites: boolean
  hasWorktrees: boolean
  previewLen: number
}

export interface TaskStore {
  /** In the order they were kept, the last kept last. */
  list: () => StoredTask[]
  /** O(1) primary-key lookup without scanning or deserializing unrelated rows. */
  get?: (id: string) => StoredTask | null
  /** Covering-index list of stored task IDs without deserializing JSON payloads. */
  ids?: () => string[]
  /** Lightweight SQLite-extracted lifecycle metadata for ended tasks without full JSON deserialization. */
  endedMeta?: () => EndedTaskMeta[]
  /** Kept once: the same task again replaces what was kept, and goes last. */
  add: (task: StoredTask) => void
  remove: (id: string) => void
}

export function createTaskStore({ db, onError = () => {} }: {
  db: DatabaseSync
  onError?: (err: Error) => void
}): TaskStore {
  db.exec(SCHEMA)
  const all = db.prepare('SELECT id, task FROM background_tasks ORDER BY rowid')
  const byId = db.prepare('SELECT id, task FROM background_tasks WHERE id = ?')
  const allIds = db.prepare('SELECT id FROM background_tasks')
  const allEndedMeta = db.prepare(`
    SELECT id,
           json_extract(task, '$.startedAt') AS startedAt,
           json_extract(task, '$.endedAt') AS endedAt,
           json_extract(task, '$.lastTouchAt') AS lastTouchAt,
           json_extract(task, '$.status') AS status,
           json_extract(task, '$.explicitStage') AS explicitStage,
           json_extract(task, '$.stageAt') AS stageAt,
           CASE WHEN json_extract(task, '$.hasFileWrites') = 1 THEN 1 ELSE 0 END AS hasFileWrites,
           CASE WHEN json_type(task, '$.worktrees') = 'array' AND json_array_length(task, '$.worktrees') > 0 THEN 1 ELSE 0 END AS hasWorktrees,
           LENGTH(COALESCE(json_extract(task, '$.resultPreview'), '')) AS previewLen
      FROM background_tasks
     WHERE json_type(task, '$.endedAt') IN ('integer', 'real')
  `)
  // REPLACE deletes the row it replaces, so the task kept again takes a new rowid: last.
  const put = db.prepare('INSERT OR REPLACE INTO background_tasks (id, task) VALUES (?, ?)')
  const drop = db.prepare('DELETE FROM background_tasks WHERE id = ?')

  function parseRow(row: { id: string, task: string }): StoredTask | null {
    try {
      const task: unknown = JSON.parse(row.task)
      return isTask(task) ? task : null
    } catch (err) {
      onError(new Error(`background task ${row.id} cannot be read: ${(err as Error).message}`))
      return null
    }
  }

  function list(): StoredTask[] {
    return (all.all() as Array<{ id: string, task: string }>).flatMap((row) => {
      const parsed = parseRow(row)
      return parsed ? [parsed] : []
    })
  }

  function get(id: string): StoredTask | null {
    const row = byId.get(id) as { id: string, task: string } | undefined
    return row ? parseRow(row) : null
  }

  function ids(): string[] {
    return (allIds.all() as Array<{ id: string }>).map(row => row.id)
  }

  function endedMeta(): EndedTaskMeta[] {
    return (allEndedMeta.all() as Array<Record<string, unknown>>).flatMap((row) => {
      const id = typeof row.id === 'string' ? row.id : ''
      const endedAt = typeof row.endedAt === 'number' && Number.isFinite(row.endedAt) ? row.endedAt : null
      if (!id || endedAt === null) return []
      const explicitStage = row.explicitStage === 'cooling' || row.explicitStage === 'archived'
        ? row.explicitStage
        : undefined
      return [{
        id,
        endedAt,
        ...(typeof row.startedAt === 'number' ? { startedAt: row.startedAt } : {}),
        ...(typeof row.lastTouchAt === 'number' ? { lastTouchAt: row.lastTouchAt } : {}),
        ...(typeof row.status === 'string' ? { status: row.status } : {}),
        ...(explicitStage ? { explicitStage } : {}),
        ...(typeof row.stageAt === 'number' ? { stageAt: row.stageAt } : {}),
        hasFileWrites: row.hasFileWrites === 1,
        hasWorktrees: row.hasWorktrees === 1,
        previewLen: typeof row.previewLen === 'number' ? row.previewLen : 0,
      }]
    })
  }

  return {
    list,
    get,
    ids,
    endedMeta,
    add: (task) => { put.run(task.id, JSON.stringify(task)) },
    remove: (id) => { drop.run(id) },
  }
}
