/**
 * The requests of the main agent's current turn and where each stands (docs/agent-routing-design.md §8). Pure and
 * immutable: each change returns a new ledger, so the plugin's hooks only choose transitions. It lives as long as the
 * turn: the host (src/backend/request-runtime.ts) is the authority on requests, and fails what a turn leaves undecided.
 *
 *   queued (inbox.nextStep, seen=false) ──user/message──▶ pending (seen=true) ──commit──▶ answering | asking | acting | handed
 *                                                                └──reminders used up──▶ left
 */
export type RequestStatus = 'pending' | 'answering' | 'asking' | 'acting' | 'handed' | 'left'

export interface RequestEntry {
  readonly id: string
  readonly status: RequestStatus
  /** False while queued in `inbox.nextStep`; true once committed into session context (`user/message`). */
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
  readonly requests: Readonly<Record<string, RequestEntry>>
}

export const EMPTY_LEDGER: Ledger = Object.freeze({
  step: 0,
  routedAt: -1,
  reportPending: false,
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

/** Clears unspoken report flag once a shown final text answer settles. */
export const settleSpoken = (ledger: Ledger): Ledger =>
  ledger.reportPending ? Object.freeze({ ...ledger, reportPending: false }) : ledger

/** Records a human interjection queued in `inbox.nextStep` before its `user/message` event commits. */
export function enqueue(ledger: Ledger, id: string): Ledger {
  if (ledger.requests[id]) return ledger
  return put(ledger, { id, status: 'pending', seen: false, decidedAt: -1, repairs: 0 })
}

/** Removes an unseen request discarded from `inbox.nextStep` (e.g. on cancellation before step claim). */
export function dequeue(ledger: Ledger, id: string): Ledger {
  const existing = ledger.requests[id]
  if (!existing || existing.seen) return ledger
  const next = { ...ledger.requests }
  delete next[id]
  return Object.freeze({ ...ledger, requests: Object.freeze(next) })
}

/** Marks a request committed into session context (`user/message`). */
export function register(ledger: Ledger, id: string): Ledger {
  const existing = ledger.requests[id]
  if (existing) return existing.seen ? ledger : put(ledger, { ...existing, seen: true })
  return put(ledger, { id, status: 'pending', seen: true, decidedAt: -1, repairs: 0 })
}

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

/** A decision the host accepted; a request this turn has not seen yet is taken as seen now. */
export function decide(ledger: Ledger, id: string, status: RequestStatus): Ledger {
  const entry = ledger.requests[id] ?? { id, status: 'pending', seen: true, decidedAt: -1, repairs: 0 }
  return put(ledger, { ...entry, seen: true, status, decidedAt: ledger.step }, { routedAt: ledger.step })
}

/** Whether any context-admitted human request has entered or queued in this turn. */
export const hasHumanRequest = (ledger: Ledger): boolean => entries(ledger).length > 0

/** Whether any context-admitted request in the current step still waits for `commit_route`. */
export const hasPendingRequest = (ledger: Ledger): boolean => entries(ledger).some(e => e.seen && e.status === 'pending')

/** Whether any request (including one queued in `inbox.nextStep` for the next step) still waits for routing. */
export const hasQueuedOrPendingRequest = (ledger: Ledger): boolean => entries(ledger).some(e => e.status === 'pending')

/** Whether any accepted request still has something to say in this turn. */
export const hasSpeakingRequest = (ledger: Ledger): boolean => entries(ledger).some(e => SPEAKING.has(e.status))

/** Whether the turn has more to do: an unspoken report, a queued/pending request, or a speaking request. */
export const hasOpenWork = (ledger: Ledger): boolean =>
  ledger.reportPending || entries(ledger).some(e => e.status === 'pending' || SPEAKING.has(e.status))

/**
 * Whether text of a step may show. A routing step (`routedAt >= step`) or any step with a context-admitted undecided
 * request (`seen` and `pending`) never shows text; otherwise an unspoken background report (or a step with no
 * context-admitted requests) speaks freely, and decided requests speak at later steps.
 */
export function mayShow(ledger: Ledger, step: number): boolean {
  if (ledger.routedAt >= step) return false
  const seen = entries(ledger).filter(e => e.seen)
  if (seen.some(e => e.status === 'pending')) return false
  if (!seen.length || ledger.reportPending) return true
  return seen.some(e => SPEAKING.has(e.status) && e.decidedAt < step)
}

/** At the end of a turn: context-admitted requests to remind the agent of, and those that used up their reminders. */
export function repairs(ledger: Ledger, max: number): { ledger: Ledger, retry: string[], left: string[] } {
  const pending = entries(ledger).filter(e => e.seen && e.status === 'pending')
  const left = pending.filter(e => e.repairs >= max)
  const retry = pending.filter(e => e.repairs < max)
  const next = [...left.map(e => ({ ...e, status: 'left' as const })), ...retry.map(e => ({ ...e, repairs: e.repairs + 1 }))].reduce((acc, entry) => put(acc, entry), ledger)
  return { ledger: next, retry: retry.map(e => e.id), left: left.map(e => e.id) }
}
