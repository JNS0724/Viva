import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import type { HostForkReply } from '../../../src/shared/dsh-host-protocol.ts'
import {
  extractHumanSpans,
  parseProvenanceHeader,
  readLiftedProvenance,
  validateHumanSpans,
} from '../../../src/shared/request-routing/provenance.ts'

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

type TurnUserEntry = {
  readonly sourceId?: string
  readonly exact?: string
  readonly fallback?: string
}

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(part => (
      part && typeof part === 'object'
        && (part as { type?: unknown }).type === 'text'
        && typeof (part as { text?: unknown }).text === 'string'
        ? [(part as { text: string }).text]
        : []
    ))
    .join('\n')
}

/**
 * Extracts only human-authored text and `sourceId` from a session user message so rewind matching never hits
 * `<quoted-reply>`, carried history, inlined files, task reports, or plugin notes.
 */
function extractUserEntry(raw: unknown): TurnUserEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const msg = raw as { content?: unknown, source?: unknown }
  const text = contentTextOf(msg.content)
  const src = msg.source && typeof msg.source === 'object' ? msg.source as Readonly<Record<string, unknown>> : null

  const unlifted = parseProvenanceHeader(text)
  if (unlifted) {
    if (unlifted.provenance.origin !== 'human') return null
    const exact = unlifted.provenance.humanSpans
      ? extractHumanSpans(unlifted.payload, unlifted.provenance.humanSpans)
      : null
    return {
      ...(unlifted.provenance.sourceId ? { sourceId: unlifted.provenance.sourceId } : {}),
      ...(exact !== null ? { exact } : { fallback: unlifted.payload }),
    }
  }

  if (src && 'vivaProvenance' in src) {
    const lifted = readLiftedProvenance(src, text.length)
    if (!lifted || lifted.origin !== 'human') return null
    const exact = lifted.humanSpans ? extractHumanSpans(text, lifted.humanSpans) : null
    return {
      ...(lifted.sourceId ? { sourceId: lifted.sourceId } : {}),
      ...(exact !== null ? { exact } : { fallback: text }),
    }
  }

  if (src?.kind === 'viva-main-human-steer' || src?.kind === 'viva-task-human-steer') {
    const sourceId = typeof src.sourceId === 'string' && src.sourceId ? src.sourceId : undefined
    const spans = 'humanSpans' in src ? validateHumanSpans(src.humanSpans, text.length) : null
    const exact = spans ? extractHumanSpans(text, spans) : null
    return {
      ...(sourceId ? { sourceId } : {}),
      ...(exact !== null ? { exact } : { fallback: text }),
    }
  }

  if (typeof src?.kind === 'string' && src.kind !== 'user') return null
  return { fallback: text }
}

function messagesOfEvent(event: SessionEvent): readonly unknown[] {
  if (event.type === 'user/message') return [event.data]
  if (event.type === 'agent/inbox/spliced') {
    const inserted = (event.data as { inserted?: unknown } | undefined)?.inserted
    return Array.isArray(inserted) ? inserted : []
  }
  return []
}

function entriesByTurn(events: readonly SessionEvent[]): TurnUserEntry[][] {
  const turns: TurnUserEntry[][] = []
  let current = -1
  events.forEach((event, index) => {
    if (event.type === 'turn/start') current += 1
    if (!WORD_EVENTS.has(event.type)) return
    let next = index + 1
    while (events[next]?.type === 'agent/inbox/spliced') next += 1
    const turn = event.type === 'agent/inbox/spliced' && events[next]?.type === 'turn/start' ? current + 1 : current
    if (turn < 0) return
    for (const msg of messagesOfEvent(event)) {
      const entry = extractUserEntry(msg)
      if (!entry) continue
      const bucket = turns[turn] ?? (turns[turn] = [])
      bucket.push(entry)
    }
  })
  return turns
}

export function turnWithWords(events: readonly SessionEvent[], words: string | undefined, occurrence: number, sourceId?: string): number {
  const turns = entriesByTurn(events)
  if (sourceId) {
    const bySource = turns.flatMap((entries, turn) => (entries?.some(entry => entry.sourceId === sourceId) ? [turn] : []))
    const matched = bySource.at(-1)
    if (matched !== undefined) return matched
  }
  if (words === undefined) throw refuse('invalid', 'no turn with those words')
  const primary = turns.flatMap((entries, turn) => (
    entries?.some(entry => (entry.exact !== undefined ? entry.exact === words : entry.fallback?.includes(words) === true))
      ? [turn]
      : []
  )).at(-1 - occurrence)
  if (primary !== undefined) return primary
  // Fallback for multi-prompt replay turns whose humanSpans join queued prompts with `\n\n`.
  const replay = turns.flatMap((entries, turn) => (
    entries?.some(entry => (entry.exact !== undefined ? entry.exact.split('\n\n').includes(words) : entry.fallback?.includes(words) === true))
      ? [turn]
      : []
  )).at(-1 - occurrence)
  if (replay !== undefined) return replay
  throw refuse('invalid', 'no turn with those words')
}

export async function forkSession(
  ctx: Context,
  request: {
    readonly sessionId: string
    readonly before?: number
    readonly words?: string
    readonly occurrence?: number
    readonly sourceId?: string
    readonly cwd?: string
  },
): Promise<HostForkReply> {
  try {
    const source = ctx.sessions.get(SessionId(request.sessionId))
    if (!source) return { ok: false, reason: 'missing', message: `no live session ${request.sessionId}` }
    const events = source.snapshotEvents()
    const point = request.words !== undefined || request.sourceId !== undefined
      ? turnWithWords(events, request.words, request.occurrence ?? 0, request.sourceId)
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
