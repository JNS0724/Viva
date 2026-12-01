import {
  isValidHostDay,
  validateHumanSpans,
  type HumanSpan,
  type SteerMessageSource,
} from './request-routing/provenance.ts'
import { stripLeadingTaskHeader } from './request-routing/task-header.ts'

export type { SteerResult } from './agent-info.ts'
export type { SteerMessageSource } from './request-routing/provenance.ts'

/** No answer from the host plugin: it is not connected, or dsh is gone. */
export const NO_PLUGIN = 'unavailable' as const

/** Marks the user's words as said mid-turn for the model only (the window shows them as typed). */
export const INTERJECTION_MARK = '【插话】'
export const interjection = (words: string): string =>
  `${INTERJECTION_MARK}你还在处理用户之前交代的事时，用户又说了下面这句（原话）：\n${words}`

/** How a background report stands in a session (`report.status` RPC). */
export type ReportState = 'read' | 'pending' | 'none' | 'missing' | 'failed' | typeof NO_PLUGIN

const MAX_ID_CHARS = 128
const MAX_TEXT_CHARS = 20_000
export const MAX_STEER_WIRE_CHARS = MAX_TEXT_CHARS * 2

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

export function parseSteerSource(raw: unknown, wireText: string): SteerMessageSource | undefined | null {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const threadId = isText(obj.threadId, MAX_ID_CHARS) ? obj.threadId : undefined
  const hostDay = isValidHostDay(obj.hostDay) ? obj.hostDay : undefined
  if (obj.kind === 'viva-task-router-message') {
    if (obj.conversationId !== undefined && !isText(obj.conversationId, MAX_ID_CHARS)) return null
    return {
      kind: 'viva-task-router-message',
      ...(typeof obj.conversationId === 'string' ? { conversationId: obj.conversationId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(hostDay !== undefined ? { hostDay } : {}),
    }
  }
  if (obj.kind === 'viva-main-human-steer' || obj.kind === 'viva-task-human-steer') {
    if (obj.sourceId !== undefined && !isText(obj.sourceId, MAX_ID_CHARS)) return null
    if (obj.conversationId !== undefined && !isText(obj.conversationId, MAX_ID_CHARS)) return null
    const payload = obj.kind === 'viva-task-human-steer'
      ? (stripLeadingTaskHeader(wireText)?.payload ?? wireText)
      : wireText
    let humanSpans: HumanSpan[] | undefined
    if (obj.humanSpans !== undefined) {
      const validated = validateHumanSpans(obj.humanSpans, payload.length)
      if (!validated) return null
      humanSpans = validated
    }
    const base = {
      ...(typeof obj.sourceId === 'string' ? { sourceId: obj.sourceId } : {}),
      ...(typeof obj.conversationId === 'string' ? { conversationId: obj.conversationId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(humanSpans !== undefined ? { humanSpans } : {}),
    }
    return obj.kind === 'viva-main-human-steer'
      ? { kind: 'viva-main-human-steer', ...base }
      : { kind: 'viva-task-human-steer', ...base, ...(hostDay !== undefined ? { hostDay } : {}) }
  }
  return null
}
