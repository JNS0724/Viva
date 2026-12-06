export type ModelCallStatus = 'running' | 'completed' | 'failed'

export interface ModelCallSummary {
  sessionId: string
  turn: number
  step: number
  at: number
  status: ModelCallStatus
  provider: string
  model: string
  attempts: number
  inputTokens: number | null
  outputTokens: number | null
  durationMs: number | null
}

export interface ModelRequest {
  provider: string
  model: string
  config: Readonly<Record<string, unknown>>
  messages: readonly unknown[]
  tools: readonly unknown[]
}

export interface ModelCallDetail {
  call: ModelCallSummary
  request: ModelRequest | null
}

export const modelCallId = (call: Pick<ModelCallSummary, 'sessionId' | 'turn' | 'step'>) => `${call.sessionId}:${call.turn}:${call.step}`

export const INLINE_BINARY_LIMIT = 256
export const DETAIL_MESSAGE_CHAR_LIMIT = 2_000_000
export const DETAIL_TOTAL_CHAR_LIMIT = 6_000_000
export const MAX_STORED_REQUEST_PARSE_CHARS = 8_000_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const INLINE_DATA_URI_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i

function stripKeys(record: Record<string, unknown>, omit: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !omit.includes(key)))
}

/** Strips oversized inline base64 media payloads from any trace value while keeping structure and references intact when clean. */
export function sanitizeTraceValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length > INLINE_BINARY_LIMIT && value.startsWith('data:')) {
      const match = INLINE_DATA_URI_RE.exec(value)
      if (match) return `[omitted ${match[1]} data (${value.length} chars)]`
    }
    return value
  }
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map(item => {
      const sanitized = sanitizeTraceValue(item)
      if (sanitized !== item) changed = true
      return sanitized
    })
    return changed ? next : value
  }
  if (!isRecord(value)) return value
  const type = typeof value.type === 'string' ? value.type : ''
  if (type === 'image' || type === 'audio' || type === 'video' || type === 'file') {
    if (typeof value.data === 'string' && value.data.length > INLINE_BINARY_LIMIT) {
      return { ...stripKeys(value, ['data']), omittedChars: value.data.length }
    }
    if (isRecord(value.source) && typeof value.source.data === 'string' && value.source.data.length > INLINE_BINARY_LIMIT) {
      return {
        ...value,
        source: { ...stripKeys(value.source, ['data']), omittedChars: value.source.data.length },
      }
    }
  }
  if (type === 'image_url' && isRecord(value.image_url) && typeof value.image_url.url === 'string'
    && value.image_url.url.startsWith('data:') && value.image_url.url.length > INLINE_BINARY_LIMIT) {
    const url = value.image_url.url
    const semi = url.indexOf(';')
    const mimeType = semi > 5 ? url.slice(5, semi) : undefined
    return {
      ...value,
      image_url: {
        ...stripKeys(value.image_url, ['url']),
        ...(mimeType ? { mimeType } : {}),
        omittedChars: url.length,
      },
    }
  }
  let changed = false
  const entries = Object.entries(value)
  const out: Record<string, unknown> = {}
  for (let i = 0; i < entries.length; i += 1) {
    const [key, item] = entries[i]!
    const sanitized = sanitizeTraceValue(item)
    if (sanitized !== item) changed = true
    out[key] = sanitized
  }
  return changed ? out : value
}

/** Strips multi-megabyte inline base64 media payloads while keeping structure, text, and metadata intact. */
export function sanitizeModelRequest(request: ModelRequest): ModelRequest {
  let changed = false
  const messages = request.messages.map(message => {
    const sanitized = sanitizeTraceValue(message)
    if (sanitized !== message) changed = true
    return sanitized
  })
  return changed ? { ...request, messages } : request
}

function sliceCodePointsHead(text: string, count: number): string {
  let cp = 0
  let i = 0
  while (i < text.length && cp < count) {
    const code = text.charCodeAt(i)
    i += (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xDC00 && text.charCodeAt(i + 1) <= 0xDFFF) ? 2 : 1
    cp += 1
  }
  return text.slice(0, i)
}

function sliceCodePointsTail(text: string, count: number): string {
  let cp = 0
  let i = text.length
  while (i > 0 && cp < count) {
    const code = text.charCodeAt(i - 1)
    i -= (code >= 0xDC00 && code <= 0xDFFF && i >= 2 && text.charCodeAt(i - 2) >= 0xD800 && text.charCodeAt(i - 2) <= 0xDBFF) ? 2 : 1
    cp += 1
  }
  return text.slice(i)
}

export function boundTextHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text
  // Fast UTF-16 check exceeded; measure exact Unicode code points so astral characters (e.g. emoji) get full code-point budget.
  let surrogates = 0
  for (let i = 0; i < text.length - 1; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        surrogates += 1
        i += 1
      }
    }
  }
  if (text.length - surrogates <= limit) return text
  const head = Math.floor(limit * 0.6)
  const tail = limit - head
  return `${sliceCodePointsHead(text, head)}\n…\n${sliceCodePointsTail(text, tail)}`
}

export function boundValueStrings(value: unknown, limit: number): { value: unknown, chars: number } {
  if (typeof value === 'string') {
    const bounded = boundTextHeadTail(value, limit)
    return { value: bounded, chars: bounded.length }
  }
  if (Array.isArray(value)) {
    let chars = 2
    let changed = false
    const out = value.map(item => {
      const next = boundValueStrings(item, limit)
      chars += next.chars + 1
      if (next.value !== item) changed = true
      return next.value
    })
    return { value: changed ? out : value, chars }
  }
  if (isRecord(value)) {
    let chars = 2
    let changed = false
    const entries = Object.entries(value).map(([k, v]) => {
      const next = boundValueStrings(v, limit)
      chars += k.length + next.chars + 4
      if (next.value !== v) changed = true
      return [k, next.value] as const
    })
    return { value: changed ? Object.fromEntries(entries) : value, chars }
  }
  return { value, chars: 8 }
}

/**
 * Emergency OOM guard before cross-process RPC/IPC transfer: preserves full prompts and full tool schemas
 * under normal and large-context usage, clamping only multi-megabyte runaway payloads while keeping head + tail.
 */
export function boundModelCallDetail(detail: ModelCallDetail): ModelCallDetail {
  if (!detail.request) return detail
  const sanitized = sanitizeModelRequest(detail.request)
  const boundedConfig = boundValueStrings(sanitized.config, DETAIL_MESSAGE_CHAR_LIMIT).value as Readonly<Record<string, unknown>>
  const tools = boundValueStrings(sanitized.tools, DETAIL_MESSAGE_CHAR_LIMIT).value as readonly unknown[]
  const measured = sanitized.messages.map(msg => boundValueStrings(msg, DETAIL_MESSAGE_CHAR_LIMIT))
  const totalChars = measured.reduce((sum, item) => sum + item.chars, 0)
  if (totalChars <= DETAIL_TOTAL_CHAR_LIMIT) {
    const messages = measured.map(item => item.value)
    const unchanged = messages.every((m, i) => m === detail.request!.messages[i])
      && tools === detail.request.tools
      && boundedConfig === detail.request.config
    return unchanged ? detail : { ...detail, request: { ...sanitized, config: boundedConfig, messages, tools } }
  }
  const count = measured.length
  const headCount = Math.min(2, count)
  let budget = DETAIL_TOTAL_CHAR_LIMIT
  const head: unknown[] = []
  for (let i = 0; i < headCount; i += 1) {
    head.push(measured[i]!.value)
    budget -= measured[i]!.chars
  }
  const tail: unknown[] = []
  let tailStart = count
  for (let i = count - 1; i >= headCount && budget > 0; i -= 1) {
    if (measured[i]!.chars > budget && tail.length > 0) break
    tail.push(measured[i]!.value)
    budget -= measured[i]!.chars
    tailStart = i
  }
  tail.reverse()
  const omitted = tailStart - headCount
  const messages = omitted > 0
    ? [...head, { role: 'developer', content: [{ type: 'omitted-messages', count: omitted }] }, ...tail]
    : [...head, ...tail]
  return { ...detail, request: { ...sanitized, config: boundedConfig, messages, tools } }
}
