/** Ephemeral evidence carried only over the existing backend-to-DSH channel. */
export interface ProgressEvent { seq: number, tool: string, text: string }
export interface ProgressRequest { sessionId: string, turn: string, events: ProgressEvent[] }
export const PROGRESS_LIMIT = 100
export const PROGRESS_EVENTS = 4
export const PROGRESS_CHARS = 480
export const PROGRESS_TIMEOUT = 12_000

export function isProgressRequest(value: unknown): value is ProgressRequest {
  if (!value || typeof value !== 'object') return false
  const p = value as Partial<ProgressRequest>
  return typeof p.sessionId === 'string' && !!p.sessionId && typeof p.turn === 'string' && !!p.turn &&
    Array.isArray(p.events) && p.events.length > 0 && p.events.length <= PROGRESS_EVENTS &&
    p.events.every(e => e && Number.isSafeInteger(e.seq) && e.seq > 0 && typeof e.text === 'string' &&
      e.text.length > 0 && e.text.length <= PROGRESS_CHARS && typeof e.tool === 'string' && /^[a-z0-9_-]{1,48}$/i.test(e.tool))
}
