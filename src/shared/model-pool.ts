/**
 * Adaptive idle-model pool owned by the DSH runtime (and testable standalone).
 *
 * Selection priorities:
 * 1. Modality safety (`any` | `require-image`):
 *    - `any`: vision and text-only models share normal traffic equally to maximize RPM headroom.
 *    - `require-image`: strictly require `supportsImage === true` (sessions already holding image blocks or upgrading
 *      after `read_image` returned `MODEL_DOES_NOT_SUPPORT_IMAGES`). Never falls back to text-only or unknown routes.
 * 2. Provider affinity: stay within `preferredProvider` while it has >= 1 healthy candidate in the active tier; fall
 *    back across other configured providers only when the preferred provider has no healthy candidates left.
 * 3. Idle, foreground avoidance & user priority: prefer routes with fewer active logical streams (`inFlight`), then
 *    non-foreground routes over `foregroundRoute`, then fewer other active sessions/reservations (excluding `callerId`
 *    itself), then user-configured priority (`priority`, defaulting to top-to-bottom candidate list order so idle
 *    higher-priority models are reused before spilling over to lower-priority backups), then fewer starts within the
 *    rolling 60s window and round-robin (`lastAssignedSeq`) among equal-priority peers.
 * 4. Rate-limit & quota cooldown:
 *    - `RATE_LIMIT` (429): exponential backoff `30s -> 60s -> 120s -> 240s -> 300s` (honoring larger `Retry-After`).
 *    - `QUOTA`: route cooldown `300s`; `ACCOUNT_QUOTA`: provider-wide cooldown `300s`.
 *    - Stale completions that started before `lastRateLimitedAt` never clear a newer cooldown, and once a cooldown
 *      expires only a single in-flight probe is admitted until a post-cooldown request succeeds.
 */

export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

export interface PoolCandidate extends ModelRoute {
  readonly supportsImage?: boolean
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly reasoningEfforts?: readonly string[]
  /** Optional explicit priority tier (smaller value = higher priority); defaults to candidate list order. */
  readonly priority?: number
}

export type ModalityDemand = 'any' | 'require-image'
export type RateLimitKind = 'rate_limit' | 'quota' | 'account_quota'

export interface ActiveSessionRoute {
  readonly id: string
  readonly route: ModelRoute
}

export interface PickModelRequest {
  readonly candidates: readonly PoolCandidate[]
  /** Provider of the main conversation; healthy models in this provider win over cross-provider fallback. */
  readonly preferredProvider?: string | null
  /** Model selected by the user for the main conversation; avoided while peer models have equal `inFlight`. */
  readonly foregroundRoute?: ModelRoute | null
  /** Stable identity of the requesting task/session so its own reservation/occupancy is not counted against itself. */
  readonly callerId?: string | null
  /** Running non-main sessions holding a route (even between tool steps). */
  readonly activeSessions?: readonly ActiveSessionRoute[]
  /** Anonymous active routes (convenience for callers without session ids). */
  readonly activeRoutes?: readonly ModelRoute[]
  /** Routes already attempted and failed in the caller's current retry loop. */
  readonly exclude?: readonly ModelRoute[]
  /** Route previously used by a multi-step/multi-turn session, kept while healthy, idle, and modality-compatible. */
  readonly stickyRoute?: ModelRoute | null
  /** Modality requirement (`any` by default). */
  readonly modality?: ModalityDemand
  /** Minimum context window required when inheriting a conversation prefix (e.g. `fork` subagents). */
  readonly minContextWindow?: number
  /** Return failure instead of a cooling-down fallback when every eligible candidate is rate-limited. */
  readonly requireHealthy?: boolean
  /** Inspect the next preferred route without advancing round-robin state, claiming probes, or reserving `callerId`. */
  readonly peek?: boolean
}

export type PickModelDecision =
  | {
      readonly ok: true
      readonly route: ModelRoute
      readonly coolingDown?: boolean
      readonly retryAt?: number
    }
  | {
      readonly ok: false
      readonly reason: 'no-candidates' | 'no-image-candidates' | 'all-cooling-down'
      readonly retryAt?: number
    }

export interface RouteStatus {
  readonly inFlight: number
  readonly recentCalls: number
  readonly coolingDown: boolean
  readonly cooldownUntil: number
  readonly consecutiveLimits: number
}

export type StreamLease = (() => void) & { readonly startedAt: number, readonly seq: number }

export const RATE_LIMIT_BASE_MS = 30_000
export const RATE_LIMIT_MAX_MS = 300_000
export const QUOTA_COOLDOWN_MS = 300_000
export const MAX_RETRY_AFTER_MS = 600_000
export const RECENT_WINDOW_MS = 60_000
export const DEFAULT_RESERVATION_TTL_MS = 15_000

export const modelRouteKey = (route: ModelRoute): string => `${route.provider}\0${route.model}`

export function sameModelRoute(left: ModelRoute | null | undefined, right: ModelRoute | null | undefined): boolean {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model)
}

export function isRateLimitFailureCode(code: unknown): RateLimitKind | null {
  if (code === 'RATE_LIMIT') return 'rate_limit'
  if (code === 'ACCOUNT_QUOTA') return 'account_quota'
  if (code === 'QUOTA') return 'quota'
  return null
}

interface MutableRouteState {
  inFlight: number
  starts: number[]
  cooldownUntil: number
  lastRateLimitedAt: number
  lastLimitSeq: number
  consecutiveLimits: number
  lastAssignedSeq: number
  probeClaimedUntil: number
  probeCallerId: string | null
}

interface ProviderCooldownState {
  cooldownUntil: number
  lastRateLimitedAt: number
  lastLimitSeq: number
  needsProbe: boolean
  probeClaimedUntil: number
  probeCallerId: string | null
}

interface ReservationEntry {
  route: ModelRoute
  expiresAt: number
}

export function createModelPool({
  now = Date.now,
  windowMs = RECENT_WINDOW_MS,
}: {
  now?: () => number
  windowMs?: number
} = {}) {
  const routes = new Map<string, MutableRouteState>()
  const providerCooldowns = new Map<string, ProviderCooldownState>()
  const reservations = new Map<string, ReservationEntry>()
  let assignmentSeq = 0
  let eventSeq = 0

  function pruneReservations(at: number): void {
    for (const [id, entry] of reservations) {
      if (entry.expiresAt <= at) reservations.delete(id)
    }
  }

  function stateOf(route: ModelRoute, at: number): MutableRouteState {
    const key = modelRouteKey(route)
    let state = routes.get(key)
    if (!state) {
      state = {
        inFlight: 0,
        starts: [],
        cooldownUntil: 0,
        lastRateLimitedAt: 0,
        lastLimitSeq: 0,
        consecutiveLimits: 0,
        lastAssignedSeq: 0,
        probeClaimedUntil: 0,
        probeCallerId: null,
      }
      routes.set(key, state)
    }
    const cutoff = at - windowMs
    if (state.starts.length > 0 && state.starts[0]! <= cutoff) {
      state.starts = state.starts.filter(ts => ts > cutoff)
    }
    return state
  }

  function effectiveCooldownUntil(route: ModelRoute, at: number): number {
    const state = stateOf(route, at)
    const providerState = providerCooldowns.get(route.provider)
    return Math.max(state.cooldownUntil, providerState?.cooldownUntil ?? 0)
  }

  function effectiveRateLimitedAt(route: ModelRoute, at: number): number {
    const state = stateOf(route, at)
    const providerState = providerCooldowns.get(route.provider)
    return Math.max(state.lastRateLimitedAt, providerState?.lastRateLimitedAt ?? 0)
  }

  function hasOtherReservationOnRoute(route: ModelRoute, callerId?: string | null): boolean {
    for (const [id, entry] of reservations) {
      if (callerId && id === callerId) continue
      if (sameModelRoute(entry.route, route)) return true
    }
    return false
  }

  function hasOtherReservationOnProvider(provider: string, callerId?: string | null): boolean {
    for (const [id, entry] of reservations) {
      if (callerId && id === callerId) continue
      if (entry.route.provider === provider) return true
    }
    return false
  }

  /** True when the route is neither in active cooldown nor already running/claiming its single post-cooldown probe. */
  function isAvailableHealthy(route: ModelRoute, at: number, callerId?: string | null): boolean {
    const until = effectiveCooldownUntil(route, at)
    if (until > at) return false
    const state = stateOf(route, at)
    const providerState = providerCooldowns.get(route.provider)
    if (state.consecutiveLimits > 0) {
      if (state.inFlight > 0 || hasOtherReservationOnRoute(route, callerId)) return false
      if (state.probeClaimedUntil > at && (!callerId || state.probeCallerId !== callerId)) return false
    }
    if (providerState?.needsProbe) {
      const providerInFlight = [...routes.entries()]
        .some(([key, item]) => key.startsWith(`${route.provider}\0`) && item.inFlight > 0)
      if (providerInFlight || hasOtherReservationOnProvider(route.provider, callerId)) return false
      if (providerState.probeClaimedUntil > at && (!callerId || providerState.probeCallerId !== callerId)) return false
    }
    return true
  }

  function claimProbeIfNeeded(chosen: ModelRoute, callerId: string | null | undefined, at: number): void {
    const state = stateOf(chosen, at)
    if (state.consecutiveLimits > 0) {
      state.probeClaimedUntil = at + DEFAULT_RESERVATION_TTL_MS
      state.probeCallerId = callerId ?? null
    }
    const providerState = providerCooldowns.get(chosen.provider)
    if (providerState?.needsProbe) {
      providerState.probeClaimedUntil = at + DEFAULT_RESERVATION_TTL_MS
      providerState.probeCallerId = callerId ?? null
    }
  }

  /** Marks one logical LLM stream as active; returns an idempotent release function carrying `startedAt` and `seq`. */
  function acquire(route: ModelRoute, callerId?: string | null): StreamLease {
    const at = now()
    const seq = ++eventSeq
    if (callerId) reservations.delete(callerId)
    const state = stateOf(route, at)
    state.inFlight += 1
    state.starts.push(at)
    state.probeClaimedUntil = 0
    state.probeCallerId = null
    const providerState = providerCooldowns.get(route.provider)
    if (providerState) {
      providerState.probeClaimedUntil = 0
      providerState.probeCallerId = null
    }
    let released = false
    const release = (() => {
      if (released) return
      released = true
      state.inFlight = Math.max(0, state.inFlight - 1)
    }) as StreamLease
    Object.defineProperty(release, 'startedAt', { value: at, enumerable: true })
    Object.defineProperty(release, 'seq', { value: seq, enumerable: true })
    return release
  }

  /** Holds a short-lived pre-stream claim so concurrent task creations before `llm/stream` spread across models. */
  function reserve(callerId: string, route: ModelRoute, ttlMs = DEFAULT_RESERVATION_TTL_MS): void {
    if (!callerId) return
    const at = now()
    pruneReservations(at)
    reservations.set(callerId, { route: { provider: route.provider, model: route.model }, expiresAt: at + Math.max(1, ttlMs) })
  }

  function releaseReservation(callerId: string): void {
    reservations.delete(callerId)
    for (const state of routes.values()) {
      if (state.probeCallerId === callerId) {
        state.probeClaimedUntil = 0
        state.probeCallerId = null
      }
    }
    for (const providerState of providerCooldowns.values()) {
      if (providerState.probeCallerId === callerId) {
        providerState.probeClaimedUntil = 0
        providerState.probeCallerId = null
      }
    }
  }

  /** Places `route` (or its whole provider on `account_quota`) into cooldown and returns `cooldownUntil`. */
  function markRateLimited(route: ModelRoute, options: { kind?: RateLimitKind, retryAfterMs?: number } = {}): number {
    const at = now()
    const seq = ++eventSeq
    const state = stateOf(route, at)
    state.consecutiveLimits += 1
    const kind = options.kind ?? 'rate_limit'
    const computed = kind === 'quota' || kind === 'account_quota'
      ? QUOTA_COOLDOWN_MS
      : Math.min(RATE_LIMIT_BASE_MS * 2 ** Math.min(state.consecutiveLimits - 1, 4), RATE_LIMIT_MAX_MS)
    const retryAfter = options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0
      ? Math.min(options.retryAfterMs, MAX_RETRY_AFTER_MS)
      : 0
    const until = at + Math.max(computed, retryAfter)
    state.cooldownUntil = Math.max(state.cooldownUntil, until)
    state.lastRateLimitedAt = at
    state.lastLimitSeq = seq
    state.probeClaimedUntil = 0
    state.probeCallerId = null
    if (kind === 'account_quota') {
      const prev = providerCooldowns.get(route.provider)
      providerCooldowns.set(route.provider, {
        cooldownUntil: Math.max(prev?.cooldownUntil ?? 0, until),
        lastRateLimitedAt: at,
        lastLimitSeq: seq,
        needsProbe: true,
        probeClaimedUntil: 0,
        probeCallerId: null,
      })
    }
    return effectiveCooldownUntil(route, at)
  }

  /** Clears cooldown only when the succeeding attempt started strictly after any preceding rate-limit event. */
  function markHealthy(route: ModelRoute, started?: number | { readonly startedAt?: number, readonly seq?: number }): void {
    const at = now()
    const startedAt = typeof started === 'number' ? started : started?.startedAt
    const seq = (typeof started === 'object' || typeof started === 'function') && started !== null ? started.seq : undefined
    const state = routes.get(modelRouteKey(route))
    const providerState = providerCooldowns.get(route.provider)
    const latestSeq = Math.max(state?.lastLimitSeq ?? 0, providerState?.lastLimitSeq ?? 0)
    if (seq !== undefined && latestSeq > 0 && seq < latestSeq) return
    const latestLimitAt = effectiveRateLimitedAt(route, at)
    if (seq === undefined && startedAt !== undefined && latestLimitAt > 0 && startedAt < latestLimitAt) return
    if (state) {
      state.cooldownUntil = 0
      state.consecutiveLimits = 0
      state.lastRateLimitedAt = 0
      state.lastLimitSeq = 0
      state.probeClaimedUntil = 0
      state.probeCallerId = null
    }
    if (providerState) {
      const afterProviderLimit = seq !== undefined
        ? seq >= providerState.lastLimitSeq
        : (startedAt === undefined || startedAt >= providerState.lastRateLimitedAt)
      if (afterProviderLimit) providerCooldowns.delete(route.provider)
    }
  }

  function isCoolingDown(route: ModelRoute): boolean {
    const at = now()
    return effectiveCooldownUntil(route, at) > at
  }

  function statusOf(route: ModelRoute): RouteStatus {
    const at = now()
    const state = stateOf(route, at)
    const until = effectiveCooldownUntil(route, at)
    return {
      inFlight: state.inFlight,
      recentCalls: state.starts.length,
      coolingDown: until > at,
      cooldownUntil: until,
      consecutiveLimits: state.consecutiveLimits,
    }
  }

  interface CandidateRank {
    readonly priority: number | undefined
    readonly providerOrder: number
    readonly order: number
    readonly orderedProvider: boolean
  }

  function isStockUnorderedProvider(provider: string): boolean {
    return provider === 'deepseek-official' || provider === 'deepseek-account'
  }

  function compareSameProviderPriority(leftRank: CandidateRank, rightRank: CandidateRank): number {
    if (leftRank.priority !== undefined || rightRank.priority !== undefined) {
      const prioA = leftRank.priority ?? Infinity
      const prioB = rightRank.priority ?? Infinity
      return prioA - prioB
    }
    if (leftRank.orderedProvider && rightRank.orderedProvider) {
      return leftRank.providerOrder - rightRank.providerOrder
    }
    return 0
  }

  function deduplicate(
    candidates: readonly PoolCandidate[],
    exclude: readonly ModelRoute[] = [],
  ): { candidates: PoolCandidate[], ranks: Map<string, CandidateRank> } {
    const excluded = new Set(exclude.map(modelRouteKey))
    const seen = new Set<string>()
    const providerCounts = new Map<string, number>()
    const result: PoolCandidate[] = []
    const ranks = new Map<string, CandidateRank>()
    for (const candidate of candidates) {
      if (!candidate.provider || !candidate.model) continue
      const key = modelRouteKey(candidate)
      if (excluded.has(key) || seen.has(key)) continue
      seen.add(key)
      const order = result.length
      const providerOrder = providerCounts.get(candidate.provider) ?? 0
      providerCounts.set(candidate.provider, providerOrder + 1)
      const priority = candidate.priority !== undefined && Number.isFinite(candidate.priority)
        ? candidate.priority
        : undefined
      result.push(candidate)
      ranks.set(key, {
        priority,
        providerOrder,
        order,
        orderedProvider: !isStockUnorderedProvider(candidate.provider),
      })
    }
    return { candidates: result, ranks }
  }

  function buildOtherSessionCounts(request: PickModelRequest, at: number): Map<string, number> {
    pruneReservations(at)
    const counts = new Map<string, number>()
    const callerId = request.callerId ?? null
    const countedIds = new Set<string>()
    for (const session of request.activeSessions ?? []) {
      if (callerId && session.id === callerId) continue
      countedIds.add(session.id)
      const key = modelRouteKey(session.route)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const [id, entry] of reservations) {
      if ((callerId && id === callerId) || countedIds.has(id)) continue
      const key = modelRouteKey(entry.route)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const active of request.activeRoutes ?? []) {
      const key = modelRouteKey(active)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }

  function selectFromHealthyTier(
    pool: readonly PoolCandidate[],
    request: PickModelRequest,
    otherSessions: ReadonlyMap<string, number>,
    ranks: ReadonlyMap<string, CandidateRank>,
    at: number,
  ): ModelRoute {
    if (request.stickyRoute) {
      const sticky = pool.find(candidate => sameModelRoute(candidate, request.stickyRoute))
      if (sticky) {
        const state = stateOf(sticky, at)
        const otherActive = otherSessions.get(modelRouteKey(sticky)) ?? 0
        const hasNonForegroundIdlePeer = sameModelRoute(sticky, request.foregroundRoute)
          && pool.some(candidate => !sameModelRoute(candidate, request.foregroundRoute) && stateOf(candidate, at).inFlight === 0)
        if (state.inFlight === 0 && otherActive === 0 && !hasNonForegroundIdlePeer) {
          const chosen = { provider: sticky.provider, model: sticky.model }
          if (!request.peek) {
            state.lastAssignedSeq = ++assignmentSeq
            claimProbeIfNeeded(chosen, request.callerId, at)
            if (request.callerId) reserve(request.callerId, chosen)
          }
          return chosen
        }
      }
    }

    const fallbackRank: CandidateRank = {
      priority: undefined,
      providerOrder: Number.MAX_SAFE_INTEGER,
      order: Number.MAX_SAFE_INTEGER,
      orderedProvider: false,
    }
    const compareWithinProvider = (left: PoolCandidate, right: PoolCandidate): number => {
      const a = stateOf(left, at)
      const b = stateOf(right, at)
      if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight
      const fgA = sameModelRoute(left, request.foregroundRoute) ? 1 : 0
      const fgB = sameModelRoute(right, request.foregroundRoute) ? 1 : 0
      if (fgA !== fgB) return fgA - fgB
      const leftKey = modelRouteKey(left)
      const rightKey = modelRouteKey(right)
      const occA = otherSessions.get(leftKey) ?? 0
      const occB = otherSessions.get(rightKey) ?? 0
      if (occA !== occB) return occA - occB
      const leftRank = ranks.get(leftKey) ?? fallbackRank
      const rightRank = ranks.get(rightKey) ?? fallbackRank
      const prioDiff = compareSameProviderPriority(leftRank, rightRank)
      if (prioDiff !== 0) return prioDiff
      if (a.starts.length !== b.starts.length) return a.starts.length - b.starts.length
      if (a.lastAssignedSeq !== b.lastAssignedSeq) return a.lastAssignedSeq - b.lastAssignedSeq
      return leftRank.order - rightRank.order
    }

    const byProvider = new Map<string, PoolCandidate[]>()
    for (const candidate of pool) {
      let group = byProvider.get(candidate.provider)
      if (!group) {
        group = []
        byProvider.set(candidate.provider, group)
      }
      group.push(candidate)
    }

    const providerChampions: PoolCandidate[] = []
    for (const group of byProvider.values()) {
      providerChampions.push([...group].sort(compareWithinProvider)[0]!)
    }

    const ranked = providerChampions.length <= 1
      ? providerChampions
      : [...providerChampions].sort((left, right) => {
          const a = stateOf(left, at)
          const b = stateOf(right, at)
          if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight
          const fgA = sameModelRoute(left, request.foregroundRoute) ? 1 : 0
          const fgB = sameModelRoute(right, request.foregroundRoute) ? 1 : 0
          if (fgA !== fgB) return fgA - fgB
          const leftKey = modelRouteKey(left)
          const rightKey = modelRouteKey(right)
          const occA = otherSessions.get(leftKey) ?? 0
          const occB = otherSessions.get(rightKey) ?? 0
          if (occA !== occB) return occA - occB
          if (a.starts.length !== b.starts.length) return a.starts.length - b.starts.length
          if (a.lastAssignedSeq !== b.lastAssignedSeq) return a.lastAssignedSeq - b.lastAssignedSeq
          const leftRank = ranks.get(leftKey) ?? fallbackRank
          const rightRank = ranks.get(rightKey) ?? fallbackRank
          return leftRank.order - rightRank.order
        })

    const winner = ranked[0]!
    const chosen = { provider: winner.provider, model: winner.model }
    if (!request.peek) {
      stateOf(winner, at).lastAssignedSeq = ++assignmentSeq
      claimProbeIfNeeded(chosen, request.callerId, at)
      if (request.callerId) reserve(request.callerId, chosen)
    }
    return chosen
  }

  function tryHealthyAcrossProviders(
    subset: readonly PoolCandidate[],
    preferred: string | null,
    request: PickModelRequest,
    otherSessions: ReadonlyMap<string, number>,
    ranks: ReadonlyMap<string, CandidateRank>,
    at: number,
  ): ModelRoute | null {
    if (subset.length === 0) return null
    const sameProvider = preferred ? subset.filter(candidate => candidate.provider === preferred) : subset
    const otherProviders = preferred ? subset.filter(candidate => candidate.provider !== preferred) : []
    const healthySame = sameProvider.filter(candidate => isAvailableHealthy(candidate, at, request.callerId))
    if (healthySame.length > 0) return selectFromHealthyTier(healthySame, request, otherSessions, ranks, at)
    const healthyOther = otherProviders.filter(candidate => isAvailableHealthy(candidate, at, request.callerId))
    if (healthyOther.length > 0) return selectFromHealthyTier(healthyOther, request, otherSessions, ranks, at)
    return null
  }

  function earliestRetryAt(subset: readonly PoolCandidate[], at: number): number | undefined {
    let earliest = Infinity
    for (const candidate of subset) {
      const until = effectiveCooldownUntil(candidate, at)
      const readyAt = until > at ? until : at + 250
      if (readyAt < earliest) earliest = readyAt
    }
    return Number.isFinite(earliest) ? earliest : undefined
  }

  function decide(request: PickModelRequest): PickModelDecision {
    const at = now()
    const { candidates: deduped, ranks } = deduplicate(request.candidates, request.exclude)
    let eligible = deduped
    if (eligible.length === 0) return { ok: false, reason: 'no-candidates' }

    const modality = request.modality ?? 'any'
    if (modality === 'require-image') {
      eligible = eligible.filter(candidate => candidate.supportsImage === true)
      if (eligible.length === 0) return { ok: false, reason: 'no-image-candidates' }
    }

    if (request.minContextWindow !== undefined && request.minContextWindow > 0) {
      const fitting = eligible.filter(candidate => (candidate.contextWindow ?? Infinity) >= request.minContextWindow!)
      if (fitting.length > 0) eligible = fitting
    }

    const otherSessions = buildOtherSessionCounts(request, at)
    const preferred = request.preferredProvider ?? request.foregroundRoute?.provider ?? null

    const healthy = tryHealthyAcrossProviders(eligible, preferred, request, otherSessions, ranks, at)
    if (healthy) return { ok: true, route: healthy }

    const retryAt = earliestRetryAt(eligible, at)
    if (request.requireHealthy) return { ok: false, reason: 'all-cooling-down', ...(retryAt !== undefined ? { retryAt } : {}) }

    const fallbackRank: CandidateRank = {
      priority: undefined,
      providerOrder: Number.MAX_SAFE_INTEGER,
      order: Number.MAX_SAFE_INTEGER,
      orderedProvider: false,
    }
    const fallbackByProvider = new Map<string, PoolCandidate[]>()
    for (const candidate of eligible) {
      let group = fallbackByProvider.get(candidate.provider)
      if (!group) {
        group = []
        fallbackByProvider.set(candidate.provider, group)
      }
      group.push(candidate)
    }
    const fallbackChampions: PoolCandidate[] = []
    for (const group of fallbackByProvider.values()) {
      fallbackChampions.push([...group].sort((left, right) => {
        const untilDiff = effectiveCooldownUntil(left, at) - effectiveCooldownUntil(right, at)
        if (untilDiff !== 0) return untilDiff
        const a = stateOf(left, at)
        const b = stateOf(right, at)
        if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight
        const leftRank = ranks.get(modelRouteKey(left)) ?? fallbackRank
        const rightRank = ranks.get(modelRouteKey(right)) ?? fallbackRank
        const prioDiff = compareSameProviderPriority(leftRank, rightRank)
        if (prioDiff !== 0) return prioDiff
        return (a.lastAssignedSeq - b.lastAssignedSeq) || (leftRank.order - rightRank.order)
      })[0]!)
    }
    const rankedFallback = [...fallbackChampions].sort((left, right) => {
      const untilDiff = effectiveCooldownUntil(left, at) - effectiveCooldownUntil(right, at)
      if (untilDiff !== 0) return untilDiff
      const prefA = preferred && left.provider === preferred ? 0 : 1
      const prefB = preferred && right.provider === preferred ? 0 : 1
      if (prefA !== prefB) return prefA - prefB
      const a = stateOf(left, at)
      const b = stateOf(right, at)
      if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight
      const leftRank = ranks.get(modelRouteKey(left)) ?? fallbackRank
      const rightRank = ranks.get(modelRouteKey(right)) ?? fallbackRank
      return (a.lastAssignedSeq - b.lastAssignedSeq) || (leftRank.order - rightRank.order)
    })
    const chosen = rankedFallback[0]!
    const route = { provider: chosen.provider, model: chosen.model }
    if (!request.peek) {
      stateOf(chosen, at).lastAssignedSeq = ++assignmentSeq
      if (request.callerId) reserve(request.callerId, route)
    }
    return { ok: true, route, coolingDown: true, ...(retryAt !== undefined ? { retryAt } : {}) }
  }

  function pick(request: PickModelRequest): ModelRoute | null {
    const decision = decide(request)
    return decision.ok ? decision.route : null
  }

  return {
    acquire,
    reserve,
    releaseReservation,
    markRateLimited,
    markHealthy,
    isCoolingDown,
    statusOf,
    decide,
    pick,
  }
}

export type ModelPool = ReturnType<typeof createModelPool>
