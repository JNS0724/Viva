import { isReportId, isToken } from './reports.ts'
import { isValidHostDay, validateHumanSpans, type HumanSpan, type SteerMessageSource } from '../../../src/shared/request-routing/provenance.ts'
import { stripLeadingTaskHeader } from '../../../src/shared/request-routing/task-header.ts'

/**
 * The steer contract (version 2) between this plugin, inside dsh, and the app that started dsh. The messages
 * go over Node's IPC channel (`process.send` / `process.on('message')`); the app keeps the same shapes in
 * src/backend/steer-channel.ts.
 *
 *   app → plugin  { type: 'steer', id, sessionId, text, source? }  what was said while the agent works
 *   plugin → app  { type: 'steer_result', id, ok, reason? }        reason when not ok: see REASONS
 *
 * Background task report status & durable flush confirmation (lib/reports.ts):
 *
 *   app → plugin  { type: 'report_status', id, sessionId, reportId, token }
 *   plugin → app  { type: 'report_result', id, status }            read · pending · none · missing · failed
 *   plugin → app  { type: 'report_written' | 'report_read' | 'report_dropped', sessionId, reportId }
 */
export const REASONS = Object.freeze({
  idle: 'idle',
  missing: 'missing',
  failed: 'failed',
})
const MAX_ID_CHARS = 128
const MAX_TEXT_CHARS = 20_000
export const MAX_STEER_WIRE_CHARS = MAX_TEXT_CHARS * 2

export type SteerReason = (typeof REASONS)[keyof typeof REASONS]
type Incoming = any

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max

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

export interface ReportHandlers {
  status: (sessionId: string, reportId: string, token: string) => Promise<string | null>
}

export function createSteerChannel(
  port: { send: (message: object) => unknown, on: Function, off: Function },
  steer: (sessionId: string, text: string, source?: SteerMessageSource) => SteerReason | null,
  log: (message: string) => void,
  reports: ReportHandlers | null = null,
): { close: () => void } {
  function onReportStatus(message: Incoming) {
    if (!isText(message.id, MAX_ID_CHARS)) return log('ignored a report_status request without an id')
    const reply = (status: string) => port.send({ type: 'report_result', id: message.id, status })
    const valid = reports && isText(message.sessionId, MAX_ID_CHARS) && isReportId(message.reportId) && isToken(message.token)
    if (!valid) return reply(REASONS.failed)
    reports.status(message.sessionId, message.reportId, message.token).then(
      (status) => reply(status ?? REASONS.missing),
      (err: any) => {
        log(`could not handle report_status: ${err?.message ?? err}`)
        reply(REASONS.failed)
      },
    )
  }

  function onMessage(message: Incoming) {
    if (message?.type === 'report_status') return onReportStatus(message)
    if (message?.type !== 'steer') return
    if (!isText(message.id, MAX_ID_CHARS)) return log('ignored a steer without an id')
    const reply = (reason: SteerReason | null) => port.send({ type: 'steer_result', id: message.id, ok: !reason, ...(reason ? { reason } : {}) })
    if (!isText(message.sessionId, MAX_ID_CHARS) || !isText(message.text, MAX_STEER_WIRE_CHARS)) return reply(REASONS.failed)
    const source = parseSteerSource(message.source, message.text)
    if (source === null) return reply(REASONS.failed)
    let reason: SteerReason | null
    try {
      reason = steer(message.sessionId, message.text, source)
    } catch (err: any) {
      log(`could not steer: ${err.message}`)
      reason = REASONS.failed
    }
    return reply(reason)
  }
  port.on('message', onMessage)
  return { close: () => port.off('message', onMessage) }
}
