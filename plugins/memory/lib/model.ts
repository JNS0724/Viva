import { CONTEXT_WINDOW_EXCEEDED_CODE, BlockAssembler, createUserMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { withOperation } from '../../../src/diagnostics/node/context.ts'
import type { Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { MemoryCompute } from '../../../src/memory/contracts/memory-contract.ts'
import { isDailyMemoryStage, memoryComputeFailure } from '../../../src/memory/contracts/memory-contract.ts'
import { memorySource } from './source.ts'
import { MemoryComputeError } from '../../../src/memory/contracts/compute.ts'
import type { MemoryComputeTools } from '../../../src/memory/contracts/compute.ts'
import { objectOf } from '../../../src/memory/contracts/unknown-value.ts'

export const MAX_RETRY_AFTER_MS = 3_600_000

export interface MemoryModelRoute {
  readonly provider: string
  readonly model: string
}

export type MemoryAlternateOutcome = MemoryModelRoute | { readonly retryAt?: number } | null
export type MemoryAlternateRoutePicker = (
  failed: MemoryModelRoute,
  tried: readonly MemoryModelRoute[],
) => Promise<MemoryAlternateOutcome> | MemoryAlternateOutcome

const MAX_RATE_LIMIT_SWITCHES = 2
const MAX_COOLDOWN_WAIT_MS = 45_000

function isMemoryRateLimitInput(input: unknown): boolean {
  if (input === 'RATE_LIMIT' || input === 'QUOTA' || input === 'ACCOUNT_QUOTA') return true
  const obj = objectOf(input)
  if (!obj) return false
  const nested = objectOf(obj.failure)
  const source = nested ?? obj
  const code = source.code ?? obj.code
  const status = typeof source.status === 'number' ? source.status : typeof obj.status === 'number' ? obj.status : undefined
  return code === 'RATE_LIMIT' || code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || status === 429
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function parseRetryAfterMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(raw))
}

export function memoryProviderFailure(input: unknown): MemoryComputeError | undefined {
  if (typeof input === 'string') {
    if (input === CONTEXT_WINDOW_EXCEEDED_CODE) return new MemoryComputeError('context-window-exceeded')
    if (input === 'TIMEOUT') return new MemoryComputeError('timeout')
    if (input === 'RATE_LIMIT') return new MemoryComputeError('rate-limited')
    if (input === 'SERVER' || input === 'TRANSPORT' || input === 'STREAM_CLOSED') return new MemoryComputeError('provider-overloaded')
    return undefined
  }
  const obj = objectOf(input)
  if (!obj) return undefined
  const nested = objectOf(obj.failure)
  const source = nested ?? obj
  const code = source.code ?? obj.code
  const status = typeof source.status === 'number' ? source.status : typeof obj.status === 'number' ? obj.status : undefined
  const retryAfterMs = parseRetryAfterMs(source.providerRetryAfterMs ?? obj.providerRetryAfterMs)
  if (code === CONTEXT_WINDOW_EXCEEDED_CODE) return new MemoryComputeError('context-window-exceeded')
  if (code === 'TIMEOUT') return new MemoryComputeError('timeout')
  if (code === 'RATE_LIMIT' || status === 429) {
    return new MemoryComputeError('rate-limited', retryAfterMs !== undefined ? { retryAfterMs } : undefined)
  }
  if (code === 'SERVER' || code === 'TRANSPORT' || code === 'STREAM_CLOSED'
    || (status !== undefined && status >= 500 && status <= 599)) {
    return new MemoryComputeError('provider-overloaded', retryAfterMs !== undefined ? { retryAfterMs } : undefined)
  }
  return undefined
}

/** Each job owns native message/reasoning replay; no state is shared across dream units. */
export async function completeMemoryModel(
  ctx: Pick<Context, 'llm'>,
  job: MemoryCompute,
  signal: AbortSignal,
  capability?: MemoryComputeTools,
  alternateRoute?: MemoryAlternateRoutePicker,
): Promise<string> {
  const messages: Message[] = [createUserMessage({ content: [{ type: 'text', text: job.input }], source: memorySource })]
  const tools: ToolSchema[] = (capability?.tools ?? []).map(tool => ({ name: tool.name, description: tool.description,
    parameters: z.record(z.string(), z.unknown()).parse(tool.schema) }))
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new MemoryComputeError('call-failed')
  const names = new Set(tools.map(tool => tool.name))
  const seenCalls = new Set<string>()
  const maxToolRounds = 12
  let activeRoute: MemoryModelRoute = { provider: job.provider, model: job.model }
  let switches = 0
  let toolRounds = 0
  const tried: MemoryModelRoute[] = []

  async function tryFailover(failed: MemoryModelRoute): Promise<boolean> {
    if (!alternateRoute || switches >= MAX_RATE_LIMIT_SWITCHES || signal.aborted) return false
    tried.push(failed)
    const next = await alternateRoute(failed, tried)
    signal.throwIfAborted()
    if (!next) return false
    if ('provider' in next && typeof next.provider === 'string' && typeof next.model === 'string') {
      switches += 1
      activeRoute = { provider: next.provider, model: next.model }
      return true
    }
    if ('retryAt' in next && typeof next.retryAt === 'number') {
      const waitMs = next.retryAt - Date.now()
      if (waitMs > 0 && waitMs <= MAX_COOLDOWN_WAIT_MS) {
        await abortableDelay(waitMs, signal)
        const woken = await alternateRoute(failed, [])
        signal.throwIfAborted()
        if (woken && 'provider' in woken && typeof woken.provider === 'string' && typeof woken.model === 'string') {
          switches += 1
          activeRoute = { provider: woken.provider, model: woken.model }
          return true
        }
      }
    }
    return false
  }

  while (true) {
    signal.throwIfAborted()
    const assembler = new BlockAssembler()
    let terminal = false
    try {
      for await (const chunk of ctx.llm.stream({ provider: activeRoute.provider, model: activeRoute.model, system: job.system,
        messages, ...(tools.length ? { tools } : {}),
        ...(job.stage === 'note' || job.stage === 'dream' ? {} : { maxTokens: 2000 }), signal })) {
        signal.throwIfAborted()
        if (terminal) throw new MemoryComputeError('call-failed')
        assembler.push(chunk)
        terminal = chunk.type === 'finish'
      }
    } catch (error) {
      if (!signal.aborted && isMemoryRateLimitInput(error) && await tryFailover(activeRoute)) continue
      throw error
    }
    signal.throwIfAborted()
    // BlockAssembler defaults to stop even if the network ended before its terminal event.
    if (!terminal) throw new MemoryComputeError('missing-finish')
    const blocks = assembler.blocks()
    const calls = blocks.filter(block => block.type === 'tool-call')
    if (assembler.finish?.kind === 'stop' && !calls.length) {
      const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      if (!isDailyMemoryStage(job.stage) && text.length >= 20_000) throw new MemoryComputeError('oversize-reply')
      return text
    }
    if (assembler.finish?.kind !== 'tool-calls' || !capability || !calls.length) {
      if (assembler.finish?.kind === 'error') {
        if (isMemoryRateLimitInput(assembler.finish.failure) && await tryFailover(activeRoute)) continue
        const error = memoryProviderFailure(assembler.finish.failure)
        if (error) throw error
      }
      const parsed = memoryComputeFailure.safeParse(assembler.finish?.kind)
      throw new MemoryComputeError(parsed.success ? parsed.data : 'call-failed')
    }
    if (new Set(calls.map(call => call.id)).size !== calls.length || calls.some(call => seenCalls.has(call.id)) || toolRounds >= maxToolRounds) {
      throw new MemoryComputeError('call-failed')
    }
    toolRounds += 1
    for (const call of calls) seenCalls.add(call.id)
    messages.push(assembler.message({ provider: activeRoute.provider, model: activeRoute.model,
      ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }) }))
    for (const call of calls) {
      signal.throwIfAborted()
      let content = 'Tool invocation rejected: unknown tool or invalid JSON arguments.'
      let isError = true
      let input: z.infer<ReturnType<typeof z.json>> | undefined
      try { input = z.json().parse(JSON.parse(call.arguments)) } catch { /* The model can repair its arguments. */ }
      if (names.has(call.name) && input !== undefined) {
        const result = await withOperation('tool', () => capability.executeTool({ callId: call.id, name: call.name, input }), {
          identities: { requestId: call.id, methodId: call.name, jobId: job.id, generation: job.generation } })
        signal.throwIfAborted()
        if (result.callId !== call.id) throw new MemoryComputeError('call-failed')
        content = result.content
        isError = result.state !== 'completed'
      }
      // executeTool records dynamic dependencies before its result can enter the next fenced send.
      messages.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: content }], isError }))
    }
  }
}
