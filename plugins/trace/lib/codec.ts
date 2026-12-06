import { createHash } from 'node:crypto'
import zlib from 'node:zlib'
import {
  boundTextHeadTail,
  boundValueStrings,
  DETAIL_MESSAGE_CHAR_LIMIT,
  sanitizeTraceValue,
  type ModelRequest,
} from '../../../src/shared/trace.ts'

/** Maximum serialized UTF-8 bytes stored for a single step's `args` or `result`. */
export const MAX_STEP_FIELD_BYTES = 64 * 1024
/** Safety ceiling for decompressing a single zstd blob (well above a 2M-char JSON component). */
export const MAX_DECOMPRESSED_BLOB_BYTES = 16 * 1024 * 1024

/** Fixed punctuation count of `{"provider":,"model":,"config":,"messages":[],"tools":}` (55 ASCII chars). */
const REQUEST_JSON_OVERHEAD_CHARS = 55

const PRESERVED_ARG_KEYS = new Set([
  'file_path', 'path', 'command', 'repo', 'name', 'url', 'query', 'queries', 'pattern', 'type', 'status',
])
const PRESERVED_RESULT_KEYS = new Set(['error'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/**
 * Counts Unicode code points without allocating a character array, matching SQLite `LENGTH(TEXT)`
 * for any well-formed JSON string produced by `JSON.stringify`.
 */
export function codePointLength(text: string): number {
  const len = text.length
  let surrogates = 0
  for (let i = 0; i < len - 1; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        surrogates += 1
        i += 1
      }
    }
  }
  return len - surrogates
}

/** 128-bit content digest (32 hex chars) for session-scoped CAS blobs. */
export function blobHash(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest('hex').slice(0, 32)
}

export function compressBlob(json: string): Buffer {
  return zlib.zstdCompressSync(Buffer.from(json, 'utf8'))
}

export function decompressBlob(data: Uint8Array, maxBytes = MAX_DECOMPRESSED_BLOB_BYTES): string | null {
  try {
    return zlib.zstdDecompressSync(data, { maxOutputLength: maxBytes }).toString('utf8')
  } catch {
    return null
  }
}

/**
 * Lightweight digest cache for deep-frozen DSH objects (`header.config`, `header.tools`, `deriveMessages()`).
 * Stores ONLY `{ hash, chars }` (~80 B) and NEVER retains the serialized JSON string in memory.
 */
const frozenDigestCache = new WeakMap<object, { hash: string, chars: number }>()

function serializeRequestComponent(value: unknown): string {
  const sanitized = sanitizeTraceValue(value)
  const bounded = boundValueStrings(sanitized, DETAIL_MESSAGE_CHAR_LIMIT).value
  return JSON.stringify(bounded) ?? 'null'
}

interface EncodedComponent {
  hash: string
  chars: number
  /** Present only when newly encoded during this call; null on WeakMap cache hits so JSON is not retained. */
  json: string | null
  encodeJson: () => string
}

function encodeRequestComponent(value: unknown, immutableRefs: boolean): EncodedComponent {
  if (immutableRefs && typeof value === 'object' && value !== null && Object.isFrozen(value)) {
    const cached = frozenDigestCache.get(value)
    if (cached) {
      return {
        hash: cached.hash,
        chars: cached.chars,
        json: null,
        encodeJson: () => serializeRequestComponent(value),
      }
    }
    const json = serializeRequestComponent(value)
    const hash = blobHash(json)
    const chars = codePointLength(json)
    frozenDigestCache.set(value, { hash, chars })
    return { hash, chars, json, encodeJson: () => json }
  }
  const json = serializeRequestComponent(value)
  return { hash: blobHash(json), chars: codePointLength(json), json, encodeJson: () => json }
}

export interface EncodedModelRequest {
  configHash: string
  toolsHash: string
  messageHashesJson: string
  /** Exact Unicode code point count of the serialized sanitized/bounded ModelRequest JSON (matches SQLite LENGTH). */
  rawChars: number
  manifestBytes: number
  /** Distinct content hashes referenced by this request, mapped to lazy/immediate JSON producers. */
  blobs: Map<string, { json: string | null, encodeJson: () => string }>
}

export function encodeModelRequest(
  request: ModelRequest,
  options?: { immutableRefs?: boolean },
): EncodedModelRequest {
  const immutableRefs = options?.immutableRefs === true
  const config = encodeRequestComponent(request.config, immutableRefs)
  const tools = encodeRequestComponent(request.tools, immutableRefs)
  const blobs = new Map<string, { json: string | null, encodeJson: () => string }>()
  const register = (comp: EncodedComponent) => {
    const existing = blobs.get(comp.hash)
    if (!existing) blobs.set(comp.hash, { json: comp.json, encodeJson: comp.encodeJson })
    else if (existing.json === null && comp.json !== null) existing.json = comp.json
  }
  register(config)
  register(tools)

  const messageHashes: string[] = new Array(request.messages.length)
  let messagesChars = 0
  for (let i = 0; i < request.messages.length; i += 1) {
    const comp = encodeRequestComponent(request.messages[i], immutableRefs)
    messageHashes[i] = comp.hash
    messagesChars += comp.chars
    register(comp)
  }
  if (request.messages.length > 1) messagesChars += request.messages.length - 1

  const providerJson = JSON.stringify(request.provider) ?? '""'
  const modelJson = JSON.stringify(request.model) ?? '""'
  const rawChars = REQUEST_JSON_OVERHEAD_CHARS
    + codePointLength(providerJson)
    + codePointLength(modelJson)
    + config.chars
    + messagesChars
    + tools.chars

  const messageHashesJson = JSON.stringify(messageHashes)
  const manifestBytes = Buffer.byteLength(config.hash, 'utf8')
    + Buffer.byteLength(tools.hash, 'utf8')
    + Buffer.byteLength(messageHashesJson, 'utf8')

  return {
    configHash: config.hash,
    toolsHash: tools.hash,
    messageHashesJson,
    rawChars,
    manifestBytes,
    blobs,
  }
}

function clampStructure(
  value: unknown,
  stringLimit: number,
  maxItems: number,
  maxKeys: number,
  preservedKeys: ReadonlySet<string>,
  depth = 0,
): unknown {
  if (typeof value === 'string') return boundTextHeadTail(value, stringLimit)
  if (value === null || typeof value !== 'object') return value
  if (depth >= 8) return '[truncated]'
  if (Array.isArray(value)) {
    if (value.length <= maxItems) {
      return value.map(item => clampStructure(item, stringLimit, maxItems, maxKeys, preservedKeys, depth + 1))
    }
    const headCount = Math.max(1, Math.ceil(maxItems * 0.6))
    const tailCount = Math.max(1, maxItems - headCount)
    const head = value.slice(0, headCount).map(item => clampStructure(item, stringLimit, maxItems, maxKeys, preservedKeys, depth + 1))
    const tail = value.slice(value.length - tailCount).map(item => clampStructure(item, stringLimit, maxItems, maxKeys, preservedKeys, depth + 1))
    return [...head, { omittedItems: value.length - headCount - tailCount }, ...tail]
  }
  const entries = Object.entries(value as Record<string, unknown>)
  const out: Record<string, unknown> = {}
  const kept: Array<[string, unknown]> = []
  const rest: Array<[string, unknown]> = []
  for (const entry of entries) {
    if (depth === 0 && preservedKeys.has(entry[0])) kept.push(entry)
    else rest.push(entry)
  }
  for (const [k, v] of kept) {
    if (typeof v === 'string' && v.length <= 1024) {
      out[k] = v
    } else if (k === 'error' && isRecord(v)) {
      out[k] = clampStructure(v, Math.max(stringLimit, 512), Math.max(maxItems, 8), Math.max(maxKeys, 16), preservedKeys, depth + 1)
    } else {
      out[k] = clampStructure(v, stringLimit, maxItems, maxKeys, preservedKeys, depth + 1)
    }
  }
  const allowedRest = Math.max(0, maxKeys - kept.length)
  for (let i = 0; i < Math.min(rest.length, allowedRest); i += 1) {
    const [k, v] = rest[i]!
    out[k] = clampStructure(v, stringLimit, maxItems, maxKeys, preservedKeys, depth + 1)
  }
  if (rest.length > allowedRest) out._omittedKeys = rest.length - allowedRest
  return out
}

const CLAMP_PASSES: ReadonlyArray<readonly [number, number, number]> = [
  [16_384, 128, 128],
  [4_096, 64, 64],
  [1_024, 32, 32],
  [256, 16, 16],
  [64, 8, 8],
]

/** Fast-abort strict UTF-8 lower-bound estimator so huge objects skip multi-MB JSON.stringify passes without false-clamping valid small payloads. */
function exceedsByteBudget(value: unknown, maxBytes: number): boolean {
  let used = 0
  const visit = (v: unknown, depth: number): boolean => {
    if (v === null || v === undefined) { used += 4; return used > maxBytes }
    if (typeof v === 'string') {
      // Lower bound is v.length + 2; only pay Buffer.byteLength if it could cross the remaining budget.
      if (used + v.length + 2 > maxBytes) return true
      used += (v.length * 3 + used + 2 > maxBytes ? Buffer.byteLength(v, 'utf8') : v.length) + 2
      return used > maxBytes
    }
    if (typeof v === 'number') { used += 1; return used > maxBytes }
    if (typeof v === 'boolean') { used += 4; return used > maxBytes }
    if (typeof v !== 'object' || depth >= 16) { used += 2; return used > maxBytes }
    if (Array.isArray(v)) {
      used += 2 + (v.length > 1 ? v.length - 1 : 0)
      if (used > maxBytes) return true
      for (let i = 0; i < v.length; i += 1) if (visit(v[i], depth + 1)) return true
      return false
    }
    const keys = Object.keys(v as Record<string, unknown>)
    used += 2 + (keys.length > 1 ? keys.length - 1 : 0) + keys.length * 3
    if (used > maxBytes) return true
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!
      used += k.length
      if (used > maxBytes) return true
      if (visit((v as Record<string, unknown>)[k], depth + 1)) return true
    }
    return false
  }
  return visit(value, 0)
}

/** Measures total leaf string count to pick a single tight clamping pass upfront instead of retrying multi-MB serializations. */
function initialClampPassIndex(record: Record<string, unknown>, maxBytes: number): number {
  let strings = 0
  let totalStrChars = 0
  const sample = (v: unknown, depth: number) => {
    if (depth >= 8 || strings > 512) return
    if (typeof v === 'string') {
      if (v.length > 64) { strings += 1; totalStrChars += v.length }
      return
    }
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) {
      const n = Math.min(v.length, 130)
      for (let i = 0; i < n; i += 1) sample(v[i], depth + 1)
      return
    }
    const vals = Object.values(v as Record<string, unknown>)
    const n = Math.min(vals.length, 130)
    for (let i = 0; i < n; i += 1) sample(vals[i], depth + 1)
  }
  sample(record, 0)
  const targetPerStr = Math.floor((maxBytes * 0.7) / Math.max(1, strings))
  for (let i = 0; i < CLAMP_PASSES.length; i += 1) {
    if (CLAMP_PASSES[i]![0] <= targetPerStr || (strings <= 2 && totalStrChars > maxBytes)) return i
  }
  return CLAMP_PASSES.length - 1
}

function boundRecordJson(
  record: Record<string, unknown>,
  maxBytes: number,
  preservedKeys: ReadonlySet<string>,
): { json: string, bytes: number } {
  const startPass = initialClampPassIndex(record, maxBytes)
  for (let i = startPass; i < CLAMP_PASSES.length; i += 1) {
    const [strLimit, maxItems, maxKeys] = CLAMP_PASSES[i]!
    const candidate = clampStructure(record, strLimit, maxItems, maxKeys, preservedKeys)
    const json = JSON.stringify(candidate) ?? '{}'
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes <= maxBytes) return { json, bytes }
  }
  const minimal: Record<string, unknown> = { _truncated: true }
  for (const key of preservedKeys) {
    const value = record[key]
    if (typeof value === 'string') minimal[key] = boundTextHeadTail(value, 512)
    else if (key === 'error' && isRecord(value)) minimal[key] = clampStructure(value, 256, 4, 8, preservedKeys, 1)
  }
  const json = JSON.stringify(minimal)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes <= maxBytes) return { json, bytes }
  const fallback = '{"_truncated":true}'
  return { json: fallback, bytes: Buffer.byteLength(fallback, 'utf8') }
}

export interface EncodedStepArgs {
  json: string
  parsedArgs: Record<string, unknown> | null
  modified: boolean
  bytes: number
}

function hasDuplicateSideEffectKey(raw: string): boolean {
  const fpFirst = raw.indexOf('"file_path"')
  if (fpFirst !== -1 && raw.indexOf('"file_path"', fpFirst + 11) !== -1) return true
  const cmdFirst = raw.indexOf('"command"')
  return cmdFirst !== -1 && raw.indexOf('"command"', cmdFirst + 9) !== -1
}

export function encodeStepArgs(raw: unknown, maxBytes = MAX_STEP_FIELD_BYTES): EncodedStepArgs {
  if (typeof raw === 'string') {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { return { json: '{}', parsedArgs: null, modified: false, bytes: 2 } }
    if (!isRecord(parsed)) return { json: '{}', parsedArgs: null, modified: false, bytes: 2 }
    const dupKey = hasDuplicateSideEffectKey(raw)
    const hasUnicodeEscape = raw.includes('\\u')
    // Zero-copy fast path for normal small JSON strings free of inline binary data, Unicode escapes, or duplicate side-effect keys.
    if (!dupKey && !hasUnicodeEscape && raw.length <= maxBytes && !raw.includes('"data"') && !raw.includes('data:')) {
      const bytes = Buffer.byteLength(raw, 'utf8')
      if (bytes <= maxBytes) return { json: raw, parsedArgs: parsed, modified: false, bytes }
    }
    const sanitized = sanitizeTraceValue(parsed) as Record<string, unknown>
    const sanitizedChanged = sanitized !== parsed
    if (!exceedsByteBudget(sanitized, maxBytes)) {
      const json = (sanitizedChanged || dupKey || hasUnicodeEscape) ? (JSON.stringify(sanitized) ?? '{}') : raw
      const bytes = Buffer.byteLength(json, 'utf8')
      if (bytes <= maxBytes) return { json, parsedArgs: parsed, modified: sanitizedChanged, bytes }
    }
    const bounded = boundRecordJson(sanitized, maxBytes, PRESERVED_ARG_KEYS)
    return { json: bounded.json, parsedArgs: parsed, modified: true, bytes: bounded.bytes }
  }
  if (!isRecord(raw)) return { json: '{}', parsedArgs: null, modified: false, bytes: 2 }
  const sanitized = sanitizeTraceValue(raw) as Record<string, unknown>
  const sanitizedChanged = sanitized !== raw
  if (!exceedsByteBudget(sanitized, maxBytes)) {
    const json = JSON.stringify(sanitized) ?? '{}'
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes <= maxBytes) return { json, parsedArgs: raw, modified: sanitizedChanged, bytes }
  }
  const bounded = boundRecordJson(sanitized, maxBytes, PRESERVED_ARG_KEYS)
  return { json: bounded.json, parsedArgs: raw, modified: true, bytes: bounded.bytes }
}

export interface EncodedStepResult {
  json: string
  bytes: number
}

export function encodeStepResult(
  result: { content?: unknown, error?: unknown, meta?: unknown } | null | undefined,
  maxBytes = MAX_STEP_FIELD_BYTES,
): EncodedStepResult {
  if (!result || typeof result !== 'object') return { json: 'null', bytes: 4 }
  const payload: Record<string, unknown> = {
    error: result.error ?? null,
    content: result.content,
    meta: result.meta,
  }
  const sanitized = sanitizeTraceValue(payload) as Record<string, unknown>
  if (!exceedsByteBudget(sanitized, maxBytes)) {
    const json = JSON.stringify(sanitized) ?? 'null'
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes <= maxBytes) return { json, bytes }
  }
  return boundRecordJson(sanitized, maxBytes, PRESERVED_RESULT_KEYS)
}
