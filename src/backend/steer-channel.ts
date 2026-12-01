/**
 * Words the user sends while the agent works, on the app's side of the steer contract (version 2, see
 * plugins/steer/lib/channel.ts): handed to the viva-steer plugin inside dsh, which gives them to the running
 * turn. Every request is answered, by the plugin or, when it does not, by a timeout.
 *
 * Background tasks' results open their own turn once idle; this channel probes how a report stands (`report_status`)
 * and receives durable write/flush receipts (`report_written`, `report_read`, `report_dropped`).
 */
const STEER_TIMEOUT_MS = 5_000
/** No answer from the plugin: it is not loaded, or dsh is gone. */
export const NO_PLUGIN = 'unavailable'

import type { SteerResult } from '../shared/agent-info.ts'
import type { SteerMessageSource } from '../shared/request-routing/provenance.ts'
export type { SteerResult } from '../shared/agent-info.ts'
export type { SteerMessageSource } from '../shared/request-routing/provenance.ts'

/** What marks the user's words as said mid-turn, for the model only (the window shows them as typed). */
export const INTERJECTION_MARK = '【插话】'
export const interjection = (words: string): string => `${INTERJECTION_MARK}你还在处理用户之前交代的事时，用户又说了下面这句（原话）：\n${words}`
/** How a report stands in a session (`plugins/steer/lib/channel.ts` `report_result`). */
export type ReportState = 'read' | 'pending' | 'none' | 'missing' | 'failed' | typeof NO_PLUGIN
const REPORT_STATES: ReadonlySet<string> = new Set(['read', 'pending', 'none', 'missing', 'failed'])

export interface SteerDesk {
  /** @param session the turn to steer: the main conversation's `HumanTurn`, or a background task's */
  steer: (text: string, session?: string | null, options?: { source?: SteerMessageSource }) => Promise<SteerResult>
  /** How a report stands in `session`. */
  reportStatus: (session: string, reportId: string, token: string) => Promise<ReportState>
  receive: (message: any) => void
  /** dsh is going away or the session is switched: nothing will answer. */
  closeAll: () => void
}

export function createSteerDesk({ send, sessionId, timeoutMs = STEER_TIMEOUT_MS, onReport = () => {}, onRunning = () => {} }: {
  send: (message: object) => void, sessionId: () => string | null, timeoutMs?: number,
  onRunning?: (session: string) => void,
  onReport?: (event: { type: 'report_written' | 'report_read' | 'report_dropped', reportId: string, sessionId: string }) => void,
}): SteerDesk {
  const waiting = new Map<string, { resolve: (result: SteerResult) => void, timer: ReturnType<typeof setTimeout> }>()
  const reporting = new Map<string, { resolve: (state: ReportState) => void, timer: ReturnType<typeof setTimeout> }>()
  let seq = 0

  function settle(id: string, result: SteerResult): void {
    const entry = waiting.get(id)
    if (!entry) return
    waiting.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(result)
  }

  function steer(text: string, session: string | null = sessionId(), { source }: { source?: SteerMessageSource } = {}): Promise<SteerResult> {
    if (!session) return Promise.resolve({ ok: false, reason: NO_PLUGIN })
    const id = `s${++seq}-${Date.now().toString(36)}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(id, { ok: false, reason: NO_PLUGIN }), timeoutMs)
      timer.unref?.()
      waiting.set(id, { resolve, timer })
      send({ type: 'steer', id, sessionId: session, text, ...(source ? { source } : {}) })
    })
  }

  function settleReport(id: string, state: ReportState): void {
    const entry = reporting.get(id)
    if (!entry) return
    reporting.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(state)
  }

  function reportStatus(session: string, reportId: string, token: string): Promise<ReportState> {
    if (!session) return Promise.resolve(NO_PLUGIN)
    const id = `r${++seq}-${Date.now().toString(36)}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => settleReport(id, NO_PLUGIN), timeoutMs)
      timer.unref?.()
      reporting.set(id, { resolve, timer })
      send({ type: 'report_status', id, sessionId: session, reportId, token })
    })
  }

  function receive(message: any): void {
    if (message?.type === 'steer_turn_running' && typeof message.sessionId === 'string') return onRunning(message.sessionId)
    if (message?.type === 'report_result' && typeof message.id === 'string') {
      return settleReport(message.id, REPORT_STATES.has(message.status) ? message.status : NO_PLUGIN)
    }
    if ((message?.type === 'report_written' || message?.type === 'report_read' || message?.type === 'report_dropped') && typeof message.reportId === 'string' && typeof message.sessionId === 'string') {
      return onReport({ type: message.type, reportId: message.reportId, sessionId: message.sessionId })
    }
    if (message?.type !== 'steer_result' || typeof message.id !== 'string' || typeof message.ok !== 'boolean') return
    if (message.ok) return settle(message.id, { ok: true })
    const reason = typeof message.reason === 'string' ? message.reason : NO_PLUGIN
    settle(message.id, { ok: false, reason, ...(reason === 'missing' ? { delivery: 'not-sent' as const } : {}) })
  }

  function closeAll(): void {
    for (const id of [...waiting.keys()]) settle(id, { ok: false, reason: NO_PLUGIN })
    for (const id of [...reporting.keys()]) settleReport(id, NO_PLUGIN)
  }

  return {
    steer,
    reportStatus,
    receive,
    closeAll,
  }
}
