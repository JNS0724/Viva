import {
  createAtScheduleRecord, createCronScheduleRecord, createDailyScheduleRecord, createWeeklyScheduleRecord, ScheduleId,
} from '@deepseek-ai/dsh-schedule'
import type { AtInput, CronInput, DailyInput, ScheduleRecord, WeeklyInput } from '@deepseek-ai/dsh-schedule'
import { MAX_MESSAGE_CHARS } from '../text-limits.ts'

export const MAX_TITLE_CHARS = 120
export const MAX_ID_CHARS = 200
export const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max

export type ScheduleRule =
  | { kind: 'at', at: AtInput }
  | { kind: 'daily', daily: DailyInput }
  | { kind: 'weekly', weekly: WeeklyInput }
  | { kind: 'cron', cron: CronInput }

/** dsh's record for a rule: its first time strictly after `now`; dsh throws on what it does not accept. */
export function recordOf(id: string, title: string, prompt: string, rule: ScheduleRule, now: number, previousZone?: string): ScheduleRecord {
  const sid = ScheduleId(id)
  if (rule.kind === 'at') return createAtScheduleRecord(sid, prompt, rule.at, now, title)
  // Conversational edits can omit the zone. Keep the stored wall-clock zone across device moves.
  const zoned = <T extends DailyInput | WeeklyInput | CronInput>(input: T): T =>
    input?.time_zone === undefined && previousZone
      ? { ...input, time_zone: previousZone } : input
  if (rule.kind === 'daily') return createDailyScheduleRecord(sid, prompt, zoned(rule.daily), now, title)
  if (rule.kind === 'weekly') return createWeeklyScheduleRecord(sid, prompt, zoned(rule.weekly), now, title)
  return createCronScheduleRecord(sid, prompt, zoned(rule.cron), now, title)
}

export const scheduleRuleOf = (args: Record<string, unknown>, proposal = false) => {
  const kind = String(args.kind ?? '')
  if (kind === 'at') return { kind, at: args.at }
  // Match the editable card's local default only for new proposals. The store resolves edits against the saved rule.
  const time_zone = args.time_zone === undefined && proposal ? Intl.DateTimeFormat().resolvedOptions().timeZone : args.time_zone
  if (kind === 'cron') return { kind, cron: { expression: args.expression, time_zone } }
  if (kind === 'weekly') return { kind, weekly: { time: args.time, time_zone, weekdays: args.weekdays } }
  return { kind, daily: { time: args.time, time_zone } }
}

/** Synchronous and side-effect free: run before spending the one-shot grant.
 * For an edit without a zone, UTC only checks the input shape. Only the store
 * knows the saved zone and computes the actual next occurrence. */
export function scheduleViolation(name: string, raw: unknown): string | null {
  if (name !== 'schedule_create' && name !== 'schedule_update') return null
  if (!raw || typeof raw !== 'object') return 'schedule arguments are required'
  const args = raw as Record<string, unknown>
  const create = name === 'schedule_create'
  if ((create || args.title !== undefined) && !isText(args.title, MAX_TITLE_CHARS)) return 'invalid title'
  if ((create || args.prompt !== undefined) && !isText(args.prompt, MAX_MESSAGE_CHARS)) return 'invalid prompt'
  if (!create) {
    if (!isText(args.id, MAX_ID_CHARS)) return 'invalid id'
    if (args.kind === undefined) {
      if (['time', 'at', 'time_zone', 'expression', 'weekdays'].some(key => args[key] !== undefined)) return 'kind is required for timing edits'
      if (args.paused === undefined && args.title === undefined && args.prompt === undefined) return 'no schedule changes'
      return null
    }
  }
  try {
    const rule = scheduleRuleOf(args, create) as ScheduleRule
    recordOf('preview', String(args.title ?? 'preview'), String(args.prompt ?? 'preview'), rule, Date.now(), 'UTC')
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid schedule'
  }
}
