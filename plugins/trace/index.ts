/**
 * viva-trace: records what each turn did and the exact request of every model call into trace.db.
 * Live summaries use the app's IPC channel; full requests stay in the local store until the detail view asks for them.
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { ModelCallStatus, ModelCallSummary, ModelRequest } from '../../src/shared/trace.ts'
import type { HostPluginPort } from '../host/lib/service.ts'
import { stepsFrom } from './lib/steps.ts'
import { callArgStateMeta, openTraceDb, type LiveStepOp } from './lib/store.ts'

export const name = 'viva-trace'
export const inject = ['agents', 'vivaHost']
export const Config = z.object({ file: z.string() })

const MAX_THOUGHT_CHARS = 4000
const MAX_TRACKED_CALLS_PER_SESSION = 512

const log = (message: string) => process.stderr.write(`[${name}] ${message}\n`)
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
const isReplacementEvent = (event: SessionEvent) =>
  'surfaceOp' in event && event.surfaceOp !== undefined && event.surfaceOp !== 'append'

function turnEvents(agent: Agent, turn: number) {
  const events: Array<NonNullable<ReturnType<Agent['session']['eventAt']>>> = []
  for (let seq = agent.session.seq - 1; seq >= 0; seq -= 1) {
    const event = agent.session.eventAt(SessionSeq(seq))
    if (event?.type === 'turn/start' && event.data.turn === turn) break
    if (event) events.push(event)
  }
  return events.reverse()
}

function parseArgsRecord(raw: unknown): Record<string, unknown> | null {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw
    return val && typeof val === 'object' && !Array.isArray(val) ? val as Record<string, unknown> : null
  } catch {
    return null
  }
}

type TrackedCall = { seq: number, name: string, callMeta: string }

function extractCallMeta(toolName: string, rawArgs: unknown): string {
  if (toolName === 'write' || toolName === 'edit' || toolName === 'str_replace_editor') {
    return callArgStateMeta(toolName, parseArgsRecord(rawArgs))
  }
  return ''
}

function findCallInfo(session: Session, event: SessionEvent<'tool/result'>): TrackedCall | undefined {
  const callId = event.data.message?.toolCallId
  if (!callId) return undefined
  for (let seq = event.seq - 1; seq >= 0; seq -= 1) {
    const prior = session.eventAt(SessionSeq(seq))
    if (prior?.type === 'tool/call' && prior.data.callId === callId) {
      const toolName = String(prior.data.name ?? '')
      return { seq: Number(prior.seq), name: toolName, callMeta: extractCallMeta(toolName, prior.data.arguments) }
    }
    if (prior?.type === 'turn/start' && prior.data.turn === event.data.turn) break
  }
  return undefined
}

function requestOf(session: Session): ModelRequest {
  const header = session.requestHeader()
  const route = session.requestContext()
  const config = header?.config ?? { provider: route?.provider ?? '', model: route?.model ?? '' }
  return {
    provider: String(config.provider ?? route?.provider ?? ''),
    model: String(config.model ?? route?.model ?? ''),
    config: config as unknown as Readonly<Record<string, unknown>>,
    messages: session.deriveMessages(),
    tools: header?.tools ?? [],
  }
}

export function apply(ctx: Context, config: { file: string }, port?: HostPluginPort | NodeJS.Process) {
  if (!config?.file) throw new Error(`${name}: config.file (the trace.db path) is required`)
  const channelPort = port ?? ctx.get?.('vivaHost')?.createPluginPort() ?? null
  const db = openTraceDb({ file: config.file })
  const publish = (call: ModelCallSummary) => {
    if (channelPort && typeof channelPort.send === 'function') {
      channelPort.send({ type: 'trace_model_call', version: 1, sessionId: call.sessionId, call })
    }
  }

  const callSeqBySession = new Map<string, Map<string, TrackedCall>>()
  const dirtySessions = new Set<string>()
  let pendingOps: LiveStepOp[] = []
  let pendingCallIndex = new Map<string, number>()
  let flushScheduled = false

  function rememberCall(sessionId: string, callId: string, info: TrackedCall) {
    let map = callSeqBySession.get(sessionId)
    if (!map) {
      map = new Map()
      callSeqBySession.set(sessionId, map)
    }
    map.delete(callId)
    map.set(callId, info)
    if (map.size > MAX_TRACKED_CALLS_PER_SESSION) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }

  const MAX_RETAINED_FAILED_OPS = 4096

  function rebuildPendingIndex() {
    pendingCallIndex = new Map()
    for (let i = 0; i < pendingOps.length; i += 1) {
      const op = pendingOps[i]!
      if (op.kind === 'call') pendingCallIndex.set(`${op.sessionId}:${op.seq}`, i)
    }
  }

  function flushPending() {
    flushScheduled = false
    if (!pendingOps.length) return
    const batch = pendingOps
    pendingOps = []
    pendingCallIndex = new Map()
    try {
      db.applyLiveBatch(batch)
    } catch (err) {
      for (const op of batch) dirtySessions.add(op.sessionId)
      if (batch.length + pendingOps.length <= MAX_RETAINED_FAILED_OPS) {
        pendingOps = [...batch, ...pendingOps]
        rebuildPendingIndex()
      }
      log(`could not record live step batch: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function scheduleFlush() {
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(flushPending)
  }

  function enqueueStepEvent(session: Session, event: SessionEvent) {
    const sessionId = String(session.id)
    if (event.type === 'assistant/message') {
      const text = (event.data.message?.content ?? [])
        .filter(part => part.type === 'reasoning')
        .map(part => ('text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('')
      if (!text) return
      pendingOps.push({ kind: 'thought', sessionId, seq: Number(event.seq), at: event.time, text: clip(text, MAX_THOUGHT_CHARS) })
      scheduleFlush()
      return
    }
    if (event.type === 'tool/call' && event.data.callId) {
      const callId = String(event.data.callId)
      const seq = Number(event.seq)
      const toolName = String(event.data.name ?? '')
      const callMeta = extractCallMeta(toolName, event.data.arguments)
      rememberCall(sessionId, callId, { seq, name: toolName, callMeta })
      pendingCallIndex.set(`${sessionId}:${seq}`, pendingOps.length)
      pendingOps.push({
        kind: 'call', sessionId, seq, at: event.time,
        callId, name: toolName, rawArgs: event.data.arguments, status: 'in_progress',
      })
      scheduleFlush()
      return
    }
    if (event.type === 'tool/result') {
      const callId = event.data.message?.toolCallId ? String(event.data.message.toolCallId) : ''
      if (!callId) return
      const info = callSeqBySession.get(sessionId)?.get(callId) ?? findCallInfo(session, event)
      if (!info) return
      const status = event.data.message.isError ? 'failed' : 'completed'
      const result = { content: event.data.message.content, error: event.data.error, meta: event.data.meta }
      const queuedIdx = pendingCallIndex.get(`${sessionId}:${info.seq}`)
      if (queuedIdx !== undefined) {
        const queued = pendingOps[queuedIdx]
        if (queued?.kind === 'call') {
          queued.status = status
          queued.result = result
          scheduleFlush()
          return
        }
      }
      pendingOps.push({ kind: 'settle', sessionId, seq: info.seq, name: info.name, callMeta: info.callMeta, status, result })
      scheduleFlush()
      return
    }
    if (event.type === 'turn/end') {
      flushPending()
    }
  }

  ctx.effect(() => () => {
    flushPending()
    db.close()
  }, 'trace.db')

  function startCall(agent: Agent, frame: Extract<AssistantStreamFrame, { type: 'start' }>) {
    const session = agent.session
    const sessionId = String(session.id)
    const previous = db.callSummaryOf(sessionId, frame.turn, frame.step)
    const request = requestOf(session)
    const call: ModelCallSummary = {
      sessionId, turn: frame.turn, step: frame.step, at: previous?.at ?? Date.now(), status: 'running',
      provider: request.provider, model: request.model, attempts: (previous?.attempts ?? 0) + 1,
      inputTokens: null, outputTokens: null, durationMs: null,
    }
    if (db.recordCall(call, request, { immutableRefs: true })) publish(call)
  }

  function settleCall(session: Session, event: SessionEvent<'assistant/message' | 'assistant/attempt'>) {
    const sessionId = String(session.id)
    const previous = db.callSummaryOf(sessionId, event.data.turn, event.data.step)
    if (!previous) return
    const usage = event.type === 'assistant/message' ? event.data.usage : undefined
    const inputTokens = usage ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : null
    const call: ModelCallSummary = {
      ...previous,
      status: event.type === 'assistant/message' ? 'completed' : 'failed',
      inputTokens, outputTokens: usage?.outputTokens ?? null,
      durationMs: Math.max(0, event.time - previous.at),
    }
    if (db.recordCall(call)) publish(call)
  }

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      if (frame.type === 'start') startCall(agent, frame)
    } catch (err) {
      log(`could not record model request: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  ctx.on('session/event', (session, event) => {
    if (isReplacementEvent(event)) return
    try {
      if (event.type === 'assistant/message' || event.type === 'assistant/attempt') settleCall(session, event)
    } catch (err) {
      log(`could not settle model request: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      enqueueStepEvent(session, event)
    } catch (err) {
      dirtySessions.add(String(session.id))
      log(`could not enqueue live step: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  ctx.on('session/flush', () => {
    flushPending()
  })
  ctx.on('session/disposed', (session) => {
    flushPending()
    const sessionId = String(session.id)
    callSeqBySession.delete(sessionId)
    dirtySessions.delete(sessionId)
  })
  ctx.on('agent/error', ({ agent, turn, step }) => {
    flushPending()
    try {
      const previous = db.callSummaryOf(String(agent.session.id), turn, step)
      if (!previous || previous.status !== 'running') return
      const call: ModelCallSummary = { ...previous, status: 'failed' as ModelCallStatus, durationMs: Math.max(0, Date.now() - previous.at) }
      if (db.recordCall(call)) publish(call)
    } catch (err) {
      log(`could not fail model request: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    flushPending()
    const sessionId = String(agent.session.id)
    if (!dirtySessions.delete(sessionId)) return
    try {
      const steps = stepsFrom(turnEvents(agent, turn))
      if (steps.length) db.recordSteps(sessionId, steps)
    } catch (err) {
      log(`could not record turn ${turn}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}
