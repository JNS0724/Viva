import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, createUserMessage, type MessageSource } from '@deepseek-ai/dsh-llm'
import { isRateLimitFailureCode, type ModelRoute } from '../../../src/shared/model-pool.ts'
import { FAST_SYSTEM } from './fast-lane.ts'
import type { AmbientModelPoolService } from './runtime-pool.ts'

const name = 'viva-routing'
const FAST_MAX_TOKENS = 1500
const MAX_FAST_SWITCHES = 2
const MAX_FAST_COOLDOWN_WAIT_MS = 3_000

/** Text-only fast-lane routing call: prefers an idle healthy model in the same provider, retrying elsewhere on 429. */
export async function completeFastRouting(
  ctx: Context,
  agent: Agent,
  input: string,
  signal: AbortSignal,
  current: () => boolean,
  pool?: AmbientModelPoolService,
): Promise<string> {
  const fallback = agent.model.current() ?? agent.options
  if (!fallback.provider || !fallback.model) throw new Error('the agent has no model route to reuse')
  if (!current()) throw new Error('Routing context changed before sending')

  const ambient = pool ?? (ctx as unknown as { get?: (key: string) => AmbientModelPoolService | undefined }).get?.('vivaModelPool')
  const context = new AbortController()
  const unbind = ctx.on('session/event', session => {
    if (session === agent.session && !current()) context.abort(new Error('Routing context changed'))
  })
  const combined = AbortSignal.any([signal, context.signal])
  const tried: ModelRoute[] = []

  try {
    for (let attempt = 0; attempt <= MAX_FAST_SWITCHES; attempt += 1) {
      if (combined.aborted || !current()) throw new Error('Routing context changed before sending')
      let route: ModelRoute = { provider: fallback.provider, model: fallback.model }
      let supportsOffEffort = fallback.provider === 'deepseek-official' || fallback.provider === 'deepseek-account'

      if (ambient) {
        const picked = await ambient.pickFastRoute({ preferredProvider: fallback.provider, exclude: tried })
        if (!picked.ok) {
          if (attempt === 0 && tried.length === 0 && picked.reason === 'no-candidates') {
            route = { provider: fallback.provider, model: fallback.model }
          } else if (picked.retryAt !== undefined && picked.retryAt - Date.now() <= MAX_FAST_COOLDOWN_WAIT_MS) {
            const waitMs = Math.max(0, picked.retryAt - Date.now())
            if (waitMs > 0) await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, waitMs)
              combined.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Fast routing aborted')) }, { once: true })
            })
            continue
          } else {
            throw new Error(`Fast routing has no healthy model available (${picked.reason})`)
          }
        } else {
          route = picked.route
          supportsOffEffort = Boolean(picked.reasoningEfforts?.includes('off'))
            || route.provider === 'deepseek-official'
            || route.provider === 'deepseek-account'
        }
      }

      const assembler = new BlockAssembler()
      let terminal = false
      try {
        const stream = ctx.llm.stream({
          provider: route.provider,
          model: route.model,
          system: FAST_SYSTEM,
          maxTokens: FAST_MAX_TOKENS,
          signal: combined,
          sessionId: agent.session.id,
          ...(supportsOffEffort
            ? { reasoningEffort: 'off' as unknown as NonNullable<Parameters<Context['llm']['stream']>[0]['reasoningEffort']> }
            : {}),
          purpose: 'routing-fast-lane' as unknown as NonNullable<Parameters<Context['llm']['stream']>[0]['purpose']>,
          messages: [createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: name } as unknown as MessageSource })],
        })
        for await (const chunk of stream) {
          if (!current()) throw new Error('Routing context changed while receiving')
          assembler.push(chunk)
          if (chunk.type === 'finish') terminal = true
        }
      } catch (error) {
        const code = (error as { failure?: { code?: unknown }, code?: unknown } | null)?.failure?.code ?? (error as { code?: unknown } | null)?.code
        if (!combined.aborted && current() && ambient && isRateLimitFailureCode(code) && attempt < MAX_FAST_SWITCHES) {
          tried.push(route)
          continue
        }
        throw error
      }

      if (combined.aborted || !current()) throw new Error('Routing context changed before completion')
      if (!terminal) throw new Error('Fast routing ended without finish chunk')
      if (assembler.finish?.kind === 'stop') {
        return assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('')
      }
      if (assembler.finish?.kind === 'error' && ambient && isRateLimitFailureCode(assembler.finish.failure.code) && attempt < MAX_FAST_SWITCHES) {
        tried.push(route)
        continue
      }
      throw new Error(`Fast routing finished with ${assembler.finish?.kind ?? 'unknown'}`)
    }
    throw new Error('Fast routing exhausted model switches')
  } finally {
    unbind()
  }
}
