import { randomUUID } from 'node:crypto'
import type { ConversationContext } from '../shared/conversation-context.ts'

/** A retained human request became invalid before native dispatch. */
export class ForegroundRequestRetired extends Error {}

export type MainTurnOwner = '' | 'user' | 'task'

export interface MainTurnState {
  readonly active: boolean
  readonly id: string
  readonly by: MainTurnOwner
  readonly startedAt: number
  readonly stopping: boolean
}

export interface HumanAdmission<TAgent = unknown> {
  readonly turnId: string
  started: boolean
  beforeSend(): void
  delivered(): void
  current(): boolean
  recovered(): void
  rebound(nextAgent: TAgent): void
  topicId?(): string
}

type Ticket = { done: Promise<void>, current(): boolean, finish(): void }
type ReportTicket = Ticket & { reportIds: readonly string[], written(reportId: string): void }

const IDLE_TURN: MainTurnState = Object.freeze({
  active: false,
  id: '',
  by: '',
  startedAt: 0,
  stopping: false,
})

const MAX_DELEGATED_TURNS = 64

/**
 * Single scheduling authority for the foreground main conversation:
 * - Enforces role-pure turns (`user` vs `task`), never mixing reports into human turns or human steer into report turns.
 * - Orders queued human prompts at higher priority than background report batches.
 * - Owns active turn identity, stop-unconfirmed quarantine, human admission lease, and explicit per-turn task delegation receipts.
 */
export function createMainSessionCoordinator<TAgent = unknown>({ now = Date.now }: { now?: () => number } = {}) {
  let turnState: MainTurnState = IDLE_TURN
  let stopped: ConversationContext | null = null
  let currentAdmission: HumanAdmission<TAgent> | null = null
  let active: Ticket | ReportTicket | null = null
  let tail: Promise<void> = Promise.resolve()
  let epoch = new AbortController()
  const waiting = new Set<object>()
  const delegatedTurns = new Set<string>()

  function ticket(): Ticket {
    let resolve = () => {}
    const done = new Promise<void>(release => { resolve = release })
    const own: Ticket = {
      done,
      current: () => active === own,
      finish() {
        if (active === own) active = null
        resolve()
      },
    }
    return own
  }

  function rememberDelegation(turnId: string | null | undefined) {
    if (!turnId) return
    delegatedTurns.delete(turnId)
    delegatedTurns.add(turnId)
    if (delegatedTurns.size > MAX_DELEGATED_TURNS) {
      const oldest = delegatedTurns.values().next().value
      if (oldest !== undefined) delegatedTurns.delete(oldest)
    }
  }

  return {
    turn: (): MainTurnState => turnState,
    stoppedContext: (): ConversationContext | null => stopped,
    markStopUnconfirmed(context: ConversationContext) {
      stopped = { ...context }
    },
    clearStopped() {
      stopped = null
    },
    startTurn({ id = randomUUID(), by, startedAt = now() }: { id?: string, by: 'user' | 'task', startedAt?: number }): MainTurnState {
      turnState = Object.freeze({ active: true, id, by, startedAt, stopping: false })
      return turnState
    },
    markStopping() {
      if (!turnState.active || turnState.stopping) return
      turnState = Object.freeze({ ...turnState, stopping: true })
    },
    finishTurn(expectedId?: string) {
      if (!turnState.active) return
      if (expectedId !== undefined && turnState.id !== expectedId) return
      turnState = Object.freeze({ ...turnState, active: false, stopping: false })
    },
    crashReset() {
      turnState = IDLE_TURN
    },
    noteDelegation: rememberDelegation,
    hasDelegation: (turnId: string | null | undefined): boolean => Boolean(turnId && delegatedTurns.has(turnId)),

    admission: (): HumanAdmission<TAgent> | null => currentAdmission,
    setAdmission(own: HumanAdmission<TAgent>) {
      currentAdmission = own
    },
    clearAdmission(own: HumanAdmission<TAgent>) {
      if (currentAdmission === own) currentAdmission = null
    },

    lease() {
      const generation = epoch
      return () => !generation.signal.aborted
    },
    busy: () => active !== null || waiting.size > 0,
    hasWaiting: () => waiting.size > 0,
    /** True when incoming human input must queue for a fresh `HumanTurn` rather than steering into a running `HumanTurn`. */
    deferred: () => !turnState.stopping && stopped === null
      && ((active !== null && 'reportIds' in active) || (turnState.active && turnState.by === 'task') || waiting.size > 0),
    canSteerHuman: () => turnState.active && turnState.by === 'user' && !turnState.stopping && stopped === null
      && !(active !== null && 'reportIds' in active) && waiting.size === 0,
    reportWritten(reportId: string) {
      if (active && 'written' in active) active.written(reportId)
    },
    openingReports(): readonly string[] {
      return active && 'reportIds' in active ? active.reportIds : []
    },
    reserveReport(reportIds: readonly string[]): ReportTicket | null {
      if (active || waiting.size > 0 || turnState.active || stopped !== null) return null
      const own: ReportTicket = Object.assign(ticket(), {
        reportIds,
        written(_id: string) {},
      })
      active = own
      return own
    },
    human<T>(current: () => boolean, work: (held: () => boolean) => Promise<T>): Promise<T> {
      if (turnState.stopping || stopped !== null) return Promise.reject(new ForegroundRequestRetired())
      const generation = epoch
      const marker = {}
      waiting.add(marker) // Reserve synchronously before any idle report batch can claim the turn.
      const before = Promise.all([tail, active?.done])
      const result = (async () => {
        let wake = () => {}
        const retired = new Promise<void>(resolve => { wake = resolve })
        generation.signal.addEventListener('abort', wake, { once: true })
        try {
          await Promise.race([before, retired])
          waiting.delete(marker)
          if (generation.signal.aborted || !current() || active || turnState.active || stopped !== null) {
            throw new ForegroundRequestRetired()
          }
          const own = ticket()
          active = own
          const held = () => !generation.signal.aborted && active === own && !turnState.stopping && stopped === null && current()
          try {
            return await work(held)
          } finally {
            own.finish()
          }
        } finally {
          waiting.delete(marker)
          generation.signal.removeEventListener('abort', wake)
        }
      })()
      tail = result.then(() => {}, () => {})
      return result
    },
    invalidate() {
      const previous = epoch
      epoch = new AbortController()
      active?.finish()
      waiting.clear()
      tail = Promise.resolve()
      previous.abort()
    },
  }
}

export type MainSessionCoordinator<TAgent = unknown> = ReturnType<typeof createMainSessionCoordinator<TAgent>>
