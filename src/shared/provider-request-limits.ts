/**
 * Single source of truth for custom-provider HTTP request-body limits (`maxRequestMb`),
 * DSH `llm-pi-ai` per-route image budgets, and `compaction-basic` token pressure policies.
 *
 * Official DeepSeek (`deepseek-official` / `deepseek-account`) is intentionally excluded:
 * it retains DSH's native 20 MiB Files API limits.
 */

/** Default decimal-MB ceiling applied to custom providers when left blank in Settings. */
export const DEFAULT_PROVIDER_MAX_REQUEST_MB = 4

/** Minimum configurable request-body limit in decimal MB. */
export const MIN_PROVIDER_MAX_REQUEST_MB = 1

/** Maximum configurable request-body limit in decimal MB. */
export const MAX_PROVIDER_MAX_REQUEST_MB = 100

/** One decimal megabyte in bytes (`4 MB = 4,000,000` bytes, safely below `4 MiB = 4,194,304`). */
export const BYTES_PER_DECIMAL_MB = 1_000_000

/** DSH `llm-pi-ai` native image budget ceilings (`2048²` pixels, `1 MiB` per image, `20 MiB` Base64 total). */
export const NATIVE_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
export const MIN_REQUEST_IMAGE_PIXEL_BUDGET = 512 * 512
export const NATIVE_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024
export const MIN_REQUEST_IMAGE_MAX_BYTES = 128_000
export const NATIVE_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
const MIN_MAX_REQUEST_IMAGE_BYTES = 256_000
const IMAGE_ENVELOPE_RESERVE_BYTES = 32_000

/** DSH `compaction-basic` defaults used when validating `modelPolicies`. */
const DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.8
const DEFAULT_COMPACTION_RETAIN_RATIO = 0.16
const DEFAULT_COMPACTION_HEADROOM_TOKENS = 65_536
/**
 * `dsh-token-meter` prices text at 4 UTF-16 code units per token (`CHARS_PER_TOKEN = 4`),
 * which reaches ~8–12 UTF-8 bytes/token for Chinese + JSON-escaped code. Budgeting 65% of
 * `maxRequestBytes` at 10 UTF-8 bytes/token keeps proactive auto-compaction (~260k tokens
 * at 4 MB, i.e. > 1M chars) safely below the gateway ceiling during `summarizeWithLlm`.
 */
const SAFE_COMPACTION_BODY_FRACTION = 0.65
const CONSERVATIVE_UTF8_BYTES_PER_HEURISTIC_TOKEN = 10

/** Deterministic failure code emitted by `viva-host` before network I/O when an uncompactable request exceeds `maxRequestBytes`. */
export const VIVA_REQUEST_BODY_TOO_LARGE_CODE = 'VIVA_REQUEST_BODY_TOO_LARGE'

const VIVA_BODY_LIMIT_MARKER = /\[VIVA_REQUEST_BODY_TOO_LARGE limitMb=(\d+(?:\.\d+)?)\]/
const VIVA_CUSTOM_413_MARKER = /\[VIVA_CUSTOM_HTTP_413 limitMb=(\d+(?:\.\d+)?)\]/
const LEADING_ERROR_PREFIXES = /^(?:(?:\[VIVA_CUSTOM_HTTP_413 limitMb=\d+(?:\.\d+)?\]\s*)|(?:(?:internal error|turn failed|error):\s*))+?/i
const DIRECT_HTTP_STATUS = /^([45]\d\d)(?:\s|:|$)/
const PAREN_API_STATUS = /^[A-Za-z0-9_.:/-]+(?: [A-Za-z0-9_.:/-]+){0,6} \(([45]\d\d)\):/
const NAMED_ERROR_STATUS = /^[A-Za-z0-9 _-]{1,50}\berror:\s*([45]\d\d)\b/i

export interface PiAiImageBudgetFields {
  readonly requestImagePixelBudget: number
  readonly requestImageMaxBytes: number
  readonly maxRequestImageBytes: number
}

export interface CompactionModelPolicy {
  readonly provider: string
  readonly model: string
  readonly thresholdRatio: number
  readonly retainRatio: number
}

export interface ProviderRequestLimitSpec {
  readonly maxBytes: number
  readonly maxRequestMb: number
  readonly api: string
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

/**
 * Parse a user-supplied `maxRequestMb` value from the settings form or IPC:
 * - blank / `null` / `undefined` -> `undefined` (use default `4` MB)
 * - number or decimal text with up to 2 fractional digits in `[1, 100]` -> normalized `number`
 * - anything else -> `null` (validation failure)
 */
export function parseMaxRequestMb(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const rounded = Math.round(value * 100) / 100
    if (Math.abs(value - rounded) > 1e-9) return null
    return rounded >= MIN_PROVIDER_MAX_REQUEST_MB && rounded <= MAX_PROVIDER_MAX_REQUEST_MB ? rounded : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return null
    const normalized = Math.round(parsed * 100) / 100
    return normalized >= MIN_PROVIDER_MAX_REQUEST_MB && normalized <= MAX_PROVIDER_MAX_REQUEST_MB ? normalized : null
  }
  return null
}

/** Read `maxRequestMb` from persisted `models.json`; missing or corrupt values degrade to `undefined` (default 4 MB). */
export function storedMaxRequestMb(value: unknown): number | undefined {
  const parsed = parseMaxRequestMb(value)
  return parsed ?? undefined
}

/** Effective decimal-MB limit (`4` when unset). */
export function effectiveMaxRequestMb(maxRequestMb?: number): number {
  return maxRequestMb ?? DEFAULT_PROVIDER_MAX_REQUEST_MB
}

/** Effective byte ceiling for one custom provider (`4,000,000` bytes when unset). */
export function effectiveMaxRequestBytes(maxRequestMb?: number): number {
  return Math.round(effectiveMaxRequestMb(maxRequestMb) * BYTES_PER_DECIMAL_MB)
}

/** Format an MB limit cleanly without trailing `.00` zeros (for example `4` or `3.5`). */
export function formatMaxRequestMb(maxRequestMb?: number): string {
  const effective = effectiveMaxRequestMb(maxRequestMb)
  return Number.isInteger(effective) ? String(effective) : String(Number(effective.toFixed(2)))
}

/**
 * Derive per-route `llm-pi-ai` image resizing and Base64 ceiling fields from `maxRequestBytes`.
 * - At `4 MB` (`4,000,000`): `1,640,000` px (~1280×1280), `380,000` raw bytes/image (~507 KB Base64),
 *   and `3,968,000` max Base64 image bytes so short-text turns can carry 6–7 full images while
 *   `viva-host`'s `llm/stream` gate enforces the exact combined body ceiling.
 * - Scales smoothly upward; at `>= 20 MB` single-image pixel/byte budgets and total Base64 ceiling
 *   return to DSH's native `2048²` / `1 MiB` / `20 MiB` (clamped inside `maxRequestBytes` when `< 21 MB`).
 */
export function piAiImageBudgetsForLimit(maxRequestBytes: number): PiAiImageBudgetFields {
  return {
    requestImagePixelBudget: clampInt(
      maxRequestBytes * 0.41,
      MIN_REQUEST_IMAGE_PIXEL_BUDGET,
      NATIVE_REQUEST_IMAGE_PIXEL_BUDGET,
    ),
    requestImageMaxBytes: clampInt(
      maxRequestBytes * 0.095,
      MIN_REQUEST_IMAGE_MAX_BYTES,
      NATIVE_REQUEST_IMAGE_MAX_BYTES,
    ),
    maxRequestImageBytes: Math.min(
      NATIVE_MAX_REQUEST_IMAGE_BYTES,
      Math.max(MIN_MAX_REQUEST_IMAGE_BYTES, maxRequestBytes - IMAGE_ENVELOPE_RESERVE_BYTES),
    ),
  }
}

/**
 * Compute `compaction-basic.modelPolicies` overrides for custom provider models whose default
 * `0.8 * contextWindow` token pressure would exceed the safe byte capacity of `maxRequestMb`.
 * Guarantees `0 < retainRatio < thresholdRatio <= 0.8` and `retainTokens < thresholdTokens`.
 */
export function compactionModelPoliciesForProvider(
  provider: {
    readonly id: string
    readonly maxRequestMb?: number
    readonly models: ReadonlyArray<{ readonly id: string, readonly contextWindow?: number, readonly maxTokens?: number }>
  },
  defaults: { readonly contextWindow: number, readonly maxTokens: number },
): CompactionModelPolicy[] {
  const maxBytes = effectiveMaxRequestBytes(provider.maxRequestMb)
  const safeThresholdTokens = Math.floor(
    (maxBytes * SAFE_COMPACTION_BODY_FRACTION) / CONSERVATIVE_UTF8_BYTES_PER_HEURISTIC_TOKEN,
  )
  const policies: CompactionModelPolicy[] = []
  for (const model of provider.models) {
    const contextWindow = model.contextWindow ?? defaults.contextWindow
    const reservedCompletion = model.maxTokens ?? defaults.maxTokens
    const messageBudgetTokens = contextWindow - reservedCompletion
    const pressureBudgetTokens = messageBudgetTokens - DEFAULT_COMPACTION_HEADROOM_TOKENS
    if (pressureBudgetTokens <= 4_096) continue
    const defaultThresholdTokens = Math.floor(
      Math.min(contextWindow * DEFAULT_COMPACTION_THRESHOLD_RATIO, pressureBudgetTokens),
    )
    if (defaultThresholdTokens <= safeThresholdTokens) continue

    const targetTokens = Math.max(2_048, Math.min(safeThresholdTokens, pressureBudgetTokens))
    const rawThresholdRatio = targetTokens / contextWindow
    const thresholdRatio = Number(
      Math.max(0.02, Math.min(DEFAULT_COMPACTION_THRESHOLD_RATIO, rawThresholdRatio)).toFixed(4),
    )
    const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudgetTokens))
    if (thresholdTokens <= 1) continue

    const desiredRetainRatio = Math.min(
      DEFAULT_COMPACTION_RETAIN_RATIO,
      (thresholdTokens * 0.25) / messageBudgetTokens,
      thresholdRatio * 0.5,
    )
    const retainRatio = Number(Math.max(0.005, desiredRetainRatio).toFixed(4))
    const retainTokens = Math.floor(messageBudgetTokens * retainRatio)
    if (retainRatio >= thresholdRatio || retainTokens >= thresholdTokens) continue

    policies.push({
      provider: provider.id,
      model: model.id,
      thresholdRatio,
      retainRatio,
    })
  }
  return policies
}

/** Build the structured diagnostic message tagged for `userError()` localization. */
export function formatVivaBodyLimitError(limitMb: number, actualBytes: number, maxBytes: number): string {
  const formattedMb = formatMaxRequestMb(limitMb)
  return `[VIVA_REQUEST_BODY_TOO_LARGE limitMb=${formattedMb}] Request body (${actualBytes} bytes) exceeds provider limit of ${formattedMb} MB (${maxBytes} bytes).`
}

/** Extract `limitMb` from a `VIVA_REQUEST_BODY_TOO_LARGE` error message if present. */
export function parseVivaBodyLimitMb(message: string): string | null {
  return VIVA_BODY_LIMIT_MARKER.exec(message)?.[1] ?? null
}

/** Tag an upstream HTTP 413 from a configured custom provider so `userError()` can offer provider-limit guidance. */
export function tagVivaCustomHttp413(limitMb: number, message: string): string {
  if (VIVA_CUSTOM_413_MARKER.test(message)) return message
  return `[VIVA_CUSTOM_HTTP_413 limitMb=${formatMaxRequestMb(limitMb)}] ${message}`
}

/** Extract `limitMb` from a custom-provider HTTP 413 error message if present. */
export function parseVivaCustomHttp413Mb(message: string): string | null {
  return VIVA_CUSTOM_413_MARKER.exec(message)?.[1] ?? null
}

function unwrapErrorPrefixes(message: string): string {
  let rest = message.trim()
  for (;;) {
    const next = rest.replace(LEADING_ERROR_PREFIXES, '').trimStart()
    if (next === rest) return rest
    rest = next
  }
}

/**
 * True when an error status or message represents an HTTP 413 / request-body-too-large rejection
 * (including `pi-ai` formats like `custom-1 API error (413): 413 status code (no body)`),
 * without matching bare `413` substrings inside unrelated 400/422 validation errors.
 */
export function isHttpPayloadTooLargeError(message: string, status?: number): boolean {
  if (status === 413) return true
  if (status !== undefined && status !== 413) return false
  const unwrapped = unwrapErrorPrefixes(message)
  const direct = DIRECT_HTTP_STATUS.exec(unwrapped)
  if (direct) return direct[1] === '413'
  const paren = PAREN_API_STATUS.exec(unwrapped)
  if (paren) return paren[1] === '413'
  const named = NAMED_ERROR_STATUS.exec(unwrapped)
  if (named) return named[1] === '413'
  return /failed to buffer the request body:\s*length limit exceeded|\brequest_too_large\b|\b(?:payload|request entity|request body) too large\b/i.test(unwrapped)
}
