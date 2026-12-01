import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import type { HostForkReply } from '../../../src/shared/dsh-host-protocol.ts'

type SessionEvent = ReturnType<NonNullable<ReturnType<Context['sessions']['get']>>['snapshotEvents']>[number]

const DELIVERY_MARKER = 'session-log-deepseek/delivery-accepted'
const WORD_EVENTS = new Set(['agent/inbox/spliced', 'user/message'])

function refuse(reason: 'missing' | 'invalid' | 'failed', message: string) {
  return Object.assign(new Error(message), { reason })
}

function ownMarkers(events: readonly SessionEvent[], sourceId: string, childId: string): SessionEvent[] {
  return events.map(event => {
    const raw = event as { type: string, data?: { sessionId?: unknown, [k: string]: unknown } }
    if (raw.type === DELIVERY_MARKER && raw.data?.sessionId === sourceId) {
      return { ...event, data: { ...raw.data, sessionId: childId } } as SessionEvent
    }
    return event
  })
}

function boundaryOf(events: readonly SessionEvent[], before: number | undefined): SessionSeq | undefined {
  if (before === undefined) return events.at(-1)?.seq
  const turns = events.filter(event => event.type === 'turn/start')
  if (before > turns.length) throw refuse('invalid', `only ${turns.length} turns`)
  const cut = turns[before]
  if (!cut) return events.at(-1)?.seq
  let start = Number(cut.seq)
  while (start > 0 && events[start - 1]?.type === 'agent/inbox/spliced') start -= 1
  return start === 0 ? undefined : SessionSeq(start - 1)
}

function turnUnderWay(events: readonly SessionEvent[]): number | undefined {
  let begun = 0
  let open = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      begun += 1
      open = true
    } else if (event.type === 'turn/end') {
      open = false
    }
  }
  return open ? begun - 1 : undefined
}

function wordsByTurn(events: readonly SessionEvent[]): string[] {
  const turns: string[] = []
  let current = -1
  events.forEach((event, index) => {
    if (event.type === 'turn/start') current += 1
    if (!WORD_EVENTS.has(event.type)) return
    let next = index + 1
    while (events[next]?.type === 'agent/inbox/spliced') next += 1
    const turn = event.type === 'agent/inbox/spliced' && events[next]?.type === 'turn/start' ? current + 1 : current
    if (turn >= 0) turns[turn] = `${turns[turn] ?? ''}${JSON.stringify(event.data)}`
  })
  return turns
}

function turnWithWords(events: readonly SessionEvent[], words: string, occurrence: number): number {
  const needle = JSON.stringify(words).slice(1, -1)
  const matches = wordsByTurn(events).flatMap((json, turn) => (json?.includes(needle) ? [turn] : []))
  const turn = matches.at(-1 - occurrence)
  if (turn === undefined) throw refuse('invalid', 'no turn with those words')
  return turn
}

export async function forkSession(
  ctx: Context,
  request: {
    readonly sessionId: string
    readonly before?: number
    readonly words?: string
    readonly occurrence?: number
    readonly cwd?: string
  },
): Promise<HostForkReply> {
  try {
    const source = ctx.sessions.get(SessionId(request.sessionId))
    if (!source) return { ok: false, reason: 'missing', message: `no live session ${request.sessionId}` }
    const events = source.snapshotEvents()
    const point = request.words !== undefined
      ? turnWithWords(events, request.words, request.occurrence ?? 0)
      : (request.before ?? turnUnderWay(events))
    const boundary = boundaryOf(events, point)
    const childId = SessionId(`fork-${randomUUID()}`)
    const seed = boundary === undefined ? [] : ownMarkers(buildForkSeed(events, boundary), String(source.id), String(childId))
    const handle = await ctx.agents.create({
      sessionId: childId,
      seed,
      inheritedEventCount: SessionLogOffset(boundary === undefined ? 0 : Number(boundary) + 1),
      meta: { cwd: request.cwd ?? source.header.cwd, isSeeded: boundary !== undefined },
    })
    await ctx.sessions.flush(handle.agent.session)
    await handle.dispose()
    return { ok: true, sessionId: String(childId) }
  } catch (error) {
    const reason = (error as { reason?: unknown })?.reason
    const code = reason === 'missing' || reason === 'invalid' ? reason : 'failed'
    return { ok: false, reason: code, message: error instanceof Error ? error.message : String(error) }
  }
}
