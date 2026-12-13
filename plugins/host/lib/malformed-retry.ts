import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-config-editor'
import type { ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import { objectOf } from '../../../src/shared/unknown-value.ts'

const MALFORMED_RESPONSE_CODE = 'MALFORMED_RESPONSE'
export const DEFAULT_MAX_MALFORMED_RETRIES = 2
const DEFAULT_INITIAL_DELAY_MS = 200
const DEFAULT_MAX_DELAY_MS = 1_000

interface StepAttempts {
  readonly turn: number
  readonly step: number
  readonly count: number
}

export interface MalformedRetryOptions {
  readonly maxRetries?: number
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
}

/**
 * Whether the provider's configured `retryPolicy` already explicitly governs
 * `MALFORMED_RESPONSE` (or explicitly disables retries via `maxRetries: 0`).
 * In all such cases `viva-host` delegates completely without adding extra retries.
 */
export function isPolicyHandlingMalformedResponse(policy: ResolvedRetryPolicy | undefined): boolean {
  if (policy === undefined) return false
  if (policy.mode === 'always') return true
  return policy.maxRetries === 0 || policy.retryableCodes.includes(MALFORMED_RESPONSE_CODE)
}

// Only shorten the native default for known adapters. Preserve policies from any
// composed profile layer, including expressions and pi-ai provider-specific rows.
function usesImplicitRetryPolicy(ctx: Context, provider: string): boolean {
  const route = ctx.get('llm')?.listConfigurableProviders().find(row => row.provider === provider)
  if (!route) return false
  const entry = ctx.get('configEditor')?.entries().find(row => row.options.id === route.settingsNs)
  if (!entry || ![
    '@deepseek-ai/dsh-llm-deepseek-api-key',
    '@deepseek-ai/dsh-llm-deepseek-account',
    '@deepseek-ai/dsh-llm-pi-ai',
  ].includes(entry.options.name ?? '')) return false
  let config = objectOf(entry.options.config ?? {})
  for (const key of route.settingsPath) {
    if (!config || '__jsExpr' in config) return false
    config = objectOf(config[key])
  }
  return config !== null && !('__jsExpr' in config) && !('retryPolicy' in config)
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (delayMs <= 0) return Promise.resolve(true)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Default process-wide fallback retry for `MALFORMED_RESPONSE` across all
 * in-process agents (main session, background tasks, unattended schedules, and
 * child subagents) when the provider's own `retryPolicy` leaves that code unhandled.
 */
export function installMalformedResponseFallbackRetry(
  ctx: Context,
  options: MalformedRetryOptions = {},
): void {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_MALFORMED_RETRIES
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const attempts = new WeakMap<Agent, StepAttempts>()
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function recover(
    payload: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    const downstream = await next()
    if (downstream?.kind === 'retry') return downstream
    if (payload.signal.aborted || lifetime.signal.aborted || ctx.fiber.uid === null) return undefined
    const previous = attempts.get(payload.agent)
    const used = previous && previous.turn === payload.turn && previous.step === payload.step
      ? previous.count
      : 0
    if (used >= maxRetries) return undefined
    const count = used + 1
    attempts.set(payload.agent, { turn: payload.turn, step: payload.step, count })
    const delayMs = Math.min(initialDelayMs * 2 ** (count - 1), maxDelayMs)
    const fused = AbortSignal.any([payload.signal, lifetime.signal])
    if (!await cancellableDelay(delayMs, fused)) return undefined
    if (fused.aborted || ctx.fiber.uid === null) return undefined
    return { kind: 'retry' }
  }

  const disposeListener = ctx.on('agent/request-error', (payload, next) => {
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    const policy = payload.retryPolicy
    if (payload.failure.code === 'INVALID_TOOL_ARGUMENTS' && policy?.mode === 'normal'
      && policy.maxRetries > 0 && policy.retryableCodes.includes('INVALID_TOOL_ARGUMENTS')
      && usesImplicitRetryPolicy(ctx, payload.provider)) {
      // Scope the budget to this error. DSH records, waits and cancels the retry.
      payload.retryPolicy = {
        ...policy,
        maxRetries: Math.min(policy.maxRetries, maxRetries),
        initialDelayMs: Math.min(policy.initialDelayMs, initialDelayMs),
        maxDelayMs: Math.min(policy.maxDelayMs, maxDelayMs),
        jitterRatio: 0,
      }
      return next().finally(() => { payload.retryPolicy = policy })
    }
    if (
      payload.failure.code !== MALFORMED_RESPONSE_CODE
      || isPolicyHandlingMalformedResponse(payload.retryPolicy)
    ) {
      return next()
    }
    return track(recover(payload, next))
  }, { prepend: true })

  ctx.effect(() => async () => {
    disposeListener()
    lifetime.abort(new Error('viva-host malformed-retry disposed'))
    await Promise.allSettled([...active])
  }, 'viva-host.malformedRetry')
}
