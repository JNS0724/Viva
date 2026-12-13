import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import {
  createModelPool,
  isRateLimitFailureCode,
  modelRouteKey,
  sameModelRoute,
  type ActiveSessionRoute,
  type ModalityDemand,
  type ModelRoute,
  type PickModelDecision,
  type PoolCandidate,
} from '../../../src/shared/model-pool.ts'

export interface AmbientModelPoolService {
  pickFastRoute(options: {
    preferredProvider?: string | null
    exclude?: readonly ModelRoute[]
  }): Promise<{
    ok: true
    route: ModelRoute
    reasoningEfforts?: readonly string[]
  } | {
    ok: false
    reason: string
    retryAt?: number
  }>
  pickMemoryRouteSync(options: {
    preferredProvider?: string | null
    peek?: boolean
  }): ModelRoute | null
  pickMemoryRoute(options: {
    preferredProvider?: string | null
    exclude?: readonly ModelRoute[]
    requireHealthy?: boolean
  }): Promise<{ readonly provider: string, readonly model: string } | { readonly retryAt?: number } | null>
}

const BYTES_PER_TOKEN_ESTIMATE = 4

function isSupportedPoolProvider(llm: Context['llm'], provider: string): boolean {
  if (provider === 'deepseek-official' || provider === 'deepseek-account') return true
  const configured = llm.listConfigurableProviders().find(item => item.provider === provider)
  return Boolean(
    configured?.settingsNs === 'llm-pi-ai'
      && configured.settingsPath.length === 2
      && configured.settingsPath[0] === 'providers'
      && configured.settingsPath[1] === provider,
  )
}

function blocksContainRetainedImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some((block) => {
    if (!block || typeof block !== 'object') return false
    const typed = block as { type?: unknown, offloaded?: unknown }
    return typed.type === 'image' && typed.offloaded !== true
  })
}

export function sessionHasRetainedImage(session: Session): boolean {
  try {
    return session.deriveMessages().some(message => blocksContainRetainedImage(message.content))
  } catch {
    return false
  }
}

function estimateSessionTokens(session: Session): number {
  try {
    let chars = 0
    for (const message of session.deriveMessages()) {
      if (!Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string') {
          chars += (block as { text: string }).text.length
        }
      }
    }
    return Math.ceil(chars / BYTES_PER_TOKEN_ESTIMATE)
  } catch {
    return 0
  }
}

function extractThrownLimit(error: unknown): { code: unknown, retryAfterMs?: number } {
  if (!error || typeof error !== 'object') return { code: undefined }
  const raw = error as { code?: unknown, providerRetryAfterMs?: unknown, failure?: { code?: unknown, providerRetryAfterMs?: unknown } }
  const code = raw.failure?.code ?? raw.code
  const retryAfter = raw.failure?.providerRetryAfterMs ?? raw.providerRetryAfterMs
  return {
    code,
    ...(typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? { retryAfterMs: retryAfter } : {}),
  }
}

export function createRuntimeModelPool(ctx: Context, {
  isMainSession,
  isSourceSession = () => false,
}: {
  isMainSession: (sessionId: string) => boolean
  isSourceSession?: (sessionId: string) => boolean
}) {
  const pool = createModelPool()
  let foregroundSessionId: string | null = null
  let latestMainSessionId: string | null = null
  let cachedCandidates: PoolCandidate[] = []
  let catalogVersion = 1
  let loadedCatalogVersion = 0
  let refreshInFlight: Promise<PoolCandidate[]> | null = null
  const imageLockedSessions = new Set<string>()
  const triedImageUpgrades = new Map<string, ModelRoute[]>()

  async function loadCatalog(): Promise<PoolCandidate[]> {
    while (loadedCatalogVersion < catalogVersion) {
      const targetVersion = catalogVersion
      const providers = ctx.llm.listProviders().filter(provider => isSupportedPoolProvider(ctx.llm, provider.id))
      const groups = await Promise.all(providers.map(async (provider): Promise<PoolCandidate[]> => {
        try {
          const listed = await ctx.llm.listModels(provider.id)
          const entries = await Promise.all(listed.map(async (model): Promise<PoolCandidate | null> => {
            try {
              const info = await ctx.llm.resolveModelInfo(provider.id, model.id)
              return {
                provider: provider.id,
                model: model.id,
                supportsImage: info.inputModalities?.includes('image') === true,
                ...(info.context?.contextWindow !== undefined ? { contextWindow: info.context.contextWindow } : {}),
                ...(info.defaultMaxTokens !== undefined ? { maxTokens: info.defaultMaxTokens } : {}),
                ...(info.reasoning?.efforts ? { reasoningEfforts: info.reasoning.efforts.map(effort => String(effort.id)) } : {}),
              }
            } catch {
              return {
                provider: provider.id,
                model: model.id,
                ...(model.inputModalities !== undefined ? { supportsImage: model.inputModalities.includes('image') } : {}),
              }
            }
          }))
          return entries.filter((item): item is PoolCandidate => item !== null)
        } catch {
          return []
        }
      }))
      cachedCandidates = groups.flat()
      loadedCatalogVersion = targetVersion
    }
    return cachedCandidates
  }

  function ensureCatalog(): Promise<PoolCandidate[]> {
    if (loadedCatalogVersion >= catalogVersion && cachedCandidates.length > 0) return Promise.resolve(cachedCandidates)
    if (!refreshInFlight) {
      refreshInFlight = loadCatalog().finally(() => { refreshInFlight = null })
    }
    return refreshInFlight
  }

  function markCatalogDirty() {
    catalogVersion += 1
    void ensureCatalog().catch(() => {})
  }

  void ensureCatalog().catch(() => {})
  ctx.on('llm/adapters-updated', markCatalogDirty)
  ctx.on('llm/models-updated', markCatalogDirty)

  const isForegroundOrMain = (id: string) => id === foregroundSessionId || isMainSession(id)

  function currentForegroundRoute(): ModelRoute | null {
    const candidates = [foregroundSessionId, latestMainSessionId].filter((id): id is string => Boolean(id))
    for (const id of candidates) {
      const selected = ctx.agents.get(SessionId(id))?.model.current()
      if (selected?.provider && selected.model) return { provider: selected.provider, model: selected.model }
    }
    for (const agent of ctx.agents.list()) {
      if (!isMainSession(String(agent.session.id))) continue
      const selected = agent.model.current()
      if (selected?.provider && selected.model) return { provider: selected.provider, model: selected.model }
    }
    return null
  }

  function activeBackgroundSessions(): ActiveSessionRoute[] {
    const result: ActiveSessionRoute[] = []
    for (const agent of ctx.agents.list()) {
      const id = String(agent.session.id)
      if (isForegroundOrMain(id) || agent.status !== 'running') continue
      const selected = agent.model.current()
      if (selected?.provider && selected.model) {
        result.push({ id, route: { provider: selected.provider, model: selected.model } })
      }
    }
    return result
  }

  function candidateFor(route: ModelRoute): PoolCandidate | undefined {
    const key = modelRouteKey(route)
    return cachedCandidates.find(item => modelRouteKey(item) === key)
  }

  function applyAgentSelection(agent: Agent, nextRoute: ModelRoute): boolean {
    const current = agent.model.current()
    if (sameModelRoute(current, nextRoute)) return false
    const targetInfo = candidateFor(nextRoute)
    const keepEffort = current?.reasoningEffort !== undefined
      && Boolean(targetInfo?.reasoningEfforts?.includes(String(current.reasoningEffort)))
    agent.model.select({
      provider: nextRoute.provider,
      model: nextRoute.model,
      ...(keepEffort && current?.reasoningEffort !== undefined ? { reasoningEffort: ReasoningEffortId(String(current.reasoningEffort)) } : {}),
    })
    return true
  }

  function effectiveModality(session: Session, requested: ModalityDemand = 'any'): ModalityDemand {
    const id = String(session.id)
    if (imageLockedSessions.has(id) || sessionHasRetainedImage(session)) {
      imageLockedSessions.add(id)
      return 'require-image'
    }
    return requested
  }

  // Observe every logical LLM stream across DSH for live concurrency and 429/quota cooldowns.
  ctx.on('llm/stream', async function* (options, next) {
    const route: ModelRoute = { provider: options.provider, model: options.model }
    const lease = pool.acquire(route, options.sessionId ? String(options.sessionId) : null)
    try {
      const stream = next()
      for await (const chunk of stream) {
        if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') {
            const kind = isRateLimitFailureCode(chunk.reason.failure.code)
            if (kind) pool.markRateLimited(route, { kind, retryAfterMs: chunk.reason.failure.providerRetryAfterMs })
          } else if (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls' || chunk.reason.kind === 'max-tokens') {
            pool.markHealthy(route, lease)
          }
        }
        yield chunk
      }
    } catch (error) {
      const { code, retryAfterMs } = extractThrownLimit(error)
      const kind = isRateLimitFailureCode(code)
      if (kind) pool.markRateLimited(route, { kind, retryAfterMs })
      throw error
    } finally {
      lease()
    }
  })

  ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
    pool.releaseReservation(String(info.id))
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') {
      const id = String(agent.session.id)
      pool.releaseReservation(id)
      triedImageUpgrades.delete(id)
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const id = String(agent.session.id)
    pool.releaseReservation(id)
    imageLockedSessions.delete(id)
    triedImageUpgrades.delete(id)
    if (foregroundSessionId === id) foregroundSessionId = null
    return undefined
  })

  // Subagent creation hook: `loopCtx.agents.announce` awaits `agent/created` before the child's first step.
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return undefined
    const id = String(agent.session.id)
    if (isSourceSession(id) || isForegroundOrMain(id)) return undefined
    const candidates = await ensureCatalog()
    if (candidates.length === 0) return undefined

    const currentRoute = agent.model.current() ?? (
      agent.options.provider && agent.options.model
        ? { provider: agent.options.provider, model: agent.options.model }
        : undefined
    )
    const parentId = agent.session.header.parentSession
    const parentAgent = parentId ? ctx.agents.get(parentId) : undefined
    const parentRoute = parentAgent?.model.current() ?? (
      parentAgent?.options.provider && parentAgent.options.model
        ? { provider: parentAgent.options.provider, model: parentAgent.options.model }
        : undefined
    )

    // Respect explicit child route selection unless that explicit route is currently cooling down.
    const explicitChildSelection = Boolean(currentRoute && parentRoute && !sameModelRoute(currentRoute, parentRoute))
    if (explicitChildSelection && currentRoute && !pool.isCoolingDown(currentRoute)) return undefined

    const isFork = (agent.session.header as { isSeeded?: boolean }).isSeeded === true
    const hasSeedHistory = agent.session.inheritedEventCount > 0
    if (isFork && hasSeedHistory && currentRoute && !pool.isCoolingDown(currentRoute)) {
      return undefined
    }

    const fg = currentForegroundRoute()
    const modality = effectiveModality(agent.session, 'any')
    const minContextWindow = isFork && hasSeedHistory ? Math.max(16_384, estimateSessionTokens(agent.session) * 2) : undefined
    const decision = pool.decide({
      candidates,
      preferredProvider: parentRoute?.provider ?? fg?.provider ?? currentRoute?.provider ?? null,
      foregroundRoute: fg,
      callerId: id,
      activeSessions: activeBackgroundSessions(),
      modality,
      ...(minContextWindow !== undefined ? { minContextWindow } : {}),
    })
    if (decision.ok) applyAgentSelection(agent, decision.route)
    return undefined
  })

  async function routeTaskSession(request: {
    sessionId: string
    preferredProvider?: string
    foregroundModel?: ModelRoute
    modality?: ModalityDemand
    resumed?: boolean
  }): Promise<{ ok: boolean, provider?: string, model?: string }> {
    const agent = ctx.agents.get(SessionId(request.sessionId))
    if (!agent) return { ok: false }
    const candidates = await ensureCatalog()
    if (candidates.length === 0 || ctx.agents.get(SessionId(request.sessionId)) !== agent) return { ok: false }
    const current = agent.model.current()
    if (isForegroundOrMain(request.sessionId)) {
      if (request.modality !== 'require-image') return { ok: false }
      const decision = pool.decide({
        candidates,
        preferredProvider: request.preferredProvider ?? current?.provider ?? null,
        callerId: request.sessionId,
        activeSessions: activeBackgroundSessions(),
        modality: 'require-image',
      })
      return decision.ok ? { ok: true, provider: decision.route.provider, model: decision.route.model } : { ok: false }
    }
    const fg = request.foregroundModel ?? currentForegroundRoute()
    const modality = effectiveModality(agent.session, request.modality ?? 'any')
    const minContextWindow = request.resumed ? Math.max(16_384, estimateSessionTokens(agent.session) * 2) : undefined
    const decision = pool.decide({
      candidates,
      preferredProvider: request.preferredProvider ?? fg?.provider ?? current?.provider ?? null,
      foregroundRoute: fg,
      callerId: request.sessionId,
      activeSessions: activeBackgroundSessions(),
      ...(request.resumed && current ? { stickyRoute: { provider: current.provider, model: current.model } } : {}),
      modality,
      ...(minContextWindow !== undefined ? { minContextWindow } : {}),
    })
    if (!decision.ok) return { ok: false }
    if (request.modality === 'require-image') imageLockedSessions.add(request.sessionId)
    applyAgentSelection(agent, decision.route)
    return { ok: true, provider: decision.route.provider, model: decision.route.model }
  }

  /** Called from `tools/execute` when `read_image` fails with `MODEL_DOES_NOT_SUPPORT_IMAGES` on a background session. */
  async function upgradeToImageModel(agent: Agent): Promise<ModelRoute | null> {
    const id = String(agent.session.id)
    if (isForegroundOrMain(id) || isSourceSession(id)) return null
    const candidates = await ensureCatalog()
    if (ctx.agents.get(SessionId(id)) !== agent) return null
    const fg = currentForegroundRoute()
    const current = agent.model.current()
    const tried = [...(triedImageUpgrades.get(id) ?? [])]
    if (current && !tried.some(item => sameModelRoute(item, current))) {
      tried.push({ provider: current.provider, model: current.model })
    }
    const decision: PickModelDecision = pool.decide({
      candidates,
      preferredProvider: current?.provider ?? fg?.provider ?? null,
      foregroundRoute: fg,
      callerId: id,
      activeSessions: activeBackgroundSessions(),
      exclude: tried,
      modality: 'require-image',
    })
    if (!decision.ok) {
      triedImageUpgrades.set(id, tried)
      return null
    }
    tried.push(decision.route)
    triedImageUpgrades.set(id, tried)
    imageLockedSessions.add(id)
    applyAgentSelection(agent, decision.route)
    return decision.route
  }

  const ambientService: AmbientModelPoolService = {
    async pickFastRoute({ preferredProvider, exclude }) {
      const candidates = await ensureCatalog()
      const fg = currentForegroundRoute()
      const decision = pool.decide({
        candidates,
        preferredProvider: preferredProvider ?? fg?.provider ?? null,
        foregroundRoute: fg,
        activeSessions: activeBackgroundSessions(),
        exclude,
        modality: 'any',
        requireHealthy: true,
      })
      if (!decision.ok) return { ok: false, reason: decision.reason, ...(decision.retryAt !== undefined ? { retryAt: decision.retryAt } : {}) }
      const info = candidateFor(decision.route)
      return {
        ok: true,
        route: decision.route,
        ...(info?.reasoningEfforts ? { reasoningEfforts: info.reasoningEfforts } : {}),
      }
    },
    pickMemoryRouteSync({ preferredProvider, peek }) {
      if (cachedCandidates.length === 0) {
        void ensureCatalog().catch(() => {})
        return null
      }
      const fg = currentForegroundRoute()
      return pool.pick({
        candidates: cachedCandidates,
        preferredProvider: fg?.provider ?? preferredProvider ?? null,
        foregroundRoute: fg,
        activeSessions: activeBackgroundSessions(),
        modality: 'any',
        ...(peek ? { peek: true } : {}),
      })
    },
    async pickMemoryRoute({ preferredProvider, exclude, requireHealthy = true }) {
      const candidates = await ensureCatalog()
      if (candidates.length === 0) return null
      const fg = currentForegroundRoute()
      const decision = pool.decide({
        candidates,
        preferredProvider: preferredProvider ?? fg?.provider ?? null,
        foregroundRoute: fg,
        activeSessions: activeBackgroundSessions(),
        exclude,
        modality: 'any',
        requireHealthy,
      })
      if (decision.ok) return decision.route
      if (decision.reason === 'all-cooling-down' && decision.retryAt !== undefined) return { retryAt: decision.retryAt }
      return null
    },
  }

  const reflect = (ctx as unknown as { reflect?: { provide?: (name: string, value?: unknown) => void } }).reflect
  if (reflect?.provide) {
    reflect.provide('vivaModelPool', ambientService)
    ctx.effect(() => () => {
      try { reflect.provide?.('vivaModelPool', undefined) } catch { /* fiber shutting down */ }
    }, 'vivaModelPool service')
  }

  return {
    pool,
    service: ambientService,
    setForegroundSession(sessionId: string | null) {
      foregroundSessionId = sessionId
      if (sessionId) pool.releaseReservation(sessionId)
    },
    noteMainBound(sessionId: string) {
      latestMainSessionId = sessionId
      foregroundSessionId ??= sessionId
      pool.releaseReservation(sessionId)
    },
    routeTaskSession,
    upgradeToImageModel,
  }
}
