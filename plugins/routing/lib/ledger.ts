/**
 * The requests of the main agent's current turn and where each stands (docs/agent-routing-design.md §8). Pure and
 * immutable: each change returns a new ledger, so the plugin's hooks only choose transitions. It lives as long as the
 * turn: the host (src/backend/request-runtime.ts) is the authority on requests, and fails what a turn leaves undecided.
 *
 *   pending ──commit──▶ answering | asking | acting | handed
 *      │                (answering also when a handover failed and the agent must say so)
 *      ├──fast lane──▶ fast ──▶ handed | answering (accepted, an action not done) | pending (deferred, or it failed)
 *      └──reminders used up──▶ left
 */
export type RequestStatus = 'pending' | 'fast' | 'answering' | 'asking' | 'acting' | 'handed' | 'left'

export interface RequestEntry {
  readonly id: string
  readonly status: RequestStatus
  /** Whether DSH has committed this request into the session context (`user/message`). */
  readonly seen: boolean
  /** The step its decision was accepted at; text of later steps may show. -1 while undecided. */
  readonly decidedAt: number
  readonly repairs: number
}

export interface Ledger {
  readonly step: number
  /** The latest step at which `commit_route` was accepted; that step never shows text. */
  readonly routedAt: number
  /** Whether a background task report has arrived in this turn and not yet received a shown final text answer. */
  readonly reportPending: boolean
  /** Whether a fast-lane handover notice (`【调度已处理】`) has entered this turn and not yet received a shown final text answer. */
  readonly fastNoticePending: boolean
  readonly requests: Readonly<Record<string, RequestEntry>>
}

export const EMPTY_LEDGER: Ledger = Object.freeze({
  step: 0,
  routedAt: -1,
  reportPending: false,
  fastNoticePending: false,
  requests: Object.freeze({}),
})

/** Statuses whose request still has something to show in this turn. */
const SPEAKING: ReadonlySet<RequestStatus> = new Set(['answering', 'asking', 'acting'])
const entries = (ledger: Ledger): RequestEntry[] => Object.values(ledger.requests)
const put = (ledger: Ledger, entry: RequestEntry, extra?: Partial<Pick<Ledger, 'routedAt'>>): Ledger => Object.freeze({
  ...ledger,
  ...extra,
  requests: Object.freeze({ ...ledger.requests, [entry.id]: Object.freeze(entry) }),
})

export const atStep = (ledger: Ledger, step: number): Ledger => Object.freeze({ ...ledger, step })

/** Marks that a background task report entered the turn and still owes the user a summary (or `[silent]`). */
export const admitReport = (ledger: Ledger): Ledger => ledger.reportPending ? ledger : Object.freeze({ ...ledger, reportPending: true })

/** Marks that a fast-lane handover notice entered the turn and still owes the user a one-sentence confirmation. */
export const admitFastNotice = (ledger: Ledger): Ledger => ledger.fastNoticePending ? ledger : Object.freeze({ ...ledger, fastNoticePending: true })

/** Clears unspoken report and fast-lane notice flags once a shown final text answer settles. */
export const settleSpoken = (ledger: Ledger): Ledger =>
  (ledger.reportPending || ledger.fastNoticePending)
    ? Object.freeze({ ...ledger, reportPending: false, fastNoticePending: false })
    : ledger

/** A request seen in the conversation; one already claimed by the fast lane keeps its status and becomes seen. */
export function register(ledger: Ledger, id: string): Ledger {
  const existing = ledger.requests[id]
  if (existing) return existing.seen ? ledger : put(ledger, { ...existing, seen: true })
  return put(ledger, { id, status: 'pending', seen: true, decidedAt: -1, repairs: 0 })
}

/** The fast lane claims a request before the main agent has seen it; null when it is already known. */
export function claimFast(ledger: Ledger, id: string): Ledger | null {
  return ledger.requests[id] ? null : put(ledger, { id, status: 'fast', seen: false, decidedAt: -1, repairs: 0 })
}

/**
 * The fast lane's outcome: the status its accepted plan gave the request (statusOfPlan, as for the agent's own commit),
 * or null when it was left to the main agent (deferred, refused, or the lane failed) and is pending again.
 */
export function settleFast(ledger: Ledger, id: string, decided: RequestStatus | null): Ledger {
  const entry = ledger.requests[id]
  if (entry?.status !== 'fast') return ledger
  return put(ledger, decided ? { ...entry, status: decided, decidedAt: ledger.step } : { ...entry, status: 'pending' })
}

/** Why the main agent may not commit for this request now, or null (the host checks the rest). */
export const decisionProblem = (ledger: Ledger, id: string): string | null =>
  ledger.requests[id]?.status === 'fast' ? `请求 ${id} 正由调度处理，不要重复提交` : null

/**
 * What an accepted plan makes of its request. A failed handover keeps it answering, so the agent says what was not
 * done; an app operation is acting until its tool call; a question asks; anything else is handed over.
 */
export function statusOfPlan(kinds: readonly string[], failed: boolean): RequestStatus {
  if (failed || kinds.includes('reply')) return 'answering'
  if (kinds.includes('app_action')) return 'acting'
  if (kinds.includes('clarify')) return 'asking'
  return 'handed'
}

/** A decision the host accepted; a request this turn has not seen (said before it was read) is taken as seen now. */
export function decide(ledger: Ledger, id: string, status: RequestStatus): Ledger {
  const entry = ledger.requests[id] ?? { id, status: 'pending', seen: true, decidedAt: -1, repairs: 0 }
  return put(ledger, { ...entry, seen: true, status, decidedAt: ledger.step }, { routedAt: ledger.step })
}

/** Whether any request in this turn still waits for routing (the main agent's commit_route or the fast lane). */
export const hasPendingRequest = (ledger: Ledger): boolean => entries(ledger).some(e => e.status === 'pending' || e.status === 'fast')

/** Whether any accepted request still has something to say in this turn. */
export const hasSpeakingRequest = (ledger: Ledger): boolean => entries(ledger).some(e => SPEAKING.has(e.status))

/** Whether the turn has more to do: a request undecided, being decided by the fast lane, still to speak, or an unspoken report/fast notice. */
export const hasOpenWork = (ledger: Ledger): boolean =>
  ledger.reportPending || ledger.fastNoticePending || entries(ledger).some(e => e.status === 'pending' || e.status === 'fast' || SPEAKING.has(e.status))

/**
 * Whether text of a step may show. A routing step (`routedAt >= step`) or any step with a context-admitted undecided
 * request (`seen` and `pending`/`fast`) never shows text; otherwise an unspoken background report or fast-lane notice
 * (or a step with no context-admitted requests) speaks freely, and decided requests speak at later steps.
 */
export function mayShow(ledger: Ledger, step: number): boolean {
  if (ledger.routedAt >= step) return false
  const seen = entries(ledger).filter(e => e.seen)
  if (seen.some(e => e.status === 'pending' || e.status === 'fast')) return false
  if (!seen.length || ledger.reportPending || ledger.fastNoticePending) return true
  return seen.some(e => SPEAKING.has(e.status) && e.decidedAt < step)
}

/** At the end of a turn: requests to remind the agent of, and those that used up their reminders and are left. */
export function repairs(ledger: Ledger, max: number): { ledger: Ledger, retry: string[], left: string[] } {
  const pending = entries(ledger).filter(e => e.status === 'pending')
  const left = pending.filter(e => e.repairs >= max)
  const retry = pending.filter(e => e.repairs < max)
  const next = [...left.map(e => ({ ...e, status: 'left' as const })), ...retry.map(e => ({ ...e, repairs: e.repairs + 1 }))].reduce((acc, entry) => put(acc, entry), ledger)
  return { ledger: next, retry: retry.map(e => e.id), left: left.map(e => e.id) }
}
