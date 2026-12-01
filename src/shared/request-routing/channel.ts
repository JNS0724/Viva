/**
 * The routing channel (version 1) between the app (src/backend/routing-channel.ts) and the viva-routing plugin, over
 * the IPC channel the app opened when it started dsh. One definition for both sides; whatever arrives is checked.
 *
 *   app → plugin   routing_bind      the session is the main conversation; narrow it before its first step
 *   plugin → app   routing_bound     done
 *   plugin → app   routing_decide    the agent committed a decision for a request; the app accepts or rejects it
 *   app → plugin   routing_decided   the app's answer: accepted, with what became of each action, or why not
 */
import type { Receipt } from './protocol.ts'

export const ROUTING_CHANNEL_VERSION = 1

export type RoutingBind = { type: 'routing_bind', version: 1, id: string, sessionId: string }
export type RoutingBound = { type: 'routing_bound', version: 1, id: string }
export type RoutingDecide = { type: 'routing_decide', version: 1, id: string, sessionId: string, requestId: string, plan: unknown }
/** The app's answer to a decision: accepted, with what became of each action, or refused and why. */
export type Decided = { accepted: true, receipts: Receipt[] } | { accepted: false, reason: string }
export type RoutingDecided = { type: 'routing_decided', version: 1, id: string } & Decided
export const TASK_MODALITIES = ['any', 'require-image'] as const
export type TaskModality = (typeof TASK_MODALITIES)[number]
export type RoutingForeground = { type: 'routing_foreground', version: 1, sessionId: string | null }
export type RoutingTaskRoute = {
  type: 'routing_task_route'
  version: 1
  id: string
  sessionId: string
  preferredProvider?: string
  foregroundModel?: { provider: string, model: string }
  modality?: TaskModality
  resumed?: boolean
}
export type RoutingTaskRouted = {
  type: 'routing_task_routed'
  version: 1
  id: string
  ok: boolean
  provider?: string
  model?: string
}

const MAX_ID_CHARS = 200
const MAX_REASON_CHARS = 2000
type Raw = Record<string, unknown>
const record = (value: unknown): Raw | null => (value && typeof value === 'object' ? value as Raw : null)
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS
const of = (value: unknown, type: string): Raw | null => {
  const message = record(value)
  return message?.type === type && message.version === ROUTING_CHANNEL_VERSION ? message : null
}

const ACTION_KINDS: ReadonlySet<unknown> = new Set(['reply', 'start', 'message', 'stop', 'clarify', 'app_action'])
function isReceipt(value: unknown): value is Receipt {
  const r = record(value)
  if (!r || !ACTION_KINDS.has(r.kind)) return false
  return r.ok === true ? r.taskId === undefined || id(r.taskId) : r.ok === false && typeof r.error === 'string'
}

export function asBind(value: unknown): RoutingBind | null {
  const m = of(value, 'routing_bind')
  return m && id(m.id) && id(m.sessionId) ? { type: 'routing_bind', version: 1, id: m.id, sessionId: m.sessionId } : null
}
export function asBound(value: unknown): RoutingBound | null {
  const m = of(value, 'routing_bound')
  return m && id(m.id) ? { type: 'routing_bound', version: 1, id: m.id } : null
}
export function asDecide(value: unknown): RoutingDecide | null {
  const m = of(value, 'routing_decide')
  return m && id(m.id) && id(m.sessionId) && id(m.requestId) ? { type: 'routing_decide', version: 1, id: m.id, sessionId: m.sessionId, requestId: m.requestId, plan: m.plan } : null
}
export function asDecided(value: unknown): RoutingDecided | null {
  const m = of(value, 'routing_decided')
  if (!m || !id(m.id)) return null
  if (m.accepted === true) return Array.isArray(m.receipts) && m.receipts.every(isReceipt) ? { type: 'routing_decided', version: 1, id: m.id, accepted: true, receipts: m.receipts } : null
  return m.accepted === false && typeof m.reason === 'string' ? { type: 'routing_decided', version: 1, id: m.id, accepted: false, reason: m.reason.slice(0, MAX_REASON_CHARS) } : null
}
export function asForeground(value: unknown): RoutingForeground | null {
  const m = of(value, 'routing_foreground')
  if (!m) return null
  if (m.sessionId === null) return { type: 'routing_foreground', version: 1, sessionId: null }
  return id(m.sessionId) ? { type: 'routing_foreground', version: 1, sessionId: m.sessionId } : null
}
export function asTaskRoute(value: unknown): RoutingTaskRoute | null {
  const m = of(value, 'routing_task_route')
  if (!m || !id(m.id) || !id(m.sessionId)) return null
  const preferredProvider = id(m.preferredProvider) ? m.preferredProvider : undefined
  const fgRaw = record(m.foregroundModel)
  const foregroundModel = fgRaw && id(fgRaw.provider) && id(fgRaw.model)
    ? { provider: fgRaw.provider, model: fgRaw.model }
    : undefined
  const modality = TASK_MODALITIES.find(known => known === m.modality)
  const resumed = typeof m.resumed === 'boolean' ? m.resumed : undefined
  return {
    type: 'routing_task_route',
    version: 1,
    id: m.id,
    sessionId: m.sessionId,
    ...(preferredProvider ? { preferredProvider } : {}),
    ...(foregroundModel ? { foregroundModel } : {}),
    ...(modality ? { modality } : {}),
    ...(resumed !== undefined ? { resumed } : {}),
  }
}
export function asTaskRouted(value: unknown): RoutingTaskRouted | null {
  const m = of(value, 'routing_task_routed')
  if (!m || !id(m.id) || typeof m.ok !== 'boolean') return null
  if (!m.ok) return { type: 'routing_task_routed', version: 1, id: m.id, ok: false }
  if (!id(m.provider) || !id(m.model)) return null
  return { type: 'routing_task_routed', version: 1, id: m.id, ok: true, provider: m.provider, model: m.model }
}
