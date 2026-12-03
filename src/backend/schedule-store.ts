import type { DatabaseSync } from 'node:sqlite'
import {
  createAtScheduleRecord, createCronScheduleRecord, createDailyScheduleRecord, createWeeklyScheduleRecord, isRecurringScheduleRecord,
  resolveRecurringOccurrence, ScheduleId,
} from '@deepseek-ai/dsh-schedule'
import type { AtInput, CronInput, DailyInput, ScheduleRecord, WeeklyInput } from '@deepseek-ai/dsh-schedule'

/**
 * Schedules (system-design §12.2): a time and a prompt, made by talking and kept once the user says yes. A schedule's
 * record is `dsh-schedule`'s own (once, daily, weekly or cron, with its time zone and DST rules), so its time
 * arithmetic is dsh's, not Viva's. This store is their one writer; it says which are due and moves each past the
 * occurrence taken, so one occurrence is taken once (its key: the schedule's id and the occurrence's time).
 */
export type ScheduleRule =
  | { kind: 'at', at: AtInput }
  | { kind: 'daily', daily: DailyInput }
  | { kind: 'weekly', weekly: WeeklyInput }
  | { kind: 'cron', cron: CronInput }

export type ScheduleStatus = 'active' | 'paused' | 'ended'

export interface Schedule {
  id: string
  record: ScheduleRecord
  status: ScheduleStatus
  /** The conversation it was made in, for where its results came from. */
  conversationId: string | null
  /** The working folder it was made in: its runs read there, whatever folder the window is on by then. */
  cwd: string
  createdAt: number
  revision: number
  /** Model used by the schedule's most recent unattended session run, when recorded. */
  lastModel: string | null
}

/** One occurrence taken: its key (one delivery per key) and the schedule as it was. */
export interface Occurrence { key: string, at: string, schedule: Schedule }

// dsh stores scheduledAt as a canonical UTC ISO instant, so text order is chronological.
const scheduledAtSql = "json_extract(record, '$.scheduledAt')"
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    record TEXT NOT NULL,
    status TEXT NOT NULL,
    conversation_id TEXT,
    cwd TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS schedules_active_due ON schedules (${scheduledAtSql}) WHERE status = 'active';
`

type Row = Record<string, unknown>
const scheduleOf = (row: Row): Schedule => ({
  id: String(row.id),
  record: JSON.parse(String(row.record)) as ScheduleRecord,
  status: String(row.status) as ScheduleStatus,
  conversationId: row.conversation_id === null ? null : String(row.conversation_id),
  cwd: String(row.cwd),
  createdAt: Number(row.created_at),
  revision: Number(row.revision),
  lastModel: row.last_model == null || row.last_model === '' ? null : String(row.last_model),
})

/** dsh's record for a rule: its first time strictly after `now`; dsh throws on what it does not accept. */
function recordOf(id: string, title: string, prompt: string, rule: ScheduleRule, now: number): ScheduleRecord {
  const sid = ScheduleId(id)
  if (rule.kind === 'at') return createAtScheduleRecord(sid, prompt, rule.at, now, title)
  if (rule.kind === 'daily') return createDailyScheduleRecord(sid, prompt, rule.daily, now, title)
  if (rule.kind === 'weekly') return createWeeklyScheduleRecord(sid, prompt, rule.weekly, now, title)
  return createCronScheduleRecord(sid, prompt, rule.cron, now, title)
}

export function openScheduleStore({ db, now = Date.now, newId = () => `s${crypto.randomUUID().slice(0, 8)}` }: { db: DatabaseSync, now?: () => number, newId?: () => string }) {
  db.exec(SCHEMA)
  const fields = db.prepare('PRAGMA table_info(schedules)').all()
  if (!fields.some(row => row.name === 'revision')) db.exec('ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
  if (!fields.some(row => row.name === 'last_model')) db.exec('ALTER TABLE schedules ADD COLUMN last_model TEXT')
  const selectById = db.prepare('SELECT * FROM schedules WHERE id = ?')
  const selectState = db.prepare('SELECT status, revision FROM schedules WHERE id = ?')
  const insertRow = db.prepare('INSERT INTO schedules (id, record, status, conversation_id, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?)')
  const updateRow = db.prepare('UPDATE schedules SET record = ?, status = ?, revision = ? WHERE id = ?')
  const updateLastModel = db.prepare('UPDATE schedules SET last_model = ? WHERE id = ?')
  const deleteById = db.prepare('DELETE FROM schedules WHERE id = ?')
  const selectActive = db.prepare(`SELECT * FROM schedules WHERE status != 'ended'`)

  const get = (id: string): Schedule | null => {
    const row = selectById.get(id) as Row | undefined
    return row ? scheduleOf(row) : null
  }
  const isRunnable = (id: string, revision: number): boolean => {
    const row = selectState.get(id) as { status?: unknown, revision?: unknown } | undefined
    return Boolean(row && row.status !== 'paused' && Number(row.revision) === revision)
  }
  const write = (schedule: Schedule) => updateRow
    .run(JSON.stringify(schedule.record), schedule.status, schedule.revision, schedule.id)

  function noteRunModel(id: string, model: string): boolean {
    const trimmed = model.trim().slice(0, 200)
    if (!trimmed) return false
    return Number(updateLastModel.run(trimmed, id).changes) > 0
  }

  function create(input: { title: string, prompt: string, rule: ScheduleRule, cwd: string, conversationId?: string | null }): Schedule {
    const id = newId()
    const at = now()
    const record = recordOf(id, input.title, input.prompt, input.rule, at)
    const conversationId = input.conversationId ?? null
    insertRow.run(id, JSON.stringify(record), 'active', conversationId, input.cwd, at)
    return { id, record, status: 'active', conversationId, cwd: input.cwd, createdAt: at, revision: 0, lastModel: null }
  }

  /** Its title, prompt or time changed; a new time is reckoned from now, as dsh does. */
  function update(id: string, changes: { title?: string, prompt?: string, rule?: ScheduleRule }): Schedule | null {
    const found = get(id)
    if (!found || found.status === 'ended') return null
    const title = changes.title ?? found.record.title
    const prompt = changes.prompt ?? found.record.prompt
    const record = changes.rule ? recordOf(id, title, prompt, changes.rule, now()) : { ...found.record, title, prompt }
    const updated: Schedule = { ...found, record, revision: found.revision + 1 }
    write(updated)
    return updated
  }

  function setPaused(id: string, paused: boolean): Schedule | null {
    const found = get(id)
    if (!found || found.status === 'ended') return null
    const status: ScheduleStatus = paused ? 'paused' : 'active'
    if (found.status === status) return found
    const updated: Schedule = { ...found, status, revision: found.revision + 1 }
    write(updated)
    return updated
  }

  const remove = (id: string): boolean => Number(deleteById.run(id).changes) > 0

  /** All but the ended, the soonest first. */
  const list = (): Schedule[] => (selectActive.all() as Row[]).map(scheduleOf)
    .toSorted((a, b) => Date.parse(a.record.scheduledAt) - Date.parse(b.record.scheduledAt))

  /** When the next active one is due, or null. */
  const earliest = db.prepare(`SELECT ${scheduledAtSql} AS at FROM schedules WHERE status = 'active' ORDER BY ${scheduledAtSql} LIMIT 1`)
  const due = db.prepare(`SELECT * FROM schedules WHERE status = 'active' AND ${scheduledAtSql} <= ? ORDER BY ${scheduledAtSql}, rowid`)
  const nextDueAt = (): number | null => {
    const row = earliest.get()
    return row ? Date.parse(String(row.at)) : null
  }

  /**
   * Takes every active schedule due by now: each moves past its occurrence (a recurring one to its next time, one
   * that runs once to ended) and comes back keyed by that occurrence. Missed ones are one occurrence each, the latest
   * (dsh's rule), not every one missed.
   */
  function takeDue(): Occurrence[] {
    const at = now()
    return due.all(new Date(at).toISOString()).map(row => {
      const schedule = scheduleOf(row)
      const { record } = schedule
      if (!isRecurringScheduleRecord(record)) {
        write({ ...schedule, status: 'ended' })
        return { key: `${schedule.id}@${record.scheduledAt}`, at: record.scheduledAt, schedule }
      }
      const { occurrenceAt, nextScheduledAt } = resolveRecurringOccurrence(record, at)
      write(nextScheduledAt ? { ...schedule, record: { ...record, scheduledAt: nextScheduledAt } as ScheduleRecord } : { ...schedule, status: 'ended' })
      return { key: `${schedule.id}@${occurrenceAt}`, at: occurrenceAt, schedule }
    })
  }

  /** What `create` would keep, kept nowhere: for the card that asks the user (dsh throws on what it refuses). */
  const preview = (input: { title: string, prompt: string, rule: ScheduleRule }): ScheduleRecord => recordOf('preview', input.title, input.prompt, input.rule, now())

  return { create, update, setPaused, noteRunModel, remove, get, isRunnable, list, nextDueAt, takeDue, preview }
}

export type ScheduleStore = ReturnType<typeof openScheduleStore>
